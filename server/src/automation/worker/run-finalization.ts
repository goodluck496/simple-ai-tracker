import path from 'node:path';
import {
  AgentRole,
  AgentVerdict,
  WRITABLE_AGENT_ROLES,
  type AgentOutcome,
  type AgentRun,
  type SaboteurRunState,
} from '../../../../shared/automation/contracts.js';
import { CommitMessage } from '../../../../shared/automation/commit-message.js';
import type { CheckExecution } from '../../../../shared/automation/improvement-metrics.js';
import { PipelinePolicy } from '../../../../shared/automation/pipeline-policy.js';
import { projectCommand } from '../../../../shared/automation/project.js';
import { AutomationTool } from '../../../../shared/automation/protocol.js';
import { RunPhase } from '../../../../shared/automation/queue.js';
import { SCREENSHOT_LIMIT } from '../../../../shared/automation/screenshots.js';
import type { TokenUsage } from '../../../../shared/automation/token-usage.js';
import type { StageEvidence } from '../../../../shared/automation/work-order.js';
import type { WorkflowNodeRequest } from '../../../../shared/automation/workflow-execution.js';
import { WorkflowNodeKind } from '../../../../shared/automation/workflow-graph.js';
import { checkFingerprint } from '../check-evidence.js';
import { assertProjectCheckScripts, readProjectPackageManager } from '../package-manager.js';
import { PipelineHelper } from '../pipeline-helper.js';
import { ProcessExecutionError, type ProcessExecutor } from '../runners/process-executor.js';
import type { AgentRunnerRegistry } from '../runners/registry.js';
import { TaskEnvironment } from '../runners/task-environment.js';
import { readCriterionImages, runWithBrowserEvidence } from './browser-check-evidence.js';
import { CheckJournal } from './check-journal.js';
import type { WorktreeCodeGraph } from './code-navigation.js';
import type { TrackerChannel } from './mcp-client.js';
import { MergeResolver } from './merge-resolver.js';
import { PostOperationRunner } from './post-operation-runner.js';
import type { RunPreparation } from './run-preparation.js';
import { SquashIntegration } from './squash-integration.js';
import { StageCheckpoint, type StageResult } from './stage-checkpoint.js';
import type { StageHandoff } from './stage-handoff.js';
import { parseAgentOutcome } from './stage-prompt.js';
import { discoverStageScreenshots, listDiscoveredScreenshotPaths } from './stage-screenshots.js';
import { executeWorkflowNode } from './workflow-node-executor.js';
import { deliverChildOutcomeIfNeeded, type ChildScope, type WorkspaceLocation } from './child-workflow.js';
import { verifyDeveloperProtectedTests } from './saboteur-stage.js';
import type { RuntimeCoordinator } from './runtime-coordinator.js';

export interface IntegrateRunInput {
  readonly run: AgentRun;
  readonly token: string;
  readonly recoveryOnly: boolean;
  readonly repository: string;
  readonly relative: string;
  readonly featureWorktree: string;
  readonly common: string;
  readonly channel: TrackerChannel;
  readonly executor: ProcessExecutor;
  readonly registry: AgentRunnerRegistry;
  readonly navigation?: WorktreeCodeGraph;
  readonly preparation?: RunPreparation;
  readonly controller: AbortController;
  readonly git: (args: string[], dir?: string) => Promise<string>;
  readonly projectDirectory: (worktree: string) => Promise<string>;
  readonly deliverCheck: (result: CheckExecution) => Promise<void>;
  readonly beginCheck: (result: CheckExecution) => Promise<void>;
  readonly phase: (value: RunPhase, text: string) => Promise<void>;
  readonly progress: (text: string) => void;
  readonly redact: (value: string) => string;
  readonly armBudget: () => void;
  readonly clearBudget: () => void;
  readonly setRun: (run: AgentRun) => void;
  readonly setPublishing: (value: boolean) => void;
  readonly setMetering: (sample: { attemptId: string; usage?: TokenUsage; terminal?: boolean } | undefined) => void;
  readonly getMetering: () => { attemptId: string; usage?: TokenUsage; terminal?: boolean } | undefined;
  readonly reportUsage: (sample: { attemptId: string; usage?: TokenUsage }, finished?: boolean) => Promise<void>;
}

