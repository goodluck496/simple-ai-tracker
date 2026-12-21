import {
  AGENT_VERDICTS,
  AgentRole,
  AgentVerdict,
  EVIDENCE_AGENT_ROLES,
  MergePolicy,
  RunStatus,
  WRITABLE_AGENT_ROLES,
  type AgentOutcome,
  type AgentRun,
  type AutomationSettings,
  type SaboteurRunState,
} from '../../../shared/automation/contracts.js';
import { RunBudget } from '../../../shared/automation/budget.js';
import { Decomposition, type TaskDagNode } from '../../../shared/automation/decomposition.js';
import { McpSelection, type McpSelectionSnapshot } from '../../../shared/automation/mcp-selection.js';
import { PipelinePolicy } from '../../../shared/automation/pipeline-policy.js';
import { TaskSize } from '../../../shared/automation/task-size.js';
import { TaskRouting, type AcceptanceResult } from '../../../shared/automation/task-routing.js';
import { WorkflowEngine } from '../../../shared/automation/workflow-engine.js';
import { stageConditions } from './stage-workflow-transition.js';
import { WorkflowEdgeTrigger, WorkflowNodeKind } from '../../../shared/automation/workflow-graph.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import { TrackerError } from '../core/errors.js';
import { ImprovementService } from './improvement-service.js';
import type { TaskService } from '../services/task-service.js';
import { validateVerifiedMap } from '../../../shared/automation/code-map.js';
import { codeRequirements, hasActiveWorkflowGate, planReviewKey } from './automation-shared.js';
import { activeAgent, guardMap, guardPlan, isPlanner, planSteps } from './plan-gate.js';
import { FeaturePlanning } from './feature-planning.js';
import { verifyRefs } from './improvement-metrics.js';
import type { AgentRunRepository } from './run-repository.js';

/** Format readable Russian summary for run history event 'mcp-selection'. */
function formatMcpSelectionEvent(selection: McpSelectionSnapshot): string {
  const stageParts = selection.stages.map(stage => {
    const servers = stage.servers.map(s => `${s.name} [${s.tools.join(', ') || 'none'}] (${s.reason}${s.mandatory ? ', обязательный' : ''})`).join(', ');
    return `этап ${stage.stage + 1} (${stage.role}): ${servers || 'нет'}`;
  });
  const ignoredPart = selection.ignored.length
    ? `; отклонено вне каталога: ${selection.ignored.map(i => `${i.server}${i.tool ? `.${i.tool}` : ''} (этап ${i.stage + 1})`).join(', ')}`
    : '';
  return `Выбор MCP (${selection.sourceRole}, этап ${selection.sourceStage + 1}, модель: ${selection.modelResult}): ${stageParts.length ? stageParts.join(' | ') : 'только базовые правила (MCP не выбраны)'}${ignoredPart}`;
}

/** SAT-99: план маршрута исследования рынка — это JSON, а не текст. */
function parseResearchPlan(plan: string): unknown {
  try { return JSON.parse(plan); }
  catch { throw new TrackerError('VALIDATION_FAILED', 'Предложение должно содержать JSON эксперимента.'); }
}

export interface StageOutcomeDeps {
  readonly runs: AgentRunRepository;
  readonly tasks: TaskService;
  readonly attachStageScreenshots: (taskId: string, screenshots: unknown, now: string) => Promise<Map<string, string>>;
  readonly dagFinalStage: (settings: AutomationSettings, analystStage: number) => number;
  readonly syncDagNodeState: (parentRunId: string, nodeKey: string, patch: Partial<TaskDagNode>, now: string) => void;
  readonly completeDagNodeDelivery: (parentRunId: string, nodeKey: string, sourceSha: string, mergedSha: string, now: string) => void;
}

export interface StageOutcomeInput {
  readonly run: AgentRun;
  readonly outcome: AgentOutcome;
  readonly branch: string;
  readonly commitSha: string;
  readonly now: string;
  readonly checkFailed: boolean;
  readonly checkIds?: string[];
  readonly criterionImages?: unknown;
  readonly saboteur?: SaboteurRunState;
}

export interface StageOutcomeResult {
  readonly repeatPlan?: boolean;
  readonly planContext?: ReturnType<typeof stageConditions>;
  readonly updated: AgentRun;
  readonly outcome: AgentOutcome;
  readonly profile: AgentRun['settings']['agents'][number];
  readonly taskId: string;
}

