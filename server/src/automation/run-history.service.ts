import { asyncList } from '../core/async-list.js';
import {
  ACTIVE_RUN_STATUSES,
  MergePolicy,
  RESUMABLE_RUN_STATUSES,
  RunStatus,
  type AgentRun,
} from '../../../shared/automation/contracts.js';
import { Decomposition } from '../../../shared/automation/decomposition.js';
import type { ImprovementPeriod, StageAuditRecord } from '../../../shared/automation/improvement-metrics.js';
import type { QueueItem, QueueSnapshot } from '../../../shared/automation/queue.js';
import { TokenMeter } from '../../../shared/automation/token-usage.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import { TrackerError } from '../core/errors.js';
import type { Repositories } from '../domain/ports.js';
import type { ImageService } from '../services/image-service.js';
import type { Clock, TaskService } from '../services/task-service.js';
import {
  canPreviewPatch,
  isAwaitingPlanApproval,
  LEASE_MS,
  publicRun,
  refreshCleanup,
  requireRun,
  runWithAvailableImages,
} from './automation-shared.js';
import { collectMetrics } from './improvement-metrics.js';
import type { ProjectRequests } from './project-requests.js';
import type { AgentRunRepository } from './run-repository.js';

export interface RunHistoryDeps {
  readonly runs: AgentRunRepository;
  readonly repos: Repositories;
  readonly tasks: TaskService;
  readonly clock: Clock;
  readonly workspace: string;
  readonly images?: ImageService;
  readonly projects: () => ProjectRequests;
  readonly expireLeases: () => Promise<void>;
}

export class RunHistoryService {
  public constructor(private readonly deps: RunHistoryDeps) {}

  public async recordStageAudit(record: StageAuditRecord): Promise<void> {
    await this.deps.runs.recordStageAudit(record);
  }

  public async list(taskId?: string): Promise<AgentRun[]> {
    return await this.deps.runs.db.transaction(async () => {
      await this.deps.expireLeases();
      return (await this.deps.runs.list(taskId)).map((run) => publicRun(run));
    });
  }

  public async archive(): Promise<AgentRun[]> {
    return await this.deps.runs.db.transaction(async () => {
      await this.deps.expireLeases();
      return (await this.deps.runs.archived()).map((run) => publicRun(run));
    });
  }

  public async hide(id: string): Promise<void> {
    await this.deps.runs.db.transaction(async () => {
      await this.deps.expireLeases();
      const run = await requireRun(this.deps.runs, this.deps.projects(), id);
      if (ACTIVE_RUN_STATUSES.includes(run.status)) {
        throw new TrackerError('CONFLICT', 'Active runs cannot be hidden; remove or stop the run first.');
      }
      await this.deps.runs.archive(id, this.deps.clock.now());
    });
  }

  public async restore(id: string): Promise<void> {
    await this.deps.runs.db.transaction(async () => {
      await requireRun(this.deps.runs, this.deps.projects(), id);
      await this.deps.runs.restore(id);
    });
  }

  public async logPage(id: string, after = 0) {
    await requireRun(this.deps.runs, this.deps.projects(), id);
    return await this.deps.runs.eventPage(id, after);
  }

