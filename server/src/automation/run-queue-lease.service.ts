import { createHash, randomUUID } from 'node:crypto';
import {
  ACTIVE_RUN_STATUSES,
  AUTOMATION_START_TASK_STATUSES,
  MergePolicy,
  ProviderKind,
  RESUMABLE_RUN_STATUSES,
  RunStatus,
  type AgentRun,
  type AutomationSettings,
} from '../../../shared/automation/contracts.js';
import { BATCH_TASK_LIMIT } from '../../../shared/automation/batch.js';
import { RunBudget } from '../../../shared/automation/budget.js';
import type { TaskDagNode } from '../../../shared/automation/decomposition.js';
import { PipelinePolicy } from '../../../shared/automation/pipeline-policy.js';
import { TaskSize } from '../../../shared/automation/task-size.js';
import { RUN_PHASES, RunPhase, RunProgressText } from '../../../shared/automation/queue.js';
import { WorkflowEngine } from '../../../shared/automation/workflow-engine.js';
import { isExecutableWorkflowNode } from '../../../shared/automation/workflow-execution.js';
import { WorkflowNodeKind, WorkflowNodeStatus } from '../../../shared/automation/workflow-graph.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import { TrackerError } from '../core/errors.js';
import type { Repositories } from '../domain/ports.js';
import type { Clock, TaskService } from '../services/task-service.js';
import { isTerminalPlanGate, LEASE_MS, ownedRun, publicRun, requireRun } from './automation-shared.js';
import type { ProjectTeamSettings } from './base-team.js';
import type { ProjectRequests } from './project-requests.js';
import type { AgentRunRepository } from './run-repository.js';
import { AutomationSettingsValidator } from './settings.js';
import { computeLaunchSnapshotId, validateStaticLaunchGraph } from './launch-preflight.js';
import type { SkillLibrary } from './skill-library.js';

export interface RunQueueLeaseDeps {
  readonly runs: AgentRunRepository;
  readonly repos: Repositories;
  readonly tasks: TaskService;
  readonly clock: Clock;
  readonly workspace: string;
  readonly skillLibrary: SkillLibrary;
  readonly projectTeam: ProjectTeamSettings;
  readonly projects: () => ProjectRequests;
  readonly settings: () => AutomationSettings;
  readonly taskTeam: (id: string) => { overridden: boolean; settings: AutomationSettings };
  readonly activeTaskIds: () => string[];
  readonly runWatchdog: (automatic?: boolean) => { requeued: string[]; failed: string[] };
  readonly claimReadyDagNode: (workerId: string, now: string) => AgentRun | null;
  readonly syncDagNodeState: (parentRunId: string, nodeKey: string, patch: Partial<TaskDagNode>, now: string) => void;
}

export class RunQueueLeaseService {
  public constructor(private readonly deps: RunQueueLeaseDeps) {}

  public enqueue(taskId: string, draft?: unknown, persistSettings = true, expectedSnapshotId?: string): AgentRun {
    return this.createRun(taskId, draft, undefined, persistSettings, expectedSnapshotId);
  }

  public findBatchReceipt(taskIds: unknown, draft?: unknown, requestId?: unknown): AgentRun[] | null {
    if (requestId === undefined || typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(requestId)) return null;
    const key = 'automation_batch_' + requestId;
    const receipt = this.deps.repos.meta.get(key);
    if (!receipt) return null;
    const fingerprint = createHash('sha256').update(JSON.stringify({ taskIds, draft })).digest('hex');
    const saved = JSON.parse(receipt) as { fingerprint: string; ids: string[] };
    if (saved.fingerprint !== fingerprint) {
      throw new TrackerError('CONFLICT', 'Этот идентификатор группы уже использован с другим составом или настройками.');
    }
    return saved.ids.map(id => publicRun(requireRun(this.deps.runs, this.deps.projects(), id)));
  }

