import { ACTIVE_RUN_STATUSES, MergePolicy, RunStatus, type AgentRun } from '../../../shared/automation/contracts.js';
import { PipelinePolicy } from '../../../shared/automation/pipeline-policy.js';
import type {
  CheckEvidence,
  ImprovementMetrics,
  ImprovementPeriod,
  SkillVersionMetrics,
  WorkflowVersionMetrics,
} from '../../../shared/automation/improvement-metrics.js';
import { ImprovementService } from './improvement-service.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import { checkFingerprint, checksMatch } from './check-evidence.js';
import type { AgentRunRepository } from './run-repository.js';

export async function collectMetrics(runs: AgentRunRepository, period: ImprovementPeriod, asOf: string): Promise<ImprovementMetrics> {
  const cohort = await runs.cohort(period);
  const attempts = new Map<string, string[]>();
  for (const run of cohort) {
    const ids = attempts.get(run.taskId) ?? [];
    ids.push(run.id);
    attempts.set(run.taskId, ids);
  }
  const taskIds = new Set(attempts.keys());
  const metrics: ImprovementMetrics = { period, asOf, runs: cohort.length, tasks: taskIds.size,
    technical: { numerator: 0, denominator: 0 }, acceptance: { numerator: 0, denominator: taskIds.size },
    active: 0, stopped: 0, noRequiredChecks: 0, unknown: 0, awaitingAcceptance: 0, acceptedFirstAttempt: 0, occurrences: [] };
  metrics.taskRuns = Array.from(attempts, ([taskId, runIds]) => ({ taskId, runIds }));
  const byWf = new Map<string, WorkflowVersionMetrics & { taskIds: Set<string> }>();
  const bySkill = new Map<string, SkillVersionMetrics>();
  const touchWf = (version: string) => {
    let entry = byWf.get(version);
    if (!entry) {
      entry = { version, runs: 0, technical: { numerator: 0, denominator: 0 }, acceptedTasks: 0, acceptedFirstAttempt: 0, failures: 0, taskIds: new Set() };
      byWf.set(version, entry);
    }
    return entry;
  };
  const touchSkill = (skillId: string, version: string) => {
    const key = `${skillId}@${version}`;
    let entry = bySkill.get(key);
    if (!entry) {
      entry = { skillId, version, runs: 0, technical: { numerator: 0, denominator: 0 } };
      bySkill.set(key, entry);
    }
    return entry;
  };
  for (const run of cohort) {
    const wfEntry = touchWf(run.workflowVersion ?? 'legacy');
    wfEntry.runs++;
    wfEntry.taskIds.add(run.taskId);
    const skillEntries = (run.skillVersions ?? []).map(ref => {
      const e = touchSkill(ref.id, String(ref.version));
      e.runs++;
      return e;
    });
    const occurrences = await runs.occurrences(run.id);
    wfEntry.failures += occurrences.filter(item => !item.journalOnly).length;
    metrics.occurrences.push(...occurrences);
    if (ACTIVE_RUN_STATUSES.includes(run.status)) { metrics.active++; continue; }
    if (run.status === RunStatus.Cancelled && (run.userCancelledAt || !run.proposedFix)) { metrics.stopped++; continue; }
    const stages = run.settings.pipeline.map((_, index) => index).filter(stage => PipelinePolicy.checkAt(run.settings, stage, run.feature, Boolean(run.dag)));
    const candidateRequired = run.settings.mergePolicy === MergePolicy.Local;
    if (!run.settings.checks.length || (!stages.length && !candidateRequired)) { metrics.noRequiredChecks++; continue; }
    const checks = await runs.checks(run.id);
    const candidate = run.integration;
    const stagePassed = stages.every(stage => {
      const verification = run.stageChecks?.find(result => result.stage === stage && result.revision === run.revision && result.sha === run.commitSha);
      return !!verification && verifyRefs(checks, verification.ids, run, 'stage', verification.sha, stage);
    });
    const candidatePassed = !!candidate?.candidateSha && candidate.sourceSha === run.commitSha
      && candidate.checkFingerprint === checkFingerprint(run.settings.checks)
      && verifyRefs(checks, candidate.checkIds, run, 'candidate', candidate.candidateSha, undefined, candidate.attempt);
    const terminalSuccess = run.status === RunStatus.Review || run.status === RunStatus.Merged;
    if (terminalSuccess && stagePassed && (!candidateRequired || candidatePassed)) {
      metrics.technical.numerator++; metrics.technical.denominator++;
      wfEntry.technical.numerator++; wfEntry.technical.denominator++;
      for (const se of skillEntries) { se.technical.numerator++; se.technical.denominator++; }
    } else if (run.status !== RunStatus.Interrupted && (occurrences.some(item => item.technicalRejection && item.revision === run.revision)
      || checks.some(check => check.revision === run.revision && check.fingerprint === checkFingerprint(run.settings.checks)
        && (check.phase === 'stage' ? check.sha === run.commitSha : check.sha === candidate?.candidateSha && check.attempt === candidate.attempt)
        && (check.outcome.kind === 'launch_error' || (check.outcome.kind === 'exit' && check.outcome.code !== 0))))) {
      metrics.technical.denominator++;
      wfEntry.technical.denominator++;
      for (const se of skillEntries) { se.technical.denominator++; }
    } else metrics.unknown++;
  }
  for (const taskId of taskIds) {
    const task = await runs.db.prepare('SELECT status FROM tasks WHERE id = ?').get<{ status: string }>([taskId]);
    const accepted = task?.status === TaskStatus.Done ? (await runs.acceptedByUser(taskId)) : undefined;
    const history = await runs.taskHistory(taskId);
    if (accepted) {
      metrics.acceptance.numerator++;
      const started = history.filter(run => run.startedAt && run.startedAt <= accepted.at);
      const firstAttempt = started.length === 1 && readyForUser(started[0]) && started[0].revision === 0
        && !(await runs.occurrences(started[0].id)).some(item => item.at <= accepted.at)
        && !(await runs.checks(started[0].id)).some(check => check.at <= accepted.at
          && (check.outcome.kind === 'launch_error' || (check.outcome.kind === 'exit' && check.outcome.code !== 0)));
      if (firstAttempt) metrics.acceptedFirstAttempt++;
      for (const wf of byWf.values()) {
        if (wf.taskIds.has(taskId)) {
          wf.acceptedTasks++;
          if (firstAttempt) wf.acceptedFirstAttempt++;
        }
      }
    } else if (task?.status === TaskStatus.Review && history.some(readyForUser)) metrics.awaitingAcceptance++;
  }
  metrics.occurrences.sort((a, b) => b.at.localeCompare(a.at) || b.eventId - a.eventId);
  const audits = await runs.stageAudits(period);
  if (audits.length) {
    const findingCounts = new Map<string, { signal: string; suggestion: string; count: number }>();
    let repeatedReads = 0;
    let repeatedChecks = 0;
    let totalGrowth = 0;
    for (const audit of audits) {
      repeatedReads += audit.repeatedReads;
      repeatedChecks += audit.repeatedChecks;
      totalGrowth += audit.inputGrowth;
      for (const finding of audit.findings ?? []) {
        const k = `${finding.signal}:${finding.suggestion}`;
        const prev = findingCounts.get(k);
        if (prev) prev.count++;
        else findingCounts.set(k, { signal: finding.signal, suggestion: finding.suggestion, count: 1 });
      }
    }
    metrics.stageAudit = {
      totalAudits: audits.length,
      repeatedReads,
      repeatedChecks,
      avgInputGrowth: Math.round(totalGrowth / audits.length),
      topFindings: [...findingCounts.values()].sort((a, b) => b.count - a.count).slice(0, 8),
    };
  }
  if (byWf.size) {
    metrics.byWorkflowVersion = [...byWf.values()].map(({ taskIds: _t, ...rest }) => rest).sort((a, b) => b.runs - a.runs);
  }
  if (bySkill.size) {
    metrics.bySkillVersion = [...bySkill.values()].sort((a, b) => b.runs - a.runs);
  }
  const proposals = ImprovementService.generateProposals(metrics.occurrences, audits);
  if (proposals.length) metrics.proposals = proposals;
  return metrics;
}

function readyForUser(run: AgentRun): boolean { return run.status === RunStatus.Review || run.status === RunStatus.Merged; }

export function verifyRefs(checks: CheckEvidence[], ids: string[] | undefined, run: AgentRun,
  phase: CheckEvidence['phase'], sha: string, stage?: number, attempt?: number): boolean {
  if (!ids) return false;
  const byId = new Map(checks.map(check => [check.id, check]));
  const results = ids.map(id => byId.get(id)).filter((item): item is CheckEvidence => !!item);
  return results.length === ids.length && results.every(check => (stage === undefined || check.stage === stage)
    && (attempt === undefined || check.attempt === attempt))
    && checksMatch(results, run.settings.checks, { runId: run.id, phase, revision: run.revision, sha });
}
