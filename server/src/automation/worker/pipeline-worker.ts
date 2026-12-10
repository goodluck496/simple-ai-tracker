import path from 'node:path';
import { RunBudget } from '../../../../shared/automation/budget.js';
import {
  AgentRole,
  AUTOMATION_TIMING,
  MergePolicy,
  RunStatus,
  TEST_WRITABLE_AGENT_ROLES,
  WRITABLE_AGENT_ROLES,
  type AgentOutcome,
  type AgentRun,
  type SaboteurRunState,
} from '../../../../shared/automation/contracts.js';
import { Decomposition } from '../../../../shared/automation/decomposition.js';
import type { CheckExecution } from '../../../../shared/automation/improvement-metrics.js';
import { PipelinePolicy } from '../../../../shared/automation/pipeline-policy.js';
import { TaskSize } from '../../../../shared/automation/task-size.js';
import { ProgressBuffer } from '../../../../shared/automation/progress-buffer.js';
import { projectCommand } from '../../../../shared/automation/project.js';
import { AutomationTool } from '../../../../shared/automation/protocol.js';
import { RunPhase } from '../../../../shared/automation/queue.js';
import { TaskRouting } from '../../../../shared/automation/task-routing.js';
import type { TokenUsage } from '../../../../shared/automation/token-usage.js';
import type { StageEvidence } from '../../../../shared/automation/work-order.js';
import { WorkflowNodeContext } from '../../../../shared/automation/workflow-prompt.js';
import { assertProjectCheckScripts, MissingCheckScriptsError, readProjectPackageManager } from '../package-manager.js';
import { projectInCheckout } from '../project-location.js';
import { ExecutionScope } from '../runners/execution-scope.js';
import { ProcessExecutor } from '../runners/process-executor.js';
import { AgentRunnerRegistry } from '../runners/registry.js';
import { TaskEnvironment } from '../runners/task-environment.js';
import { TerminalAgentError } from '../runners/terminal-agent-error.js';
import { BrowserSession } from './browser-session.js';
import { prepareChildWorktree, verifyFeatureRequirementsUnchanged } from './child-workflow.js';
import type { WorktreeCodeGraph } from './code-navigation.js';
import { GitIntegrity, GitIntegrityError } from './git-integrity.js';
import type { TrackerChannel } from './mcp-client.js';
import { finalizeStageAndComplete, integrateRun } from './run-finalization.js';
import { RunPreparation } from './run-preparation.js';
import { RunWorkspace } from './run-workspace.js';
import { RuntimeCoordinator, type RuntimeLease } from './runtime-coordinator.js';
import { executeSaboteurStage } from './saboteur-stage.js';
import { StageCheckpoint } from './stage-checkpoint.js';
import { executeGuardedAgentAttempt } from './stage-execution.js';
import { StageHandoff } from './stage-handoff.js';
import {
  ensureFeatureWorktree,
  executeStartupWorkflowNodes,
  prepareSourceDependencies,
  prepareStageDependencies,
} from './stage-preparation.js';
import { assembleStageContext, buildStagePrompt, parseAgentOutcome } from './stage-prompt.js';
import { discoverStageScreenshots } from './stage-screenshots.js';
import { TaskRuntime } from './task-runtime.js';

export class PipelineWorker {
  private activeController?: AbortController;
  private stopping = false;

  public constructor(
    private readonly channel: TrackerChannel,
    private readonly workerId: string,
    private readonly executor = new ProcessExecutor(),
    private readonly registry = new AgentRunnerRegistry(),
    private readonly navigation?: WorktreeCodeGraph,
  ) {}

  public stop(): void {
    this.stopping = true;
    this.activeController?.abort();
  }

  public parseOutcome(text: string): AgentOutcome {
    return parseAgentOutcome(text);
  }

