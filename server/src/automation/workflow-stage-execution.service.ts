import { McpUsageTracker } from './mcp-usage.js';
import { SkillUsageTracker } from './skill-usage.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  AgentRole,
  AgentVerdict,
  OWNED_RUN_STATUSES,
  RunStatus,
  WRITABLE_AGENT_ROLES,
  type AgentOutcome,
  type AgentRun,
  type AutomationSettings,
  type SaboteurRunState,
} from '../../../shared/automation/contracts.js';
import { AgentPlaybooks } from '../../../shared/automation/agent-playbooks.js';
import { OBSERVER_VERDICTS, OBSERVER_SIGNALS, ObserverProtocol, ObserverVerdict, type ObserverCheckRecord, type ObserverRunState, type ObserverSignal } from '../../../shared/automation/observer.js';
import { Milestones } from '../../../shared/automation/milestones.js';
import { RunBudget } from '../../../shared/automation/budget.js';
import { Decomposition, type TaskDagNode } from '../../../shared/automation/decomposition.js';
import { PipelinePolicy } from '../../../shared/automation/pipeline-policy.js';
import { RunPhase } from '../../../shared/automation/queue.js';
import { StageNotes, type StageMemory } from '../../../shared/automation/stage-note.js';
import { TaskRouting } from '../../../shared/automation/task-routing.js';
import { TokenMeter, type TokenUsage, type UsageAttempt } from '../../../shared/automation/token-usage.js';
import { WorkflowEngine } from '../../../shared/automation/workflow-engine.js';
import type { WorkflowNodeReceipt, WorkflowNodeRequest } from '../../../shared/automation/workflow-execution.js';
import { WorkflowNodeKind, WorkflowNodeStatus } from '../../../shared/automation/workflow-graph.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import { PYRAMID_GENERATION_TAG, parsePyramidSpec } from '../../../shared/roadmap-pyramid.js';
import { PyramidService } from '../services/pyramid-service.js';
import { TrackerError } from '../core/errors.js';
import type { Clock, TaskService } from '../services/task-service.js';
import { hasActiveWorkflowGate, ownedRun, requireRun, WorkflowNodePending } from './automation-shared.js';
import { configuredCheckScripts } from './package-manager.js';
import type { ProjectRequests } from './project-requests.js';
import type { AgentRunRepository } from './run-repository.js';
import { AgentContexts } from './agent-context.js';
import type { AgentContextInput } from '../../../shared/automation/agent-context.js';
import { saveThread } from './agent-thread.js';
import { activeAgent, guardMap, guardPlan, isPlanner } from './plan-gate.js';
import { codeRequirements, planReviewKey } from './automation-shared.js';
import { processStageOutcome } from './stage-result.js';
import { applyStageWorkflowTransition } from './stage-workflow-transition.js';
import type { WorkflowReceiptHandler } from './workflow-receipt.js';

export interface WorkflowStageExecutionDeps {
  readonly runs: AgentRunRepository;
  readonly tasks: TaskService;
  readonly clock: Clock;
  readonly workspace?: string;
  readonly projects: () => ProjectRequests;
  readonly receipts: WorkflowReceiptHandler;
  readonly dagFinalStage: (settings: AutomationSettings, analystStage: number) => number;
  readonly syncDagNodeState: (parentRunId: string, nodeKey: string, patch: Partial<TaskDagNode>, now: string) => Promise<void>;
  readonly completeDagNodeDelivery: (parentRunId: string, nodeKey: string, sourceSha: string, mergedSha: string, now: string) => Promise<void>;
}

export class WorkflowStageExecutionService {
  public constructor(private readonly deps: WorkflowStageExecutionDeps) {}

  public async beginWorkerStage(id: string, token: string, resolver: boolean, input?: AgentContextInput) {
    return await this.deps.runs.db.transaction(async () => {
      const attemptId = await this.beginStage(id, token, resolver, !!input && !resolver);
      if (!input || resolver) return { ok: true, attemptId };
      const run = (await this.deps.runs.get(id))!;
      const taskId = Decomposition.child(run)?.taskId ?? run.taskId;
      return { ok: true, attemptId, ...(await new AgentContexts(this.deps.runs).start(run, taskId, attemptId, input)) };
    });
  }

