import type { AgentOutcome, AgentProfile, AgentRun, AgentThread } from '../../../shared/automation/contracts.js';
import { TaskRouting } from '../../../shared/automation/task-routing.js';
import { activeAgent, isPlanner } from './plan-gate.js';

export function supportsSession(runner: AgentProfile['runner']) {
  return ['codex', 'claude-code', 'opencode', 'antigravity'].includes(runner);
}

// A thread belongs to this run, task and effective profile, including routing overrides.
function binding(run: AgentRun, taskId: string, profile: AgentProfile) {
  return JSON.stringify([run.id, taskId, profile.id, profile.role, profile.runner, profile.connectionId,
    profile.model, profile.nativeProvider, profile.nativeProfile]);
}

export function continuingThread(run: AgentRun, taskId: string, profile: AgentProfile) {
  const node = activeAgent(run);
  if (!node || node.contextMode === 'blind') return;
  const repeat = isPlanner(node) && run.planProposal?.stage === run.stage;
  if (!repeat && node.contextMode !== 'continue') return;
  const key = binding(run, taskId, profile);
  return run.agentThreads?.find(t => t.binding === key);
}

export function saveThread(run: AgentRun, taskId: string, outcome: AgentOutcome): AgentThread[] | undefined {
  const node = activeAgent(run);
  if (!node || node.contextMode === 'blind') return run.agentThreads;
  const profile = TaskRouting.profile(run.settings, run.stage, run.routing);
  const key = binding(run, taskId, profile);
  const previous = continuingThread(run, taskId, profile);
  const attempt = run.usageAttempts?.at(-1);
  const conversationId = supportsSession(profile.runner) && attempt?.stage === run.stage
    && attempt.revision === run.revision && attempt.runner === profile.runner ? attempt.nativeSessionId ?? previous?.conversationId : undefined;
  // Store bounded, redacted outcomes only. Never persist tool transcripts, images or credentials.
  const turn = { node: node.label, verdict: outcome.verdict, summary: outcome.summary.slice(0, 1200),
    plan: outcome.plan?.slice(0, 2400) };
  return [...(run.agentThreads ?? []).filter(t => t.binding !== key).slice(-11),
    { binding: key, conversationId, turns: [...(previous?.turns ?? []), turn].slice(-6) }];
}