export async function processStageOutcome(deps: StageOutcomeDeps, input: StageOutcomeInput): Promise<StageOutcomeResult> {
  const { run, branch, commitSha, now, checkFailed, checkIds, criterionImages, saboteur } = input;
  let outcome = input.outcome;
  const id = run.id;

  if (run.status !== RunStatus.Running) throw new TrackerError('CONFLICT', 'Pipeline is already complete.');
  if (hasActiveWorkflowGate(run)) {
    throw new TrackerError('CONFLICT', 'An agent result cannot complete the active workflow node.');
  }
  if (!outcome || !AGENT_VERDICTS.includes(outcome.verdict) || typeof outcome.summary !== 'string') {
    throw new TrackerError('VALIDATION_FAILED', 'Invalid agent verdict.');
  }
  if (!/^[a-f0-9]{40,64}$/.test(commitSha) || !/^sat\/[\w-]+$/.test(branch)) {
    throw new TrackerError('VALIDATION_FAILED', 'Worker must provide branch and commit SHA.');
  }

  const profile = run.settings.agents.find((agent) => agent.id === run.settings.pipeline[run.stage])!;
  const child = Decomposition.child(run);
  const taskId = child?.taskId ?? run.taskId;
  const roles = PipelinePolicy.roles(run.settings);
  const explicitGraph = run.settings.workflowGraph;
  const node = activeAgent(run);
  const planner = isPlanner(node);
  const cardBefore = await deps.tasks.getTaskCard(taskId);
  const taskKey = planReviewKey(cardBefore);
  guardPlan(run, taskKey);
  guardMap(run, codeRequirements(cardBefore));
  if ((planner || (node && run.planGate?.nextReviewer === node.id))
    && (run.planAttempt?.nodeId !== node?.id || run.planAttempt?.taskKey !== taskKey)) {
    throw new TrackerError('CONFLICT', 'Начните новый проход плана по актуальной карточке.');
  }
  // Pick the review branch before publication. Attaching the plan changes the hasPlan condition.
  const planContext = explicitGraph && (planner || profile.role === AgentRole.PlanReviewer || profile.role === AgentRole.Analyst)
    ? stageConditions(cardBefore, run, outcome) : undefined;
  const passEdge = explicitGraph && WorkflowEngine.selectEdge(
    explicitGraph.edges.filter(edge => edge.from === run.workflowState?.activeNodeId), WorkflowEdgeTrigger.Pass, planContext,
  );
  const successor = passEdge && explicitGraph?.nodes.find(node => node.id === passEdge.to);
  // Any planning role may submit a plan for review: the analyst when it leads the route, otherwise
  // the developer that expands the requirements into an executable work order.
  const planningRole = planner || profile.role === AgentRole.Analyst
    || (profile.role === AgentRole.Developer && !roles.slice(0, run.stage).includes(AgentRole.Analyst));
  const submitsProposal = planningRole && (explicitGraph
    ? successor?.kind === WorkflowNodeKind.Agent && successor.role === AgentRole.PlanReviewer
    : roles[run.stage + 1] === AgentRole.PlanReviewer);
  const nextCritic = successor?.kind === WorkflowNodeKind.Agent && successor.role === AgentRole.PlanReviewer
    ? successor.id : undefined;
  const reviewingPlan = profile.role === AgentRole.PlanReviewer;
  const proposal = reviewingPlan ? run.planProposal : undefined;

  if (reviewingPlan && !proposal) throw new TrackerError('CONFLICT', 'Нет предложения плана для ревью: сначала должен отработать планировщик (аналитик или разработчик).');
  if (outcome.questions?.some(q => typeof q === 'string' && q.trim())) outcome = { ...outcome, verdict: AgentVerdict.Questions };
  if (proposal && outcome.verdict === AgentVerdict.Pass && proposal.taskKey !== planReviewKey((await deps.tasks.getTaskCard(taskId)))) {
    outcome = { ...outcome, verdict: AgentVerdict.ChangesRequested, summary: 'Требования или план в карточке изменились после анализа. Подготовь новую версию по актуальной карточке.' };
  }
  if (run.routing && profile.role !== AgentRole.Router && run.routing.sourceDescription !== ((await deps.tasks.getTaskCard(taskId)).description ?? '')) {
    throw new TrackerError('VALIDATION_FAILED', 'Requirements changed after routing; resume the run to refresh routing in the saved worktree.');
  }
  const mcpGraph = WorkflowEngine.resolveGraph(run.settings);
  if (run.mcpSelection && !(profile.role === run.mcpSelection.sourceRole && run.stage === run.mcpSelection.sourceStage)) {
    const currentCard = await deps.tasks.getTaskCard(taskId);
    const currentReqKey = McpSelection.requirementsKey({
      description: currentCard.description ?? '',
      type: currentCard.type,
      requiresManualTest: currentCard.requiresManualTest,
      tags: currentCard.tags,
    });
    const currentGraphVersion = WorkflowEngine.version(mcpGraph);
    if (run.mcpSelection.requirementsKey !== currentReqKey || run.mcpSelection.graphVersion !== currentGraphVersion) {
      throw new TrackerError('VALIDATION_FAILED', 'Требования или граф изменились после выбора MCP; возобновите запуск для пересчёта выбора.');
    }
  }

  let updated: AgentRun = {
    ...run, planAttempt: undefined, branch, commitSha, updatedAt: now, summary: outcome.summary,
    ...(saboteur ? { saboteur } : {}),
    budgetElapsedMs: RunBudget.elapsed(run, Date.parse(now)),
    budgetUpdatedAt: now,
  };
  updated.budgetApproval = undefined;
  let capturedCodeMap = false;
  if (node?.requireCodeMap && outcome.verdict === AgentVerdict.Pass) {
    if (run.planAttempt?.nodeId !== node.id || run.planAttempt.taskKey !== taskKey || !outcome.verifiedMap) {
      throw new TrackerError('CONFLICT', 'Нет проверенной карты кода для текущей версии задачи.');
    }
    try { validateVerifiedMap(outcome.verifiedMap, run, commitSha); }
    catch (e) { throw new TrackerError('VALIDATION_FAILED', String(e)); }
    updated.codeMap = { ...outcome.verifiedMap, nodeId: node.id, taskId, requirements: codeRequirements(cardBefore) };
    capturedCodeMap = true;
  }
  if (node?.accessMode === 'write' && run.planGate?.approvedKey && outcome.verdict === AgentVerdict.Pass) {
    const proof = outcome.verifiedPlan;
    const expected = Array.from({ length: run.planGate.steps }, (_, index) => 'S' + (index + 1));
    if (proof?.key !== run.planGate.approvedKey || !Array.isArray(proof.steps)
      || expected.some(step => !proof.steps.includes(step))) {
      throw new TrackerError('CONFLICT', 'Воркер не подтвердил выполнение всех шагов утверждённого плана.');
    }
    updated.planGate = { ...run.planGate, completedSteps: expected };
  }

  if (checkIds !== undefined) {
    if (!Array.isArray(checkIds) || !PipelinePolicy.checkAt(run.settings, run.stage, run.feature, Boolean(run.dag), node?.accessMode)
      || !verifyRefs((await deps.runs.checks(id)), checkIds, run, 'stage', commitSha, run.stage)) {
      throw new TrackerError('VALIDATION_FAILED', 'Stage check evidence does not match the verified SHA and command set.');
    }
    const prior = run.stageChecks ?? [];
    updated.stageChecks = [...prior.filter(value => value.stage !== run.stage),
      { stage: run.stage, revision: run.revision, sha: commitSha, ids: checkIds }];
  }

  if (profile.role === AgentRole.Router && outcome.verdict === AgentVerdict.Pass) {
    if (run.routingInputDescription !== undefined && run.routingInputDescription !== ((await deps.tasks.getTaskCard(taskId)).description ?? '')) {
      throw new TrackerError('VALIDATION_FAILED', 'Requirements changed after routing; resume the router with the latest task.');
    }
    let decision;
    try { decision = TaskRouting.parse(outcome.plan ?? '', run.settings, run.stage); }
    catch (error) { throw new TrackerError('VALIDATION_FAILED', String(error)); }
    const card = await deps.tasks.getTaskCard(taskId);
    if (decision.uncertainty === 'high' && !PipelinePolicy.roles(run.settings).includes(AgentRole.Analyst)) {
      throw new TrackerError('VALIDATION_FAILED', 'High uncertainty requires an analyst or user answers.');
    }
    decision.assignments = decision.assignments.filter(a => !run.profileOverrides?.includes(a.stage));
    updated.routing = { decision, sourceDescription: card.description ?? '', createdAt: now };
    updated.decompositionAllowed = PipelinePolicy.decompositionMode({
      settings: updated.settings,
      taskType: card.type,
      routing: updated.routing,
      isChildRun: Boolean(updated.dagParentRunId),
      size: TaskSize.estimate({ title: card.title, description: card.description, plan: card.plan, criteriaCount: decision.brief.criteria.length }),
    }).allowed;
    await deps.runs.event(id, 'routing', JSON.stringify({
      complexity: decision.complexity, risk: decision.risk, uncertainty: decision.uncertainty,
      ...(decision.estimatedFileCount !== undefined ? { estimatedFileCount: decision.estimatedFileCount } : {}),
      replacements: decision.assignments.length, criteria: decision.brief.criteria.length,
    }), now);
  }

  const mcpSeeds: string[] = [];
  if (run.workflowState?.activeNodeId) mcpSeeds.push(run.workflowState.activeNodeId);
  for (const fork of Object.values(run.workflowState?.parallelBranches ?? {})) {
    mcpSeeds.push(...fork.branchNodeIds);
  }
  if (!mcpSeeds.length) mcpSeeds.push(mcpGraph.entryNodeId);
  const mcpOwner = McpSelection.ownerStage(run.settings, mcpGraph, mcpSeeds);
  if (mcpOwner && mcpOwner.role === profile.role && mcpOwner.stage === run.stage && outcome.verdict === AgentVerdict.Pass) {
    const card = await deps.tasks.getTaskCard(taskId);
    const requirementsKey = McpSelection.requirementsKey({
      description: card.description ?? '',
      type: card.type,
      requiresManualTest: card.requiresManualTest,
      tags: card.tags,
    });
    const graphVersion = WorkflowEngine.version(mcpGraph);
    let selection: McpSelectionSnapshot;
    try {
      selection = McpSelection.parse(outcome.mcpSelection, {
        settings: run.settings,
        graph: mcpGraph,
        seeds: mcpSeeds,
        owner: mcpOwner,
        requirementsKey,
        graphVersion,
        now,
      });
    } catch (error) {
      throw new TrackerError('VALIDATION_FAILED', String(error));
    }
    updated.mcpSelection = selection;
    await deps.runs.event(id, 'mcp-selection', formatMcpSelectionEvent(selection), now);
  }

  let writerAcceptanceFailed = false;
  if (run.routing && WRITABLE_AGENT_ROLES.includes(profile.role)) updated.acceptance = undefined;
  if (!planner && run.routing && PipelinePolicy.reportsAcceptance(run.settings, run.stage, run.feature, Boolean(run.dag)) && outcome.verdict === AgentVerdict.Pass) {
    try {
      const brief = run.routing.decision.brief;
      const images = Array.isArray(criterionImages) && criterionImages.length ? (await deps.attachStageScreenshots(taskId, criterionImages, now)) : new Map<string, string>();
      const checks = (await deps.runs.checks(id)).filter(check => checkIds?.includes(check.id));
      const results = TaskRouting.acceptance(outcome.plan ?? '', brief).map(result => {
        const method = brief.criteria.find(item => item.id === result.id)!.method;
        if (method === 'manual' || result.status !== 'passed') return result;
        for (const check of checks) {
          const base = { checkId: check.id, eventId: check.eventId, attempt: check.attempt, sha: check.sha };
          if (method !== 'browser' && check.position === result.checkPosition) return { ...result, source: base };
          if (method === 'browser') {
            for (const scenario of check.browserResults ?? []) {
              const imageUrl = images.get(scenario.imageDigest);
              if (scenario.criterionId === result.id && imageUrl) {
                const { action, assertion, actual } = scenario;
                const source: AcceptanceResult['source'] = { ...base, browser: { action, assertion, actual, imageUrl } };
                return { ...result, source };
              }
            }
          }
        }
        if (method === 'browser' && !checks.some(c => (c.browserResults?.length ?? 0) > 0)) {
          return { ...result, status: 'manual' as const };
        }
        if (WRITABLE_AGENT_ROLES.includes(profile.role)) return { ...result, status: 'failed' as const, evidence: 'No matching worker check evidence.' };
        return result;
      });
      updated.acceptance = { sha: commitSha, results };
      const failures = results.filter(result => result.status === 'failed');
      if (failures.length) {
        writerAcceptanceFailed = WRITABLE_AGENT_ROLES.includes(profile.role);
        outcome = { ...outcome, verdict: AgentVerdict.ChangesRequested, summary: 'Acceptance criteria failed. ' + failures.map(result => result.id + ': ' + result.evidence).join('\n') };
        updated.summary = outcome.summary;
      }
      if (results.some(r => r.status === 'manual')) {
        await deps.tasks.addComment({ id: taskId, text: 'Требуется ручная проверка: ' + results.filter(r => r.status === 'manual').map(r => r.id).join(', '), kind: 'note', actor: 'agent' });
      }
      await deps.runs.event(id, 'acceptance', JSON.stringify({
        sha: commitSha, total: results.length,
        passed: results.filter(r => r.status === 'passed').length,
        failed: results.filter(r => r.status === 'failed').length,
        manual: results.filter(r => r.status === 'manual').length,
      }), now);
    } catch (error) { throw new TrackerError('VALIDATION_FAILED', String(error)); }
  }

  if (!planner && WRITABLE_AGENT_ROLES.includes(profile.role) && typeof outcome.commitMessage === 'string') {
    if (child) {
      if (outcome.verdict === AgentVerdict.Pass) {
        updated.feature = { ...run.feature!, children: run.feature!.children.map(c => c.key === child.key ? { ...c, commitMessage: outcome.commitMessage, sourceSha: commitSha, state: 'review' } : c) };
      }
    } else updated.mergeMessage = outcome.commitMessage;
  }

  const intermediateReview = reviewingPlan && (explicitGraph ? !!nextCritic : roles[run.stage + 1] === AgentRole.PlanReviewer);
  if (planner || (reviewingPlan && outcome.verdict !== AgentVerdict.Pass)) updated.planGate = undefined;
  if (reviewingPlan && run.planGate && outcome.verdict === AgentVerdict.Pass) {
    updated.planGate = { ...run.planGate, reviews: [...run.planGate.reviews, node!.id], nextReviewer: nextCritic };
  }

  if (EVIDENCE_AGENT_ROLES.includes(profile.role) || PipelinePolicy.checkAt(run.settings, run.stage, run.feature, Boolean(run.dag), node?.accessMode)) {
    await deps.tasks.addAttachment(taskId, {
      kind: 'report',
      name: `${profile.role}-${run.id}-${run.revision}.md`,
      content: `# ${profile.role}\n\nVerdict: ${outcome.verdict}\nCommit: ${commitSha}\nBranch: ${branch}\n\n${outcome.summary}\n\n## Worker evidence\n${(await deps.runs.events(id)).filter((event) => event.kind === 'progress').slice(-10).map((event) => event.text).join('\n')}`,
    });
  }

  const budgetReason = RunBudget.reason(run, Date.parse(now));
  const retryWriterCheck = (checkFailed || writerAcceptanceFailed) && WRITABLE_AGENT_ROLES.includes(profile.role) && PipelinePolicy.checkAt(run.settings, run.stage, run.feature, Boolean(run.dag), node?.accessMode);
  const doctorRepair = run.doctorRepair?.revision === run.revision ? run.doctorRepair : undefined;
  if (doctorRepair && (outcome.verdict !== AgentVerdict.Pass || run.stage >= doctorRepair.failedStage)) updated.doctorRepair = undefined;

  if (
    (budgetReason && outcome.verdict !== AgentVerdict.Questions)
    || outcome.verdict === AgentVerdict.Blocked
    || (doctorRepair && outcome.verdict === AgentVerdict.ChangesRequested)
    || (run.retryCurrentStage === run.stage && outcome.verdict === AgentVerdict.ChangesRequested)
    || (outcome.verdict === AgentVerdict.ChangesRequested && WRITABLE_AGENT_ROLES.includes(profile.role) && !retryWriterCheck)
  ) {
    updated = { ...updated, status: RunStatus.Failed, leaseToken: null, summary: budgetReason ?? `Execution blocked; no automatic retry: ${outcome.summary}` };
  } else if (outcome.verdict === AgentVerdict.Questions) {
    if (!Array.isArray(outcome.questions) || !outcome.questions.length || !outcome.questions.every((question) => typeof question === 'string' && question.trim())) {
      throw new TrackerError('VALIDATION_FAILED', 'Questions verdict requires questions.');
    }
    if (profile.role === AgentRole.Analyst && !submitsProposal && outcome.plan?.trim()) {
      await deps.tasks.attachPlan({ id: taskId, planContent: outcome.plan, summary: outcome.summary, statusMode: 'none', actor: 'agent' });
    }
    await deps.tasks.askQuestions({ id: taskId, questions: outcome.questions, actor: 'agent' });
    updated = { ...updated, status: RunStatus.Waiting, leaseToken: null };
    if (proposal) {
      // Back to the role that wrote the plan, not merely one stage back: a plan may be reviewed
      // by several critics in a row, and the revision belongs to the planner.
      updated.stage = proposal.stage ?? run.stage - 1;
      updated.planProposal = { ...proposal, feedback: outcome.summary };
    }
  } else if (outcome.verdict === AgentVerdict.ChangesRequested) {
    if (profile.role === AgentRole.Analyst) throw new TrackerError('VALIDATION_FAILED', 'Analyst must return a plan or questions.');
    const developer = PipelinePolicy.revisionStage(run.settings, run.stage, retryWriterCheck, run.feature);
    if (proposal) {
      const used = run.routeRetries?.[run.stage] ?? 0;
      // Several critics may review one plan: return to the planner that wrote it.
      updated.stage = proposal.stage ?? run.stage - 1;
      updated.routeRetries = { ...run.routeRetries, [run.stage]: used + 1 };
      updated.planProposal = { ...proposal, feedback: outcome.summary };
      if (!run.trustedExecution && used >= run.settings.maxRevisions) {
        updated.status = RunStatus.Failed;
        updated.leaseToken = null;
        updated.summary = `Лимит возвратов плана исчерпан. ${outcome.summary}`;
        updated.lastRoute = { from: run.stage, to: updated.stage, kind: 'exhausted' };
      } else {
        updated.lastRoute = { from: run.stage, to: updated.stage, kind: 'retry' };
      }
    } else {
      updated = developer < 0 ? { ...updated, status: RunStatus.Review, leaseToken: null }
        : (checkFailed || !run.trustedExecution) && run.revision >= run.settings.maxRevisions
          ? { ...updated, status: RunStatus.Failed, leaseToken: null, summary: `Revision limit reached: ${outcome.summary}` }
          : { ...updated, stage: developer, revision: run.revision + 1 };
    }
  } else {
    // The analyst splits the task when it leads the route; a developer may split it when it plans
    // itself and actually returned a decomposition.
    const developerPlans = profile.role === AgentRole.Developer
      && !PipelinePolicy.roles(run.settings).slice(0, run.stage).includes(AgentRole.Analyst)
      && Boolean(outcome.decomposition?.length);
    if (planner && node) {
      const plan = outcome.plan?.trim() ?? '';
      const steps = planSteps(plan, node.minPlanSteps ?? 2);
      const previous = run.planGate?.nodeId === node.id && run.planProposal?.taskKey === taskKey
        && !run.planGate.nextReviewer ? run.planGate.rounds : 0;
      const rounds = previous + 1;
      updated.planGate = { nodeId: node.id, rounds, steps, reviews: [] };
      if (rounds < (node.planRounds ?? 2)) {
        updated.planProposal = { plan, taskKey, stage: run.stage, decomposition: outcome.decomposition, feedback: outcome.summary };
        updated.summary = `План: проход ${rounds}/${node.planRounds ?? 2}, шагов: ${steps}. ${outcome.summary}`;
        return { updated, outcome, profile, taskId, repeatPlan: true };
      }
      updated.planGate.nextReviewer = nextCritic;
    }
    if (planner || profile.role === AgentRole.Analyst || (proposal && !intermediateReview) || developerPlans) {
      const analysis = proposal ?? outcome;
      if (!analysis.plan?.trim() && !developerPlans) throw new TrackerError('VALIDATION_FAILED', 'Analyst must return a plan.');
      // SAT-99: маршрут исследования рынка отдаёт в plan строго JSON — сначала доказательства,
      // затем предложение эксперимента. Декомпозиция здесь запрещена: нужна одна карточка.
      if (explicitGraph?.id === 'preset-market-research') {
        if (analysis.decomposition?.length) throw new TrackerError('VALIDATION_FAILED', 'Исследование предполагает одно предложение для ручного согласования.');
        const research = parseResearchPlan(analysis.plan ?? '');
        if (run.workflowState?.activeNodeId === 'market-researcher') ImprovementService.researchEvidence(research);
        else ImprovementService.reviewMarketResearch(research);
      }
      const parentCard = await deps.tasks.getTaskCard(run.taskId);
      const decompPolicy = PipelinePolicy.decompositionMode({
        settings: run.settings, taskType: parentCard.type, routing: updated.routing ?? run.routing, isChildRun: Boolean(run.dagParentRunId),
        size: TaskSize.estimate({ title: parentCard.title, description: parentCard.description, plan: parentCard.plan }),
      });
      updated.decompositionAllowed = decompPolicy.allowed;
      if (decompPolicy.allowed && decompPolicy.required && !analysis.decomposition?.length) {
        throw new TrackerError('VALIDATION_FAILED', `Задача требует декомпозиции на 2–6 подзадач с dependsOn и touchedFiles. ${decompPolicy.reason ?? ''}`.trim());
      }
      const parts = decompPolicy.allowed ? analysis.decomposition : undefined;
      if (submitsProposal) {
        let validatedParts;
        if (parts?.length) {
          try { validatedParts = Decomposition.validate(parts, { mode: 'dag' }); }
          catch (error) { throw new TrackerError('VALIDATION_FAILED', String(error)); }
        }
        updated.planProposal = { plan: (analysis.plan ?? '').trim(), decomposition: validatedParts, taskKey: planReviewKey(parentCard), stage: run.stage };
      } else {
        // A developer-planner may split the task without returning a separate requirements plan;
        // its executable plan already lives in the stage note and becomes the card plan.
        if (updated.planGate && (planner || reviewingPlan)) {
          const gate = updated.planGate;
          const source = explicitGraph?.nodes.find(n => n.id === gate.nodeId);
          const minimum = source?.kind === WorkflowNodeKind.Agent ? source.minPlanReviews ?? 0 : 0;
          if (new Set(gate.reviews).size < minimum) {
            throw new TrackerError('CONFLICT', `План не утверждён. Нужно одобрений разных узлов ревью: ${minimum}. Проверьте связи графа.`);
          }
        }
        if (analysis.plan?.trim()) {
          await deps.tasks.attachPlan({ id: run.taskId, planContent: analysis.plan, summary: outcome.summary, actor: 'agent' });
        }
        updated.planProposal = undefined;
        if (updated.planGate && (planner || reviewingPlan)) {
          updated.planGate.approvedKey = planReviewKey((await deps.tasks.getTaskCard(taskId)));
        }
      }
      if (!submitsProposal && parts?.length) {
        if (run.feature || run.dag) throw new TrackerError('CONFLICT', 'Feature or DAG was already decomposed.');
        const refreshedParent = await deps.tasks.getTaskCard(run.taskId);
        let draft;
        try {
          draft = Decomposition.buildDraft(parts, {
            requirementsKey: FeaturePlanning.requirementsKey(refreshedParent),
            planContentHash: FeaturePlanning.planHash(refreshedParent.plan?.content ?? analysis.plan ?? ''),
          });
        } catch (error) {
          throw new TrackerError('VALIDATION_FAILED', String(error));
        }
        draft.finalStage = deps.dagFinalStage(run.settings, run.stage);
        updated = {
          ...updated, dag: draft, status: RunStatus.Waiting, leaseToken: null, workerId: null, leaseUntil: null,
          summary: `Подзадачи на согласовании (${draft.nodes.length}). Проверьте порядок и подтвердите запуск на вкладке «План».`,
        };
        await deps.runs.event(id, 'dag_draft', JSON.stringify({ revision: draft.revision, nodes: draft.nodes.length, edges: draft.edges.length }), now);
      }
    }
    const dagChildDelivery = Boolean(run.dagParentRunId && run.dagNodeKey);
    if (!planner && dagChildDelivery && WRITABLE_AGENT_ROLES.includes(profile.role)) {
      deps.syncDagNodeState(run.dagParentRunId!, run.dagNodeKey!, { status: 'review', sourceSha: commitSha }, now);
    }
    if (dagChildDelivery && profile.role === AgentRole.Reviewer) {
      const delivery = outcome.delivery;
      if (!delivery || delivery.childKey !== run.dagNodeKey || delivery.sourceSha !== run.commitSha || delivery.mergedSha !== commitSha) {
        throw new TrackerError('VALIDATION_FAILED', 'Reviewed DAG child requires a durable squash delivery.');
      }
      updated = { ...updated, status: RunStatus.Merged, leaseToken: null, finishedAt: now };
      const childCard = await deps.tasks.getTaskCard(taskId);
      if (childCard.status !== TaskStatus.InProgress && childCard.status !== TaskStatus.Testing && childCard.status !== TaskStatus.Review) {
        await deps.tasks.setStatus({ id: taskId, status: TaskStatus.InProgress, actor: 'agent' });
      }
      if ((await deps.tasks.getTaskCard(taskId)).status === TaskStatus.InProgress) {
        await deps.tasks.setStatus({ id: taskId, status: TaskStatus.Testing, actor: 'agent' });
      }
      if ((await deps.tasks.getTaskCard(taskId)).status !== TaskStatus.Review) {
        await deps.tasks.setStatus({ id: taskId, status: TaskStatus.Review, actor: 'agent' });
      }
      deps.completeDagNodeDelivery(run.dagParentRunId!, run.dagNodeKey!, delivery.sourceSha, commitSha, now);
    }
    if (child && profile.role === AgentRole.Reviewer) {
      const delivery = outcome.delivery;
      if (!delivery || delivery.childKey !== child.key || delivery.sourceSha !== run.commitSha || delivery.mergedSha !== commitSha) {
        throw new TrackerError('VALIDATION_FAILED', 'Reviewed child requires a durable squash delivery.');
      }
      updated.feature = { ...run.feature!, children: run.feature!.children.map(c => c.key === child.key ? { ...c, state: 'merged', sourceSha: delivery.sourceSha, mergedSha: commitSha } : c) };
      await deps.tasks.setStatus({ id: taskId, status: TaskStatus.Testing, actor: 'agent' });
      await deps.tasks.setStatus({ id: taskId, status: TaskStatus.Review, actor: 'agent' });
    }
    if (!run.settings.workflowGraph && updated.dag?.phase !== 'draft' && !(dagChildDelivery && profile.role === AgentRole.Reviewer)) {
      const next = run.stage + 1;
      if (run.routing && PipelinePolicy.writes(run.settings) && next >= run.settings.pipeline.length
        && (!updated.acceptance || updated.acceptance.sha !== commitSha || updated.acceptance.results.some(r => r.status === 'failed'))) {
        throw new TrackerError('VALIDATION_FAILED', 'Current commit has no passing acceptance report.');
      }
      updated = { ...updated, stage: next };
      if (proposal) updated.lastRoute = { from: run.stage, to: next, kind: 'pass' };
      if (child && updated.stage === updated.feature?.finalDeveloperStage) updated.stage++;
      if (updated.stage >= updated.settings.pipeline.length) {
        const writes = PipelinePolicy.writes(run.settings);
        if (writes) {
          const status = (await deps.tasks.getTaskCard(run.taskId)).status;
          if (status !== TaskStatus.InProgress && status !== TaskStatus.Testing) await deps.tasks.setStatus({ id: run.taskId, status: TaskStatus.InProgress, actor: 'agent' });
          if ((await deps.tasks.getTaskCard(run.taskId)).status === TaskStatus.InProgress) await deps.tasks.setStatus({ id: run.taskId, status: TaskStatus.Testing, actor: 'agent' });
          await deps.tasks.setStatus({ id: run.taskId, status: TaskStatus.Review, actor: 'agent' });
        }
        const finalTask = await deps.tasks.getTaskCard(run.taskId);
        const hasManualCriterion = updated.acceptance?.results.some(r => r.status === 'manual') ?? false;
        const canAutoMerge = writes && run.settings.autoMergeTrusted === true && run.settings.mergePolicy === MergePolicy.Local
          && run.trustedExecution === true && !finalTask.requiresManualTest && !hasManualCriterion && !checkFailed
          && PipelinePolicy.roles(run.settings).includes(AgentRole.Reviewer);
        if (canAutoMerge) {
          updated = { ...updated, status: RunStatus.Integrating, acceptedSha: commitSha };
          await deps.runs.event(id, 'auto_merge', 'Доверенный запуск без ручных критериев: автоматическая передача на локальное squash-слияние.', now);
        } else {
          updated = { ...updated, status: RunStatus.Review, leaseToken: null };
        }
      }
    }
    if (profile.role === AgentRole.Designer && outcome.plan?.trim()) {
      await deps.tasks.addAttachment(taskId, { name: `design-spec-${taskId}.md`, content: outcome.plan.trim(), kind: 'report' }, 'agent');
    }
  }

  if (capturedCodeMap && updated.codeMap) {
    updated.codeMap = { ...updated.codeMap, requirements: codeRequirements(await deps.tasks.getTaskCard(taskId)) };
  }
  if (run.retryCurrentStage === run.stage) updated.retryCurrentStage = undefined;
  if (updated.status === RunStatus.Failed || updated.status === RunStatus.Review) updated = { ...updated, finishedAt: now };

  return { updated, outcome, profile, taskId, planContext: outcome.verdict === AgentVerdict.Pass ? planContext : undefined };
}
