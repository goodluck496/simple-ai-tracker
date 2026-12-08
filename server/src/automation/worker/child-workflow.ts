import fs from 'node:fs/promises';
import { AgentRole, AgentVerdict, type AgentOutcome, type AgentRun } from '../../../../shared/automation/contracts.js';
import { CommitMessage } from '../../../../shared/automation/commit-message.js';
import { Decomposition } from '../../../../shared/automation/decomposition.js';
import { AutomationTool } from '../../../../shared/automation/protocol.js';
import { RunPhase } from '../../../../shared/automation/queue.js';
import type { ProcessExecutor } from '../runners/process-executor.js';
import { GitIntegrity } from './git-integrity.js';
import type { TrackerChannel } from './mcp-client.js';
import type { RuntimeCoordinator } from './runtime-coordinator.js';
import type { RunWorkspace } from './run-workspace.js';
import { SquashIntegration } from './squash-integration.js';
import { StageCheckpoint } from './stage-checkpoint.js';

export type ChildScope = ReturnType<typeof Decomposition.child>;
export type WorkspaceLocation = Awaited<ReturnType<typeof RunWorkspace.describe>>;

export async function prepareChildWorktree(input: {
  readonly run: AgentRun;
  readonly child: ChildScope;
  readonly featureWorktree: string;
  readonly branch: string;
  readonly repository: string;
  readonly common: string;
  readonly executor: ProcessExecutor;
  readonly signal: AbortSignal;
  readonly git: (args: string[], dir?: string) => Promise<string>;
}): Promise<string> {
  const { run, child, featureWorktree, branch, repository, common, executor, signal, git } = input;
  const worktree = child ? `${featureWorktree}-child-${child.key}` : featureWorktree;
  if (child) {
    try {
      await fs.access(worktree);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (run.feature!.children.some(c => child.dependsOn.includes(c.key) && c.state !== 'merged')) {
        throw new Error('Child dependencies have not been reviewed and merged.');
      }
      await git(['worktree', 'add', '-b', `sat-child/${run.id}-${child.key}`, worktree, branch]);
    }
    if ((await git(['branch', '--show-current'], worktree)).trim() !== `sat-child/${run.id}-${child.key}`) {
      throw new Error('Child worktree identity changed.');
    }
    await GitIntegrity.configureWorktree(executor, repository, common, worktree, signal);
  }
  return worktree;
}

export async function verifyFeatureRequirementsUnchanged(input: {
  readonly run: AgentRun;
  readonly child: ChildScope;
  readonly pack: Record<string, unknown>;
  readonly channel: TrackerChannel;
}): Promise<void> {
  const { run, child, pack, channel } = input;
  if (!run.feature) return;
  const parent = child
    ? await channel.call<Record<string, unknown>>('tracker_get_task', { id: run.taskId, commentsLimit: 0 })
    : pack;
  if (run.feature.requirementsKey !== StageCheckpoint.key({
    description: parent.description,
    plan: (parent.plan as { content?: string } | undefined)?.content,
  })) {
    throw new Error('Parent feature requirements changed after decomposition; review the split and child plans before starting a new run.');
  }
}

export async function deliverChildOutcomeIfNeeded(input: {
  readonly run: AgentRun;
  readonly child: ChildScope;
  readonly dagParentLocation?: WorkspaceLocation;
  readonly profileRole: AgentRole;
  readonly outcome: AgentOutcome;
  readonly sha: string;
  readonly pack: Record<string, unknown>;
  readonly requirementsKey: string;
  readonly featureWorktree: string;
  readonly worktree: string;
  readonly branch: string;
  readonly common: string;
  readonly token: string;
  readonly coordinator?: RuntimeCoordinator;
  readonly channel: TrackerChannel;
  readonly executor: ProcessExecutor;
  readonly signal: AbortSignal;
  readonly phase: (value: RunPhase, text: string) => Promise<void>;
  readonly git: (args: string[], dir?: string) => Promise<string>;
}): Promise<{ sha: string; outcome: AgentOutcome }> {
  const {
    run, child, dagParentLocation, profileRole, pack, requirementsKey, featureWorktree,
    worktree, branch, common, token, coordinator, channel, executor, signal, phase, git,
  } = input;
  let { sha, outcome } = input;

  if (child && profileRole === AgentRole.Reviewer && outcome.verdict === AgentVerdict.Pass && !outcome.questions?.length) {
    const sourceSha = sha;
    const delivered = await new SquashIntegration(executor).run({
      runId: `${run.id}-child-${child.key}-r${run.revision}`,
      taskId: child.taskId,
      repository: featureWorktree,
      common,
      sourceSha,
      targetBranch: branch,
      directory: worktree,
      message: child.commitMessage ?? '',
      contextKey: requirementsKey,
      maxAttempts: 1,
      signal,
      authorize: async () => { await channel.call(AutomationTool.Heartbeat, { id: run.id, leaseToken: token }); },
      record: async info => { await phase(RunPhase.Merge, `Child ${child.taskId}: ${info.state}`); },
      prepare: async () => {},
      checks: async () => {},
      resolve: async () => { throw new Error('Child conflicts require a new development review; automatic publication is stopped.'); },
    });
    sha = delivered.candidateSha ?? delivered.baseSha;
    outcome = { ...outcome, delivery: { childKey: child.key, sourceSha, mergedSha: sha } };
  }

  if (run.dagParentRunId && run.dagNodeKey && dagParentLocation && profileRole === AgentRole.Reviewer && outcome.verdict === AgentVerdict.Pass && !outcome.questions?.length) {
    const sourceSha = sha;
    const branchLease = await coordinator!.acquire(`dag-branch:${run.dagParentRunId}`, signal);
    try {
      const cherry = (await git(['cherry', dagParentLocation.branch, sourceSha])).trim().split(/\r?\n/).filter(Boolean);
      const alreadyApplied = cherry.length > 0 && cherry.every(line => line.startsWith('- '));
      const existingDeliveredSha = alreadyApplied
        ? (await git(['log', '-n', '20', '--fixed-strings', `--grep=[#${run.taskId}]`, '--format=%H', dagParentLocation.branch])).trim().split(/\r?\n/)[0]
        : '';
      if (existingDeliveredSha && /^[a-f0-9]{40,64}$/.test(existingDeliveredSha)) {
        sha = existingDeliveredSha;
      } else {
        const subject = CommitMessage.forTask(run.mergeMessage, run.taskId, String(pack.title ?? run.taskId));
        const delivered = await new SquashIntegration(executor).run({
          runId: `${run.dagParentRunId}-dag-${run.dagNodeKey}-r${run.revision}`,
          taskId: run.taskId,
          repository: dagParentLocation.directory,
          common,
          sourceSha,
          targetBranch: dagParentLocation.branch,
          directory: worktree,
          message: subject,
          contextKey: requirementsKey,
          maxAttempts: 1,
          signal,
          authorize: async () => { await channel.call(AutomationTool.Heartbeat, { id: run.id, leaseToken: token }); },
          record: async info => { await phase(RunPhase.Merge, `DAG child ${run.dagNodeKey} (${run.taskId}): ${info.state}`); },
          prepare: async () => {},
          checks: async () => {},
          resolve: async () => { throw new Error('Child conflicts require a new development review; automatic publication is stopped.'); },
        });
        sha = delivered.candidateSha ?? delivered.baseSha;
      }
    } finally {
      await branchLease.release();
    }
    outcome = { ...outcome, delivery: { childKey: run.dagNodeKey, sourceSha, mergedSha: sha } };
  }

  return { sha, outcome };
}
