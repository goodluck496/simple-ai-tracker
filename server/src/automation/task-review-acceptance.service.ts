import {
  ACTIVE_RUN_STATUSES,
  MergePolicy,
  RESUMABLE_RUN_STATUSES,
  RunStatus,
  WRITABLE_AGENT_ROLES,
  type AgentRun,
  type AutomationSettings,
  type IntegrationInfo,
} from '../../../shared/automation/contracts.js';
import { RunBudget } from '../../../shared/automation/budget.js';
import { PipelinePolicy } from '../../../shared/automation/pipeline-policy.js';
import { ProjectAction, type PreviewPatchState, type TaskReviewState } from '../../../shared/automation/project.js';
import { RunPhase } from '../../../shared/automation/queue.js';
import { WorkflowNodeStatus } from '../../../shared/automation/workflow-graph.js';
import { WorkflowEngine } from '../../../shared/automation/workflow-engine.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import { TrackerError } from '../core/errors.js';
import type { Clock, TaskService } from '../services/task-service.js';
import { canPreviewPatch, isAwaitingPlanApproval, ownedRun, publicRun, requireRun, stoppedRework } from './automation-shared.js';
import { checkBelongsToRun, checkFingerprint } from './check-evidence.js';
import { verifyRefs } from './improvement-metrics.js';
import type { ProjectRequests } from './project-requests.js';
import type { AgentRunRepository } from './run-repository.js';

export interface TaskReviewAcceptanceDeps {
  readonly runs: AgentRunRepository;
  readonly tasks: TaskService;
  readonly clock: Clock;
  readonly projects: () => ProjectRequests;
  readonly settings: () => Promise<AutomationSettings>;
  readonly createRun: (taskId: string, draft?: unknown, previous?: AgentRun, persistSettings?: boolean) => Promise<AgentRun>;
  readonly resume: (id: string) => Promise<AgentRun>;
  readonly cleanup: (id: string, discard?: boolean) => Promise<unknown>;
  readonly recordFailure: (
    run: AgentRun,
    eventId: number,
    at: string,
    fact: string,
    technicalRejection: boolean,
    sha?: string,
    attempt?: number,
  ) => Promise<void>;
  /** SAT-99: подтверждение предложения исследования рынка при ручной приёмке плана. */
  readonly approveMarketResearch?: (input: unknown, reviewKey: unknown) => Promise<{ taskId: string }>;
  readonly reviewMarketResearch?: (input: unknown) => { proposal: unknown; reviewKey: string };
}

export class TaskReviewAcceptanceService {
  public constructor(private readonly deps: TaskReviewAcceptanceDeps) {}

  /** SAT-99: план исследования рынка приходит как JSON, а не как текст. */
  private static parseResearchPlan(plan: string): unknown {
    try { return JSON.parse(plan); }
    catch { throw new TrackerError('VALIDATION_FAILED', 'Предложение должно содержать JSON эксперимента.'); }
  }

