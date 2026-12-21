import { indexUsageJournal } from './usage-journal.js';
import { AgentContexts } from './agent-context.js';
import {
  MergePolicy,
  RESUMABLE_RUN_STATUSES,
  type AgentOutcome,
  type AgentRun,
  type AutomationSettings,
  type AutonomySafetyStatus,
  type ProposedFix,
  type SaboteurRunState,
} from '../../../shared/automation/contracts.js';
import type { ImprovementPeriod, StageAuditRecord } from '../../../shared/automation/improvement-metrics.js';
import type { ProjectResult, TaskReviewState } from '../../../shared/automation/project.js';
import type { QueueSnapshot, RunPhase } from '../../../shared/automation/queue.js';
import type { StageMemory } from '../../../shared/automation/stage-note.js';
import type { WorkflowNodeReceipt, WorkflowNodeRequest } from '../../../shared/automation/workflow-execution.js';
import type { Repositories } from '../domain/ports.js';
import type { ImageService } from '../services/image-service.js';
import { buildDecisionDiff, type DecisionDiffReport } from '../../../shared/automation/decision-diff.js';
import { TrackerError } from '../core/errors.js';
import { requireRun } from './automation-shared.js';
import { McpUsageTracker, type McpUsageMetric } from './mcp-usage.js';
import { SkillUsageTracker, type SkillUsageMetric } from './skill-usage.js';
import type { Clock, TaskService } from '../services/task-service.js';
import { AutomationConfigurationService } from './automation-configuration.service.js';
import { AutonomyWatchdogService } from './autonomy-watchdog.service.js';
import type { ProjectTeamSettings } from './base-team.js';
import { DoctorRepairService } from './doctor-repair.service.js';
import { ImprovementService } from './improvement-service.js';
import { computeLaunchSnapshotId } from './launch-preflight.js';
import type { PreflightReport } from './preflight.js';
import { ProjectRequests } from './project-requests.js';
import { RunCleanupService } from './run-cleanup.service.js';
import { RunDagService } from './run-dag.service.js';
import { RunHistoryService } from './run-history.service.js';
import { RunQueueLeaseService } from './run-queue-lease.service.js';
import type { AgentRunRepository } from './run-repository.js';
import { RunResumeService } from './run-resume.service.js';
import { AutomationSettingsValidator } from './settings.js';
import type { SkillLibrary } from './skill-library.js';
import { TaskReviewAcceptanceService } from './task-review-acceptance.service.js';
import { WorkflowReceiptHandler } from './workflow-receipt.js';
import { WorkflowStageExecutionService } from './workflow-stage-execution.service.js';

export class AutomationService {
  private readonly config: AutomationConfigurationService;
  private readonly history: RunHistoryService;
  private readonly cleanupService: RunCleanupService;
  private readonly dag: RunDagService;
  private readonly watchdog: AutonomyWatchdogService;
  private readonly queueLease: RunQueueLeaseService;
  private readonly resumeService: RunResumeService;
  private readonly doctorRepair: DoctorRepairService;
  private readonly receipts: WorkflowReceiptHandler;
  private readonly stageExecution: WorkflowStageExecutionService;
  private readonly reviewAcceptance: TaskReviewAcceptanceService;
  private readonly pendingBackgroundEnqueues = new Set<string>();

  public get projects(): ProjectRequests {
    return new ProjectRequests(this.repos.meta, this.runs.db);
  }

