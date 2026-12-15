import fs from 'node:fs/promises';
import path from 'node:path';
import { RunStatus, type AgentRun } from '../../../../shared/automation/contracts.js';
import { AutomationTool } from '../../../../shared/automation/protocol.js';
import { RunPhase } from '../../../../shared/automation/queue.js';
import { isExecutableWorkflowNode, type WorkflowNodeReceipt } from '../../../../shared/automation/workflow-execution.js';
import { WorkflowHumanKind, WorkflowNodeKind } from '../../../../shared/automation/workflow-graph.js';
import type { ProcessExecutor } from '../runners/process-executor.js';
import { GitIntegrity } from './git-integrity.js';
import type { TrackerChannel } from './mcp-client.js';
import type { RunPreparation } from './run-preparation.js';
import { RunWorkspace } from './run-workspace.js';
import type { RuntimeCoordinator } from './runtime-coordinator.js';
import { StageCheckpoint } from './stage-checkpoint.js';
import { executeWorkflowNode } from './workflow-node-executor.js';
import type { ChildScope, WorkspaceLocation } from './child-workflow.js';

export async function ensureFeatureWorktree(input: {
  readonly run: AgentRun;
  readonly location: WorkspaceLocation;
  readonly dagParentLocation?: WorkspaceLocation;
  readonly coordinator: RuntimeCoordinator;
  readonly executor: ProcessExecutor;
  readonly signal: AbortSignal;
}): Promise<{ baseSha: string }> {
  const { run, location, dagParentLocation, coordinator, executor, signal } = input;
  const { root: repository, relative, directory: featureWorktree, common, branch, git } = location;

  let newCheckout = false;
  try {
    await fs.access(featureWorktree);
  } catch {
    await fs.mkdir(path.dirname(featureWorktree), { recursive: true });
    if (dagParentLocation) {
      const branchLease = await coordinator.acquire(`dag-branch:${run.dagParentRunId}`, signal);
      let startRef: string;
      try {
        try {
          await fs.access(dagParentLocation.directory);
        } catch {
          await fs.mkdir(path.dirname(dagParentLocation.directory), { recursive: true });
          const hasBranch = await git(['rev-parse', '--verify', `refs/heads/${dagParentLocation.branch}`]).then(() => true, () => false);
          if (hasBranch) {
            await git(['worktree', 'add', dagParentLocation.directory, dagParentLocation.branch]);
          } else {
            await git(['worktree', 'add', '-b', dagParentLocation.branch, dagParentLocation.directory, run.settings.baseBranch]);
          }
        }
        startRef = (await git(['rev-parse', dagParentLocation.branch])).trim();
      } finally {
        await branchLease.release();
      }
      await git(['worktree', 'add', '-b', branch, featureWorktree, startRef]);
    } else {
      await git(['worktree', 'add', '-b', branch, featureWorktree, run.integrationSourceSha ?? run.settings.baseBranch]);
    }
    newCheckout = true;
  }

  if ((await git(['branch', '--show-current'], featureWorktree)).trim() !== branch) {
    throw new Error('Worktree branch does not match run.');
  }
  await RunWorkspace.ignoreRuntime(common, relative);
  await GitIntegrity.configureWorktree(executor, repository, common, featureWorktree, signal);
  await GitIntegrity.assertNoPendingMarker(common, run.id, 'resume', { executor, worktree: featureWorktree });

  const descriptor = path.join(featureWorktree, '.sat', 'checkout.json');
  let baseSha: string;
  try {
    baseSha = JSON.parse(await fs.readFile(descriptor, 'utf8')).baseSha as string;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    baseSha = run.checkout?.baseSha ?? (await git(newCheckout ? ['rev-parse', 'HEAD'] : ['merge-base', 'HEAD', run.settings.baseBranch], featureWorktree)).trim();
    await RunWorkspace.atomic(descriptor, { baseSha, repository, runId: run.id });
  }
  return { baseSha };
}

export async function prepareSourceDependencies(input: {
  readonly run: AgentRun;
  readonly token: string;
  readonly repository: string;
  readonly featureWorktree: string;
  readonly featureProject: string;
  readonly baseSha: string;
  readonly preparation: RunPreparation;
  readonly channel: TrackerChannel;
  readonly signal: AbortSignal;
  readonly progress: (text: string) => void;
  readonly guardGit: <T>(worktreePath: string, stageLabel: string, fn: () => Promise<T>) => Promise<T>;
  readonly guarded?: boolean;
}): Promise<void> {
  const { run, token, repository, featureWorktree, featureProject, baseSha, preparation, channel, signal, progress, guardGit, guarded = true } = input;
  const runPrepare = () => preparation.prepare(featureProject, signal, progress);
  const dependency = guarded ? await guardGit(featureWorktree, 'setup', runPrepare) : await runPrepare();
  run.checkout = {
    repositoryRoot: repository,
    worktreePath: featureWorktree,
    baseSha,
    dependencyMode: dependency.mode,
    dependencyKey: dependency.key,
    dependencyNote: dependency.note,
  };
  await channel.call(AutomationTool.Checkout, { id: run.id, leaseToken: token, result: run.checkout });
}