  public enqueueBatch(taskIds: unknown, draft?: unknown, requestId?: unknown, expectedSnapshotIds?: Record<string, string>): AgentRun[] {
    if (
      !Array.isArray(taskIds)
      || !taskIds.length
      || taskIds.length > BATCH_TASK_LIMIT
      || taskIds.some(id => typeof id !== 'string' || !id.trim())
      || new Set(taskIds).size !== taskIds.length
    ) {
      throw new TrackerError('VALIDATION_FAILED', `Выберите от 1 до ${BATCH_TASK_LIMIT} разных задач.`);
    }
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(requestId))) {
      throw new TrackerError('VALIDATION_FAILED', 'Некорректный идентификатор группового запроса.');
    }
    const key = requestId ? 'automation_batch_' + requestId : undefined;
    const fingerprint = createHash('sha256').update(JSON.stringify({ taskIds, draft })).digest('hex');
    return this.deps.runs.db.transaction(() => {
      const receipt = key ? this.deps.repos.meta.get(key) : undefined;
      if (receipt) {
        const saved = JSON.parse(receipt) as { fingerprint: string; ids: string[] };
        if (saved.fingerprint !== fingerprint) {
          throw new TrackerError('CONFLICT', 'Этот идентификатор группы уже использован с другим составом или настройками.');
        }
        return saved.ids.map(id => publicRun(requireRun(this.deps.runs, this.deps.projects(), id)));
      }
      const runs = taskIds.map((id: string) => {
        try {
          return this.createRun(id, draft, undefined, false, expectedSnapshotIds?.[id]);
        } catch (error) {
          if (error instanceof TrackerError) {
            throw new TrackerError(error.code, `${id}: ${error.message} Ни одна задача из группы не добавлена в очередь.`);
          }
          throw error;
        }
      });
      if (key) this.deps.repos.meta.set(key, JSON.stringify({ fingerprint, ids: runs.map(run => run.id) }));
      return runs;
    });
  }

  public createRun(taskId: string, draft?: unknown, previous?: AgentRun, persistSettings = true, expectedSnapshotId?: string): AgentRun {
    return this.deps.runs.db.transaction(() => {
      const task = this.deps.tasks.getTaskCard(taskId);
      if (task.openQuestionsCount || task.status === TaskStatus.Done) {
        throw new TrackerError('CONFLICT', 'Resolve task questions before starting automation.');
      }
      const integrationRestart = previous && previous.stage >= previous.settings.pipeline.length && previous.settings.mergePolicy === MergePolicy.Local;
      if (
        !AUTOMATION_START_TASK_STATUSES.includes(task.status)
        && !(previous && (task.status === TaskStatus.InProgress || task.status === TaskStatus.Testing || (integrationRestart && task.status === TaskStatus.Review)))
      ) {
        throw new TrackerError('CONFLICT', 'Start a new run from backlog, planning or ready; resume an existing run for work already in progress.');
      }
      const settings = new AutomationSettingsValidator().validate(draft === undefined ? this.deps.taskTeam(taskId).settings : draft);
      if (
        integrationRestart
        && (settings.repositoryPath.replace(/\\/g, '/') !== previous.settings.repositoryPath.replace(/\\/g, '/')
          || settings.baseBranch !== previous.settings.baseBranch
          || settings.mergePolicy !== MergePolicy.Local)
      ) {
        throw new TrackerError('CONFLICT', 'Integration restart must keep the source repository, target branch and local merge policy.');
      }
      const configurationProblems = PipelinePolicy.configurationProblems(settings);
      if (configurationProblems.length) throw new TrackerError('VALIDATION_FAILED', configurationProblems.join(' '));
      if (PipelinePolicy.needsPlan(settings, !!task.plan)) {
        throw new TrackerError('VALIDATION_FAILED', 'Task needs an existing plan or an analyst before development.');
      }
      if (this.deps.activeTaskIds().includes(taskId)) {
        throw new TrackerError('CONFLICT', 'Task already has an active run or belongs to an executing feature.');
      }
      const now = this.deps.clock.now();
      const pipelineConnections = settings.pipeline.map((agentId) => {
        const agent = settings.agents.find((a) => a.id === agentId);
        return agent ? settings.connections.find((c) => c.id === agent.connectionId) : undefined;
      });
      const hasLocal = pipelineConnections.some((c) => c?.isLocal || c?.kind === ProviderKind.Ollama);
      const trustedExecution = task.trustedExecution === true || hasLocal;
      const graph = WorkflowEngine.resolveGraph(settings);
      const initialWfState = WorkflowEngine.start(graph, now, {
        taskType: task.type,
        hasPlan: !!task.plan,
        requiresManualTest: task.requiresManualTest,
        touchesUi: WorkflowEngine.detectTouchesUi({ tags: task.tags, planContent: task.plan?.content }),
      });
      if (settings.workflowGraph && !integrationRestart) {
        const entry = graph.nodes.find(node => node.id === initialWfState.activeNodeId);
        if (entry?.kind !== WorkflowNodeKind.Agent && !isExecutableWorkflowNode(entry) && !isTerminalPlanGate(graph, entry)) {
          throw new TrackerError('VALIDATION_FAILED', 'Стартовый узел должен быть агентом, проверкой, действием воркера или финальным согласованием плана.');
        }
      }
      if (!integrationRestart) {
        const staticIssues = validateStaticLaunchGraph(settings, graph, initialWfState);
        if (staticIssues.length) {
          throw new TrackerError('VALIDATION_FAILED', staticIssues.map(i => i.message).join(' '));
        }
      }
      if (expectedSnapshotId) {
        const hostStatus = this.deps.projects().status();
        const currentSnapshotId = computeLaunchSnapshotId({
          workspaceId: this.deps.workspace,
          task,
          settings,
          workerId: hostStatus.workerId,
          workerOnline: hostStatus.online,
        });
        if (currentSnapshotId !== expectedSnapshotId) {
          throw new TrackerError('CONFLICT', 'Настройки, граф, задача или состояние воркера изменились во время предпроверки. Повторите запуск.');
        }
      }
      let initialStage = 0;
      let runSettings = settings;
      if (settings.workflowGraph && initialWfState.activeNodeId) {
        const mappedStage = WorkflowEngine.resolveStageIndex(graph, initialWfState.activeNodeId, settings);
        if (mappedStage >= 0) {
          initialStage = mappedStage;
        } else {
          const activeNode = graph.nodes.find(n => n.id === initialWfState.activeNodeId);
          if (activeNode?.kind === WorkflowNodeKind.Agent && settings.agents.some(a => a.id === activeNode.profileId)) {
            runSettings = { ...settings, pipeline: [...settings.pipeline, activeNode.profileId] };
            initialStage = runSettings.pipeline.length - 1;
          }
        }
      }
      const run: AgentRun = {
        id: randomUUID(), taskId, status: RunStatus.Queued, stage: initialStage, revision: 0,
        workerId: null, leaseToken: null, leaseUntil: null, settings: runSettings, createdAt: now, updatedAt: now,
        workflowVersion: WorkflowEngine.version(graph), workflowState: initialWfState,
        trustedExecution,
        decompositionAllowed: PipelinePolicy.decompositionMode({ settings: runSettings, taskType: task.type, isChildRun: false,
          size: TaskSize.estimate({ title: task.title, description: task.description, plan: task.plan }) }).allowed,
        ...(settings.skillBindings?.length ? { skillVersions: this.deps.skillLibrary.versions(settings.skillBindings).map(ref => {
          if (!settings.workflowGraph?.nodes.some(n => n.kind === 'agent' && n.requireCodeMap)) return ref;
          const { name, description } = this.deps.skillLibrary.read(ref);
          return { ...ref, name, description: description.slice(0, 320) };
        }) } : {}),
        branch: null, commitSha: null, summary: '', restartedFromId: previous?.id, usageAttempts: [],
      };
      if (integrationRestart) {
        run.stage = settings.pipeline.length;
        run.integrationSourceSha = previous.commitSha!;
        run.commitSha = previous.commitSha;
        run.mergeMessage = previous.mergeMessage;
        run.acceptedSha = previous.acceptedSha;
      }
      this.deps.runs.save(run);
      this.deps.runs.event(run.id, RunStatus.Queued, 'Run queued with an immutable settings snapshot.', now);
      if (draft !== undefined && persistSettings) this.deps.projectTeam.save(settings);
      return publicRun(run);
    });
  }

  public restart(id: string, expectedSnapshotId?: string): AgentRun {
    return this.deps.runs.db.transaction(() => {
      this.expireLeases();
      const previous = requireRun(this.deps.runs, this.deps.projects(), id);
      if (!RESUMABLE_RUN_STATUSES.includes(previous.status)) {
        throw new TrackerError('CONFLICT', 'Остановите текущий запуск перед повторным запуском.');
      }
      if (this.deps.tasks.getTaskCard(previous.taskId).openQuestionsCount) {
        throw new TrackerError('CONFLICT', 'Сначала ответьте на вопросы в карточке задачи.');
      }
      if (previous.status === RunStatus.Waiting) {
        const now = this.deps.clock.now();
        this.deps.runs.save({ ...previous, status: RunStatus.Cancelled, leaseToken: null, updatedAt: now, finishedAt: now });
      }
      const next = this.createRun(previous.taskId, this.deps.taskTeam(previous.taskId).settings, previous, false, expectedSnapshotId);
      this.deps.runs.event(previous.id, 'restarted', `Новый запуск с начала: ${next.id}. Используются сохранённые настройки команды.`, this.deps.clock.now());
      return next;
    });
  }

  public claim(workerId: string): AgentRun | null {
    if (!workerId.trim()) throw new TrackerError('VALIDATION_FAILED', 'Worker ID is required.');
    return this.deps.runs.db.transaction(() => {
      const now = this.deps.clock.now();
      this.expireLeases();
      const run = this.deps.runs.nextQueued();
      if (!run) return this.deps.claimReadyDagNode(workerId, now);
      let mergeReviewRequired = run.mergeReviewRequired;
      if (run.stage >= run.settings.pipeline.length && run.settings.mergePolicy === MergePolicy.Local) {
        const task = this.deps.tasks.getTaskCard(run.taskId);
        if (!task.openQuestionsCount && task.status === TaskStatus.Ready) {
          this.deps.tasks.setStatus({ id: run.taskId, status: TaskStatus.InProgress, actor: 'agent' });
          this.deps.tasks.setStatus({ id: run.taskId, status: TaskStatus.Testing, actor: 'agent' });
          mergeReviewRequired = true;
        }
      }
      const claimed: AgentRun = {
        ...run,
        mergeReviewRequired,
        status: run.stage >= run.settings.pipeline.length && run.settings.mergePolicy === MergePolicy.Local ? RunStatus.Integrating : RunStatus.Running,
        workerId,
        leaseToken: randomUUID(),
        leaseUntil: new Date(new Date(now).getTime() + LEASE_MS).toISOString(),
        startedAt: run.startedAt ?? now,
        updatedAt: now,
        heartbeatAt: now,
        phase: RunPhase.Preparing,
        phaseStartedAt: now,
        attemptStartedAt: now,
        budgetUpdatedAt: now,
        progressAt: undefined,
        lastMessage: '',
      };
      this.deps.runs.save(claimed);
      if (claimed.dagParentRunId && claimed.dagNodeKey) {
        this.deps.syncDagNodeState(claimed.dagParentRunId, claimed.dagNodeKey, { status: 'running', childRunId: claimed.id, error: undefined }, now);
      }
      return claimed;
    });
  }

  public heartbeat(id: string, token: string, recovery = false, publication = false): AgentRun {
    return this.deps.runs.db.transaction(() => {
      const now = this.deps.clock.now();
      const run = ownedRun(this.deps.runs, this.deps.projects(), this.deps.tasks, now, id, token);
      const reason = RunBudget.reason(run, Date.parse(now));
      if (reason && !(run.status === RunStatus.Integrating && ((recovery && run.stage >= run.settings.pipeline.length)
        || (publication && run.integration?.state === 'publishing')))) {
        throw new TrackerError('CONFLICT', reason);
      }
      const updated = {
        ...run,
        budgetElapsedMs: RunBudget.elapsed(run, Date.parse(now)),
        budgetUpdatedAt: now,
        updatedAt: now,
        heartbeatAt: now,
        leaseUntil: new Date(new Date(now).getTime() + LEASE_MS).toISOString(),
      };
      this.deps.runs.save(updated);
      return updated;
    });
  }

  public progress(id: string, token: string, text: string, phase?: RunPhase): void {
    this.deps.runs.db.transaction(() => {
      const now = this.deps.clock.now();
      const merging = requireRun(this.deps.runs, this.deps.projects(), id);
      const run = phase === RunPhase.Merge && merging.status === RunStatus.Review && merging.leaseToken === token && !!token
        && !!merging.leaseUntil && merging.leaseUntil >= now
        ? merging
        : ownedRun(this.deps.runs, this.deps.projects(), this.deps.tasks, now, id, token);
      if (phase && !RUN_PHASES.includes(phase)) throw new TrackerError('VALIDATION_FAILED', 'Unknown execution phase.');
      const message = RunProgressText.format(text);
      const nextPhase = phase ?? run.phase;
      const graph = WorkflowEngine.resolveGraph(run.settings);
      const prevWf = run.workflowState ?? WorkflowEngine.initialState(graph, now);
      const activeNodeId = run.settings.workflowGraph
        ? prevWf.activeNodeId
        : WorkflowEngine.resolveStageNodeId(graph, run.stage, nextPhase);
      const workflowState = {
        ...prevWf,
        activeNodeId,
        nodeStatus: WorkflowNodeStatus.Pulsing,
        nodeProgressPercent: WorkflowEngine.estimateProgress(nextPhase, run.status, undefined, undefined, prevWf.nodeProgressPercent),
      };
      this.deps.runs.save({
        ...run,
        budgetElapsedMs: RunBudget.elapsed(run, Date.parse(now)),
        budgetUpdatedAt: now,
        updatedAt: now,
        progressAt: now,
        lastMessage: message || run.lastMessage,
        workflowState,
        phase: nextPhase,
        phaseStartedAt: phase && phase !== run.phase ? now : run.phaseStartedAt,
      });
      this.deps.runs.event(id, phase ? 'phase' : 'progress', text, now);
    });
  }

  public cancel(id: string): void {
    this.deps.runs.db.transaction(() => {
      const run = requireRun(this.deps.runs, this.deps.projects(), id);
      if (!ACTIVE_RUN_STATUSES.includes(run.status)) throw new TrackerError('CONFLICT', 'Run is not active.');
      if (run.status === RunStatus.Integrating && run.integration?.state === 'publishing') {
        throw new TrackerError('CONFLICT', 'Squash publication is already authorized; wait for its result before cancelling.');
      }
      const now = this.deps.clock.now();
      this.deps.runs.save({
        ...run,
        budgetElapsedMs: RunBudget.elapsed(run, Date.parse(now)),
        budgetUpdatedAt: now,
        status: RunStatus.Cancelled,
        leaseToken: null,
        updatedAt: now,
        finishedAt: now,
        userCancelledAt: now,
      });
      this.deps.runs.event(id, RunStatus.Cancelled, 'Остановлено пользователем. Worker отменит текущую операцию после проверки lease.', now);
    });
  }

  public dequeue(id: string): void {
    this.deps.runs.db.transaction(() => {
      const run = requireRun(this.deps.runs, this.deps.projects(), id);
      if (run.status !== RunStatus.Queued) {
        throw new TrackerError('CONFLICT', 'Запуск уже покинул очередь. Обновите состояние; выполняющийся запуск можно остановить отдельно.');
      }
      const now = this.deps.clock.now();
      this.deps.runs.save({
        ...run,
        status: RunStatus.Cancelled,
        leaseToken: null,
        summary: 'Убрано из очереди. Задача и журнал сохранены.',
        updatedAt: now,
        finishedAt: now,
        userCancelledAt: now,
      });
      this.deps.runs.event(id, RunStatus.Cancelled, 'Убрано из очереди пользователем. Задача и журнал сохранены.', now);
    });
  }

  public expireLeases(): void {
    if ((this.deps.settings().autonomySafety?.watchdogStaleMinutes ?? 0) > 0) {
      this.deps.runWatchdog(true);
    }
    const now = this.deps.clock.now();
    for (const run of this.deps.runs.running()) {
      if ((run.status === RunStatus.Running || run.status === RunStatus.Integrating) && run.leaseUntil && run.leaseUntil < now) {
        this.deps.runs.save({
          ...run,
          budgetElapsedMs: RunBudget.elapsed(run, Date.parse(run.leaseUntil)),
          budgetUpdatedAt: now,
          integration: run.integration ? { ...run.integration, state: 'blocked', error: 'Worker lease expired; verify its process before resuming.' } : undefined,
          status: run.status === RunStatus.Integrating ? RunStatus.MergeBlocked : RunStatus.Interrupted,
          leaseToken: null,
          updatedAt: now,
          finishedAt: now,
          summary: 'Worker lease expired. Resume explicitly after checking its process.',
        });
        this.deps.runs.event(run.id, RunStatus.Interrupted, 'Worker lease expired; no automatic duplicate execution.', now);
      }
    }
  }
}
