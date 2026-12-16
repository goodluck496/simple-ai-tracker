import {
  AgentVerdict,
  MergePolicy,
  RunStatus,
  WRITABLE_AGENT_ROLES,
  type AgentOutcome,
  type AgentRun,
} from '../../../shared/automation/contracts.js';
import { PipelinePolicy } from '../../../shared/automation/pipeline-policy.js';
import { WorkflowEngine } from '../../../shared/automation/workflow-engine.js';
import { isWorkerAction, type ExecutableWorkflowNode, type WorkflowNodeReceipt } from '../../../shared/automation/workflow-execution.js';
import { WorkflowActionKind, WorkflowEdgeTrigger, WorkflowNodeKind, WorkflowNodeStatus } from '../../../shared/automation/workflow-graph.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import { TrackerError } from '../core/errors.js';
import type { TaskService } from '../services/task-service.js';
import { WorkflowNodePending } from './automation-shared.js';
import type { AgentRunRepository } from './run-repository.js';
import { validateWorkflowReceipt } from './workflow-receipt.js';

export function stageConditions(wfTask: Awaited<ReturnType<TaskService['getTaskCard']>>, updated: AgentRun, outcome: AgentOutcome) {
  return {
    taskType: wfTask.type,
    complexity: updated.routing?.decision.complexity,
    risk: updated.routing?.decision.risk,
    uncertainty: updated.routing?.decision.uncertainty,
    hasPlan: !!wfTask.plan,
    verdict: outcome.verdict,
    requiresManualTest: wfTask.requiresManualTest,
    // Router branch signals (SAT-131): an old snapshot without flags keeps the full route.
    needsArchitecture: updated.routing?.decision.needsArchitecture ?? true,
    needsDesign: updated.routing?.decision.needsDesign ?? true,

    touchesUi: WorkflowEngine.detectTouchesUi({
      tags: wfTask.tags,
      planContent: outcome.plan ?? wfTask.plan?.content,
    }),
  };
}

export interface StageWorkflowTransitionInput {
  readonly planContext?: ReturnType<typeof stageConditions>;
  readonly runs: AgentRunRepository;
  readonly tasks: TaskService;
  readonly run: AgentRun;
  readonly updated: AgentRun;
  readonly outcome: AgentOutcome;
  readonly profile: AgentRun['settings']['agents'][number];
  readonly taskId: string;
  readonly commitSha: string;
  readonly now: string;
  readonly checkFailed: boolean;
  readonly receipts?: WorkflowNodeReceipt[];
}