  public async integration(id: string, token: string, input: unknown): Promise<void> {
    await this.deps.runs.db.transaction(async () => {
      const now = this.deps.clock.now();
      const run = await ownedRun(this.deps.runs, this.deps.projects(), this.deps.tasks, now, id, token);
      const value = input as IntegrationInfo;
      if (
        run.status !== RunStatus.Integrating
        || !value
        || !['preparing', 'resolving', 'checking', 'ready', 'publishing', 'merged', 'blocked'].includes(value.state)
        || value.sourceSha !== run.commitSha
        || !/^[a-f0-9]{40,64}$/.test(value.baseSha)
        || (value.candidateSha !== undefined && !/^[a-f0-9]{40,64}$/.test(value.candidateSha))
        || value.targetBranch !== run.settings.baseBranch
        || typeof value.worktreePath !== 'string'
        || value.worktreePath.length > 2048
        || !Number.isInteger(value.attempt)
        || value.attempt < 1
        || (!run.trustedExecution && value.attempt > (run.settings.maxMergeAttempts ?? 2))
      ) {
        throw new TrackerError('VALIDATION_FAILED', 'Invalid integration metadata.');
      }
      if ((value.state === 'ready' || value.state === 'publishing') && !value.candidateSha) {
        throw new TrackerError('VALIDATION_FAILED', 'Verified candidate SHA is required.');
      }
      const checkIds = value.checkIds;
      if (
        checkIds !== undefined
        && (!Array.isArray(checkIds) || !value.candidateSha
          || value.checkFingerprint !== checkFingerprint(run.settings.checks)
          || !verifyRefs((await this.deps.runs.checks(id)), checkIds, run, 'candidate', value.candidateSha, run.stage, value.attempt))
      ) {
        throw new TrackerError('VALIDATION_FAILED', 'Candidate check evidence does not match the verified SHA and command set.');
      }
      await this.deps.runs.save({
        ...run,
        phase: RunPhase.Merge,
        phaseStartedAt: run.phase === RunPhase.Merge ? run.phaseStartedAt : now,
        budgetElapsedMs: RunBudget.elapsed(run, Date.parse(now)),
        budgetUpdatedAt: now,
        integration: {
          state: value.state,
          sourceSha: value.sourceSha,
          baseSha: value.baseSha,
          candidateSha: value.candidateSha,
          targetBranch: value.targetBranch,
          worktreePath: value.worktreePath,
          attempt: value.attempt,
          noChanges: !!value.noChanges,
          checkIds,
          checkFingerprint: checkIds ? value.checkFingerprint : undefined,
          error: typeof value.error === 'string' ? value.error.slice(0, 3000) : undefined,
        },
      });
      const eventId = await this.deps.runs.event(id, 'integration', `${value.state}: ${value.targetBranch} · ${value.candidateSha ?? value.baseSha}`, now);
      if (value.state === 'blocked') {
        await this.deps.recordFailure(run, eventId, now, 'Интеграция остановлена.', false, value.candidateSha, value.attempt);
      }
    });
  }

  public async acceptManually(id: string): Promise<AgentRun> {
    return await this.deps.runs.db.transaction(async () => {
      const run = await requireRun(this.deps.runs, this.deps.projects(), id);
      if (run.manualAcceptance?.sha === run.commitSha && run.status === RunStatus.Review) return publicRun(run);
      const task = await this.deps.tasks.getTaskCard(run.taskId);
      if (
        !RESUMABLE_RUN_STATUSES.includes(run.status) || !run.commitSha || !run.checkout || run.cleanup
        || task.status === TaskStatus.Done || task.openQuestionsCount
        || (await this.deps.runs.list(run.taskId)).some(other => other.id !== run.id && ACTIVE_RUN_STATUSES.includes(other.status))
      ) {
        throw new TrackerError('CONFLICT', 'Для ручной приёмки нужен остановленный запуск с сохранённым результатом и отвеченными вопросами.');
      }
      const planApproval = isAwaitingPlanApproval(run);
      if (planApproval && !task.plan) throw new TrackerError('CONFLICT', 'В карточке нет плана для согласования.');
      // SAT-99: согласование плана маршрута исследования рынка создаёт ровно одну карточку-эксперимент.
      if (planApproval && task.plan && WorkflowEngine.resolveGraph(run.settings).id === 'preset-market-research') {
        const reviewed = this.deps.reviewMarketResearch!(TaskReviewAcceptanceService.parseResearchPlan(task.plan.content));
        const card = await this.deps.approveMarketResearch!(reviewed.proposal, reviewed.reviewKey);
        await this.deps.tasks.addComment({ id: task.id, text: `Согласованный эксперимент: ${card.taskId}`, actor: 'user' });
      }
      if (planApproval && task.status !== TaskStatus.Ready) {
        await this.deps.tasks.setStatus({ id: task.id, status: TaskStatus.Ready, actor: 'user' });
      }
      if (!planApproval && task.status !== TaskStatus.Review) {
        if (task.status !== TaskStatus.InProgress && task.status !== TaskStatus.Testing) {
          await this.deps.tasks.setStatus({ id: task.id, status: TaskStatus.InProgress, actor: 'user' });
        }
        if ((await this.deps.tasks.getTaskCard(task.id)).status === TaskStatus.InProgress) {
          await this.deps.tasks.setStatus({ id: task.id, status: TaskStatus.Testing, actor: 'user' });
        }
        await this.deps.tasks.setStatus({ id: task.id, status: TaskStatus.Review, actor: 'user' });
      }
      const now = this.deps.clock.now();
      const summary = planApproval
        ? 'План согласован пользователем. Карточка готова к запуску реализации.'
        : 'Результат проверен и принят пользователем вручную. Замечания и непройденные этапы агентов сохранены в журнале.';
      const updated: AgentRun = {
        ...run, status: RunStatus.Review, manualAcceptance: { at: now, sha: run.commitSha, stage: run.stage },
        summary, acceptedSha: undefined, updatedAt: now, finishedAt: now, workerId: null, leaseToken: null,
        leaseUntil: null, proposedFix: null, retryCurrentStage: undefined,
      };
      if (planApproval && run.workflowState) {
        const { activeNodeId, trace } = run.workflowState;
        updated.workflowState = {
          ...run.workflowState, activeNodeId: null, activeEdgeId: null,
          nodeProgressPercent: 100, nodeStatus: WorkflowNodeStatus.Passed,
          trace: trace.map((entry, index) => index === trace.length - 1 && entry.nodeId === activeNodeId
            ? { ...entry, status: WorkflowNodeStatus.Passed, finishedAt: now, summary } : entry),
        };
      }
      await this.deps.tasks.addComment({ id: task.id, text: `${summary} Коммит: ${run.commitSha}. Запуск: ${run.id}.`, actor: 'user' });
      await this.deps.runs.restore(id);
      await this.deps.runs.save(updated);
      await this.deps.runs.event(id, 'manual_acceptance', summary, now);
      return publicRun(updated);
    });
  }

