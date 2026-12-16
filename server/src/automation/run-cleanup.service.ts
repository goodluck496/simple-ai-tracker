import { ACTIVE_RUN_STATUSES, RunStatus } from '../../../shared/automation/contracts.js';
import { ProjectAction, type ProjectResult } from '../../../shared/automation/project.js';
import { TrackerError } from '../core/errors.js';
import type { Clock, TaskService } from '../services/task-service.js';
import { requireRun } from './automation-shared.js';
import type { ProjectRequests } from './project-requests.js';
import type { AgentRunRepository } from './run-repository.js';

export interface RunCleanupDeps {
  readonly runs: AgentRunRepository;
  readonly tasks: TaskService;
  readonly clock: Clock;
  readonly workspace: string;
  readonly projects: () => ProjectRequests;
  readonly reviewTaskAccept: (taskId: string) => Promise<void>;
}

export class RunCleanupService {
  public constructor(private readonly deps: RunCleanupDeps) {}

  public async cleanup(id: string, discard = false) {
    return await this.deps.runs.db.transaction(async () => {
      const projects = this.deps.projects();
      const run = await requireRun(this.deps.runs, projects, id);
      if (ACTIVE_RUN_STATUSES.includes(run.status)) throw new TrackerError('CONFLICT', 'Сначала остановите запуск.');
      if (run.cleanup?.state === 'completed') return run.cleanup;
      if (run.cleanup?.state === 'queued') {
        const job = await projects.get(run.cleanup.requestId!);
        if (job.status === 'queued' || job.status === 'running') return run.cleanup;
      }
      if (!run.checkout && !run.attemptStartedAt) {
        const cleanup = { state: 'completed' as const, result: { paths: [], branches: [], retainedBranches: [] } };
        await this.deps.runs.save({ ...run, cleanup });
        return cleanup;
      }
      if (run.status !== RunStatus.Merged && !discard) {
        throw new TrackerError('CONFLICT', 'Запуск не слит автоматически. Подтвердите удаление неперенесённых изменений.');
      }
      const workspace = this.deps.workspace;
      const request = await projects.enqueue({
        action: ProjectAction.Cleanup,
        path: run.settings.repositoryPath,
        cleanup: {
          runId: run.id,
          workspace,
          repository: run.checkout?.repositoryRoot ?? run.settings.repositoryPath,
          directory: run.checkout?.worktreePath,
          baseBranch: run.settings.baseBranch,
          sourceSha: run.commitSha ?? undefined,
          candidateSha: run.integration?.candidateSha,
          children: run.feature?.children.map(c => ({ key: c.key, sourceSha: c.sourceSha, mergedSha: c.mergedSha })) ?? [],
          merged: run.status === RunStatus.Merged,
          discard,
        },
      }, true);
      const cleanup = { state: 'queued' as const, requestId: request.id };
      await this.deps.runs.save({ ...run, cleanup });
      await this.deps.runs.event(id, 'cleanup', 'Очистка рабочих копий поставлена в очередь host worker.', this.deps.clock.now());
      return cleanup;
    });
  }

  public async completeHost(id: string, token: string, result?: ProjectResult, error?: string): Promise<void> {
    await this.deps.runs.db.transaction(async () => {
      const projects = this.deps.projects();
      const request = await projects.get(id);
      await projects.complete(id, token, result, error, async patch => {
        const run = await requireRun(this.deps.runs, projects, patch.runId);
        if (run.commitSha !== patch.head || run.status !== RunStatus.Review || (await this.deps.runs.list(run.taskId))[0]?.id !== run.id) {
          throw new TrackerError('CONFLICT', 'Проверяемый запуск изменился. Откройте актуальный результат.');
        }
        await this.deps.reviewTaskAccept(run.taskId);
      });
      if (request.action !== ProjectAction.Cleanup || !request.cleanup) return;
      const run = await requireRun(this.deps.runs, projects, request.cleanup.runId);
      if (run.cleanup?.requestId !== id) throw new TrackerError('CONFLICT', 'Устаревший результат очистки.');
      const failure = error ?? (!result?.cleanup ? 'Worker не подтвердил очистку.' : undefined);
      await this.deps.runs.save({
        ...run,
        cleanup: { state: failure ? 'failed' : 'completed', requestId: id, error: failure, result: result?.cleanup },
      });
      await this.deps.runs.event(
        run.id,
        'cleanup',
        failure ? `Очистка не завершена: ${failure}` : 'Временные рабочие копии очищены; история и отчёты сохранены.',
        this.deps.clock.now(),
      );
      if (!failure) await this.deps.runs.archive(run.id, this.deps.clock.now());
    });
  }

  public async deleteRun(id: string, force = false): Promise<void> {
    await this.deps.runs.db.transaction(async () => {
      const run = await this.deps.runs.get(id);
      if (!run) return;
      if (ACTIVE_RUN_STATUSES.includes(run.status)) throw new TrackerError('CONFLICT', 'Активный запуск нельзя удалить.');
      if (!force && (run.checkout || run.attemptStartedAt) && run.cleanup?.state !== 'completed') {
        throw new TrackerError('CONFLICT', 'Сначала очистите рабочую копию. История пока сохранена.');
      }
      if (run.cleanup?.requestId) {
        try {
          const projects = this.deps.projects();
          const req = await projects.get(run.cleanup.requestId);
          if (req && (req.status === 'queued' || req.status === 'running')) {
            await projects.complete(run.cleanup.requestId, req.token ?? '', undefined, 'Запуск удален пользователем.');
          }
        } catch { /* Ignore already-completed or missing cleanup request */ }
      }
      const retained = run.cleanup?.result?.retainedBranches ?? [];
      await this.deps.tasks.addComment({
        id: run.taskId,
        text: `История запуска ${id} удалена пользователем. Карточка и отчёты сохранены.${retained.length ? ` Сохранённые ветки: ${retained.join(', ')}.` : ''}`,
        kind: 'note',
        actor: 'agent',
      });
      await this.deps.runs.delete(id);
    });
  }
}
