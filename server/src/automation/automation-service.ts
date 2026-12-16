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
      expireLeases: () => this.queueLease.expireLeases(),
    });
    this.watchdog = new AutonomyWatchdogService({
      runs, tasks, clock, projectTeam,
      settings: () => this.config.settings(),
      activeTaskIds: () => this.history.activeTaskIds(),
      enqueue: (taskId, draft, persist) => this.enqueueBackgroundWithPreflight(taskId, draft, persist),
    });
    this.queueLease = new RunQueueLeaseService({
      runs, repos, tasks, clock, workspace, skillLibrary, projectTeam, projects,
      settings: () => this.config.settings(),
      taskTeam: (id) => this.config.taskTeam(id),
      activeTaskIds: () => this.history.activeTaskIds(),
      runWatchdog: (automatic) => this.watchdog.runWatchdog(automatic),
      claimReadyDagNode: (workerId, now) => this.dag.claimReadyDagNode(workerId, now),
      syncDagNodeState: (parentRunId, nodeKey, patch, now) => this.dag.syncDagNodeState(parentRunId, nodeKey, patch, now),
    });
    this.resumeService = new RunResumeService({
      runs, tasks, clock, projects,
      settings: () => this.config.settings(),
      syncDagNodeState: (parentRunId, nodeKey, patch, now) => this.dag.syncDagNodeState(parentRunId, nodeKey, patch, now),
    });
    this.doctorRepair = new DoctorRepairService({
      runs, repos, tasks, clock, workspace, improvements, projects,
      settings: () => this.config.settings(),
      activeTaskIds: () => this.history.activeTaskIds(),
      enqueue: (taskId, draft, persist) => this.enqueueBackgroundWithPreflight(taskId, draft, persist),
      enqueueWithPreflight: (taskId, draft, persist, options) => this.enqueueWithPreflight(taskId, draft, persist, options),
      resume: (id, profileId, model, repair) => this.resumeService.resume(id, profileId, model, repair),
    });
    this.receipts = new WorkflowReceiptHandler({
      runs, repos, tasks, clock, workspace, images, improvements, skillLibrary, projects,
      evaluateSelfImprovement: (sourceTaskId) => this.doctorRepair.evaluateSelfImprovement(sourceTaskId),
    });
    this.stageExecution = new WorkflowStageExecutionService({
      runs, tasks, clock, projects, receipts: this.receipts,
      dagFinalStage: (settings, analystStage) => this.dag.dagFinalStage(settings, analystStage),
      syncDagNodeState: (parentRunId, nodeKey, patch, now) => this.dag.syncDagNodeState(parentRunId, nodeKey, patch, now),
      completeDagNodeDelivery: (parentRunId, nodeKey, sourceSha, mergedSha, now) =>
        this.dag.completeDagNodeDelivery(parentRunId, nodeKey, sourceSha, mergedSha, now),
    });
    this.cleanupService = new RunCleanupService({
      runs, tasks, clock, workspace, projects,
      reviewTaskAccept: (taskId) => { this.reviewAcceptance.reviewTask(taskId, 'accept'); },
    });
    this.reviewAcceptance = new TaskReviewAcceptanceService({
      runs, tasks, clock, projects,
      settings: () => this.config.settings(),
      createRun: (taskId, draft, prev, persist) => this.queueLease.createRun(taskId, draft, prev, persist),
      resume: (id) => this.resumeService.resume(id),
      cleanup: (id, discard) => this.cleanupService.cleanup(id, discard),
      recordFailure: (run, eventId, at, fact, tech, sha, attempt) =>
        this.receipts.recordFailure(run, eventId, at, fact, tech, sha, attempt),
      reviewMarketResearch: (input) => this.reviewMarketResearch(input),
      approveMarketResearch: (input, reviewKey) => this.approveMarketResearch(input, reviewKey),
    });
  }

  public settings(): AutomationSettings { return this.config.settings(); }
  public configure(input: unknown, revision?: unknown, adopt = false): AutomationSettings { return this.config.configure(input, revision, adopt); }
  public publishTeam(input: unknown, revision: unknown) { return this.config.publishTeam(input, revision); }
  public taskTeam(id: string, input?: unknown) { return this.config.taskTeam(id, input); }
  public requestProjectScript(path: unknown, script: unknown) { return this.config.requestProjectScript(path, script); }
  public preflight(runId?: string): Promise<PreflightReport> { return this.config.preflight(runId); }
  public launchPreflight(taskId: string, draft?: unknown, options?: { probeTimeoutMs?: number; pollIntervalMs?: number; skipWorkerProbes?: boolean }) { return this.config.launchPreflight(taskId, draft, options); }

  public autonomySafetyStatus(): AutonomySafetyStatus { return this.watchdog.autonomySafetyStatus(); }
  public resetCircuitBreaker(): AutonomySafetyStatus { return this.watchdog.resetCircuitBreaker(); }
  public runWatchdog(automatic = false): { requeued: string[]; failed: string[] } { return this.watchdog.runWatchdog(automatic); }
  public handleTaskChanged(taskId: string, reason: 'status' | 'update'): AgentRun[] { return this.watchdog.handleTaskChanged(taskId, reason); }

  public applyImprovementProposal(input: { kind: string; causeKey?: string; title: string; rationale: string; targetId?: string; enqueueMeta?: boolean }): { taskId: string; run?: AgentRun } {
    return this.doctorRepair.applyImprovementProposal(input);
  }
  public applyImprovementProposalWithPreflight(
    input: { kind: string; causeKey?: string; title: string; rationale: string; targetId?: string; enqueueMeta?: boolean },
    options?: { probeTimeoutMs?: number; pollIntervalMs?: number },
  ): Promise<{ taskId: string; run?: AgentRun }> {
    return this.doctorRepair.applyImprovementProposalWithPreflight(input, options);
  }
  public evaluateSelfImprovement(sourceTaskId?: string): { triggered: { taskId: string; runId?: string }[] } {
    return this.doctorRepair.evaluateSelfImprovement(sourceTaskId);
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

  public recordStageAudit(record: StageAuditRecord): void { this.history.recordStageAudit(record); }
  public list(taskId?: string): AgentRun[] { return this.history.list(taskId); }
  public archive(): AgentRun[] { return this.history.archive(); }
  public hide(id: string): void { this.history.hide(id); }
  public restore(id: string): void { this.history.restore(id); }
  public logPage(id: string, after = 0) { return this.history.logPage(id, after); }
  public metrics(period: Partial<ImprovementPeriod> = {}) { return this.history.metrics(period); }
  public detail(id: string, eventId?: number) { return this.history.detail(id, eventId); }
  public decisionDiff(id: string, diffText?: string): DecisionDiffReport {
    const run = requireRun(this.runs, this.projects, id);
    const task = this.tasks.getTaskCard(run.taskId);
    return buildDecisionDiff({
      run,
      diffText,
      requiresManualTest: task.requiresManualTest,
      now: this.clock.now(),
    });
  }
  public activeTaskIds(): string[] { return this.history.activeTaskIds(); }
  public queue(includeHistory?: boolean, taskId?: string): QueueSnapshot { return this.history.queue(includeHistory, taskId); }

  public enqueue(taskId: string, draft?: unknown, persistSettings = true, expectedSnapshotId?: string): AgentRun { return this.queueLease.enqueue(taskId, draft, persistSettings, expectedSnapshotId); }
  public enqueueBatch(taskIds: unknown, draft?: unknown, requestId?: unknown): AgentRun[] { return this.queueLease.enqueueBatch(taskIds, draft, requestId); }

  private enqueueBackgroundWithPreflight(taskId: string, draft?: unknown, persistSettings = false): AgentRun | undefined {
    if (this.pendingBackgroundEnqueues.has(taskId)) return undefined;
    const hostStatus = this.projects.status();
    if (!hostStatus.online) {
      const task = this.tasks.getTaskCard(taskId);
      const settings = new AutomationSettingsValidator().validate(
        draft === undefined ? this.config.taskTeam(taskId).settings : draft,
      );
      const snapshotId = computeLaunchSnapshotId({
        workspaceId: this.workspace,
        task,
        settings,
        workerId: hostStatus.workerId,
        workerOnline: false,
      });
      return this.queueLease.enqueue(taskId, draft, persistSettings, snapshotId);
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
    return this.queueLease.enqueue(taskId, draft, persistSettings, report.snapshotId);
  }

  public async enqueueBatchWithPreflight(
    taskIds: unknown,
    draft?: unknown,
    requestId?: unknown,
    options?: { probeTimeoutMs?: number; pollIntervalMs?: number },
  ): Promise<AgentRun[]> {
    const existing = this.queueLease.findBatchReceipt(taskIds, draft, requestId);
    if (existing) return existing;
    if (
      !Array.isArray(taskIds)
      || !taskIds.length
      || taskIds.some(id => typeof id !== 'string' || !id.trim())
      || new Set(taskIds).size !== taskIds.length
    ) {
      return this.queueLease.enqueueBatch(taskIds, draft, requestId);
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
    return this.queueLease.enqueueBatch(taskIds, draft, requestId, snapshotIds);
  }
  public restart(id: string): AgentRun { return this.queueLease.restart(id); }
  public async restartWithPreflight(
    id: string,
    options?: { probeTimeoutMs?: number; pollIntervalMs?: number },
  ): Promise<AgentRun> {
    this.queueLease.expireLeases();
    const previous = requireRun(this.runs, this.projects, id);
    if (!RESUMABLE_RUN_STATUSES.includes(previous.status)) {
      throw new TrackerError('CONFLICT', 'Остановите текущий запуск перед повторным запуском.');
    }
    if (this.tasks.getTaskCard(previous.taskId).openQuestionsCount) {
      throw new TrackerError('CONFLICT', 'Сначала ответьте на вопросы в карточке задачи.');
    }
    const integrationRestart = previous.stage >= previous.settings.pipeline.length
      && previous.settings.mergePolicy === MergePolicy.Local;
    const teamSettings = this.config.taskTeam(previous.taskId).settings;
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
    return this.queueLease.restart(id, report.snapshotId);
  }
  public claim(workerId: string): AgentRun | null { return this.queueLease.claim(workerId); }
  public heartbeat(id: string, token: string, recovery = false, publication = false): AgentRun { return this.queueLease.heartbeat(id, token, recovery, publication); }
  public progress(id: string, token: string, text: string, phase?: RunPhase): void { this.queueLease.progress(id, token, text, phase); }
  public checkout(id: string, token: string, input: unknown): void { this.receipts.checkout(id, token, input); }
  public checkExecution(id: string, token: string, input: unknown, begin = false) { return this.receipts.checkExecution(id, token, input, begin); }
  public cancel(id: string): void { this.queueLease.cancel(id); }
  public dequeue(id: string): void { this.queueLease.dequeue(id); }

  public handleQuestionsAnswered(taskId: string): AgentRun | undefined { return this.resumeService.handleQuestionsAnswered(taskId); }
  public changeStageProfile(id: string, stage: unknown, profileId: unknown, model?: unknown, expectedProfileId?: unknown): AgentRun {
    return this.resumeService.changeStageProfile(id, stage, profileId, model, expectedProfileId);
  }
  public resume(id: string, replacementProfileId?: unknown, replacementModel?: unknown, repair = false, refreshChecks = false, retryCurrent = false): AgentRun {
    return this.resumeService.resume(id, replacementProfileId, replacementModel, repair, refreshChecks, retryCurrent);
  }
  public extendBudget(id: string, input: unknown): AgentRun { return this.resumeService.extendBudget(id, input); }

  public beginWorkerStage(id: string, token: string, resolver: boolean, input?: import('../../../shared/automation/agent-context.js').AgentContextInput) {
    return this.stageExecution.beginWorkerStage(id, token, resolver, input);
  }
  public agentContext(runId: string, attemptId: string) {
    return new AgentContexts(this.runs).get(runId, attemptId);
  }
  public beginStage(id: string, token: string, resolver = false): string { return this.stageExecution.beginStage(id, token, resolver); }
  public checkpoint(id: string, token: string, attemptId: string, value: unknown): StageMemory { return this.stageExecution.checkpoint(id, token, attemptId, value); }
  public usage(id: string, token: string, attemptId: string, usage: unknown, finished: boolean): void { this.stageExecution.usage(id, token, attemptId, usage, finished); }
  public completeWorkflowNode(id: string, token: string, branch: string, sha: string, value: unknown): AgentRun {
    return this.stageExecution.completeWorkflowNode(id, token, branch, sha, value);
  }
  public skillMetrics(): SkillUsageMetric[] {
    return new SkillUsageTracker(this.runs.db).metrics(this.skillLibrary.list());
  }

  public mcpMetrics(): McpUsageMetric[] {
    return new McpUsageTracker(this.runs.db).metrics(this.config.settings().mcpServers ?? []);
  }

  public recordMcpCall(input: {
    serverName: string;
    toolName: string;
    runId: string;
    taskId: string;
    role: string;
    ok: boolean;
    durationMs?: number;
  }): void {
    new McpUsageTracker(this.runs.db).record({ ...input, calledAt: this.clock.now() });
  }

  public completeWorkerStage(
    args: [id: string, token: string, outcome: AgentOutcome, branch: string, sha: string,
      screenshots?: unknown, checkFailed?: boolean, checkIds?: string[], criterionImages?: unknown],
    receipts: WorkflowNodeReceipt[],
    saboteur?: SaboteurRunState,
  ): AgentRun | { workflowNode: WorkflowNodeRequest } {
    const [id, , outcome] = args;
    const result = this.stageExecution.completeWorkerStage(args, receipts, saboteur);
    const hasSkills = Array.isArray(outcome?.usedSkills) && outcome.usedSkills.length > 0;
    const hasMcps = Array.isArray(outcome?.mcpCalls) && outcome.mcpCalls.length > 0;
    if (hasSkills || hasMcps) {
      const run = 'id' in result ? result : this.runs.get(id);
      if (run) {
        const profileId = run.settings.pipeline[run.stage];
        const role = run.settings.agents.find(a => a.id === profileId)?.role ?? 'developer';
        if (hasSkills) {
          new SkillUsageTracker(this.runs.db).record({
            skillIds: outcome.usedSkills!,
            runId: id,
            taskId: run.taskId,
            role,
            usedAt: this.clock.now(),
          });
        }
        if (hasMcps) {
          const mcpTracker = new McpUsageTracker(this.runs.db);
          for (const call of outcome.mcpCalls!) {
            mcpTracker.record({
              serverName: call.serverName,
              toolName: call.toolName,
              runId: id,
              taskId: run.taskId,
              role,
              ok: call.ok,
              durationMs: call.durationMs,
              calledAt: this.clock.now(),
            });
          }
        }
      }
    }
    return result;
  }
  public completeStage(
    id: string, token: string, outcome: AgentOutcome, branch: string, commitSha: string,
    screenshots?: unknown, checkFailed = false, checkIds?: string[], criterionImages?: unknown,
    receipts?: WorkflowNodeReceipt[], saboteur?: SaboteurRunState,
  ): AgentRun {
    return this.stageExecution.completeStage(id, token, outcome, branch, commitSha, screenshots, checkFailed, checkIds, criterionImages, receipts, saboteur);
  }
  public fail(id: string, token: string, message: string, recoveryError?: string, evidence?: unknown): void {
    this.stageExecution.fail(id, token, message, recoveryError, evidence);
  }
  public stageSkills(id: string, token: string) { return this.receipts.stageSkills(id, token); }
  public reviewEvidence(id: string, token: string): { name: string; base64: string }[] { return this.receipts.reviewEvidence(id, token); }

  public integration(id: string, token: string, input: unknown): void { this.reviewAcceptance.integration(id, token, input); }
  public acceptManually(id: string): AgentRun { return this.reviewAcceptance.acceptManually(id); }
  public reviewTask(taskId: string, decision: 'accept' | 'rework', feedback?: unknown): AgentRun { return this.reviewAcceptance.reviewTask(taskId, decision, feedback); }
  public merged(id: string, token: string): void { this.reviewAcceptance.merged(id, token); }
  public requestDiff(id: string, wholeRun: boolean) { return this.reviewAcceptance.requestDiff(id, wholeRun); }
  public requestPreviewPatch(taskId: string, rollback: boolean, deploy = false, runId?: string) {
    return this.reviewAcceptance.requestPreviewPatch(taskId, rollback, deploy, runId);
  }
  public taskReviewState(taskId: string): TaskReviewState { return this.reviewAcceptance.taskReviewState(taskId); }

  /** SAT-99: исследование рынка проверяется и подтверждается как ровно одна карточка-эксперимент. */
  public reviewMarketResearch(input: unknown) { return ImprovementService.reviewMarketResearch(input); }
  public approveMarketResearch(input: unknown, reviewKey: unknown) {
    return this.improvements.approveMarketResearch(input, reviewKey, (title, rationale) => {
      const { taskId } = this.applyImprovementProposal({ title, rationale, kind: 'market-research' });
      return { taskId };
    });
  }

  public cleanup(id: string, discard = false) { return this.cleanupService.cleanup(id, discard); }
  public completeHost(id: string, token: string, result?: ProjectResult, error?: string): void { this.cleanupService.completeHost(id, token, result, error); }
  public deleteRun(id: string, force = false): void { this.cleanupService.deleteRun(id, force); }

  public getTaskDag(taskId: string) { return this.dag.getTaskDag(taskId); }
  public getRunDag(runId: string) { return this.dag.getRunDag(runId); }
  public updateDagEdges(runId: string, expectedRevision: unknown, edges: unknown) { return this.dag.updateDagEdges(runId, expectedRevision, edges); }
  public confirmDag(runId: string, expectedRevision?: unknown) { return this.dag.confirmDag(runId, expectedRevision); }
}