  public async reviewTask(taskId: string, decision: 'accept' | 'rework', feedback?: unknown): Promise<AgentRun> {
    return await this.deps.runs.db.transaction(async () => {
      const projects = this.deps.projects();
      const task = await this.deps.tasks.getTaskCard(taskId);
      const run = (await this.deps.runs.list(taskId))[0];
      const patch = run && (await projects.previewPatchState(run.id)).status;
      if (
        run && decision === 'accept'
        && (patch === 'rolling_back_for_merge'
          || (run.acceptedSha && run.acceptedSha === run.commitSha && (run.status === RunStatus.Queued || run.status === RunStatus.Integrating)))
      ) {
        return publicRun(run);
      }
      if (patch && patch !== 'idle' && patch !== 'applied') throw new TrackerError('CONFLICT', 'Операция с патчем уже выполняется.');
      if (patch === 'applied' && decision === 'rework') throw new TrackerError('CONFLICT', 'Сначала откатите патч проверки.');
      if (
        decision === 'accept' && run?.acceptedSha === run?.commitSha && run?.acceptedSha
        && RESUMABLE_RUN_STATUSES.includes(run.status) && run.stage >= run.settings.pipeline.length
      ) {
        return await this.deps.resume(run.id);
      }
      if (
        decision === 'rework' && run && task.status === TaskStatus.InProgress && stoppedRework(run)
        && !task.openQuestionsCount && !(await this.deps.runs.hasActive(taskId))
      ) {
        if (typeof feedback !== 'string' || !feedback.trim()) throw new TrackerError('VALIDATION_FAILED', 'Опишите, что нужно исправить.');
        const now = this.deps.clock.now();
        const reason = RunBudget.reason(run, Date.parse(now), true);
        if (reason) throw new TrackerError('CONFLICT', reason);
        await this.deps.tasks.addComment({ id: taskId, text: feedback.trim(), actor: 'user' });
        const attempted = run.usageAttempts?.some(attempt => attempt.stage === run.stage && attempt.revision === run.revision);
        const updated: AgentRun = {
          ...run, status: RunStatus.Queued, reviewFeedback: feedback.trim(), summary: feedback.trim(),
          revision: run.revision + (attempted ? 1 : 0), stageMemory: undefined, proposedFix: null,
          leaseToken: null, workerId: null, leaseUntil: null, finishedAt: undefined, updatedAt: now,
        };
        await this.deps.runs.restore(run.id);
        await this.deps.runs.save(updated);
        await this.deps.runs.event(run.id, 'resumed', 'Остановленная доработка продолжена с обновлённым замечанием.', now);
        return publicRun(updated);
      }
      if (task.status === TaskStatus.Review && run?.status === RunStatus.Merged && !task.openQuestionsCount && !(await this.deps.runs.hasActive(taskId))) {
        if (decision === 'accept') {
          await this.acceptMergedDagChildren(run);
          await this.deps.tasks.setStatus({ id: taskId, status: TaskStatus.Done, actor: 'user' });
          return publicRun(run);
        }
        if (typeof feedback !== 'string' || !feedback.trim()) throw new TrackerError('VALIDATION_FAILED', 'Опишите, что нужно исправить.');
        const stage = run.feature?.finalDeveloperStage ?? run.settings.pipeline.findIndex(agentId =>
          run.settings.agents.some(agent => agent.id === agentId && WRITABLE_AGENT_ROLES.includes(agent.role)));
        if (stage < 0) throw new TrackerError('CONFLICT', 'В запуске нет этапа для доработки.');
        await this.deps.tasks.setStatus({ id: taskId, status: TaskStatus.Ready, actor: 'user', comment: feedback.trim() });
        const pipeline = run.settings.pipeline.slice(stage);
        const continuation = await this.deps.createRun(taskId, { ...run.settings, pipeline }, undefined, false);
        const updated = { ...continuation, restartedFromId: run.id, summary: feedback.trim(), reviewFeedback: feedback.trim() };
        await this.deps.runs.save(updated);
        await this.deps.runs.event(updated.id, 'resumed', 'Доработка ранее слитого результата от текущей базовой ветки.', this.deps.clock.now());
        return publicRun(updated);
      }
      if (
        task.status !== TaskStatus.Review || !run || run.status !== RunStatus.Review || !run.checkout || run.cleanup
        || !run.commitSha || (!run.settings.workflowGraph && run.stage < run.settings.pipeline.length && run.manualAcceptance?.sha !== run.commitSha)
        || !PipelinePolicy.writes(run.settings) || task.openQuestionsCount || (await this.deps.runs.hasActive(taskId))
      ) {
        throw new TrackerError('CONFLICT', 'Нет завершённого агентского запуска, ожидающего приёмки.');
      }
      if (run.routing && run.routing.sourceDescription !== ((await this.deps.tasks.getTaskCard(taskId)).description ?? '')) {
        throw new TrackerError('VALIDATION_FAILED', 'Requirements changed after routing; resume the run to refresh routing in the saved worktree.');
      }
      const now = this.deps.clock.now();
      let updated: AgentRun = {
        ...run, status: RunStatus.Queued, finishedAt: undefined, updatedAt: now,
        workerId: null, leaseUntil: null, leaseToken: null, proposedFix: null,
      };
      if (decision === 'accept') {
        if (patch === 'applied') {
          await projects.enqueue({
            action: ProjectAction.PreviewPatch,
            path: run.checkout.repositoryRoot,
            previewPatch: { runId: run.id, head: run.commitSha, branch: run.settings.baseBranch, rollback: true, acceptAfterRollback: true },
          }, true);
          return publicRun(run);
        }
        updated = {
          ...updated,
          settings: { ...run.settings, mergePolicy: MergePolicy.Local },
          stage: run.settings.pipeline.length,
          acceptedSha: run.commitSha,
          summary: 'Результат принят пользователем. Ожидает слияния.',
        };
      } else {
        if (typeof feedback !== 'string' || !feedback.trim()) throw new TrackerError('VALIDATION_FAILED', 'Опишите, что нужно исправить.');
        const stage = run.feature?.finalDeveloperStage ?? run.settings.pipeline.findIndex(agentId =>
          run.settings.agents.some(agent => agent.id === agentId && WRITABLE_AGENT_ROLES.includes(agent.role)));
        if (stage < 0) throw new TrackerError('CONFLICT', 'В запуске нет этапа для доработки.');
        const budgetReason = RunBudget.reason(run, Date.parse(now), true);
        if (budgetReason) throw new TrackerError('CONFLICT', budgetReason);
        await this.deps.tasks.setStatus({ id: taskId, status: TaskStatus.InProgress, actor: 'user', comment: feedback.trim() });
        updated = {
          ...updated, manualAcceptance: undefined, acceptedSha: undefined, stage,
          revision: run.revision + 1, stageMemory: undefined, summary: feedback.trim(), reviewFeedback: feedback.trim(),
        };
      }
      await this.deps.runs.restore(run.id);
      await this.deps.runs.save(updated);
      await this.deps.runs.event(run.id, 'resumed', decision === 'accept' ? updated.summary : 'Пользователь вернул задачу на доработку в прежней ветке.', now);
      return publicRun(updated);
    });
  }