  public async metrics(period: Partial<ImprovementPeriod> = {}) {
    return await this.deps.runs.db.transaction(async () => {
      const asOf = this.deps.clock.now();
      const end = period.to ?? asOf;
      const from = period.from ?? (Number.isFinite(Date.parse(end)) ? new Date(Date.parse(end) - 30 * 86400000).toISOString() : '');
      const date = (value: string) => {
        if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return NaN;
        const day = new Date(value.slice(0, 10));
        if (!Number.isFinite(day.valueOf()) || day.toISOString().slice(0, 10) !== value.slice(0, 10)) return NaN;
        return Date.parse(value);
      };
      const startAt = date(from), endAt = date(end);
      if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || startAt >= endAt) {
        throw new TrackerError('VALIDATION_FAILED', 'Укажите корректные даты начала и конца периода. Начало должно быть раньше конца.');
      }
      return await collectMetrics(this.deps.runs, { from: new Date(startAt).toISOString(), to: new Date(endAt).toISOString() }, asOf);
    });
  }

  public async detail(id: string, eventId?: number) {
    return await this.deps.runs.db.transaction(async () => {
      await this.deps.expireLeases();
      const projects = this.deps.projects();
      const run = await requireRun(this.deps.runs, projects, id);
      return {
        run: runWithAvailableImages(run, this.deps.workspace, this.deps.images),
        item: (await this.queueItem(run, (await this.deps.runs.list()))),
        events: (await this.deps.runs.events(id)),
        selectedEvent: eventId === undefined ? undefined : (await this.deps.runs.eventById(id, eventId)),
        selectedOccurrence: eventId === undefined ? undefined : (await this.deps.runs.occurrence(id, eventId)),
        checks: (await this.deps.runs.checks(id)),
        userAcceptance: (await this.deps.repos.tasks.findById(run.taskId))?.status === TaskStatus.Done
          ? (await this.deps.runs.acceptedByUser(run.taskId))
          : undefined,
        previewPatch: {
          available: (await canPreviewPatch(this.deps.runs, this.deps.tasks, run)),
          active: (await projects.hasPreviewPatch(run.id)),
          pending: (await projects.previewPatchPending(run.id)),
        },
      };
    });
  }

  public async activeTaskIds(): Promise<string[]> {
    return [...new Set([
      ...(await this.deps.runs.activeTaskIds()),
      ...(await this.deps.runs.list())
        .filter(r => ![RunStatus.Merged, RunStatus.Cancelled, RunStatus.Review].includes(r.status as 'merged' | 'cancelled' | 'review'))
        .flatMap(r => r.feature?.children.map(c => c.taskId) ?? []),
    ])];
  }

  public async queue(includeHistory?: boolean, taskId?: string): Promise<QueueSnapshot> {
    return await this.deps.runs.db.transaction(async () => {
      await this.deps.expireLeases();
      const runs = includeHistory === true
        ? (await this.deps.runs.history(taskId))
        : includeHistory === false
          ? (await this.deps.runs.queue()).filter(run => [RunStatus.Queued, RunStatus.Running, RunStatus.Integrating].includes(run.status as 'queued' | 'running' | 'integrating'))
          : (await this.deps.runs.queue());
      const queued = runs
        .filter((run) => run.status === RunStatus.Queued)
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id));
      const items = (await asyncList.map(runs, async entry => await this.queueItem(entry, runs, queued)));
      return { items, host: (await this.deps.projects().status()), serverTime: this.deps.clock.now() };
    });
  }

  public async queueItem(
    entry: AgentRun,
    runs: AgentRun[],
    queued = runs.filter(run => run.status === RunStatus.Queued).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id)),
  ): Promise<QueueItem> {
    const projects = this.deps.projects();
    const run = await refreshCleanup(this.deps.runs, projects, entry);
    const task = await this.deps.tasks.getTaskCard(run.taskId);
    const otherActive = runs.some((other) => other.taskId === run.taskId && other.id !== run.id && ACTIVE_RUN_STATUSES.includes(other.status));
    const scope = Decomposition.child(run);
    const pendingQuestions = scope ? (await this.deps.tasks.getTaskCard(scope.taskId)).openQuestionsCount : task.openQuestionsCount;
    const actionReason = run.cleanup ? 'Рабочая копия очищается или уже очищена; продолжение этого запуска недоступно.'
      : (await projects.hasPreviewPatch(run.id)) ? 'Перед продолжением откатите патч проверки.'
      : pendingQuestions ? `Ответьте на вопросы в карточке ${scope?.taskId ?? task.id}.`
      : otherActive ? 'У задачи есть другой активный запуск.'
      : task.status === TaskStatus.Done || (task.status === TaskStatus.Review && !(run.stage >= run.settings.pipeline.length && run.settings.mergePolicy === MergePolicy.Local))
        ? 'Задача уже на проверке или завершена.' : '';
    const resumable = RESUMABLE_RUN_STATUSES.includes(run.status)
      && (run.stage < run.settings.pipeline.length || run.settings.mergePolicy === MergePolicy.Local);
    return {
      id: run.id, workflowVersion: run.workflowVersion, workflowState: run.workflowState, manualAcceptance: run.manualAcceptance,
      proposedFix: run.proposedFix, saboteur: run.saboteur, trustedExecution: run.trustedExecution === true,
      taskId: run.taskId, title: task.title, cleanup: run.cleanup, taskStatus: task.status, status: run.status,
      stage: run.stage, revision: run.revision,
      pipeline: run.settings.pipeline.map((id) => {
        const agent = run.settings.agents.find((a) => a.id === id)!;
        return { role: agent.role, runner: agent.runner, model: agent.model };
      }),
      phase: run.phase, phaseStartedAt: run.phaseStartedAt,
      heartbeatAt: run.heartbeatAt ?? (run.leaseUntil ? new Date(Date.parse(run.leaseUntil) - LEASE_MS).toISOString() : undefined),
      progressAt: run.progressAt, lastMessage: run.lastMessage ?? '', createdAt: run.createdAt, startedAt: run.startedAt,
      attemptStartedAt: run.attemptStartedAt, finishedAt: run.finishedAt, updatedAt: run.updatedAt, summary: run.summary,
      workerId: run.workerId, branch: run.branch, checkout: run.checkout, integration: run.integration,
      ...(run.status === RunStatus.Waiting && run.dag?.phase === 'draft' ? { draftSubtasks: run.dag.nodes.length } : {}),
      integrationSourceSha: run.integrationSourceSha, restartedFromId: run.restartedFromId, openQuestions: task.openQuestionsCount,
      timeoutMinutes: run.settings.timeoutMinutes, tokenUsage: TokenMeter.summary(run.usageAttempts, run.usageIncomplete),
      queuePosition: run.status === RunStatus.Queued ? queued.findIndex((r) => r.id === run.id) + 1 : undefined,
      canResume: resumable && !actionReason && !isAwaitingPlanApproval(run) && run.dag?.phase !== 'draft',
      canRestart: RESUMABLE_RUN_STATUSES.includes(run.status) && !actionReason,
      actionReason,
    };
  }
}
