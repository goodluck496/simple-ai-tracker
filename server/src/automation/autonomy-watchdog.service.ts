import {
  AUTOMATION_START_TASK_STATUSES,
  RunStatus,
  type AgentRun,
  type AutomationSettings,
  type AutonomySafetyStatus,
} from '../../../shared/automation/contracts.js';
import { WorkflowNodeStatus } from '../../../shared/automation/workflow-graph.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import type { Clock, TaskService } from '../services/task-service.js';
import { AutonomyGuard } from './autonomy-guard.js';
import type { ProjectTeamSettings } from './base-team.js';
import type { AgentRunRepository } from './run-repository.js';

export interface AutonomyWatchdogDeps {
  readonly runs: AgentRunRepository;
  readonly tasks: TaskService;
  readonly clock: Clock;
  readonly projectTeam: ProjectTeamSettings;
  readonly settings: () => Promise<AutomationSettings>;
  readonly activeTaskIds: () => Promise<string[]>;
  readonly enqueue: (taskId: string, draft?: unknown, persistSettings?: boolean) => Promise<AgentRun | undefined>;
}

export class AutonomyWatchdogService {
  public constructor(private readonly deps: AutonomyWatchdogDeps) {}

  public async autonomySafetyStatus(): Promise<AutonomySafetyStatus> {
    return AutonomyGuard.evaluate((await this.deps.settings()), (await this.deps.runs.list()), this.deps.clock.now());
  }

  public async resetCircuitBreaker(): Promise<AutonomySafetyStatus> {
    const current = await this.deps.settings();
    if (current.autonomySafety?.paused || current.autonomySafety?.pauseReason) {
      await this.deps.projectTeam.save({
        ...current,
        autonomySafety: {
          ...current.autonomySafety,
          paused: false,
          pauseReason: undefined,
        },
      });
    }
    return await this.autonomySafetyStatus();
  }

  public async runWatchdog(automatic = false): Promise<{ requeued: string[]; failed: string[] }> {
    const settings = await this.deps.settings();
    const staleMinutes = settings.autonomySafety?.watchdogStaleMinutes ?? 0;
    if (staleMinutes <= 0) return { requeued: [], failed: [] };
    const maxRecoveries = settings.autonomySafety?.watchdogMaxRecoveries ?? 1;
    const now = this.deps.clock.now();
    const candidates = automatic
      ? (await this.deps.runs.running()).filter(run => run.status === RunStatus.Running)
      : (await this.deps.runs.list());
    const stale = AutonomyGuard.findStaleRuns(candidates, staleMinutes, now);
    const requeued: string[] = [];
    const failed: string[] = [];

    for (const run of stale) {
      const recoveries = (run.watchdogRecoveries ?? 0) + 1;
      if (recoveries <= maxRecoveries) {
        await this.deps.runs.save({
          ...run,
          status: RunStatus.Queued,
          workerId: null,
          leaseToken: null,
          leaseUntil: null,
          updatedAt: now,
          progressAt: now,
          watchdogRecoveries: recoveries,
          lastMessage: `Watchdog: запуск перезапущен в очередь после простоя > ${staleMinutes} мин (попытка ${recoveries}/${maxRecoveries}).`,
        });
        await this.deps.runs.event(run.id, 'watchdog_requeue', `Watchdog вернул зависший запуск в очередь (простой > ${staleMinutes} мин, попытка ${recoveries}/${maxRecoveries}).`, now);
        requeued.push(run.id);
      } else {
        await this.deps.runs.save({
          ...run,
          status: RunStatus.Failed,
          workerId: null,
          leaseToken: null,
          leaseUntil: null,
          updatedAt: now,
          finishedAt: now,
          watchdogRecoveries: recoveries,
          summary: `Watchdog: запуск остановлен из-за зависания без прогресса > ${staleMinutes} мин (исчерпаны повторы ${maxRecoveries}).`,
          ...(run.workflowState ? { workflowState: { ...run.workflowState, nodeStatus: WorkflowNodeStatus.Failed } } : {}),
        });
        await this.deps.runs.event(run.id, 'watchdog_failed', `Watchdog остановил зависший запуск после ${maxRecoveries} перезапусков.`, now);
        failed.push(run.id);
      }
    }
    return { requeued, failed };
  }

  public async handleTaskChanged(taskId: string, reason: 'status' | 'update'): Promise<AgentRun[]> {
    const settings = await this.deps.settings();
    const policy = settings.autoEnqueue;
    if (!policy?.enabled) return [];

    const safety = AutonomyGuard.evaluate(settings, (await this.deps.runs.list()), this.deps.clock.now());
    if (!safety.allowed) {
      if (safety.tripped === 'circuit_breaker' && !settings.autonomySafety?.paused) {
        await this.deps.projectTeam.save({
          ...settings,
          autonomySafety: {
            ...settings.autonomySafety,
            paused: true,
            pauseReason: safety.reason,
          },
        });
      }
      return [];
    }

    const candidates = new Set<string>();
    const card = await this.deps.tasks.getTaskCard(taskId);
    if (reason === 'status' && policy.onReady && card.status === TaskStatus.Ready) {
      candidates.add(taskId);
    }
    if (policy.triggerTag && card.tags.some(t => (typeof t === 'string' ? t : t.name).toLowerCase() === policy.triggerTag!.toLowerCase())) {
      candidates.add(taskId);
    }
    if (reason === 'status' && policy.onUnblocked && card.status === TaskStatus.Done) {
      for (const link of card.links) {
        if (link.relation === 'blocks') candidates.add(link.linkedTaskId);
      }
      const dependents = await this.deps.runs.db.prepare(`SELECT task_id FROM task_links WHERE linked_task_id = ? AND relation = 'blocked_by'`)
        .all<{ task_id: string }>([taskId]);
      for (const row of dependents) candidates.add(row.task_id);
    }

    const enqueued: AgentRun[] = [];
    for (const candidateId of candidates) {
      const target = await this.deps.tasks.getTaskCard(candidateId);
      if (!AUTOMATION_START_TASK_STATUSES.includes(target.status)) continue;
      if (target.openQuestionsCount > 0) continue;
      if ((await this.hasOpenBlockers(candidateId))) continue;
      if ((await this.deps.activeTaskIds()).includes(candidateId)) continue;
      try {
        const run = await this.deps.enqueue(candidateId, undefined, false);
        if (run) enqueued.push(run);
      } catch {
        // Skip silently when task/pipeline is not ready or preflight failed.
      }
    }
    return enqueued;
  }

  private async hasOpenBlockers(taskId: string): Promise<boolean> {
    const blockers = await this.deps.runs.db.prepare(`SELECT l.linked_task_id AS id, t.status FROM task_links l
      JOIN tasks t ON t.id = l.linked_task_id WHERE l.task_id = ? AND l.relation = 'blocked_by'`)
      .all<{ id: string; status: string }>([taskId]);
    return blockers.some(b => b.status !== TaskStatus.Done);
  }
}