  public async beginStage(id: string, token: string, resolver = false, capture = false): Promise<string> {
    return await this.deps.runs.db.transaction(async () => {
      const now = this.deps.clock.now();
      const run = await ownedRun(this.deps.runs, this.deps.projects(), this.deps.tasks, now, id, token);
      const reason = RunBudget.reason(run, Date.parse(now), true);
      if (reason) throw new TrackerError('CONFLICT', reason);
      if (resolver !== (run.status === RunStatus.Integrating)) {
        throw new TrackerError('CONFLICT', 'Execution phase does not match the requested agent.');
      }
      if (!resolver && hasActiveWorkflowGate(run)) {
        throw new TrackerError('CONFLICT', 'The active workflow node must complete before starting an agent.');
      }
      if (!run.trustedExecution && resolver && (run.usageAttempts ?? []).filter(a => a.kind === 'resolver').length >= (run.settings.maxResolverCalls ?? 1)) {
        throw new TrackerError('CONFLICT', 'Conflict resolver call budget exhausted.');
      }
      const agent = resolver ? run.settings.agents.find(entry => entry.role === AgentRole.Developer) : TaskRouting.profile(run.settings, run.stage, run.routing);
      if (!agent) throw new TrackerError('CONFLICT', 'Pipeline has no current stage.');
      if (run.feature) {
        const parent = await this.deps.tasks.getTaskCard(run.taskId);
        if (parent.openQuestionsCount || parent.status === TaskStatus.Done) {
          throw new TrackerError('CONFLICT', 'Resolve the parent feature state/questions before dispatching children.');
        }
      }
      const task = await this.deps.tasks.getTaskCard(Decomposition.child(run)?.taskId ?? run.taskId);
      const node = activeAgent(run);
      if (!resolver) {
        guardPlan(run, planReviewKey(task));
        guardMap(run, codeRequirements(task));
      }
      if (task.openQuestionsCount) throw new TrackerError('CONFLICT', 'Task has unanswered questions.');
      if (agent.role === AgentRole.Analyst) await this.deps.tasks.setStatus({ id: task.id, status: TaskStatus.Planning, actor: 'agent' });
      if (WRITABLE_AGENT_ROLES.includes(agent.role) && !resolver) {
        await this.deps.tasks.setStatus({ id: task.id, status: agent.role === AgentRole.Developer && (!task.plan || isPlanner(node)) ? TaskStatus.Planning : TaskStatus.InProgress, actor: 'agent' });
      }
      if (agent.role === AgentRole.Tester && task.status === TaskStatus.InProgress) {
        await this.deps.tasks.setStatus({ id: task.id, status: TaskStatus.Testing, actor: 'agent' });
      }
      const attempt: UsageAttempt = {
        id: randomUUID(), kind: resolver ? 'resolver' : 'pipeline', stage: run.stage, revision: run.revision,
        role: agent.role, runner: agent.runner, model: agent.model, startedAt: now, updatedAt: now, finished: false,
      };
      const legacyUsageMissing = run.usageAttempts === undefined && (run.stage > 0 || run.revision > 0 || (await this.deps.runs.events(id)).some((event) => event.kind === 'stage'));
      const graph = WorkflowEngine.resolveGraph(run.settings);
      const prevWf = run.workflowState ?? WorkflowEngine.initialState(graph, now);
      const activeNodeId = run.settings.workflowGraph ? prevWf.activeNodeId : WorkflowEngine.resolveStageNodeId(graph, run.stage, RunPhase.Agent);
      if (capture && activeNodeId) attempt.contextNodeId = activeNodeId;
      const activeNodeObj = activeNodeId ? graph.nodes.find(n => n.id === activeNodeId) : undefined;
      const baseSubGraph = activeNodeObj?.kind === WorkflowNodeKind.Agent && activeNodeObj.subGraph
        ? activeNodeObj.subGraph : AgentPlaybooks.defaultForRole(agent.role, agent.id);
      const planMilestones = Milestones.fromPlan(task.plan?.content);
      const reportedSteps = run.stageMemory?.note?.completedSteps ?? [];
      // Only step ids that exist in the approved plan are painted: the checklist shows the work order,
      // not whatever ids the agent decided to report.
      const completedSteps = planMilestones.length
        ? reportedSteps.filter(id => planMilestones.some(milestone => milestone.id === id))
        : reportedSteps;
      const initialSubExpanded = AgentPlaybooks.expandPlanSteps(baseSubGraph, task.plan?.content, completedSteps, true);
      const workflowState = {
        ...prevWf, activeNodeId, nodeStatus: WorkflowNodeStatus.Pulsing, nodeProgressPercent: 45,
        activeSubNodeId: initialSubExpanded.state?.activeNodeId ?? baseSubGraph.entryNodeId,
        subNodeStatus: initialSubExpanded.state?.nodeStatus ?? WorkflowNodeStatus.Pulsing,
        subNodeProgressPercent: initialSubExpanded.state?.nodeProgressPercent ?? 15,
        subTrace: initialSubExpanded.state?.trace ?? [],
      };
      await this.deps.runs.save({
        ...run, planAttempt: node && (node.requireCodeMap || isPlanner(node) || run.planGate?.nextReviewer === node.id)
          ? { nodeId: node.id, taskKey: planReviewKey(task) } : undefined,
        ...(agent.role === AgentRole.Router ? { routingInputDescription: task.description ?? '' } : {}),
        phase: RunPhase.Agent, phaseStartedAt: now, updatedAt: now, lastMessage: '',
        workflowVersion: run.workflowVersion ?? WorkflowEngine.version(graph), workflowState,
        budgetElapsedMs: RunBudget.elapsed(run, Date.parse(now)), budgetUpdatedAt: now,
        usageIncomplete: run.usageIncomplete || legacyUsageMissing, usageAttempts: [...(run.usageAttempts ?? []), attempt],
      });
      await this.deps.runs.event(id, 'stage', `${agent.role}: ${agent.runner} / ${agent.model}`, this.deps.clock.now());
      return attempt.id;
    });
  }