  public async tick(): Promise<boolean> {
    if (this.stopping) return false;
    const claimed = await this.channel.call<AgentRun | null>(AutomationTool.Claim, { workerId: this.workerId });
    if (!claimed) return false;
    if (this.stopping) {
      await this.channel.call(AutomationTool.Fail, { id: claimed.id, leaseToken: claimed.leaseToken, text: 'Worker Р В РЎвЂўР РЋР С“Р РЋРІР‚С™Р В Р’В°Р В Р вЂ¦Р В РЎвЂўР В Р вЂ Р В Р’В»Р В Р’ВµР В Р вЂ¦ Р В РўвЂР В РЎвЂў Р В Р вЂ¦Р В Р’В°Р РЋРІР‚РЋР В Р’В°Р В Р’В»Р В Р’В° Р В Р вЂ Р РЋРІР‚в„–Р В РЎвЂ”Р В РЎвЂўР В Р’В»Р В Р вЂ¦Р В Р’ВµР В Р вЂ¦Р В РЎвЂР РЋР РЏ; Р РЋРІР‚С›Р В Р’В°Р В РІвЂћвЂ“Р В Р’В»Р РЋРІР‚в„– Р В Р вЂ¦Р В Р’Вµ Р РЋРЎвЂњР В РўвЂР В Р’В°Р В Р’В»Р РЋР РЏР В Р’В»Р В РЎвЂР РЋР С“Р РЋР Р‰.' });
      return true;
    }

    let run: AgentRun = claimed;
    const token = run.leaseToken!;
    const workspace = this.channel.workspace ?? process.env.SAT_WORKSPACE ?? 'default';
    const deliverCheck = async (result: CheckExecution) => {
      await this.channel.call(AutomationTool.CheckExecution, { id: run.id, leaseToken: token, result });
    };
    const beginCheck = async (result: CheckExecution) => {
      await this.channel.call(AutomationTool.CheckExecution, { id: run.id, leaseToken: token, result, phase: 'begin' });
    };
    const controller = new AbortController();
    this.activeController = controller;
    let finished = false;
    let publishing = false;
    let coordinator: RuntimeCoordinator | undefined;
    const leases: RuntimeLease[] = [];
    let runtime: TaskRuntime | undefined;
    let activeCwd: string | undefined;
    let browser: BrowserSession | undefined;
    let preparation: RunPreparation | undefined;
    let preparationError: unknown;
    let budgetError: string | undefined;
    const recoveryOnly = run.stage >= run.settings.pipeline.length && run.settings.mergePolicy === MergePolicy.Local && !!RunBudget.reason(run, Date.now());
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const clearBudget = () => clearTimeout(timeout);
    const armBudget = () => {
      clearTimeout(timeout);
      if (run.trustedExecution) return;
      const remainingMs = RunBudget.limits(run).minutes * 60000 - RunBudget.elapsed(run, Date.now());
      const stageMs = run.settings.timeoutMinutes * 60_000;
      const message = remainingMs <= stageMs
        ? 'Run budget exhausted: active time limit ' + RunBudget.limits(run).minutes + ' min.'
        : 'Run stopped: stage time limit ' + run.settings.timeoutMinutes + ' min.';
      timeout = setTimeout(() => { budgetError = message; controller.abort(); }, Math.max(0, Math.min(stageMs, remainingMs)));
    };
    let recovery: { stage: string; error: string } | undefined;
    const pending = new ProgressBuffer();
    let channelError: unknown;
    let heartbeatBusy = false;
    let metering: { attemptId: string; usage?: TokenUsage; terminal?: boolean } | undefined;
    const reportUsage = async (sample: { attemptId: string; usage?: TokenUsage }, done = false) => {
      await this.channel.call(AutomationTool.Usage, { id: run.id, leaseToken: token, ...sample, finished: done });
    };
    const redact = (value: string): string => {
      for (const connection of run.settings.connections) {
        const secret = connection.credentialEnv ? process.env[connection.credentialEnv] : undefined;
        if (secret) value = value.split(secret).join('[REDACTED]');
      }
      return value;
    };
    // A single stalled tracker call must not stop lease renewal: without a deadline one hung
    // heartbeat keeps `heartbeatBusy` set forever and the run loses its lease while it works.
    const heartbeatDeadlineMs = AUTOMATION_TIMING.heartbeatMs * 4;
    const withDeadline = <T>(work: Promise<T>, label: string): Promise<T> => Promise.race([
      work,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} timed out after ${heartbeatDeadlineMs} ms`)), heartbeatDeadlineMs);
        timer.unref?.();
      }),
    ]);
    const heartbeat = setInterval(() => {
      if (heartbeatBusy) return;
      heartbeatBusy = true;
      void (async () => {
        await withDeadline(this.channel.call(AutomationTool.Heartbeat, { id: run.id, leaseToken: token, phase: publishing ? 'publish' : recoveryOnly ? 'recovery' : undefined }), 'heartbeat');
        if (metering?.usage && !metering.terminal) await reportUsage({ ...metering });
        if (pending.length) {
          await this.channel.call(AutomationTool.Progress, { id: run.id, leaseToken: token, text: redact(pending.take()) });
        }
      })().catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (/timed out after \d+ ms$/.test(message)) {
          progress('Heartbeat Р В Р вЂ¦Р В Р’Вµ Р В РЎвЂўР РЋРІР‚С™Р В Р вЂ Р В Р’ВµР РЋРІР‚С™Р В РЎвЂР В Р’В» Р В Р вЂ Р В РЎвЂўР В Р вЂ Р РЋР вЂљР В Р’ВµР В РЎВР РЋР РЏ; Р В РЎвЂ”Р В РЎвЂўР В Р вЂ Р РЋРІР‚С™Р В РЎвЂўР РЋР вЂљ Р В Р вЂ¦Р В Р’В° Р РЋР С“Р В Р’В»Р В Р’ВµР В РўвЂР РЋРЎвЂњР РЋР вЂ№Р РЋРІР‚В°Р В Р’ВµР В РЎВ Р РЋРІР‚С™Р В Р’В°Р В РЎвЂќР РЋРІР‚С™Р В Р’Вµ.\n');
          return;
        }
        if (!finished) {
          channelError = error;
          if (/budget exhausted/i.test(message)) budgetError = message;
          if (!publishing) controller.abort();
        }
      }).finally(() => { heartbeatBusy = false; });
    }, AUTOMATION_TIMING.heartbeatMs);

    const progress = (text: string) => { pending.append(text); };
    const phase = async (value: RunPhase, text: string) => {
      await this.channel.call(AutomationTool.Progress, { id: run.id, leaseToken: token, phase: value, text });
    };

    try {
      await phase(RunPhase.Preparing, 'Р В Р Р‹Р В РЎвЂўР В Р’В·Р В РўвЂР В Р’В°Р В Р вЂ¦Р В РЎвЂР В Р’Вµ Р В РЎвЂР В Р’В»Р В РЎвЂ Р В РЎвЂ”Р РЋР вЂљР В РЎвЂўР В Р вЂ Р В Р’ВµР РЋР вЂљР В РЎвЂќР В Р’В° Р В РЎвЂўР РЋРІР‚С™Р В РўвЂР В Р’ВµР В Р’В»Р РЋР Р‰Р В Р вЂ¦Р В РЎвЂўР В РІвЂћвЂ“ Р РЋР вЂљР В Р’В°Р В Р’В±Р В РЎвЂўР РЋРІР‚РЋР В Р’ВµР В РІвЂћвЂ“ Р В Р вЂ Р В Р’ВµР РЋРІР‚С™Р В РЎвЂќР В РЎвЂ.');
      if (!path.isAbsolute(run.settings.repositoryPath)) throw new Error('Repository path must be absolute on the worker host.');
      const location = await RunWorkspace.describe(run.settings.repositoryPath, run.id, workspace, this.executor, controller.signal);
      const { root: repository, relative, directory: featureWorktree, common, branch, git } = location;
      const projectDirectory = (worktree: string) => projectInCheckout(worktree, relative);
      coordinator = new RuntimeCoordinator(path.join(common, 'sat-runtime', 'coordination.sqlite'));
      leases.push(await coordinator.acquire(`run:${run.id}`, controller.signal));
      await phase(RunPhase.WaitingSlot, 'Р В РЎвЂєР В Р’В¶Р В РЎвЂР В РўвЂР В Р’В°Р В Р вЂ¦Р В РЎвЂР В Р’Вµ Р РЋР С“Р В Р вЂ Р В РЎвЂўР В Р’В±Р В РЎвЂўР В РўвЂР В Р вЂ¦Р В РЎвЂўР В РЎвЂ“Р В РЎвЂў Р РЋР С“Р В Р’В»Р В РЎвЂўР РЋРІР‚С™Р В Р’В° Р В РЎвЂ”Р РЋР вЂљР В РЎвЂўР В Р’ВµР В РЎвЂќР РЋРІР‚С™Р В Р’В°.');
      if (!recoveryOnly) leases.push(await coordinator.acquire(`slot:${run.id}`, controller.signal, run.settings.maxParallelRuns ?? 2));
      await phase(RunPhase.Preparing, 'Р В Р Р‹Р В Р’В»Р В РЎвЂўР РЋРІР‚С™ Р В РЎвЂ”Р В РЎвЂўР В Р’В»Р РЋРЎвЂњР РЋРІР‚РЋР В Р’ВµР В Р вЂ¦; Р В РЎвЂ”Р В РЎвЂўР В РўвЂР В РЎвЂ“Р В РЎвЂўР РЋРІР‚С™Р В РЎвЂўР В Р вЂ Р В РЎвЂќР В Р’В° Р РЋР вЂљР В Р’В°Р В Р’В±Р В РЎвЂўР РЋРІР‚РЋР В Р’ВµР В РІвЂћвЂ“ Р В Р вЂ Р В Р’ВµР РЋРІР‚С™Р В РЎвЂќР В РЎвЂ.');
      if (!recoveryOnly) run = await this.channel.call<AgentRun>(AutomationTool.Heartbeat, { id: run.id, leaseToken: token });

      const execution = {
        env: undefined as NodeJS.ProcessEnv | undefined,
        runtimeEnv: undefined as Readonly<Record<string, string>> | undefined,
        child: (pid: number, active: boolean) => {
          for (const lease of leases) lease.child(pid, active);
          runtime?.child(pid, active);
          preparation?.child(pid, active);
        },
      };
      const guardGit = <T>(worktreePath: string, stageLabel: string, fn: () => Promise<T>): Promise<T> =>
        GitIntegrity.guard({
          executor: this.executor, worktree: worktreePath, baseBranch: run.settings.baseBranch, stage: stageLabel, markerKey: run.id,
        }, fn);

      await ExecutionScope.run(execution, async () => {
        const runIntegration = (isRecoveryOnly: boolean) => integrateRun({
          run, token, recoveryOnly: isRecoveryOnly, repository, relative, featureWorktree, common,
          channel: this.channel, executor: this.executor, registry: this.registry, navigation: this.navigation,
          preparation, controller, git, projectDirectory, deliverCheck, beginCheck, phase, progress, redact,
          armBudget, clearBudget, setRun: next => { run = next; }, setPublishing: value => { publishing = value; },
          setMetering: sample => { metering = sample; }, getMetering: () => metering, reportUsage,
        });

        if (recoveryOnly) { await runIntegration(true); return; }

        const dagParentLocation = run.dagParentRunId
          ? await RunWorkspace.describe(run.settings.repositoryPath, run.dagParentRunId, workspace, this.executor, controller.signal)
          : undefined;
        const { baseSha } = await ensureFeatureWorktree({
          run, location, dagParentLocation, coordinator: coordinator!, executor: this.executor, signal: controller.signal,
        });
        const featureProject = await projectDirectory(featureWorktree);
        runtime = await TaskRuntime.create(featureProject, controller.signal);
        execution.env = TaskEnvironment.create(process.env, { appData: true, windowsLookup: process.platform === 'win32' });
        execution.runtimeEnv = runtime.runtimeEnv;
        await this.channel.call(AutomationTool.Checkout, {
          id: run.id, leaseToken: token,
          result: { repositoryRoot: repository, worktreePath: featureWorktree, baseSha, dependencyMode: 'isolated' },
        });
        preparation = new RunPreparation(this.executor, common, run.settings);
        const prepareSource = (guarded = true) => prepareSourceDependencies({
          run, token, repository, featureWorktree, featureProject, baseSha,
          preparation: preparation!, channel: this.channel, signal: controller.signal, progress, guardGit, guarded,
        });

        armBudget();
        run = await executeStartupWorkflowNodes({
          run, token, branch, baseSha, featureWorktree, featureProject,
          channel: this.channel, executor: this.executor, signal: controller.signal,
          phase, redact, prepareSource, guardGit, git,
        });
        clearBudget();

        while (run.status === RunStatus.Running && run.stage < run.settings.pipeline.length) {
          controller.signal.throwIfAborted();
          if (recovery) run = await this.channel.call<AgentRun>(AutomationTool.Heartbeat, { id: run.id, leaseToken: token });
          const child = Decomposition.child(run);
          const worktree = await prepareChildWorktree({
            run, child, featureWorktree, branch, repository, common, executor: this.executor, signal: controller.signal, git,
          });
          const cwd = await projectDirectory(worktree);
          activeCwd = cwd;
          const prepareStage = (guarded = true) => prepareStageDependencies({
            child, worktree, cwd, preparation: preparation!, signal: controller.signal, progress, guardGit, prepareSource, guarded,
          });
          const workflowPosition = run.settings.workflowGraph && run.workflowState
            ? { nodeId: run.workflowState.activeNodeId, traversals: run.workflowState.edgeTraversals }
            : undefined;
          const stageIdentity = JSON.stringify([child?.key, run.stage, run.revision, workflowPosition]);
          if (recovery?.stage !== stageIdentity) recovery = undefined;
          const profile = TaskRouting.profile(run.settings, run.stage, run.routing);
          const project = await readProjectPackageManager(cwd);
          const wfNode = WorkflowNodeContext.resolveForStage(run);
          const effectiveAccessMode = wfNode?.accessMode
            ?? (WRITABLE_AGENT_ROLES.includes(profile.role) ? 'write'
              : TEST_WRITABLE_AGENT_ROLES.includes(profile.role) ? 'test-write' : 'read-only');
          const writes = effectiveAccessMode === 'write';
          const isSaboteurStage = profile.role === AgentRole.Saboteur || effectiveAccessMode === 'test-write';
          const isReadOnlyStage = effectiveAccessMode === 'read-only';
          if (isSaboteurStage) {
            const saboteurProblems = PipelinePolicy.saboteurConfigurationProblems(run.settings);
            if (saboteurProblems.length) {
              throw new TerminalAgentError(`Р В РЎСџР РЋР вЂљР В Р’ВµР В РўвЂР В РЎвЂ”Р В РЎвЂўР В Р’В»Р РЋРІР‚ВР РЋРІР‚С™Р В Р вЂ¦Р В Р’В°Р РЋР РЏ Р В РЎвЂ”Р РЋР вЂљР В РЎвЂўР В Р вЂ Р В Р’ВµР РЋР вЂљР В РЎвЂќР В Р’В° Р В РІР‚СњР В РЎвЂР В Р вЂ Р В Р’ВµР РЋР вЂљР РЋР С“Р В Р’В°Р В Р вЂ¦Р РЋРІР‚С™Р В Р’В° Р В Р вЂ¦Р В Р’Вµ Р В РЎвЂ”Р РЋР вЂљР В РЎвЂўР В РІвЂћвЂ“Р В РўвЂР В Р’ВµР В Р вЂ¦Р В Р’В°: ${saboteurProblems.join(' ')}`);
            }
          }
          const runsChecks = PipelinePolicy.checkAt(run.settings, run.stage, run.feature, Boolean(run.dag));
          if (!writes && runsChecks) await assertProjectCheckScripts(cwd, run.settings.checks);
          const needsPreparation = writes || (profile.role === AgentRole.Reviewer && runsChecks) || (project.packageManager === 'pnpm'
            && (profile.role === AgentRole.Tester || (profile.role === AgentRole.Reviewer && run.settings.checks.length > 0)));
          const overlapPreparation = writes && profile.runner === 'model-api';
          if (!needsPreparation) {
            progress(`Р В Р’В Р В РЎвЂўР В Р’В»Р РЋР Р‰ ${profile.role}: Р РЋРІР‚РЋР РЋРІР‚С™Р В Р’ВµР В Р вЂ¦Р В РЎвЂР В Р’Вµ Р В РЎвЂ Р В Р’В°Р В Р вЂ¦Р В Р’В°Р В Р’В»Р В РЎвЂР В Р’В· Р В РЎвЂР РЋР С“Р РЋРІР‚В¦Р В РЎвЂўР В РўвЂР В Р вЂ¦Р В РЎвЂР В РЎвЂќР В РЎвЂўР В Р вЂ  Р В Р’В±Р В Р’ВµР В Р’В· Р В Р’В±Р В Р’В»Р В РЎвЂўР В РЎвЂќР В РЎвЂР РЋР вЂљР В РЎвЂўР В Р вЂ Р В РЎвЂќР В РЎвЂ Р В РЎвЂќР В РЎвЂўР В Р вЂ¦Р В Р вЂ Р В Р’ВµР В РІвЂћвЂ“Р В Р’ВµР РЋР вЂљР В Р’В° Р РЋРЎвЂњР РЋР С“Р РЋРІР‚С™Р В Р’В°Р В Р вЂ¦Р В РЎвЂўР В Р вЂ Р В РЎвЂќР В РЎвЂўР В РІвЂћвЂ“ Р В Р’В·Р В Р’В°Р В Р вЂ Р В РЎвЂР РЋР С“Р В РЎвЂР В РЎВР В РЎвЂўР РЋР С“Р РЋРІР‚С™Р В Р’ВµР В РІвЂћвЂ“.\n`);
          } else if (!overlapPreparation) {
            await phase(RunPhase.Setup, 'Р В РЎСџР РЋР вЂљР В РЎвЂўР В Р вЂ Р В Р’ВµР РЋР вЂљР В РЎвЂќР В Р’В° Р В РЎвЂ Р В РЎвЂ”Р В РЎвЂўР В РўвЂР В РЎвЂ“Р В РЎвЂўР РЋРІР‚С™Р В РЎвЂўР В Р вЂ Р В РЎвЂќР В Р’В° Р В Р’В·Р В Р’В°Р В Р вЂ Р В РЎвЂР РЋР С“Р В РЎвЂР В РЎВР В РЎвЂўР РЋР С“Р РЋРІР‚С™Р В Р’ВµР В РІвЂћвЂ“ worktree.');
            await prepareStage();
          }
          await this.navigation?.prepare(cwd, controller.signal, progress, path.join(repository, relative));
          const connection = run.settings.connections.find((entry) => entry.id === profile.connectionId)!;
          const stageTaskId = child?.taskId ?? run.taskId;
          const pack = await this.channel.call<Record<string, unknown>>('tracker_get_task', { id: stageTaskId, commentsLimit: 5 });
          await verifyFeatureRequirementsUnchanged({ run, child, pack, channel: this.channel });
          const checkpoint = new StageCheckpoint(worktree, run.stage, run.revision, (args) => git(args, worktree));
          const priorSha = (await git(['rev-parse', 'HEAD'], cwd)).trim();
          let priorStatus = await git(['status', '--porcelain', '--', '.', ':!.sat'], cwd);
          const priorFingerprint = isReadOnlyStage ? await checkpoint.fingerprint() : undefined;
          const baseline = child ? (await git(['merge-base', 'HEAD', branch], cwd)).trim() : run.checkout?.baseSha ?? run.settings.baseBranch;
          const committed = await git(['diff', '--relative', '--name-only', '-z', `${baseline}...HEAD`, '--', '.', ':!.sat'], cwd);
          const pendingNames = await git(['diff', '--relative', 'HEAD', '--name-only', '-z', '--', '.', ':!.sat'], cwd);
          const untrackedNames = await git(['ls-files', '--others', '--exclude-standard', '-z'], cwd);
          const changedFiles = [...new Set((committed + pendingNames + untrackedNames).split('\0').filter(Boolean))].sort();
          const handoff = new StageHandoff(cwd, run.id);
          const assembled = await assembleStageContext({
            run, token, profile, pack, child, cwd, priorSha, baseline, changedFiles,
            workflowPosition, wfNode, handoff, channel: this.channel, redact,
          });
          const {
            planProposal, context, relationKey, requirementsKey, key, legacyKey, sessionKey, memory,
            previous, packet, reviewImages, reviewImageData, previousScreenshots, isDesignReviewStage,
            visualArtifacts, effectiveMcp, precedingNodes,
          } = assembled;
          let saved = await checkpoint.load([key, legacyKey], run);
          if (run.commitSha && priorSha !== run.commitSha && !saved) {
            progress(`Р В Р’В Р В Р’В°Р В Р’В±Р В РЎвЂўР РЋРІР‚РЋР В Р’В°Р РЋР РЏ Р В Р вЂ Р В Р’ВµР РЋРІР‚С™Р В РЎвЂќР В Р’В° Р РЋР С“Р В РЎвЂўР В РўвЂР В Р’ВµР РЋР вЂљР В Р’В¶Р В РЎвЂР РЋРІР‚С™ Р В РЎвЂўР В Р’В±Р В Р вЂ¦Р В РЎвЂўР В Р вЂ Р В Р’В»Р РЋРІР‚ВР В Р вЂ¦Р В Р вЂ¦Р РЋРІР‚в„–Р В РІвЂћвЂ“ HEAD (${priorSha.slice(0, 7)}); Р В РЎвЂ”Р РЋР вЂљР В РЎвЂўР В РўвЂР В РЎвЂўР В Р’В»Р В Р’В¶Р В Р’ВµР В Р вЂ¦Р В РЎвЂР В Р’Вµ Р РЋР С“ Р РЋРІР‚С™Р В Р’ВµР В РЎвЂќР РЋРЎвЂњР РЋРІР‚В°Р В Р’ВµР В РЎвЂ“Р В РЎвЂў Р РЋР С“Р В РЎвЂўР РЋР С“Р РЋРІР‚С™Р В РЎвЂўР РЋР РЏР В Р вЂ¦Р В РЎвЂР РЋР РЏ.\n`);
            run.commitSha = priorSha;
          }
          const doctorRepair = run.doctorRepair?.revision === run.revision ? run.doctorRepair : undefined;
          const repairDiagnostic = doctorRepair?.stage === run.stage ? doctorRepair.diagnostic : undefined;
          const feedback = repairDiagnostic || (previous && run.summary.startsWith(previous.summary)) ? '' : run.summary;
          const effectiveChecks = wfNode?.checkCommands ?? run.settings.checks;
          const stageSettings = {
            ...run.settings,
            ...(effectiveMcp !== undefined ? { mcpServers: effectiveMcp } : {}),
            checks: project.packageManager === 'pnpm' ? effectiveChecks.map(check => projectCommand(check, project)) : effectiveChecks,
          };
          let browserUrl: string | undefined;
          if (run.settings.browser && [AgentRole.Tester, AgentRole.VisualValidator].includes(profile.role as 'tester' | 'visual-validator')) {
            await prepareStage();
            browser = new BrowserSession();
            browserUrl = await guardGit(worktree, `browser:${profile.role}`, () => browser!.start(run.settings.browser!, cwd, controller.signal, this.executor, progress));
          }
          const writerReportsAcceptance = !!run.routing && (writes || Boolean(run.dag)) && PipelinePolicy.reportsAcceptance(run.settings, run.stage, run.feature, Boolean(run.dag));
          const effectiveMaxToolCalls = run.checkpointBudgets
            ? Math.max(wfNode?.maxToolCalls ?? 0, run.settings.maxStageToolCalls ?? 60)
            : (wfNode?.maxToolCalls ?? run.settings.maxStageToolCalls ?? 60);
          const activeGraphNode = run.settings.workflowGraph?.nodes.find(node => node.id === run.workflowState?.activeNodeId);
          const contextMode = activeGraphNode && activeGraphNode.kind === 'agent' ? activeGraphNode.contextMode : undefined;
          const decompPolicy = profile.role === AgentRole.Analyst
            ? PipelinePolicy.decompositionMode({ settings: run.settings, taskType: ((pack as { type?: string }).type ?? 'task') as 'feature' | 'task' | 'bug', routing: run.routing, isChildRun: Boolean(run.dagParentRunId),
              size: TaskSize.estimate({ title: (pack as { title?: string }).title, description: (pack as { description?: string }).description, plan: (pack as { plan?: unknown }).plan }) })
            : undefined;
          const prompt = buildStagePrompt({
            workspace, role: profile.role, instructions: profile.instructions, context, feedback, diff: '',
            artifacts: visualArtifacts?.map(image => image.path) ?? run.settings.artifactPaths,
            checks: stageSettings.checks, checkout: run.checkout, packet, isReadOnlyStage, isDesignReviewStage,
            packageManager: project.packageManager, writerReportsAcceptance, repairDiagnostic,
            recoveryError: recovery?.error, browserUrl, reviewFeedback: run.reviewFeedback, reviewImages,
            overlapPreparation, trustedExecution: run.trustedExecution, effectiveMaxToolCalls, settings: run.settings,
            planProposalFeedback: planProposal?.feedback, decompPolicy, precedingNodes, wfNode, redact, contextMode,
          });

          let outcome: AgentOutcome;
          let stageSaboteurState: SaboteurRunState | undefined = saved?.saboteur ?? run.saboteur;
          const checksEvidence: StageEvidence['checks'] = saved?.checks ? [...saved.checks]
            : previous?.current && [AgentRole.Reviewer, AgentRole.VisualValidator].includes(profile.role as 'reviewer' | 'visual-validator') ? [...previous.checks] : [];

          if (saved) {
            if (needsPreparation && overlapPreparation) {
              await phase(RunPhase.Setup, 'Р В РЎСџР В РЎвЂўР В РўвЂР В РЎвЂ“Р В РЎвЂўР РЋРІР‚С™Р В РЎвЂўР В Р вЂ Р В РЎвЂќР В Р’В° Р В Р’В·Р В Р’В°Р В Р вЂ Р В РЎвЂР РЋР С“Р В РЎвЂР В РЎВР В РЎвЂўР РЋР С“Р РЋРІР‚С™Р В Р’ВµР В РІвЂћвЂ“ Р В РЎвЂ”Р В Р’ВµР РЋР вЂљР В Р’ВµР В РўвЂ Р В Р вЂ Р В РЎвЂўР РЋР С“Р РЋР С“Р РЋРІР‚С™Р В Р’В°Р В Р вЂ¦Р В РЎвЂўР В Р вЂ Р В Р’В»Р В Р’ВµР В Р вЂ¦Р В РЎвЂР В Р’ВµР В РЎВ checkpoint.');
              await prepareStage();
            }
            outcome = this.parseOutcome(JSON.stringify(saved.outcome));
            await phase(RunPhase.Preparing, 'Р В Р’В Р В Р’ВµР В Р’В·Р РЋРЎвЂњР В Р’В»Р РЋР Р‰Р РЋРІР‚С™Р В Р’В°Р РЋРІР‚С™ Р В Р’В°Р В РЎвЂ“Р В Р’ВµР В Р вЂ¦Р РЋРІР‚С™Р В Р’В° Р В Р вЂ Р В РЎвЂўР РЋР С“Р РЋР С“Р РЋРІР‚С™Р В Р’В°Р В Р вЂ¦Р В РЎвЂўР В Р вЂ Р В Р’В»Р В Р’ВµР В Р вЂ¦ Р В РЎвЂР В Р’В· checkpoint; Р В РЎвЂ”Р В РЎвЂўР В Р вЂ Р РЋРІР‚С™Р В РЎвЂўР РЋР вЂљР В Р вЂ¦Р РЋРІР‚в„–Р В РІвЂћвЂ“ Р В Р вЂ Р РЋРІР‚в„–Р В Р’В·Р В РЎвЂўР В Р вЂ  Р В РЎВР В РЎвЂўР В РўвЂР В Р’ВµР В Р’В»Р В РЎвЂ Р В Р вЂ¦Р В Р’Вµ Р В Р вЂ¦Р РЋРЎвЂњР В Р’В¶Р В Р’ВµР В Р вЂ¦.');
          } else if (isSaboteurStage) {
            const saboteurResult = await executeSaboteurStage({
              channel: this.channel, executor: this.executor, registry: this.registry, run, profile, connection,
              stageTaskId, pack, cwd, priorSha, priorStatus, key, checkpoint, wfNode, controller,
              phase, progress, redact, reportUsage, armBudget, git: (args, dir = cwd) => git(args, dir), token,
            });
            outcome = saboteurResult.outcome;
            saved = saboteurResult.saved;
            stageSaboteurState = saboteurResult.saboteurState;
          } else {
            const attempt = await executeGuardedAgentAttempt({
              channel: this.channel, registry: this.registry, run, token, profile, connection, stageSettings, stageTaskId,
              worktree, cwd, prompt, packet, requirementsKey, baseline, key, sessionKey, memory, priorSha, priorStatus,
              priorFingerprint, checkpoint, needsPreparation, overlapPreparation, writerReportsAcceptance, effectiveMaxToolCalls,
              reviewImageData, visualArtifactData: visualArtifacts?.map(image => image.url),
              hasDoctorRepair: Boolean(doctorRepair), hasRecovery: Boolean(recovery), hasChannelError: () => Boolean(channelError),
              controller, phase, progress, redact, armBudget, clearBudget, setBudgetError: msg => { budgetError = msg; },
              setPreparationError: err => { preparationError = err; }, setRun: next => { run = next; },
              setMetering: sample => { metering = sample; }, getMetering: () => metering, reportUsage, prepareStage, guardGit, git,
            });
            if (attempt.recovered) {
              recovery = { stage: stageIdentity, error: attempt.recoveryError };
              continue;
            }
            outcome = attempt.outcome;
            saved = attempt.saved;
            priorStatus = attempt.priorStatus;
          }

          run = await finalizeStageAndComplete({
            run, token, profile, stageTaskId, pack, relationKey, requirementsKey, baseline, branch, repository, relative,
            common, featureWorktree, worktree, cwd, child, dagParentLocation, isReadOnlyStage, isSaboteurStage, writes,
            runsChecks, needsPreparation, outcome, saved, stageSaboteurState, checksEvidence, changedFiles, previous,
            previousScreenshots, checkpoint, handoff, coordinator, channel: this.channel, executor: this.executor,
            navigation: this.navigation, controller,
            flushPendingProgress: async () => {
              if (pending.length) await this.channel.call(AutomationTool.Progress, { id: run.id, leaseToken: token, text: redact(pending.take()) });
            },
            closeBrowser: async () => { await browser?.close(); browser = undefined; },
            deliverCheck, beginCheck, prepareStage, phase, progress, redact, guardGit, git,
          });
          recovery = undefined;
        }

        if (run.status === RunStatus.Integrating) await runIntegration(false);
      });
      finished = true;
    } catch (error) {
      const failure = error instanceof GitIntegrityError ? error : (preparationError ?? error);
      const message = redact(failure instanceof GitIntegrityError
        ? failure.message
        : (budgetError ?? `${this.stopping ? 'Worker Р В РЎвЂўР РЋР С“Р РЋРІР‚С™Р В Р’В°Р В Р вЂ¦Р В РЎвЂўР В Р вЂ Р В Р’В»Р В Р’ВµР В Р вЂ¦; Р РЋР вЂљР В Р’В°Р В Р’В±Р В РЎвЂўР РЋРІР‚РЋР В Р’В°Р РЋР РЏ Р В РЎвЂќР В РЎвЂўР В РЎвЂ”Р В РЎвЂР РЋР РЏ Р В РЎвЂ checkpoints Р РЋР С“Р В РЎвЂўР РЋРІР‚В¦Р РЋР вЂљР В Р’В°Р В Р вЂ¦Р В Р’ВµР В Р вЂ¦Р РЋРІР‚в„–. ' : ''}${channelError ? 'Tracker connection/lease lost. ' : ''}${failure instanceof Error ? failure.message : String(failure)}`));
      if (pending.length) {
        try { await this.channel.call(AutomationTool.Progress, { id: run.id, leaseToken: token, text: redact(pending.take()) }); } catch { /* Best-effort */ }
      }
      const failScreenshots = activeCwd ? await discoverStageScreenshots(activeCwd).catch(() => []) : [];
      const failResult = {
        ...(failure instanceof MissingCheckScriptsError ? { missingCheckScripts: failure.scripts } : {}),
        ...(failScreenshots.length ? { screenshots: failScreenshots } : {}),
      };
      try {
        await this.channel.call(AutomationTool.Fail, {
          id: run.id, leaseToken: token, text: message, error: recovery?.error,
          result: Object.keys(failResult).length ? failResult : undefined,
        });
      } catch {
        process.stderr.write(`${message}\n`);
      }
    } finally {
      finished = true;
      this.activeController = undefined;
      clearTimeout(timeout);
      clearInterval(heartbeat);
      for (const lease of leases.reverse()) lease.release();
      await browser?.close();
      await runtime?.close();
      preparation?.close();
      coordinator?.close();
    }
    return true;
  }
}