export async function integrateRun(input: IntegrateRunInput): Promise<void> {
  const {
    token, recoveryOnly, repository, relative, featureWorktree, common, channel, executor, registry,
    navigation, preparation, controller, git, projectDirectory, deliverCheck, beginCheck, phase, progress,
    redact, armBudget, clearBudget, setRun, setPublishing, setMetering, getMetering, reportUsage,
  } = input;
  let { run } = input;

  if (!recoveryOnly && (await git(['rev-parse', 'HEAD'], featureWorktree)).trim() !== run.commitSha) {
    throw new Error('Source branch changed after review.');
  }
  const pack = await channel.call<Record<string, unknown>>('tracker_get_task', { id: run.taskId, commentsLimit: 0 });
  const context = { id: pack.id, title: pack.title, description: pack.description, plan: pack.plan, questions: pack.questions, relations: pack.relations, comments: [] };
  const resolver = new MergeResolver(executor, async (profile, prompt, directory, signal, maxTools, worktreeRoot) => {
    const started = await channel.call<{ attemptId: string }>(AutomationTool.BeginStage, { id: run.id, leaseToken: token, phase: 'resolver' });
    setMetering({ attemptId: started.attemptId });
    let complete = false;
    try {
      run = await channel.call<AgentRun>(AutomationTool.Heartbeat, { id: run.id, leaseToken: token });
      setRun(run);
      armBudget();
      const connection = run.settings.connections.find(c => c.id === profile.connectionId)!;
      const result = await registry.get(profile.runner).run({
        runId: run.id, cwd: directory, worktreeRoot, profile, connection,
        prompt, settings: run.settings, trustedExecution: run.trustedExecution, signal, maxToolCalls: maxTools,
        onUsage: usage => { const cur = getMetering(); if (cur) setMetering({ ...cur, usage }); },
      }, progress);
      const cur = getMetering();
      if (result.usage && cur) setMetering({ ...cur, usage: result.usage });
      const outcome = parseAgentOutcome(result.text);
      outcome.summary = redact(outcome.summary);
      if (outcome.verdict === AgentVerdict.Questions && outcome.questions?.length) {
        await channel.call('tracker_ask_questions', { id: run.taskId, questions: outcome.questions, phase: 'testing' });
      }
      complete = true;
      return outcome;
    } finally {
      clearBudget();
      await phase(RunPhase.Merge, 'Вызов агента разрешения конфликтов завершён.');
      const sample = getMetering();
      if (sample) {
        setMetering(undefined);
        await reportUsage(sample, complete);
      }
    }
  });
  const journal = new CheckJournal(path.join(featureWorktree, '.sat', 'checks'), deliverCheck, beginCheck);
  await new SquashIntegration(executor).run({
    runId: run.id, taskId: run.taskId, repository, common,
    sourceSha: run.commitSha!, targetBranch: run.settings.baseBranch, directory: featureWorktree,
    message: CommitMessage.forTask(run.mergeMessage, run.taskId, String((context as { title?: string }).title ?? run.taskId)),
    contextKey: StageCheckpoint.key(context),
    maxAttempts: run.trustedExecution ? undefined : run.settings.maxMergeAttempts ?? 2,
    signal: controller.signal, recoveryOnly,
    authorize: async () => {
      run = await channel.call<AgentRun>(AutomationTool.Heartbeat, { id: run.id, leaseToken: token, phase: recoveryOnly ? 'recovery' : undefined });
      setRun(run);
    },
    record: async info => {
      setPublishing(info.state === 'publishing');
      await channel.call(AutomationTool.Integration, { id: run.id, leaseToken: token, result: info });
    },
    prepare: async directory => { await preparation!.prepare(await projectDirectory(directory), controller.signal, progress); },
    checkFingerprint: checkFingerprint(run.settings.checks),
    verifyChecks: (sha, attempt, ids) => run.settings.checks.length ? journal.verify(run, sha, attempt, ids) : Promise.resolve(true),
    checks: async (worktree, sha, attempt) => {
      const directory = await projectDirectory(worktree);
      const project = await readProjectPackageManager(directory);
      await assertProjectCheckScripts(directory, run.settings.checks);
      const results = await journal.run(run, 'candidate', sha, attempt, controller.signal, async check => {
        await executor.run({
          ...projectCommand(check, project), cwd: directory,
          env: TaskEnvironment.forNpm(), signal: controller.signal, compactProgress: true, onProgress: progress,
        });
      });
      return results.map(result => result.id);
    },
    resolve: (directory, files, base) => resolver.resolve(run, context, directory, files, base, controller.signal, relative),
  });
  await navigation?.syncAfterCommit(path.join(repository, relative), controller.signal, progress)
    .catch(err => progress(`CodeGraph post-merge sync warning: ${err instanceof Error ? err.message : String(err)}\n`));
  await channel.call(AutomationTool.Merged, { id: run.id, leaseToken: token });
}