  public async checkpoint(id: string, token: string, attemptId: string, value: unknown): Promise<StageMemory> {
    return await this.deps.runs.db.transaction(async () => {
      const now = this.deps.clock.now();
      const run = await ownedRun(this.deps.runs, this.deps.projects(), this.deps.tasks, now, id, token);
      const attempt = run.usageAttempts?.at(-1);
      if (!attempt || attempt.id !== attemptId || attempt.finished || attempt.kind !== 'pipeline' || attempt.stage !== run.stage || attempt.revision !== run.revision) {
        throw new TrackerError('CONFLICT', 'Checkpoint belongs to an inactive agent attempt.');
      }
      const input = value as { key?: unknown; note?: unknown; conversationId?: unknown };
      if (!input || typeof input.key !== 'string' || !/^[a-f0-9]{64}$/.test(input.key) || Object.keys(input).some(key => !['key', 'note', 'conversationId'].includes(key))) {
        throw new TrackerError('VALIDATION_FAILED', 'Invalid checkpoint envelope.');
      }
      const taskId = Decomposition.child(run)?.taskId ?? run.taskId;
      const previous = run.stageMemory?.key === input.key && run.stageMemory.stage === run.stage && run.stageMemory.revision === run.revision && run.stageMemory.taskId === taskId
        ? run.stageMemory : undefined;
      let note; let conversationId;
      try {
        note = input.note === undefined ? previous?.note : StageNotes.parse(input.note);
        conversationId = input.conversationId === undefined ? previous?.conversationId : StageNotes.session(input.conversationId);
      } catch (error) {
        throw new TrackerError('VALIDATION_FAILED', error instanceof Error ? error.message : 'Invalid checkpoint.');
      }
      if (previous?.conversationId && conversationId !== previous.conversationId) {
        throw new TrackerError('CONFLICT', 'Native conversation changed within the same stage context.');
      }
      const changed = note && JSON.stringify(note) !== JSON.stringify(previous?.note);
      const memory: StageMemory = { key: input.key, taskId, stage: run.stage, revision: run.revision, updatedAt: now, note, conversationId };
      let workPlan = run.workPlan;
      const plan = note ? StageNotes.plan(note) : undefined;
      if (!isPlanner(activeAgent(run)) && attempt.role === AgentRole.Developer && plan && !(await this.deps.tasks.getTaskCard(taskId)).plan) {
        await this.deps.tasks.attachPlan({ id: taskId, planContent: plan, summary: note!.summary, statusMode: 'none', actor: 'agent' });
        const saved = (await this.deps.tasks.getTaskCard(taskId)).plan!;
        workPlan = { taskId, version: saved.version, contentHash: createHash('sha256').update(JSON.stringify(saved.content)).digest('hex'), stage: run.stage, revision: run.revision };
        await this.deps.tasks.setStatus({ id: taskId, status: TaskStatus.InProgress, actor: 'agent' });
      }
      const wfGraphForSub = run.workflowState ? WorkflowEngine.resolveGraph(run.settings) : undefined;
      const activeAgentNode = wfGraphForSub && run.workflowState?.activeNodeId ? wfGraphForSub.nodes.find(n => n.id === run.workflowState!.activeNodeId) : undefined;
      const subGraphBase = activeAgentNode?.kind === WorkflowNodeKind.Agent && activeAgentNode.subGraph
        ? activeAgentNode.subGraph : AgentPlaybooks.defaultForRole(attempt.role, run.settings.pipeline[run.stage] ?? attempt.role);
      const currentTaskPlan = (await this.deps.tasks.getTaskCard(taskId)).plan?.content;
      const expandedSub = run.workflowState ? AgentPlaybooks.expandPlanSteps(subGraphBase, currentTaskPlan, note?.completedSteps ?? [], true) : undefined;
      const wfCheckpoint = run.workflowState ? {
        ...run.workflowState,
        nodeStatus: WorkflowNodeStatus.Pulsing,
        nodeProgressPercent: WorkflowEngine.estimateProgress(
          run.phase, run.status, note?.completedSteps?.length,
          expandedSub?.planStepCount ? expandedSub.planStepCount : (note?.completedSteps?.length ? Math.max(note.completedSteps.length + 1, 4) : undefined),
          run.workflowState.nodeProgressPercent,
        ),
        activeSubNodeId: expandedSub?.state?.activeNodeId ?? run.workflowState.activeSubNodeId ?? subGraphBase.entryNodeId,
        subNodeStatus: expandedSub?.state?.nodeStatus ?? WorkflowNodeStatus.Pulsing,
        subNodeProgressPercent: expandedSub?.state?.nodeProgressPercent ?? run.workflowState.subNodeProgressPercent ?? 25,
        subTrace: expandedSub?.state?.trace ?? run.workflowState.subTrace ?? [],
      } : undefined;
      await this.deps.runs.save({
        ...run, stageMemory: memory, workPlan, updatedAt: now,
        ...(wfCheckpoint ? { workflowState: wfCheckpoint } : {}),
        usageAttempts: run.usageAttempts?.map(item => item.id === attemptId ? { ...item, nativeSessionId: conversationId } : item),
      });
      if (changed && note) {
        if (attempt.contextNodeId) await new AgentContexts(this.deps.runs).checkpoint(attempt.id, note);
        await this.deps.tasks.addComment({ id: taskId, text: `[CHECKPOINT ${attempt.role} · ${id.slice(0, 8)} · этап ${run.stage + 1}]\n${StageNotes.format(note)}`, kind: 'note', actor: 'agent' });
        await this.deps.runs.event(id, 'checkpoint', `Промежуточный результат ${attempt.role} сохранён в карточке ${taskId}.`, now);
      }
      return memory;
    });
  }

