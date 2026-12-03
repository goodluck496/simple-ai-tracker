import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { AutonomyGuard } from './autonomy-guard.js';
import {
  AGENT_ROLES,
  DEFAULT_AUTOMATION_SETTINGS,
  MergePolicy,
  ProviderKind,
  RunStatus,
} from '../../../shared/automation/contracts.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import { WorkflowNodeStatus } from '../../../shared/automation/workflow-graph.js';

function safetySettings(autonomySafety: NonNullable<typeof DEFAULT_AUTOMATION_SETTINGS.autonomySafety>) {
  return {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    repositoryPath: '/fixture',
    mergePolicy: MergePolicy.Local,
    connections: [{ id: 'n', label: 'Native', kind: ProviderKind.Native, supportsImages: true, isLocal: true }],
    agents: AGENT_ROLES.map(role => ({
      id: role,
      role,
      runner: 'codex' as const,
      connectionId: 'n',
      model: 'fixture',
      instructions: '',
    })),
    pipeline: ['developer', 'reviewer'],
    checks: [{ command: 'npm', args: ['test'] }],
    autoEnqueue: {
      enabled: true,
      onReady: true,
      triggerTag: 'auto',
    },
    autonomySafety,
  };
}

describe('SAT-80: Autonomy safety (Circuit Breaker, daily caps, watchdog)', () => {
  it('Circuit Breaker trips after N consecutive failures, blocks auto-enqueue, and resumes after resetCircuitBreaker()', () => {
    const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
    try {
      app.automationService.configure(safetySettings({
        circuitBreakerMaxConsecutiveFailures: 2,
      }));

      // Produce 2 consecutive failed runs
      for (let i = 1; i <= 2; i++) {
        const t = app.taskService.createTask({ title: `Падающая задача ${i}`, actor: 'user' });
        app.taskService.attachPlan({ id: t.id, planContent: '# Plan', actor: 'agent' });
        const run = app.automationService.enqueue(t.id, undefined, false);
        const claimed = app.automationService.claim(`w-${i}`)!;
        app.automationService.fail(run.id, claimed.leaseToken!, `Сбой #${i}`);
      }

      const statusBefore = app.automationService.autonomySafetyStatus();
      assert.equal(statusBefore.allowed, false);
      assert.equal(statusBefore.tripped, 'circuit_breaker');
      assert.equal(statusBefore.consecutiveFailures, 2);

      // Next ready task with tag 'auto' must NOT auto-enqueue, and paused flag gets persisted
      const blockedTask = app.taskService.createTask({ title: 'Новая задача после сбоев', tags: ['auto'], actor: 'user' });
      app.taskService.attachPlan({ id: blockedTask.id, planContent: '# Plan', actor: 'agent' });
      app.taskService.setStatus({ id: blockedTask.id, status: TaskStatus.Ready, actor: 'user' });
      assert.equal(app.automationService.list().filter(r => r.taskId === blockedTask.id).length, 0);
      assert.equal(app.automationService.settings().autonomySafety?.paused, true);

      // Reset pause + disable failure threshold (or after a successful run) -> allowed again
      app.automationService.configure(safetySettings({
        circuitBreakerMaxConsecutiveFailures: 5,
        paused: true,
        pauseReason: 'Manual pause',
      }));
      const afterReset = app.automationService.resetCircuitBreaker();
      assert.equal(afterReset.paused, false);
      assert.equal(afterReset.allowed, true);
    } finally {
      app.close();
    }
  });

  it('AutonomyGuard enforces daily run cap and daily input token cap in 24h window', () => {
    const now = '2026-12-04T12:00:00.000Z';
    const settings = safetySettings({
      circuitBreakerMaxConsecutiveFailures: 0,
      maxDailyAutoRuns: 2,
      maxDailyInputTokens: 50_000,
    });

    const mkRun = (id: string, createdAt: string, inputTokens: number) => ({
      id,
      taskId: `SAT-${id}`,
      status: RunStatus.Merged,
      stage: 0,
      revision: 0,
      workerId: null,
      leaseToken: null,
      leaseUntil: null,
      settings,
      createdAt,
      updatedAt: createdAt,
      branch: null,
      commitSha: null,
      summary: '',
      usageAttempts: [{
        id: `att-${id}`,
        kind: 'pipeline' as const,
        stage: 0,
        revision: 0,
        role: 'developer' as const,
        runner: 'codex' as const,
        model: 'fixture',
        startedAt: createdAt,
        updatedAt: createdAt,
        finished: true,
        usage: { inputTokens, outputTokens: 100, reportedRequests: 1, missingRequests: 0, source: 'codex-json' as const },
      }],
    });

    // 2 runs in last 24h -> hits maxDailyAutoRuns
    const capRuns = AutonomyGuard.evaluate(settings, [
      mkRun('1', '2026-12-04T08:00:00.000Z', 1000),
      mkRun('2', '2026-12-04T10:00:00.000Z', 1000),
    ], now);
    assert.equal(capRuns.allowed, false);
    assert.equal(capRuns.tripped, 'daily_runs');
    assert.equal(capRuns.dailyRuns, 2);

    // 1 run with 60k input tokens -> hits maxDailyInputTokens
    const capTokens = AutonomyGuard.evaluate(settings, [
      mkRun('3', '2026-12-04T11:00:00.000Z', 60_000),
    ], now);
    assert.equal(capTokens.allowed, false);
    assert.equal(capTokens.tripped, 'daily_tokens');
    assert.equal(capTokens.dailyInputTokens, 60_000);

    // Old run (> 24h ago) does not count toward daily caps
    const oldAllowed = AutonomyGuard.evaluate(settings, [
      mkRun('4', '2026-12-02T00:00:00.000Z', 90_000),
    ], now);
    assert.equal(oldAllowed.allowed, true);
    assert.equal(oldAllowed.dailyRuns, 0);
    assert.equal(oldAllowed.dailyInputTokens, 0);
  });

  it('Watchdog re-queues stalled run up to watchdogMaxRecoveries and fails it once exhausted', () => {
    let currentMs = Date.parse('2026-12-04T00:00:00.000Z');
    const clock = { now: () => new Date(currentMs).toISOString() };
    const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger(), clock });
    try {
      app.automationService.configure(safetySettings({
        watchdogStaleMinutes: 10,
        watchdogMaxRecoveries: 1,
      }));

      const t = app.taskService.createTask({ title: 'Зависшая задача', actor: 'user' });
      app.taskService.attachPlan({ id: t.id, planContent: '# Plan', actor: 'agent' });
      const run = app.automationService.enqueue(t.id, undefined, false);
      const claimed = app.automationService.claim('w-stale')!;
      assert.equal(claimed.status, RunStatus.Running);

      // Advance clock by 15 minutes (exceeds 10m threshold) -> 1st watchdog re-queues
      currentMs += 15 * 60_000;
      const firstPass = app.automationService.runWatchdog();
      assert.deepEqual(firstPass.requeued, [run.id]);
      assert.deepEqual(firstPass.failed, []);

      const afterRequeue = app.automationService.detail(run.id).run;
      assert.equal(afterRequeue.status, RunStatus.Queued);
      assert.equal(afterRequeue.leaseToken, null);
      assert.equal(afterRequeue.watchdogRecoveries, 1);

      // Claim again and stall another 15 minutes -> 2nd watchdog fails the run
      app.automationService.claim('w-stale-2');
      currentMs += 15 * 60_000;
      const secondPass = app.automationService.runWatchdog();
      assert.deepEqual(secondPass.requeued, []);
      assert.deepEqual(secondPass.failed, [run.id]);

      const afterFail = app.automationService.detail(run.id).run;
      assert.equal(afterFail.status, RunStatus.Failed);
      assert.equal(afterFail.workflowState?.nodeStatus, WorkflowNodeStatus.Failed);
    } finally {
      app.close();
    }
  });
});