  public constructor(
    private readonly runs: AgentRunRepository,
    private readonly repos: Repositories,
    private readonly tasks: TaskService,
    private readonly clock: Clock,
    private readonly workspace = 'default',
    private readonly images: ImageService | undefined,
    private readonly improvements: ImprovementService,
    public readonly skillLibrary: SkillLibrary,
    public readonly projectTeam: ProjectTeamSettings,
  ) {
    const projects = () => this.projects;

    this.config = new AutomationConfigurationService({
      runs, repos, tasks, clock, workspace, skillLibrary, projectTeam, projects,
    });
    this.dag = new RunDagService({ runs, tasks, clock, projects });
    this.history = new RunHistoryService({
      runs, repos, tasks, clock, workspace, images, projects,
      expireLeases: async () => await this.queueLease.expireLeases(),
    });
    this.watchdog = new AutonomyWatchdogService({
      runs, tasks, clock, projectTeam,
      settings: async () => await this.config.settings(),
      activeTaskIds: async () => await this.history.activeTaskIds(),
      enqueue: async (taskId, draft, persist) => await this.enqueueBackgroundWithPreflight(taskId, draft, persist),
    });
    this.queueLease = new RunQueueLeaseService({
      runs, repos, tasks, clock, workspace, skillLibrary, projectTeam, projects,
      settings: async () => await this.config.settings(),
      taskTeam: async (id) => await this.config.taskTeam(id),
      activeTaskIds: async () => await this.history.activeTaskIds(),
      runWatchdog: async (automatic) => await this.watchdog.runWatchdog(automatic),
      claimReadyDagNode: async (workerId, now) => await this.dag.claimReadyDagNode(workerId, now),
      syncDagNodeState: async (parentRunId, nodeKey, patch, now) => await this.dag.syncDagNodeState(parentRunId, nodeKey, patch, now),
    });
    this.resumeService = new RunResumeService({
      runs, tasks, clock, projects,
      settings: async () => await this.config.settings(),
      syncDagNodeState: async (parentRunId, nodeKey, patch, now) => await this.dag.syncDagNodeState(parentRunId, nodeKey, patch, now),
    });
    this.doctorRepair = new DoctorRepairService({
      runs, repos, tasks, clock, workspace, improvements, projects,
      settings: async () => await this.config.settings(),
      activeTaskIds: async () => await this.history.activeTaskIds(),
      enqueue: async (taskId, draft, persist) => await this.enqueueBackgroundWithPreflight(taskId, draft, persist),
      enqueueWithPreflight: (taskId, draft, persist, options) => this.enqueueWithPreflight(taskId, draft, persist, options),
      resume: async (id, profileId, model, repair) => await this.resumeService.resume(id, profileId, model, repair),
    });
    this.receipts = new WorkflowReceiptHandler({
      runs, repos, tasks, clock, workspace, images, improvements, skillLibrary, projects,
      evaluateSelfImprovement: async (sourceTaskId) => await this.doctorRepair.evaluateSelfImprovement(sourceTaskId),
    });
    this.stageExecution = new WorkflowStageExecutionService({
      runs, tasks, clock, workspace, projects, receipts: this.receipts,
      dagFinalStage: (settings, analystStage) => this.dag.dagFinalStage(settings, analystStage),
      syncDagNodeState: async (parentRunId, nodeKey, patch, now) => await this.dag.syncDagNodeState(parentRunId, nodeKey, patch, now),
      completeDagNodeDelivery: async (parentRunId, nodeKey, sourceSha, mergedSha, now) =>
        await this.dag.completeDagNodeDelivery(parentRunId, nodeKey, sourceSha, mergedSha, now),
    });
    this.cleanupService = new RunCleanupService({
      runs, tasks, clock, workspace, projects,
      reviewTaskAccept: async (taskId) => { await this.reviewAcceptance.reviewTask(taskId, 'accept'); },
    });
    this.reviewAcceptance = new TaskReviewAcceptanceService({
      runs, tasks, clock, projects,
      settings: async () => await this.config.settings(),
      createRun: async (taskId, draft, prev, persist) => await this.queueLease.createRun(taskId, draft, prev, persist),
      resume: async (id) => await this.resumeService.resume(id),
      cleanup: async (id, discard) => await this.cleanupService.cleanup(id, discard),
      recordFailure: async (run, eventId, at, fact, tech, sha, attempt) =>
        await this.receipts.recordFailure(run, eventId, at, fact, tech, sha, attempt),
      reviewMarketResearch: (input) => this.reviewMarketResearch(input),
      approveMarketResearch: async (input, reviewKey) => await this.approveMarketResearch(input, reviewKey),
    });
  }