  public async merged(id: string, token: string): Promise<void> {
    await this.deps.runs.db.transaction(async () => {
      const now = this.deps.clock.now();
      const run = await ownedRun(this.deps.runs, this.deps.projects(), this.deps.tasks, now, id, token);
      if (run.status !== RunStatus.Integrating || run.integration?.state !== 'publishing') {
        throw new TrackerError('CONFLICT', 'Merge publication is not owned by this worker.');
      }
      if (run.mergeReviewRequired) await this.deps.tasks.setStatus({ id: run.taskId, status: TaskStatus.Review, actor: 'agent' });
      const accepted = run.acceptedSha === run.commitSha && !!run.acceptedSha;
      if (accepted && (await this.deps.tasks.getTaskCard(run.taskId)).status === TaskStatus.Review) {
        await this.acceptMergedDagChildren(run);
        await this.deps.tasks.setStatus({ id: run.taskId, status: TaskStatus.Done, actor: 'user' });
      }
      const evidence = `${run.branch}@${run.commitSha} -> ${run.integration.targetBranch}@${run.integration.candidateSha}`;
      await this.deps.runs.save({
        ...run,
        budgetElapsedMs: RunBudget.elapsed(run, Date.parse(now)),
        budgetUpdatedAt: now,
        ...(run.workflowState ? { workflowState: { ...run.workflowState, activeNodeId: null, activeEdgeId: null, nodeProgressPercent: 100, nodeStatus: WorkflowNodeStatus.Passed } } : {}),
        summary: `Squash merged: ${evidence}`,
        integration: { ...run.integration, state: 'merged' },
        status: RunStatus.Merged,
        leaseToken: null,
        updatedAt: now,
        finishedAt: now,
      });
      await this.deps.runs.event(id, 'merged', evidence, now);
      await this.deps.tasks.addComment({ id: run.taskId, text: `[AUTOMATION MERGED] ${evidence}. Integration completed.`, actor: 'agent' });
    });
    try {
      await this.deps.cleanup(id);
    } catch (error) {
      const run = await requireRun(this.deps.runs, this.deps.projects(), id);
      await this.deps.runs.save({ ...run, cleanup: { state: 'failed', error: String(error) } });
    }
  }