export interface FinalizeStageInput {
  readonly run: AgentRun;
  readonly token: string;
  readonly profile: AgentRun['settings']['agents'][number];
  readonly stageTaskId: string;
  readonly pack: Record<string, unknown>;
  readonly relationKey: unknown;
  readonly requirementsKey: string;
  readonly baseline: string;
  readonly branch: string;
  readonly repository: string;
  readonly relative: string;
  readonly common: string;
  readonly featureWorktree: string;
  readonly worktree: string;
  readonly cwd: string;
  readonly child: ChildScope;
  readonly dagParentLocation?: WorkspaceLocation;
  readonly isReadOnlyStage: boolean;
  readonly isSaboteurStage: boolean;
  readonly writes: boolean;
  readonly runsChecks: boolean;
  readonly needsPreparation: boolean;
  readonly outcome: AgentOutcome;
  readonly saved: StageResult;
  readonly stageSaboteurState?: SaboteurRunState;
  readonly checksEvidence: StageEvidence['checks'];
  readonly changedFiles: string[];
  readonly previous?: StageEvidence;
  readonly previousScreenshots: string[];
  readonly checkpoint: StageCheckpoint;
  readonly handoff: StageHandoff;
  readonly coordinator?: RuntimeCoordinator;
  readonly channel: TrackerChannel;
  readonly executor: ProcessExecutor;
  readonly navigation?: WorktreeCodeGraph;
  readonly controller: AbortController;
  readonly flushPendingProgress: () => Promise<void>;
  readonly closeBrowser: () => Promise<void>;
  readonly deliverCheck: (result: CheckExecution) => Promise<void>;
  readonly beginCheck: (result: CheckExecution) => Promise<void>;
  readonly prepareStage: (guarded?: boolean) => Promise<void>;
  readonly phase: (value: RunPhase, text: string) => Promise<void>;
  readonly progress: (text: string) => void;
  readonly redact: (value: string) => string;
  readonly guardGit: <T>(worktreePath: string, stageLabel: string, fn: () => Promise<T>) => Promise<T>;
  readonly git: (args: string[], dir?: string) => Promise<string>;
}