  public async settings(): Promise<AutomationSettings> { return await this.config.settings(); }
  public async configure(input: unknown, revision?: unknown, adopt = false): Promise<AutomationSettings> { return await this.config.configure(input, revision, adopt); }
  public async publishTeam(input: unknown, revision: unknown) { return await this.config.publishTeam(input, revision); }
  public async taskTeam(id: string, input?: unknown) { return await this.config.taskTeam(id, input); }
  public async requestProjectScript(path: unknown, script: unknown) { return await this.config.requestProjectScript(path, script); }
  public preflight(runId?: string): Promise<PreflightReport> { return this.config.preflight(runId); }
  public launchPreflight(taskId: string, draft?: unknown, options?: { probeTimeoutMs?: number; pollIntervalMs?: number; skipWorkerProbes?: boolean }) { return this.config.launchPreflight(taskId, draft, options); }

  public async autonomySafetyStatus(): Promise<AutonomySafetyStatus> { return await this.watchdog.autonomySafetyStatus(); }
  public async resetCircuitBreaker(): Promise<AutonomySafetyStatus> { return await this.watchdog.resetCircuitBreaker(); }
  public async runWatchdog(automatic = false): Promise<{ requeued: string[]; failed: string[] }> { return await this.watchdog.runWatchdog(automatic); }
  public async handleTaskChanged(taskId: string, reason: 'status' | 'update'): Promise<AgentRun[]> { return await this.watchdog.handleTaskChanged(taskId, reason); }

  public async applyImprovementProposal(input: { kind: string; causeKey?: string; title: string; rationale: string; targetId?: string; enqueueMeta?: boolean }): Promise<{ taskId: string; run?: AgentRun }> {
    return await this.doctorRepair.applyImprovementProposal(input);
  }
  public applyImprovementProposalWithPreflight(
    input: { kind: string; causeKey?: string; title: string; rationale: string; targetId?: string; enqueueMeta?: boolean },
    options?: { probeTimeoutMs?: number; pollIntervalMs?: number },
  ): Promise<{ taskId: string; run?: AgentRun }> {
    return this.doctorRepair.applyImprovementProposalWithPreflight(input, options);
  }
  public async evaluateSelfImprovement(sourceTaskId?: string): Promise<{ triggered: { taskId: string; runId?: string }[] }> {
    return await this.doctorRepair.evaluateSelfImprovement(sourceTaskId);
  }
  public evaluateSelfImprovementWithPreflight(
    sourceTaskId?: string,
    options?: { probeTimeoutMs?: number; pollIntervalMs?: number },
  ): Promise<{ triggered: { taskId: string; runId?: string }[] }> {
    return this.doctorRepair.evaluateSelfImprovementWithPreflight(sourceTaskId, options);
  }
  public diagnoseFix(id: string): Promise<ProposedFix> { return this.doctorRepair.diagnoseFix(id); }
  public applyFix(id: string): Promise<AgentRun> { return this.doctorRepair.applyFix(id); }
  public discardFix(id: string): Promise<AgentRun> { return this.doctorRepair.discardFix(id); }

  public async recordStageAudit(record: StageAuditRecord): Promise<void> { await this.history.recordStageAudit(record); }
  public async list(taskId?: string): Promise<AgentRun[]> { return await this.history.list(taskId); }
  public async archive(): Promise<AgentRun[]> { return await this.history.archive(); }
  public async hide(id: string): Promise<void> { await this.history.hide(id); }
  public async restore(id: string): Promise<void> { await this.history.restore(id); }
  public async logPage(id: string, after = 0) { return await this.history.logPage(id, after); }
  public async metrics(period: Partial<ImprovementPeriod> = {}) { return await this.history.metrics(period); }
  public async detail(id: string, eventId?: number) { return await this.history.detail(id, eventId); }
  public async decisionDiff(id: string, diffText?: string): Promise<DecisionDiffReport> {
    const run = await requireRun(this.runs, this.projects, id);
    const task = await this.tasks.getTaskCard(run.taskId);
    return buildDecisionDiff({
      run,
      diffText,
      requiresManualTest: task.requiresManualTest,
      now: this.clock.now(),
    });
  }
  public async activeTaskIds(): Promise<string[]> { return await this.history.activeTaskIds(); }
  public async queue(includeHistory?: boolean, taskId?: string): Promise<QueueSnapshot> { return await this.history.queue(includeHistory, taskId); }