  /** User acceptance of a published parent also accepts the exact results delivered into it. */
  private async acceptMergedDagChildren(parent: AgentRun, visited = new Set<string>()): Promise<void> {
    if (visited.has(parent.id) || parent.dag?.phase !== 'completed') return;
    visited.add(parent.id);
    for (const node of parent.dag.nodes) {
      if (node.status !== 'merged' || !node.taskId || !node.childRunId || !node.sourceSha || !node.mergedSha) continue;
      const child = await this.deps.runs.get(node.childRunId);
      if (!child || child.taskId !== node.taskId || child.dagParentRunId !== parent.id
        || child.dagNodeKey !== node.key || child.status !== RunStatus.Merged || child.commitSha !== node.sourceSha) continue;
      const task = await this.deps.tasks.getTaskCard(node.taskId);
      if (task.parentId !== parent.taskId || task.openQuestionsCount || (await this.deps.runs.hasActive(task.id))
        || (await this.deps.runs.taskHistory(task.id)).some(run => run.id !== child.id && run.createdAt > child.createdAt)) continue;
      if (task.status !== TaskStatus.Review && task.status !== TaskStatus.Done) continue;
      await this.acceptMergedDagChildren(child, visited);
      if (task.status === TaskStatus.Done) continue;
      await this.deps.tasks.setStatus({ id: task.id, status: TaskStatus.Done, actor: 'user',
        comment: `Принято в составе родительской задачи ${parent.taskId}: результат ${node.sourceSha} включён в ${node.mergedSha}.` });
    }
  }