export async function applyStageWorkflowTransition(input: StageWorkflowTransitionInput): Promise<AgentRun> {
  const { runs, tasks, run, outcome, profile, taskId, commitSha, now, checkFailed, receipts } = input;
  const id = run.id;
  let updated = input.updated;

  const wfGraph = WorkflowEngine.resolveGraph(run.settings);
  const wfBase = run.workflowState ?? WorkflowEngine.initialState(wfGraph, now);
  const wfTrigger = checkFailed
    ? WorkflowEdgeTrigger.CheckFailed
    : outcome.verdict === AgentVerdict.Pass
      ? WorkflowEdgeTrigger.Pass
      : outcome.verdict === AgentVerdict.ChangesRequested
        ? WorkflowEdgeTrigger.ChangesRequested
        : outcome.verdict === AgentVerdict.Questions
          ? WorkflowEdgeTrigger.Questions
          : WorkflowEdgeTrigger.Blocked;
  const wfTask = await tasks.getTaskCard(taskId);
  const wfConditionCtx = input.planContext ?? stageConditions(wfTask, updated, outcome);
  let wfStepped = WorkflowEngine.step(wfGraph, wfBase, {
    trigger: wfTrigger,
    now,
    verdict: outcome.verdict,
    summary: outcome.summary,
    conditionContext: wfConditionCtx,
    ignoreEdgeLimits: run.trustedExecution === true,
  });

  if (run.settings.workflowGraph && updated.dag?.phase !== 'draft') {
    let actionHops = 0;
    let receiptIndex = 0;
    let graphCheckFailed = false;
    const receiptFor = (node: ExecutableWorkflowNode) => {
      if (!receipts) throw new TrackerError('CONFLICT', 'Worker must support execution of workflow nodes.');
      const index = receiptIndex++;
      const receipt = receipts[index];
      if (!receipt) throw new WorkflowNodePending({ index, node });
      return validateWorkflowReceipt(node, receipt, commitSha);
    };
    while (wfStepped.outcome === 'continue' && wfStepped.nextNode && actionHops < 6) {
      const nextNode = wfStepped.nextNode;
      if (nextNode.kind === WorkflowNodeKind.Check || (nextNode.kind === WorkflowNodeKind.Action && isWorkerAction(nextNode.action))) {
        actionHops++;
        const result = receiptFor(nextNode);
        let { trigger, summary } = result;
        const evidence = result.checkEvidence;
        if (nextNode.kind === WorkflowNodeKind.Check && nextNode.requireReproducedFailure) {
          const reproduced = trigger === WorkflowEdgeTrigger.CheckFailed
            && evidence?.commands.some(command => command.exitCode !== null && command.exitCode > 0)
            && (!run.checkout || evidence.sha === run.checkout.baseSha);
          if (!reproduced) {
            trigger = WorkflowEdgeTrigger.Error;
            summary = 'Регрессия не воспроизведена на исходном коммите. Проверьте команду воспроизведения.';
          }
        }
        if (nextNode.kind === WorkflowNodeKind.Check && nextNode.baselineCheckId && trigger === WorkflowEdgeTrigger.Pass) {
          const baseline = wfStepped.state.trace.filter(entry => entry.nodeId === nextNode.baselineCheckId && entry.checkEvidence).at(-1)?.checkEvidence;
          if (!evidence?.commands.length || !baseline || baseline.sha === evidence.sha
            || !baseline.commands.some(command => command.exitCode !== null && command.exitCode > 0)) {
            trigger = WorkflowEdgeTrigger.Error;
            summary = 'Проверку нужно повторить на новом коммите после подтверждённого воспроизведения.';
          }
        }
        graphCheckFailed ||= trigger === WorkflowEdgeTrigger.CheckFailed || trigger === WorkflowEdgeTrigger.Error;
        if (trigger === WorkflowEdgeTrigger.Error || trigger === WorkflowEdgeTrigger.CheckFailed) updated.summary = summary.slice(0, 400);
        await runs.event(id, 'workflow_action', summary.slice(0, 400), now);
        wfStepped = WorkflowEngine.step(wfGraph, wfStepped.state, {
          trigger, now, summary, checkEvidence: result.checkEvidence, conditionContext: wfConditionCtx,
        });
        continue;
      }
      if (nextNode.kind === WorkflowNodeKind.Action) {
        actionHops++;
        if (nextNode.action === WorkflowActionKind.SquashMerge) {
          const writes = PipelinePolicy.writes(run.settings);
          const hasManualCriterion = updated.acceptance?.results.some(r => r.status === 'manual') ?? false;
          const canMergeAction = writes && run.settings.mergePolicy === MergePolicy.Local && run.trustedExecution === true
            && !wfTask.requiresManualTest && !hasManualCriterion && !checkFailed && !graphCheckFailed;
          if (canMergeAction) {
            updated = { ...updated, status: RunStatus.Integrating, acceptedSha: commitSha, finishedAt: undefined };
            await runs.event(id, 'auto_merge', `Узел графа «${nextNode.label}» запустил локальное squash-слияние.`, now);
            break;
          }
        }
        const committed = nextNode.action === WorkflowActionKind.Commit
          && WRITABLE_AGENT_ROLES.includes(profile.role) && outcome.verdict === AgentVerdict.Pass
          && !checkFailed && !graphCheckFailed && !!run.checkout && commitSha !== (run.commitSha ?? run.checkout.baseSha);
        const decomposed = nextNode.action === WorkflowActionKind.DecomposeDag && !!updated.feature?.children.length;
        const supported = committed || decomposed;
        const summary = committed ? `Коммит этапа подтверждён: ${commitSha}.`
          : decomposed ? `Декомпозиция подтверждена: ${updated.feature!.children.length} подзадач.`
            : `Действие «${nextNode.label}» (${nextNode.action}) не выполнено: нет подтверждённого результата или обработчика.`;
        if (!supported) updated.summary = summary;
        graphCheckFailed ||= !supported;
        await runs.event(id, 'workflow_action', summary, now);
        wfStepped = WorkflowEngine.step(wfGraph, wfStepped.state, {
          trigger: supported ? WorkflowEdgeTrigger.Pass : WorkflowEdgeTrigger.Error,
          now, summary, conditionContext: wfConditionCtx,
        });
        continue;
      }
      break;
    }

    if (receipts && receiptIndex !== receipts.length) {
      throw new TrackerError('VALIDATION_FAILED', 'Unused workflow node results.');
    }
    if (actionHops === 6 && wfStepped.outcome === 'continue'
      && (wfStepped.nextNode?.kind === WorkflowNodeKind.Action || wfStepped.nextNode?.kind === WorkflowNodeKind.Check)) {
      throw new TrackerError('CONFLICT', 'Workflow exceeded the functional node limit for one stage.');
    }

    const finalizeReviewOrMerge = async () => {
      const writes = PipelinePolicy.writes(run.settings);
      if (run.routing && writes && (!updated.acceptance || updated.acceptance.sha !== commitSha || updated.acceptance.results.some(r => r.status === 'failed'))) {
        throw new TrackerError('VALIDATION_FAILED', 'Current commit has no passing acceptance report.');
      }
      if (writes) {
        const status = (await tasks.getTaskCard(run.taskId)).status;
        if (status !== TaskStatus.InProgress && status !== TaskStatus.Testing) await tasks.setStatus({ id: run.taskId, status: TaskStatus.InProgress, actor: 'agent' });
        if ((await tasks.getTaskCard(run.taskId)).status === TaskStatus.InProgress) await tasks.setStatus({ id: run.taskId, status: TaskStatus.Testing, actor: 'agent' });
        await tasks.setStatus({ id: run.taskId, status: TaskStatus.Review, actor: 'agent' });
      }
      const hasManualCriterion = updated.acceptance?.results.some(r => r.status === 'manual') ?? false;
      const canAutoMergeGraph = writes && run.settings.autoMergeTrusted === true && run.settings.mergePolicy === MergePolicy.Local
        && run.trustedExecution === true && !wfTask.requiresManualTest && !hasManualCriterion && !checkFailed && !graphCheckFailed;
      return canAutoMergeGraph
        ? { ...updated, stage: run.settings.pipeline.length, status: RunStatus.Integrating, acceptedSha: commitSha, finishedAt: undefined }
        : { ...updated, stage: run.settings.pipeline.length, status: RunStatus.Review, leaseToken: null, finishedAt: now };
    };

    if (wfStepped.outcome === 'stop_exhausted') {
      updated = {
        ...updated, status: RunStatus.Failed, leaseToken: null, finishedAt: now,
        summary: updated.summary || 'Граф остановился: исчерпан лимит переходов по ребру.',
      };
    } else if (wfStepped.outcome === 'waiting_human') {
      const isReviewNode = wfStepped.nextNode?.kind === WorkflowNodeKind.Human && wfStepped.nextNode.humanKind === 'review';
      updated = isReviewNode ? (await finalizeReviewOrMerge()) : { ...updated, status: RunStatus.Waiting, leaseToken: null };
    } else if (wfStepped.outcome === 'completed' && updated.status !== RunStatus.Integrating) {
      updated = (await finalizeReviewOrMerge());
    } else if ((wfStepped.outcome === 'continue' || wfStepped.outcome === 'escalated') && wfStepped.nextNode?.kind === WorkflowNodeKind.Agent) {
      const nextAgent = wfStepped.nextNode;
      let targetStage = WorkflowEngine.resolveStageIndex(wfGraph, nextAgent.id, updated.settings);
      if (targetStage < 0 && updated.settings.agents.some(a => a.id === nextAgent.profileId)) {
        updated = { ...updated, settings: { ...updated.settings, pipeline: [...updated.settings.pipeline, nextAgent.profileId] } };
        targetStage = updated.settings.pipeline.length - 1;
      }
      if (targetStage >= 0) {
        const isRetry = wfStepped.traversedEdge?.on === WorkflowEdgeTrigger.ChangesRequested
          || wfStepped.traversedEdge?.on === WorkflowEdgeTrigger.CheckFailed;
        updated = {
          ...updated, status: RunStatus.Running, leaseToken: run.leaseToken, leaseUntil: run.leaseUntil,
          acceptedSha: run.acceptedSha, finishedAt: undefined, stage: targetStage,
          revision: isRetry ? run.revision + 1 : updated.revision,
        };
        await runs.event(id, 'route', `Граф: ${wfBase.activeNodeId ?? `этап ${run.stage + 1}`} → ${nextAgent.label} (${nextAgent.id}).`, now);
      }
    }
  }

  return {
    ...updated,
    workflowVersion: updated.workflowVersion ?? WorkflowEngine.version(wfGraph),
    workflowState: updated.status === RunStatus.Failed
      ? { ...wfStepped.state, nodeStatus: WorkflowNodeStatus.Failed }
      : updated.status === RunStatus.Waiting
        ? { ...wfStepped.state, nodeStatus: WorkflowNodeStatus.WaitingHuman }
        : updated.status === RunStatus.Review
          ? { ...wfStepped.state, nodeProgressPercent: 100, nodeStatus: WorkflowNodeStatus.WaitingHuman }
          : wfStepped.state,
  };
}