  public async enqueue(taskId: string, draft?: unknown, persistSettings = true, expectedSnapshotId?: string): Promise<AgentRun> { return await this.queueLease.enqueue(taskId, draft, persistSettings, expectedSnapshotId); }
  public async enqueueBatch(taskIds: unknown, draft?: unknown, requestId?: unknown): Promise<AgentRun[]> { return await this.queueLease.enqueueBatch(taskIds, draft, requestId); }

  private async enqueueBackgroundWithPreflight(taskId: string, draft?: unknown, persistSettings = false): Promise<AgentRun | undefined> {
    if (this.pendingBackgroundEnqueues.has(taskId)) return undefined;
    const hostStatus = await this.projects.status();
    if (!hostStatus.online) {
      const task = await this.tasks.getTaskCard(taskId);
      const settings = new AutomationSettingsValidator().validate(
        draft === undefined ? (await this.config.taskTeam(taskId)).settings : draft,
      );
      const snapshotId = computeLaunchSnapshotId({
        workspaceId: this.workspace,
        task,
        settings,
        workerId: hostStatus.workerId,
        workerOnline: false,
      });
      return await this.queueLease.enqueue(taskId, draft, persistSettings, snapshotId);
    }
    this.pendingBackgroundEnqueues.add(taskId);
    void this.enqueueWithPreflight(taskId, draft, persistSettings)
      .catch(() => {
        // Swallow background preflight/enqueue errors to avoid recursive meta-runs or unhandled rejections.
      })
      .finally(() => {
        this.pendingBackgroundEnqueues.delete(taskId);
      });
    return undefined;
  }

  public async enqueueWithPreflight(
    taskId: string,
    draft?: unknown,
    persistSettings = true,
    options?: { probeTimeoutMs?: number; pollIntervalMs?: number },
  ): Promise<AgentRun> {
    const report = await this.config.launchPreflight(taskId, draft, options);
    if (!report.ok) {
      throw new TrackerError(
        'VALIDATION_FAILED',
        report.problems.join(' ') || 'Предпроверка графа завершилась с ошибкой.',
        { report },
      );
    }
    return await this.queueLease.enqueue(taskId, draft, persistSettings, report.snapshotId);
  }

  public async enqueueBatchWithPreflight(
    taskIds: unknown,
    draft?: unknown,
    requestId?: unknown,
    options?: { probeTimeoutMs?: number; pollIntervalMs?: number },
  ): Promise<AgentRun[]> {
    const existing = await this.queueLease.findBatchReceipt(taskIds, draft, requestId);
    if (existing) return existing;
    if (
      !Array.isArray(taskIds)
      || !taskIds.length
      || taskIds.some(id => typeof id !== 'string' || !id.trim())
      || new Set(taskIds).size !== taskIds.length
    ) {
      return await this.queueLease.enqueueBatch(taskIds, draft, requestId);
    }
    const snapshotIds: Record<string, string> = {};
    for (const id of taskIds as string[]) {
      const report = await this.config.launchPreflight(id, draft, options);
      if (!report.ok) {
        throw new TrackerError(
          'VALIDATION_FAILED',
          `${id}: ${report.problems.join(' ') || 'Предпроверка графа завершилась с ошибкой.'} Ни одна задача из группы не добавлена в очередь.`,
          { taskId: id, report },
        );
      }
      snapshotIds[id] = report.snapshotId;
    }
    return await this.queueLease.enqueueBatch(taskIds, draft, requestId, snapshotIds);
  }
  public async restart(id: string): Promise<AgentRun> { return await this.queueLease.restart(id); }
  public async restartWithPreflight(
    id: string,
    options?: { probeTimeoutMs?: number; pollIntervalMs?: number },
  ): Promise<AgentRun> {
    await this.queueLease.expireLeases();
    const previous = await requireRun(this.runs, this.projects, id);
    if (!RESUMABLE_RUN_STATUSES.includes(previous.status)) {
      throw new TrackerError('CONFLICT', 'Остановите текущий запуск перед повторным запуском.');
    }
    if ((await this.tasks.getTaskCard(previous.taskId)).openQuestionsCount) {
      throw new TrackerError('CONFLICT', 'Сначала ответьте на вопросы в карточке задачи.');
    }
    const integrationRestart = previous.stage >= previous.settings.pipeline.length
      && previous.settings.mergePolicy === MergePolicy.Local;
    const teamSettings = (await this.config.taskTeam(previous.taskId)).settings;
    const report = await this.config.launchPreflight(previous.taskId, teamSettings, {
      ...options,
      skipWorkerProbes: integrationRestart,
    });
    if (!report.ok) {
      throw new TrackerError(
        'VALIDATION_FAILED',
        report.problems.join(' ') || 'Предпроверка графа завершилась с ошибкой.',
        { report },
      );
    }
    return await this.queueLease.restart(id, report.snapshotId);
  }
  public async claim(workerId: string): Promise<AgentRun | null> { return await this.queueLease.claim(workerId); }
  public async heartbeat(id: string, token: string, recovery = false, publication = false): Promise<AgentRun> { return await this.queueLease.heartbeat(id, token, recovery, publication); }
  public async progress(id: string, token: string, text: string, phase?: RunPhase): Promise<void> { await this.queueLease.progress(id, token, text, phase); }
  public async checkout(id: string, token: string, input: unknown): Promise<void> { await this.receipts.checkout(id, token, input); }
  public async checkExecution(id: string, token: string, input: unknown, begin = false) { return await this.receipts.checkExecution(id, token, input, begin); }
  public async cancel(id: string): Promise<void> { await this.queueLease.cancel(id); }
  public async dequeue(id: string): Promise<void> { await this.queueLease.dequeue(id); }