export async function prepareStageDependencies(input: {
  readonly child: ChildScope;
  readonly worktree: string;
  readonly cwd: string;
  readonly preparation: RunPreparation;
  readonly signal: AbortSignal;
  readonly progress: (text: string) => void;
  readonly guardGit: <T>(worktreePath: string, stageLabel: string, fn: () => Promise<T>) => Promise<T>;
  readonly prepareSource: (guarded?: boolean) => Promise<void>;
  readonly guarded?: boolean;
}): Promise<void> {
  const { child, worktree, cwd, preparation, signal, progress, guardGit, prepareSource, guarded = true } = input;
  if (child) {
    const runPrepare = () => preparation.prepare(cwd, signal, progress);
    if (guarded) await guardGit(worktree, `setup:${child.key}`, runPrepare);
    else await runPrepare();
  } else {
    await prepareSource(guarded);
  }
}

export async function executeStartupWorkflowNodes(input: {
  readonly run: AgentRun;
  readonly token: string;
  readonly branch: string;
  readonly baseSha: string;
  readonly featureWorktree: string;
  readonly featureProject: string;
  readonly channel: TrackerChannel;
  readonly executor: ProcessExecutor;
  readonly signal: AbortSignal;
  readonly phase: (value: RunPhase, text: string) => Promise<void>;
  readonly redact: (value: string) => string;
  readonly prepareSource: (guarded?: boolean) => Promise<void>;
  readonly guardGit: <T>(worktreePath: string, stageLabel: string, fn: () => Promise<T>) => Promise<T>;
  readonly git: (args: string[], dir?: string) => Promise<string>;
}): Promise<AgentRun> {
  let { run } = input;
  const { token, branch, baseSha, featureWorktree, featureProject, channel, executor, signal, phase, redact, prepareSource, guardGit, git } = input;
  let startupPrepared = false;
  const startupVars: Record<string, string> = {};

  while (run.status === RunStatus.Running) {
    const state = run.workflowState;
    const node = run.settings.workflowGraph?.nodes.find(item => item.id === state?.activeNodeId);
    if (node?.kind === WorkflowNodeKind.Human && node.humanKind === WorkflowHumanKind.PlanApproval) {
      run = await channel.call<AgentRun>(AutomationTool.CompleteWorkflowNode, {
        id: run.id,
        leaseToken: token,
        branch,
        commitSha: (await git(['rev-parse', 'HEAD'], featureWorktree)).trim(),
        result: { edgeTraversals: state?.edgeTraversals },
      });
      break;
    }
    if (!isExecutableWorkflowNode(node)) break;
    signal.throwIfAborted();
    const sha = (await git(['rev-parse', 'HEAD'], featureWorktree)).trim();
    if (sha !== baseSha) throw new Error('Стартовый узел графа требует исходный коммит.');
    const key = StageCheckpoint.key([node.id, state?.edgeTraversals]);
    const directory = await RunWorkspace.localDirectory(featureWorktree, '.sat/workflow-start');
    const file = path.join(directory, 'checkpoint.json');
    const checkout = new StageCheckpoint(featureWorktree, run.stage, run.revision, args => git(args, featureWorktree));
    let saved: { key: string; sha: string; fingerprint: string; receipt?: WorkflowNodeReceipt; vars?: Record<string, string> } | undefined;
    try { saved = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (saved) {
      if (!saved.receipt || saved.sha !== sha || saved.fingerprint !== await checkout.fingerprint()) {
        throw new Error(`Узел «${node.label}» остался без подтверждённого результата. Проверьте предыдущий запуск.`);
      }
      Object.assign(startupVars, saved.vars);
    }
    if (saved?.key !== key) {
      if (node.kind === WorkflowNodeKind.Check && !startupPrepared) {
        await phase(RunPhase.Setup, 'Подготовка зависимостей перед первой проверкой графа.');
        await prepareSource();
        startupPrepared = true;
      }
      await phase(RunPhase.Checks, node.label);
      await channel.call(AutomationTool.Heartbeat, { id: run.id, leaseToken: token });
      signal.throwIfAborted();
      const fingerprint = await checkout.fingerprint();
      await RunWorkspace.atomic(file, { key, sha, fingerprint });
      const receipt = await guardGit(featureWorktree, `workflow-start:${node.id}`, () => executeWorkflowNode(executor, node, run, {
        cwd: featureProject, branch, sha, signal, vars: startupVars,
      }));
      if ((await git(['rev-parse', 'HEAD'], featureWorktree)).trim() !== sha || await checkout.fingerprint() !== fingerprint) {
        throw new Error('Стартовый узел изменил исходный коммит или рабочую копию.');
      }
      for (const command of receipt.checkEvidence?.commands ?? []) command.label = redact(command.label).slice(0, 320);
      receipt.summary = redact(receipt.summary).slice(0, 400);
      saved = { key, sha, fingerprint, receipt, vars: startupVars };
      await RunWorkspace.atomic(file, saved);
    }
    run = await channel.call<AgentRun>(AutomationTool.CompleteWorkflowNode, {
      id: run.id, leaseToken: token, branch, commitSha: sha,
      result: { edgeTraversals: state?.edgeTraversals, receipt: saved.receipt },
    });
  }
  return run;
}