export async function finalizeStageAndComplete(input: FinalizeStageInput): Promise<AgentRun> {
  const {
    token, profile, stageTaskId, pack, relationKey, baseline, branch, repository, relative, common,
    featureWorktree, worktree, cwd, child, dagParentLocation, isReadOnlyStage, isSaboteurStage, writes,
    runsChecks, needsPreparation, saved, checksEvidence, changedFiles, previous, previousScreenshots,
    checkpoint, handoff, coordinator, channel, executor, navigation, controller, flushPendingProgress,
    closeBrowser, deliverCheck, beginCheck, prepareStage, phase, progress, redact, guardGit, git,
  } = input;
  let { run, outcome, stageSaboteurState, requirementsKey } = input;

  const discoveredScreenshotPaths = await listDiscoveredScreenshotPaths(cwd);
  const screenshots = await discoverStageScreenshots(cwd, outcome.screenshots);
  if (profile.role === AgentRole.Tester && outcome.verdict === AgentVerdict.Pass
    && run.routing?.decision.brief.criteria.some(c => c.method === 'browser') && !screenshots.length) {
    throw new Error('Browser acceptance requires a captured screenshot in outcome.screenshots, plus scenario assertions in the criterion report.');
  }
  if (!isReadOnlyStage && profile.role === AgentRole.Developer && !pack.plan && outcome.verdict === AgentVerdict.Pass) {
    const latest = await channel.call<Record<string, unknown>>('tracker_get_task', { id: stageTaskId, commentsLimit: 1 });
    if (!latest.plan) {
      await checkpoint.invalidate();
      throw new Error('Developer must save implementationPlan through the stage checkpoint before editing sources.');
    }
    requirementsKey = StageCheckpoint.key({ description: pack.description, plan: latest.plan, questions: pack.questions, relations: relationKey });
  }
  if (isReadOnlyStage) {
    const worktreeChanged = saved.priorFingerprint !== undefined
      ? await checkpoint.fingerprint() !== saved.priorFingerprint
      : saved.priorStatus.trim()
        ? (await git(['status', '--porcelain', '--', '.', ':!.sat'], cwd)) !== saved.priorStatus
        : !await checkpoint.isClean();
    if ((await git(['rev-parse', 'HEAD'], cwd)).trim() !== saved.priorHead || worktreeChanged) {
      const diagnostic = outcome.verdict === AgentVerdict.Pass ? '' : `\nРезультат этапа: ${outcome.summary.slice(0, 4000)}`;
      throw new Error(`Read-only stage modified the worktree or HEAD.${diagnostic}`);
    }
  } else if (!isSaboteurStage && outcome.verdict === AgentVerdict.Pass) {
    await git(['add', '-A', '--', '.'], cwd);
    await checkpoint.save(saved);
    const staged = (await git(['diff', '--cached', '--name-only', '-z'], worktree)).split('\0').filter(Boolean);
    if (relative && staged.some(file => !file.startsWith(relative.split(path.sep).join('/') + '/'))) {
      throw new Error('В индекс Git добавлены файлы за пределами выбранного приложения. Проверьте рабочую копию.');
    }
    if (staged.some(file => /(^|\/)(?:node_modules|\.sat|\.codegraph)(?:\/|$)/.test(file))) {
      throw new Error('Generated dependencies/runtime must not be committed. Fix ignore rules before resuming.');
    }
    if ((await git(['diff', '--cached', '--name-only'], cwd)).trim()) {
      const diffStat = (await git(['diff', '--cached', '--stat'], cwd)).slice(0, 1000);
      const message = await PipelineHelper.repairCommitMessage(outcome.commitMessage, stageTaskId, String(pack.title ?? stageTaskId), diffStat, run.settings);
      outcome.commitMessage = message;
      saved.outcome = outcome;
      await checkpoint.save(saved);
      await git(['commit', '-m', message], cwd);
      if ((await git(['log', '-1', '--format=%s'], cwd)).trim() !== message) {
        throw new Error('Git hook changed the validated commit subject; inspect the source branch.');
      }
      await navigation?.syncAfterCommit(cwd, controller.signal, progress, path.join(repository, relative));
    }
    await checkpoint.save(saved);
  }

  let sha = (await git(['rev-parse', 'HEAD'], cwd)).trim();
  if (profile.role === AgentRole.Developer && outcome.verdict === AgentVerdict.Pass && run.saboteur?.protectedTests?.length) {
    const verified = await verifyDeveloperProtectedTests({
      run, cwd, sha, outcome, stageSaboteurState, executor, signal: controller.signal,
    });
    outcome = verified.outcome;
    stageSaboteurState = verified.stageSaboteurState;
  }

  let checkFailed = false;
  if (runsChecks && outcome.verdict === AgentVerdict.Pass && !saved.checksComplete) {
    const checkProject = await readProjectPackageManager(cwd);
    await assertProjectCheckScripts(cwd, run.settings.checks);
    if (checkProject.packageManager === 'pnpm' && writes) await prepareStage();
    const journal = new CheckJournal(path.join(cwd, '.sat', 'checks'), deliverCheck, beginCheck);
    let failedCommand = '';
    try {
      saved.checkExecutions = await guardGit(worktree, `checks:${profile.role}`, () => journal.run(run, 'stage', sha, saved.checkAttempt ?? 1, controller.signal, configured =>
        runWithBrowserEvidence(cwd, async output => {
          await executor.run({
            ...projectCommand(configured, checkProject), cwd,
            env: TaskEnvironment.extend(TaskEnvironment.forNpm(), { SAT_BROWSER_EVIDENCE: output }),
            signal: controller.signal, compactProgress: true, onProgress: progress,
          });
        }), async configured => {
          const check = projectCommand(configured, checkProject);
          failedCommand = `${check.command} ${check.args.join(' ')}`;
          await phase(RunPhase.Checks, `Проверка: ${failedCommand}`);
        }));
      for (const check of saved.checkExecutions) checksEvidence.push({ command: check.command, args: check.args, exitCode: 0 });
    } catch (error) {
      if (!(error instanceof ProcessExecutionError) || !error.exitCode || controller.signal.aborted) throw error;
      checkFailed = true;
      const diagnostics = [error.stdout.trim().slice(-3000), error.stderr.trim().slice(-6000)].filter(Boolean).join('\n');
      outcome = {
        verdict: AgentVerdict.ChangesRequested,
        summary: redact(`Configured check failed: ${failedCommand} (exit ${error.exitCode})\n${diagnostics || error.message}`),
      };
    }
    const cleanUntracked = (await git(['ls-files', '--others', '--exclude-standard', '-z', '--', '.', ':!.sat'], cwd)).split('\0').filter(Boolean);
    const cleanTracked = (await git(['diff', 'HEAD', '--name-only', '-z', '--', '.', ':!.sat'], cwd)).split('\0').filter(Boolean);
    const dirtyFiles = [...new Set([...cleanTracked, ...cleanUntracked])];
    if ((await git(['rev-parse', 'HEAD'], cwd)).trim() !== sha || dirtyFiles.length > 0) {
      const filesList = dirtyFiles.slice(0, 10).map(f => `  • ${f}`).join('\n');
      const filesSummary = dirtyFiles.length > 0 ? `\nЗатронутые файлы (${dirtyFiles.length}):\n${filesList}${dirtyFiles.length > 10 ? '\n  • ...' : ''}` : '';
      throw new Error(`Checks changed the tested commit or left uncommitted files.${filesSummary}${checkFailed ? '\n' + outcome.summary : ''}`);
    }
    saved.outcome = outcome;
    saved.checks = checksEvidence;
    saved.checksComplete = outcome.verdict === AgentVerdict.Pass;
    if (saved.checksComplete) await checkpoint.save(saved);
  }

  await closeBrowser();
  await flushPendingProgress();
  const evidence = {
    stage: run.stage, revision: run.revision, role: profile.role, sha, requirementsKey,
    verdict: outcome.verdict, summary: outcome.summary,
    screenshotPaths: [...new Set([
      ...(outcome.screenshots ?? []),
      ...discoveredScreenshotPaths,
      ...(saved.checkExecutions ?? []).flatMap(check => check.browserResults?.map(result => result.screenshot) ?? []),
      ...(previous?.sha === sha ? previousScreenshots : []),
    ])].slice(0, SCREENSHOT_LIMIT),
    changedFiles: [...new Set([
      ...changedFiles,
      ...(await git(['diff', '--relative', '--name-only', '-z', `${baseline}...HEAD`, '--', '.', ':!.sat'], cwd)).split('\0').filter(Boolean),
    ])],
    checks: checksEvidence,
  };
  await handoff.save(evidence);

  const delivered = await deliverChildOutcomeIfNeeded({
    run, child, dagParentLocation, profileRole: profile.role, outcome, sha, pack, requirementsKey,
    featureWorktree, worktree, branch, common, token, coordinator, channel, executor, signal: controller.signal, phase, git,
  });
  sha = delivered.sha;
  outcome = { ...delivered.outcome, workerArtifacts: {
    files: evidence.changedFiles.slice(0, 150).map(file => redact(file)),
    screenshots: evidence.screenshotPaths.map(file => redact(file)),
    checks: checksEvidence.map(c => redact([c.command, ...c.args].join(' ') + ' · exit ' + c.exitCode)),
  } };

  const isPipelineComplete = PipelinePolicy.passStage(run.settings, run.stage) >= run.settings.pipeline.length
    && outcome.verdict === AgentVerdict.Pass && !outcome.questions?.length;
  const hasCodeModifications = changedFiles.length > 0 || (WRITABLE_AGENT_ROLES as readonly string[]).includes(profile.role);
  if (!isReadOnlyStage && isPipelineComplete && hasCodeModifications && run.settings.postOperations?.length) {
    for (const op of run.settings.postOperations) {
      await phase(RunPhase.PostOp, `Пост-операция: ${op.command} ${op.args.join(' ')}`);
      await guardGit(worktree, `post-op:${profile.role}`, () => new PostOperationRunner(executor).run(op, cwd, common, controller.signal, progress, relative));
    }
  }

  const criterionImages = await readCriterionImages(cwd, saved.checkExecutions ?? []);
  const workflowReceipts = saved.workflowReceipts ?? [];
  const workflowVars: Record<string, string> = {};
  let graphChecksPrepared = needsPreparation;
  while (true) {
    const completed = await channel.call<AgentRun | { workflowNode: WorkflowNodeRequest }>(
      AutomationTool.CompleteStage, {
        id: run.id, leaseToken: token, outcome, branch, commitSha: sha,
        result: {
          screenshots, checkFailed, checkIds: saved.checkExecutions?.map(check => check.id), criterionImages,
          ...(stageSaboteurState ? { saboteur: stageSaboteurState } : {}),
          ...(run.settings.workflowGraph ? { workflowReceipts } : {}),
        },
      },
    );
    if (!('workflowNode' in completed)) {
      run = completed;
      break;
    }
    const { node, index } = completed.workflowNode;
    if (index !== workflowReceipts.length || saved.pendingWorkflowNode) {
      throw new Error('A workflow node has no confirmed result. Inspect the previous execution before resuming.');
    }
    if (node.kind === WorkflowNodeKind.Check && !graphChecksPrepared) {
      await phase(RunPhase.Setup, 'Подготовка зависимостей перед первой проверкой графа.');
      await prepareStage();
      graphChecksPrepared = true;
    }
    await phase(RunPhase.Checks, node.label);
    controller.signal.throwIfAborted();
    saved.pendingWorkflowNode = node.id;
    await checkpoint.save(saved);
    const before = await checkpoint.fingerprint();
    const receipt = await guardGit(worktree, `workflow:${node.id}`, () => executeWorkflowNode(executor, node, run, {
      cwd, branch, sha, signal: controller.signal, vars: workflowVars,
      verifiedChecks: saved.checksComplete ? saved.checkExecutions : undefined,
    }));
    if ((await git(['rev-parse', 'HEAD'], cwd)).trim() !== sha || await checkpoint.fingerprint() !== before) {
      throw new Error('Workflow node changed the tested commit or worktree.');
    }
    if (receipt.checkEvidence) {
      for (const command of receipt.checkEvidence.commands) command.label = redact(command.label).slice(0, 320);
    }
    workflowReceipts.push({ ...receipt, summary: redact(receipt.summary).slice(0, 400) });
    saved.workflowReceipts = workflowReceipts;
    saved.pendingWorkflowNode = undefined;
    await checkpoint.save(saved);
  }
  return run;
}