  public async handleQuestionsAnswered(taskId: string): Promise<AgentRun | undefined> { return await this.resumeService.handleQuestionsAnswered(taskId); }
  public async changeStageProfile(id: string, stage: unknown, profileId: unknown, model?: unknown, expectedProfileId?: unknown): Promise<AgentRun> {
    return await this.resumeService.changeStageProfile(id, stage, profileId, model, expectedProfileId);
  }
  public async resume(id: string, replacementProfileId?: unknown, replacementModel?: unknown, repair = false, refreshChecks = false, retryCurrent = false): Promise<AgentRun> {
    return await this.resumeService.resume(id, replacementProfileId, replacementModel, repair, refreshChecks, retryCurrent);
  }
  public async extendBudget(id: string, input: unknown): Promise<AgentRun> { return await this.resumeService.extendBudget(id, input); }

  public async beginWorkerStage(id: string, token: string, resolver: boolean, input?: import('../../../shared/automation/agent-context.js').AgentContextInput) {
    return await this.stageExecution.beginWorkerStage(id, token, resolver, input);
  }
  public async agentContext(runId: string, attemptId: string) {
    return await new AgentContexts(this.runs).get(runId, attemptId);
  }
  public async beginStage(id: string, token: string, resolver = false): Promise<string> { return await this.stageExecution.beginStage(id, token, resolver); }
  public async checkpoint(id: string, token: string, attemptId: string, value: unknown): Promise<StageMemory> { return await this.stageExecution.checkpoint(id, token, attemptId, value); }
  public async recordStageObserver(id: string, token: string, value: unknown) { return await this.stageExecution.recordStageObserver(id, token, value); }
  public async usage(id: string, token: string, attemptId: string, usage: unknown, finished: boolean): Promise<void> { await this.stageExecution.usage(id, token, attemptId, usage, finished); }
  public async completeWorkflowNode(id: string, token: string, branch: string, sha: string, value: unknown): Promise<AgentRun> {
    return await this.stageExecution.completeWorkflowNode(id, token, branch, sha, value);
  }
  public async skillMetrics(): Promise<SkillUsageMetric[]> {
    await indexUsageJournal(this.runs.db);
    return new SkillUsageTracker(this.runs.db).metrics((await this.skillLibrary.list()));
  }

  public async mcpMetrics(): Promise<McpUsageMetric[]> {
    await indexUsageJournal(this.runs.db);
    return new McpUsageTracker(this.runs.db).metrics((await this.config.settings()).mcpServers ?? []);
  }

