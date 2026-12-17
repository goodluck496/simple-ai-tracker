import { createHash } from 'node:crypto';
import {
  ACTIVE_RUN_STATUSES,
  AUTOMATION_TIMING,
  EVIDENCE_AGENT_ROLES,
  RESUMABLE_RUN_STATUSES,
  RunStatus,
  WRITABLE_AGENT_ROLES,
  type AgentRun,
} from '../../../shared/automation/contracts.js';
import { isExecutableWorkflowNode, type WorkflowNodeRequest } from '../../../shared/automation/workflow-execution.js';
import type { WorkflowEngine } from '../../../shared/automation/workflow-engine.js';
import { WorkflowHumanKind, WorkflowNodeKind } from '../../../shared/automation/workflow-graph.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import { TrackerError } from '../core/errors.js';
import type { TaskCard } from '../domain/entities.js';
import type { ImageService } from '../services/image-service.js';
import type { TaskService } from '../services/task-service.js';
import type { ProjectRequests } from './project-requests.js';
import type { AgentRunRepository } from './run-repository.js';

export const LEASE_MS = AUTOMATION_TIMING.leaseMs;

/** Rolls back stage completion while a worker performs the selected node outside the database transaction. */
export class WorkflowNodePending extends Error {
  public constructor(public readonly request: WorkflowNodeRequest) {
    super('Workflow node awaits worker execution.');
  }
}

export function publicRun(run: AgentRun): AgentRun {
  return { ...run, leaseToken: null };
}

export async function refreshCleanup(runs: AgentRunRepository, projects: ProjectRequests, run: AgentRun): Promise<AgentRun> {
  if (run.cleanup?.state !== 'queued' || !run.cleanup.requestId) return run;
  let failure: string | undefined;
  try {
    const job = await projects.get(run.cleanup.requestId);
    if (job.status === 'failed') failure = job.error ?? 'Запрос очистки истёк.';
  } catch {
    failure = 'Запрос очистки больше не доступен; повторите очистку.';
  }
  if (!failure) return run;
  const updated: AgentRun = { ...run, cleanup: { ...run.cleanup, state: 'failed', error: failure } };
  await runs.save(updated);
  return updated;
}

export async function requireRun(runs: AgentRunRepository, projects: ProjectRequests, id: string): Promise<AgentRun> {
  const run = await runs.get(id);
  if (!run) throw new TrackerError('TASK_NOT_FOUND', 'Agent run not found.');
  return await refreshCleanup(runs, projects, run);
}

export async function ownedRun(
  runs: AgentRunRepository,
  projects: ProjectRequests,
  tasks: TaskService,
  now: string,
  id: string,
  token: string,
): Promise<AgentRun> {
  const run = await requireRun(runs, projects, id);
  if (
    ![RunStatus.Running, RunStatus.Integrating].includes(run.status as 'running' | 'integrating')
    || !token
    || token !== run.leaseToken
    || !run.leaseUntil
    || run.leaseUntil < now
  ) {
    throw new TrackerError('CONFLICT', 'Run lease is missing, expired or cancelled.');
  }
  if (run.status === RunStatus.Integrating) {
    const status = (await tasks.getTaskCard(run.taskId)).status;
    if (status !== TaskStatus.Review && !(run.mergeReviewRequired && status === TaskStatus.Testing)) {
      throw new TrackerError('CONFLICT', 'Task changed during integration; inspect its requirements before merging.');
    }
  }
  return run;
}

export function isTerminalPlanGate(
  graph: ReturnType<typeof WorkflowEngine.resolveGraph>,
  node: ReturnType<typeof WorkflowEngine.resolveGraph>['nodes'][number] | undefined,
): boolean {
  return node?.kind === WorkflowNodeKind.Human
    && node.humanKind === WorkflowHumanKind.PlanApproval
    && !graph.edges.some(edge => edge.from === node.id);
}

export function isAwaitingPlanApproval(run: AgentRun): boolean {
  const graph = run.settings.workflowGraph;
  const node = graph?.nodes.find(item => item.id === run.workflowState?.activeNodeId);
  return run.status === RunStatus.Waiting && !!graph && isTerminalPlanGate(graph, node);
}

export function hasActiveWorkflowGate(run: AgentRun): boolean {
  const graph = run.settings.workflowGraph;
  const node = graph?.nodes.find(item => item.id === run.workflowState?.activeNodeId);
  return !!graph && (isExecutableWorkflowNode(node) || isTerminalPlanGate(graph, node));
}

function questionTexts(task: TaskCard): string[] {
  return task.questions.map(question => question.text);
}

export function codeRequirements(task: TaskCard): string {
  return createHash('sha256').update(JSON.stringify([task.id, task.title, task.description, questionTexts(task)])).digest('hex');
}

export function planReviewKey(task: TaskCard): string {
  return createHash('sha256')
    .update(JSON.stringify({ title: task.title, description: task.description, plan: task.plan?.attachmentId, questions: questionTexts(task) }))
    .digest('hex');
}

export function stoppedRework(run: AgentRun): boolean {
  return RESUMABLE_RUN_STATUSES.includes(run.status)
    && !!run.reviewFeedback
    && !!run.checkout
    && !run.cleanup
    && run.stage < run.settings.pipeline.length;
}

export function doctorRepairStage(run: AgentRun): number | undefined {
  if (
    run.status !== RunStatus.Failed
    || !run.checkout
    || run.feature
    || run.cleanup
    || run.stage >= run.settings.pipeline.length
    || run.revision >= run.settings.maxRevisions
  ) {
    return undefined;
  }
  const failedRole = run.settings.agents.find(agent => agent.id === run.settings.pipeline[run.stage])?.role;
  if (!failedRole || (!WRITABLE_AGENT_ROLES.includes(failedRole) && !EVIDENCE_AGENT_ROLES.includes(failedRole))) {
    return undefined;
  }
  for (let stage = run.stage; stage >= 0; stage--) {
    const role = run.settings.agents.find(agent => agent.id === run.settings.pipeline[stage])?.role;
    if (role && WRITABLE_AGENT_ROLES.includes(role)) return stage;
  }
  return undefined;
}

export async function canPreviewPatch(runs: AgentRunRepository, tasks: TaskService, run: AgentRun): Promise<boolean> {
  return !!run.commitSha
    && !!run.checkout
    && run.commitSha !== run.checkout.baseSha
    && !run.cleanup
    && !run.acceptedSha
    && (run.status === RunStatus.Review || RESUMABLE_RUN_STATUSES.includes(run.status))
    && (await tasks.getTaskCard(run.taskId)).status !== TaskStatus.Done
    && !(await runs.list(run.taskId)).some(other => other.id !== run.id && ACTIVE_RUN_STATUSES.includes(other.status));
}

export function runWithAvailableImages(run: AgentRun, workspace: string, images?: ImageService): AgentRun {
  const acceptance = run.acceptance;
  return {
    ...publicRun(run),
    acceptance: acceptance && {
      ...acceptance,
      results: acceptance.results.map(result => {
        const browser = result.source?.browser;
        if (!browser) return result;
        const url = new URL(browser.imageUrl, 'http://workspace.invalid');
        const file = /^\/api\/images\/([a-z\d]+\.png)$/.exec(url.pathname)?.[1];
        return file && url.searchParams.get('workspace') === workspace && images?.resolveFile(file)
          ? result
          : { ...result, source: undefined };
      }),
    },
  };
}