  public async requestDiff(id: string, wholeRun: boolean) {
    const projects = this.deps.projects();
    const run = await requireRun(this.deps.runs, projects, id);
    const head = run.commitSha;
    const base = wholeRun ? run.checkout?.baseSha : undefined;
    if (!head || (wholeRun && !base)) throw new TrackerError('CONFLICT', 'Для этого сравнения пока нет сохранённых коммитов.');
    return await projects.enqueue({ action: ProjectAction.Diff, path: run.checkout?.repositoryRoot ?? run.settings.repositoryPath, diff: { head, base } }, true);
  }

  public async requestPreviewPatch(taskId: string, rollback: boolean, deploy = false, runId?: string) {
    return await this.deps.runs.db.transaction(async () => {
      const projects = this.deps.projects();
      const run = runId ? (await requireRun(this.deps.runs, projects, runId)) : (await this.deps.runs.list(taskId))[0];
      if (!run || run.taskId !== taskId || !run.commitSha || !run.checkout || (!rollback && !(await canPreviewPatch(this.deps.runs, this.deps.tasks, run)))) {
        throw new TrackerError('CONFLICT', 'Для примерки нужен остановленный запуск с сохранённым коммитом и рабочей копией.');
      }
      const configured = await this.deps.settings();
      const deploymentSettings = configured.repositoryPath === run.settings.repositoryPath ? configured : run.settings;
      const deployment = deploy ? deploymentSettings.postOperations : undefined;
      if (deploy && !deployment?.length) throw new TrackerError('VALIDATION_FAILED', 'Настройте команды в «Проект и проверки → Пост-операции».');
      if ((await projects.previewPatchPending(run.id))) throw new TrackerError('CONFLICT', 'Операция с патчем уже выполняется.');
      if (!rollback && (await projects.hasPreviewPatch(run.id))) throw new TrackerError('CONFLICT', 'Патч уже примеряется или накатан.');
      return await projects.enqueue({
        action: ProjectAction.PreviewPatch,
        path: run.checkout.repositoryRoot,
        previewPatch: {
          runId: run.id, head: run.commitSha, branch: run.settings.baseBranch, rollback, deployment,
          ...(deploy ? { deploymentProject: run.settings.repositoryPath } : {}),
        },
      }, true);
    });
  }

  public async taskReviewState(taskId: string): Promise<TaskReviewState> {
    return await this.deps.runs.db.transaction(async () => {
      const task = await this.deps.tasks.getTaskCard(taskId);
      const [run] = task.status === TaskStatus.Done ? (await this.deps.runs.history(taskId, 1)) : (await this.deps.runs.list(taskId, 1));
      const patch: PreviewPatchState = run ? (await this.deps.projects().previewPatchState(run.id)) : { status: 'idle' };
      const canResumeRework = task.status === TaskStatus.InProgress && !task.openQuestionsCount && !!run
        && stoppedRework(run) && !(await this.deps.runs.hasActive(taskId));
      let acceptance: TaskReviewState['acceptance'] = null;
      if (run?.acceptedSha && run.acceptedSha === run.commitSha && run.status !== RunStatus.Review
        && (run.status !== RunStatus.Merged || task.status === TaskStatus.Done)) {
        const integration = run.integration;
        acceptance = {
          runId: run.id, status: run.status, summary: run.summary, phase: run.phase,
          targetBranch: run.settings.baseBranch, integrationState: integration?.state, candidateSha: integration?.candidateSha,
        };
        if (run.status === RunStatus.Integrating && integration?.state === 'checking' && integration.candidateSha) {
          const passed = (await this.deps.runs.checks(run.id)).filter(check => check.phase === 'candidate'
            && check.sha === integration.candidateSha && check.attempt === integration.attempt
            && check.outcome.kind === 'exit' && check.outcome.code === 0 && checkBelongsToRun(check, run));
          acceptance.checks = { passed: new Set(passed.map(check => check.position)).size, total: run.settings.checks.length };
        }
      }
      return { taskStatus: task.status, patch, active: patch.status !== 'idle', canResumeRework, acceptance };
    });
  }
}