  public async recordMcpCall(input: {
    serverName: string;
    toolName: string;
    runId: string;
    taskId: string;
    role: string;
    ok: boolean;
    durationMs?: number;
  }): Promise<void> {
    await new McpUsageTracker(this.runs.db).record({ ...input, calledAt: this.clock.now() });
  }

  public async completeWorkerStage(
    args: [id: string, token: string, outcome: AgentOutcome, branch: string, sha: string,
      screenshots?: unknown, checkFailed?: boolean, checkIds?: string[], criterionImages?: unknown],
    receipts: WorkflowNodeReceipt[],
    saboteur?: SaboteurRunState,
  ): Promise<AgentRun | { workflowNode: WorkflowNodeRequest }> {
    return await this.stageExecution.completeWorkerStage(args, receipts, saboteur);
  }
  public async completeStage(
    id: string, token: string, outcome: AgentOutcome, branch: string, commitSha: string,
    screenshots?: unknown, checkFailed = false, checkIds?: string[], criterionImages?: unknown,
    receipts?: WorkflowNodeReceipt[], saboteur?: SaboteurRunState,
  ): Promise<AgentRun> {
    return await this.stageExecution.completeStage(id, token, outcome, branch, commitSha, screenshots, checkFailed, checkIds, criterionImages, receipts, saboteur);
  }
  public async fail(id: string, token: string, message: string, recoveryError?: string, evidence?: unknown): Promise<void> {
    await this.stageExecution.fail(id, token, message, recoveryError, evidence);
  }
  public async stageSkills(id: string, token: string) { return await this.receipts.stageSkills(id, token); }
  public async reviewEvidence(id: string, token: string): Promise<{ name: string; base64: string }[]> { return await this.receipts.reviewEvidence(id, token); }

  public async integration(id: string, token: string, input: unknown): Promise<void> { await this.reviewAcceptance.integration(id, token, input); }
  public async acceptManually(id: string): Promise<AgentRun> { return await this.reviewAcceptance.acceptManually(id); }
  public async reviewTask(taskId: string, decision: 'accept' | 'rework', feedback?: unknown): Promise<AgentRun> { return await this.reviewAcceptance.reviewTask(taskId, decision, feedback); }
  public async merged(id: string, token: string): Promise<void> { await this.reviewAcceptance.merged(id, token); }
  public async requestDiff(id: string, wholeRun: boolean) { return await this.reviewAcceptance.requestDiff(id, wholeRun); }
  public async requestPreviewPatch(taskId: string, rollback: boolean, deploy = false, runId?: string) {
    return await this.reviewAcceptance.requestPreviewPatch(taskId, rollback, deploy, runId);
  }
  public async taskReviewState(taskId: string): Promise<TaskReviewState> { return await this.reviewAcceptance.taskReviewState(taskId); }

  /** SAT-99: исследование рынка проверяется и подтверждается как ровно одна карточка-эксперимент. */
  public reviewMarketResearch(input: unknown) { return ImprovementService.reviewMarketResearch(input); }
  public async approveMarketResearch(input: unknown, reviewKey: unknown) {
    return await this.improvements.approveMarketResearch(input, reviewKey, async (title, rationale) => {
      const { taskId } = await this.applyImprovementProposal({ title, rationale, kind: 'market-research' });
      return { taskId };
    });
  }

  public async cleanup(id: string, discard = false) { return await this.cleanupService.cleanup(id, discard); }
  public async completeHost(id: string, token: string, result?: ProjectResult, error?: string): Promise<void> { await this.cleanupService.completeHost(id, token, result, error); }
  public async deleteRun(id: string, force = false): Promise<void> { await this.cleanupService.deleteRun(id, force); }

  public async getTaskDag(taskId: string) { return await this.dag.getTaskDag(taskId); }
  public async getRunDag(runId: string) { return await this.dag.getRunDag(runId); }
  public async updateDagEdges(runId: string, expectedRevision: unknown, edges: unknown) { return await this.dag.updateDagEdges(runId, expectedRevision, edges); }
  public async confirmDag(runId: string, expectedRevision?: unknown) { return await this.dag.confirmDag(runId, expectedRevision); }
}