  public async recordStageObserver(id: string, token: string, value: unknown): Promise<ObserverRunState> {
    return await this.deps.runs.db.transaction(async () => {
      const now = this.deps.clock.now();
      const run = await ownedRun(this.deps.runs, this.deps.projects(), this.deps.tasks, now, id, token);
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TrackerError('VALIDATION_FAILED', 'Invalid observer record.');
      }
      const raw = value as Record<string, unknown>;
      const status = typeof raw.status === 'string' ? raw.status : '';
      if (!OBSERVER_VERDICTS.includes(status as ObserverVerdict)) {
        throw new TrackerError('VALIDATION_FAILED', 'Invalid observer status.');
      }
      const reason = typeof raw.reason === 'string' ? raw.reason.trim().slice(0, 400) : '';
      const signal = typeof raw.signal === 'string' && OBSERVER_SIGNALS.includes(raw.signal as ObserverSignal)
        ? raw.signal as ObserverSignal : undefined;
      const stepId = typeof raw.stepId === 'string' && /^S\d{1,2}$/.test(raw.stepId) ? raw.stepId : undefined;
      const correction = typeof raw.correction === 'string' ? raw.correction.trim().slice(0, 400) : undefined;
      const trigger = raw.trigger === 'milestone' || raw.trigger === 'checkpoint' || raw.trigger === 'interval'
        ? raw.trigger : 'interval';
      const record: ObserverCheckRecord = {
        status: status as ObserverVerdict,
        ...(signal ? { signal } : {}),
        ...(stepId ? { stepId } : {}),
        reason: reason || (status === ObserverVerdict.Green ? 'Разработка идёт по плану.' : 'Обнаружено отклонение.'),
        ...(correction ? { correction } : {}),
        at: typeof raw.at === 'string' ? raw.at : now,
        trigger,
        snapshotHash: typeof raw.snapshotHash === 'string' ? raw.snapshotHash.slice(0, 64) : '',
        elapsedMs: typeof raw.elapsedMs === 'number' && Number.isFinite(raw.elapsedMs) ? Math.max(0, Math.round(raw.elapsedMs)) : 0,
        ...(raw.escalated === true ? { escalated: true } : {}),
      };
      const prev = run.observerState;
      const nextState: ObserverRunState = {
        status: record.status,
        updatedAt: now,
        reason: record.reason,
        ...(record.signal ? { signal: record.signal } : {}),
        ...(record.stepId ? { stepId: record.stepId } : {}),
        ...(record.correction ? { correction: record.correction } : {}),
        checks: (prev?.checks ?? 0) + 1,
        redInterrupts: (prev?.redInterrupts ?? 0) + (record.status === ObserverVerdict.Red ? 1 : 0),
      };
      await this.deps.runs.save({ ...run, observerState: nextState, updatedAt: now });
      const eventText = ObserverProtocol.formatEventText(record);
      await this.deps.runs.event(id, 'observer', eventText, now);
      if (record.status === ObserverVerdict.Red) {
        const taskId = Decomposition.child(run)?.taskId ?? run.taskId;
        await this.deps.tasks.addComment({
          id: taskId,
          text: `[OBSERVER RED · ${id.slice(0, 8)} · этап ${run.stage + 1}]\n${eventText}`,
          kind: 'note',
          actor: 'agent',
        });
      }
      return nextState;
    });
  }

  public async usage(id: string, token: string, attemptId: string, usage: unknown, finished: boolean): Promise<void> {
    await this.deps.runs.db.transaction(async () => {
      const now = this.deps.clock.now();
      const run = await ownedRun(this.deps.runs, this.deps.projects(), this.deps.tasks, now, id, token);
      const attempts = run.usageAttempts ?? [];
      const attempt = attempts.find((a) => a.id === attemptId);
      if (!attempt) throw new TrackerError('CONFLICT', 'Unknown usage attempt.');
      if (usage !== undefined && !TokenMeter.valid(usage)) throw new TrackerError('VALIDATION_FAILED', 'Invalid token usage.');
      if (attempt.finished) return;
      if (attempt.stage !== run.stage || attempt.revision !== run.revision) throw new TrackerError('CONFLICT', 'Usage attempt is not the current stage.');
      const sample = usage as TokenUsage | undefined;
      if (attempt.usage && sample) {
        if (sample.source !== attempt.usage.source) throw new TrackerError('VALIDATION_FAILED', 'Usage source changed.');
        const terminalAggregate = finished && sample.source === 'antigravity-json';
        if (!terminalAggregate && (sample.inputTokens < attempt.usage.inputTokens || sample.outputTokens < attempt.usage.outputTokens
          || sample.reportedRequests < attempt.usage.reportedRequests || sample.missingRequests < attempt.usage.missingRequests)) return;
      }
      await this.deps.runs.save({
        ...run,
        usageAttempts: attempts.map((a) => a.id !== attemptId ? a : { ...a, updatedAt: now, finished: a.finished || finished, usage: sample ?? a.usage }),
      });
    });
  }

  public async completeWorkflowNode(id: string, token: string, branch: string, sha: string, value: unknown): Promise<AgentRun> {
    return await this.deps.receipts.completeWorkflowNode(id, token, branch, sha, value);
  }

  public async completeWorkerStage(
    args: [id: string, token: string, outcome: AgentOutcome, branch: string, sha: string,
      screenshots?: unknown, checkFailed?: boolean, checkIds?: string[], criterionImages?: unknown],
    receipts: WorkflowNodeReceipt[],
    saboteur?: SaboteurRunState,
  ): Promise<AgentRun | { workflowNode: WorkflowNodeRequest }> {
    try {
      const [id, token, outcome, branch, sha, screenshots, checkFailed, checkIds, criterionImages] = args;
      return await this.completeStage(id, token, outcome, branch, sha, screenshots, checkFailed, checkIds, criterionImages, receipts, saboteur);
    } catch (error) {
      if (error instanceof WorkflowNodePending) return { workflowNode: error.request };
      throw error;
    }
  }

  public async completeStage(
    id: string, token: string, outcome: AgentOutcome, branch: string, commitSha: string,
    screenshots?: unknown, checkFailed = false, checkIds?: string[], criterionImages?: unknown,
    receipts?: WorkflowNodeReceipt[], saboteur?: SaboteurRunState,
  ): Promise<AgentRun> {
    return await this.deps.runs.db.transaction(async () => {
      const now = this.deps.clock.now();
      const run = await ownedRun(this.deps.runs, this.deps.projects(), this.deps.tasks, now, id, token);
      const processed = await processStageOutcome(
        {
          runs: this.deps.runs,
          tasks: this.deps.tasks,
          attachStageScreenshots: async (taskId, imgs, ts) => await this.deps.receipts.attachStageScreenshots(taskId, imgs, ts),
          dagFinalStage: this.deps.dagFinalStage,
          syncDagNodeState: this.deps.syncDagNodeState,
          completeDagNodeDelivery: this.deps.completeDagNodeDelivery,
        },
        { run, outcome, branch, commitSha, now, checkFailed, checkIds, criterionImages, saboteur },
      );
      await new AgentContexts(this.deps.runs).finish(run, processed.outcome, commitSha, now);
      // Both DAG and workflow stages commit here. Pending workflow gates roll back this transaction.
      const usage = { runId: id, taskId: processed.taskId, role: processed.profile.role };
      if (Array.isArray(outcome.usedSkills) && outcome.usedSkills.length) {
        const skillIds = (run.skillVersions ?? []).map(s => s.id).filter(skill => outcome.usedSkills!.includes(skill));
        await new SkillUsageTracker(this.deps.runs.db).record({ ...usage, skillIds, usedAt: now });
      }
      if (Array.isArray(outcome.mcpCalls) && outcome.mcpCalls.length) {
        const tracker = new McpUsageTracker(this.deps.runs.db);
        for (const call of outcome.mcpCalls.slice(0, 500)) {
          if (typeof call?.serverName !== 'string' || typeof call.toolName !== 'string' || typeof call.ok !== 'boolean') continue;
          await tracker.record({ ...usage, serverName: call.serverName, toolName: call.toolName, ok: call.ok,
            durationMs: Number.isFinite(call.durationMs) ? call.durationMs : undefined, calledAt: now });
        }
      }
      processed.updated.agentThreads = saveThread(run, processed.taskId, processed.outcome);
      const updated = processed.repeatPlan ? processed.updated : (await applyStageWorkflowTransition({
        runs: this.deps.runs,
        tasks: this.deps.tasks,
        run,
        updated: processed.updated,
        planContext: processed.planContext,
        outcome: processed.outcome,
        profile: processed.profile,
        taskId: processed.taskId,
        commitSha,
        now,
        checkFailed,
        receipts,
      }));
      await this.deps.runs.save(updated);
      if (updated.lastRoute && updated.lastRoute !== run.lastRoute) {
        const { from, to, kind } = updated.lastRoute;
        const destination = to >= run.settings.pipeline.length ? 'ручная приёмка' : `этап ${to + 1}`;
        await this.deps.runs.event(
          id, 'route',
          kind === 'exhausted' ? updated.summary
            : `Этап ${from + 1} → ${destination}. ${kind === 'retry' ? `Возврат ${updated.routeRetries?.[from]}/${run.settings.maxRevisions}. ${processed.outcome.summary}` : 'Проверка пройдена.'}`,
          now,
        );
      }
      if (run.dagParentRunId && run.dagNodeKey) {
        if (updated.status === RunStatus.Failed || updated.status === RunStatus.Waiting) {
          await this.deps.syncDagNodeState(run.dagParentRunId, run.dagNodeKey, { status: 'failed', error: updated.summary }, now);
        } else if (processed.outcome.verdict === AgentVerdict.ChangesRequested && updated.status === RunStatus.Running) {
          await this.deps.syncDagNodeState(run.dagParentRunId, run.dagNodeKey, { status: 'running', error: undefined }, now);
        }
      }
      const eventId = await this.deps.runs.event(id, updated.status === RunStatus.Failed ? 'failed' : processed.outcome.verdict, updated.summary, now);
      if (processed.outcome.verdict === AgentVerdict.ChangesRequested || updated.status === RunStatus.Failed) {
        const failedCheck = await this.deps.receipts.failedCheck(run, 'stage', commitSha);
        await this.deps.receipts.recordFailure(
          run, failedCheck?.eventId ?? eventId, now,
          failedCheck ? 'Обязательная проверка завершилась отказом.' : 'Этап потребовал исправления по итогам проверки.',
          processed.outcome.verdict === AgentVerdict.ChangesRequested, commitSha, failedCheck?.attempt, undefined,
          {
            diagnostic: updated.summary,
            routine: processed.outcome.verdict === AgentVerdict.ChangesRequested && !failedCheck,
          },
        );
      }
      await this.deps.tasks.addComment({ id: processed.taskId, text: `[AGENT ${processed.profile.role}] ${processed.outcome.summary}\nBranch: ${branch}\nCommit: ${commitSha}`, kind: 'note', actor: 'agent' });
      if (screenshots !== undefined) await this.deps.receipts.attachStageScreenshots(processed.taskId, screenshots, now);
      if (
        processed.outcome.verdict === AgentVerdict.Pass
        && processed.outcome.plan?.trim()
        && updated.stage >= updated.settings.pipeline.length
      ) {
        const card = await this.deps.tasks.getTaskCard(processed.taskId);
        if (card.tags.some((tag) => tag.name === PYRAMID_GENERATION_TAG)) {
          const spec = parsePyramidSpec(processed.outcome.plan);
          if (spec) {
            const pyramid = await new PyramidService(this.deps.runs.db).replacePyramid(this.deps.workspace ?? 'default', spec);
            await this.deps.tasks.addComment({
              id: processed.taskId,
              text: `Архитектурная пирамида автоматически построена и применена: слоёв — ${pyramid.layers.length}, блоков — ${pyramid.stats.totalBlocks}.`,
              kind: 'note',
              actor: 'agent',
            });
            try {
              await this.deps.tasks.setStatus({ id: processed.taskId, status: TaskStatus.Done, actor: 'user' });
            } catch {
              // Игнорируем, если прямой переход в done недоступен.
            }
          }
        }
      }
      return updated;
    });
  }

  public async fail(id: string, token: string, message: string, recoveryError?: string, evidence?: unknown): Promise<void> {
    await this.deps.runs.db.transaction(async () => {
      const run = await requireRun(this.deps.runs, this.deps.projects(), id);
      if (!token || run.leaseToken !== token || !OWNED_RUN_STATUSES.includes(run.status)) {
        throw new TrackerError('CONFLICT', 'Run is no longer owned by this worker.');
      }
      const now = this.deps.clock.now();
      await this.deps.runs.save({
        ...run,
        budgetElapsedMs: RunBudget.elapsed(run, Date.parse(now)),
        budgetUpdatedAt: now,
        ...(run.workflowState ? { workflowState: { ...run.workflowState, nodeStatus: WorkflowNodeStatus.Failed } } : {}),
        proposedFix: recoveryError ? {
          id: randomUUID(), title: 'Автоматическое восстановление этапа остановилось',
          explanation: 'Первый сбой: ' + recoveryError.slice(0, 2000) + '\n\nПричина остановки: ' + message.slice(0, 4000),
          diff: '', files: [], createdAt: now, action: 'retry_stage',
        } : run.proposedFix,
        status: run.status === RunStatus.Integrating ? RunStatus.MergeBlocked : RunStatus.Failed,
        integration: run.integration ? { ...run.integration, state: 'blocked', error: message } : undefined,
        finishedAt: now, leaseToken: null, updatedAt: now, summary: message,
      });
      const eventId = await this.deps.runs.event(id, RunStatus.Failed, message, now);
      const phase = run.status === RunStatus.Integrating ? 'candidate' : 'stage';
      const sha = (phase === 'candidate' ? run.integration?.candidateSha : run.commitSha) ?? undefined;
      const check = await this.deps.receipts.failedCheck(run, phase, sha);
      const suppliedScripts = (evidence as { missingCheckScripts?: unknown } | undefined)?.missingCheckScripts;
      const configured = configuredCheckScripts(run.settings.checks);
      const missing = Array.isArray(suppliedScripts) && suppliedScripts.length && suppliedScripts.every(name =>
        typeof name === 'string' && /^[\w:.-]{1,128}$/.test(name) && configured.includes(name))
        ? [...new Set<string>(suppliedScripts)].sort() : undefined;
      const cause = missing && {
        key: createHash('sha256').update(JSON.stringify(['missing_check_scripts', run.settings.repositoryPath, run.settings.baseBranch, missing])).digest('hex'),
        description: `В package.json отсутствуют скрипты ${missing.join(', ')}.`,
      };
      await this.deps.receipts.recordFailure(
        run, cause ? eventId : check?.eventId ?? eventId, now,
        cause ? 'Проверка наличия обязательных скриптов остановила запуск.' : check ? 'Обязательная проверка завершилась отказом.' : 'Выполнение остановлено с ошибкой.',
        !!check || !!cause, check?.sha ?? sha, check?.attempt ?? run.integration?.attempt, cause || undefined, { diagnostic: message },
      );
      await this.deps.tasks.addComment({ id: run.taskId, text: `[AUTOMATION FAILED] ${message}`, actor: 'agent' });
      if (run.dagParentRunId && run.dagNodeKey) {
        await this.deps.syncDagNodeState(run.dagParentRunId, run.dagNodeKey, { status: 'failed', error: message }, now);
      }
      const failScreenshots = (evidence as { screenshots?: unknown } | undefined)?.screenshots;
      if (Array.isArray(failScreenshots) && failScreenshots.length) {
        const failTaskId = Decomposition.child(run)?.taskId ?? run.taskId;
        try { await this.deps.receipts.attachStageScreenshots(failTaskId, failScreenshots, now); } catch { /* Best-effort screenshot preservation on failure. */ }
      }
    });
  }
}
