import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { AutonomyGuard } from './autonomy-guard.js';
import {
  AUTOMATION_TIMING, AGENT_ROLES,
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

  it('SAT-81: expireLeases() automatically triggers watchdog on queue(false) and claim() for stalled running runs', () => {
    let currentMs = Date.parse('2026-12-04T02:00:00.000Z');
    const clock = { now: () => new Date(currentMs).toISOString() };
    const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger(), clock });
    try {
      app.automationService.configure(safetySettings({
        watchdogStaleMinutes: 10,
        watchdogMaxRecoveries: 1,
      }));

      const t = app.taskService.createTask({ title: 'Автоматический перехват зависшего запуска', actor: 'user' });
      app.taskService.attachPlan({ id: t.id, planContent: '# Plan', actor: 'agent' });
      const run = app.automationService.enqueue(t.id, undefined, false);
      const firstClaim = app.automationService.claim('w-night-1')!;
      assert.equal(firstClaim.id, run.id);
      assert.equal(firstClaim.status, RunStatus.Running);

      // 15 minutes of silence (exceeds both 90s lease and 10m watchdog threshold):
      // first operation is queue(false) without calling runWatchdog() explicitly.
      currentMs += 15 * 60_000;
      const snapshot1 = app.automationService.queue(false);
      assert.equal(snapshot1.items.length, 1);
      assert.equal(snapshot1.items[0].id, run.id);
      assert.equal(snapshot1.items[0].status, RunStatus.Queued);

      // Repeated poll at the same timestamp must not consume another recovery attempt
      const snapshot2 = app.automationService.queue(false);
      assert.equal(snapshot2.items.length, 1);
      assert.equal(snapshot2.items[0].id, run.id);
      assert.equal(snapshot2.items[0].status, RunStatus.Queued);

      const detailAfterRequeue = app.automationService.detail(run.id);
      assert.equal(detailAfterRequeue.run.status, RunStatus.Queued);
      assert.equal(detailAfterRequeue.run.leaseToken, null);
      assert.equal(detailAfterRequeue.run.leaseUntil, null);
      assert.equal(detailAfterRequeue.run.watchdogRecoveries, 1);
      assert.equal(detailAfterRequeue.events.filter(e => e.kind === 'watchdog_requeue').length, 1);

      // Another worker claims the requeued run and gets a fresh lease
      const secondClaim = app.automationService.claim('w-night-2')!;
      assert.equal(secondClaim.id, run.id);
      assert.equal(secondClaim.status, RunStatus.Running);
      assert.ok(secondClaim.leaseToken);
      assert.notEqual(secondClaim.leaseToken, firstClaim.leaseToken);

      // Advance another 15 minutes: first operation is claim('w-poll'), which must fail the exhausted run and return null
      currentMs += 15 * 60_000;
      const pollResult = app.automationService.claim('w-poll');
      assert.equal(pollResult, null);

      const detailAfterFail = app.automationService.detail(run.id);
      assert.equal(detailAfterFail.run.status, RunStatus.Failed);
      assert.equal(detailAfterFail.run.workflowState?.nodeStatus, WorkflowNodeStatus.Failed);
      assert.equal(detailAfterFail.events.filter(e => e.kind === 'watchdog_failed').length, 1);
    } finally {
      app.close();
    }
  });

  it('SAT-81: integrating run with expired lease transitions to merge_blocked instead of automatic watchdog requeue, and disabled/sub-threshold running runs transition to interrupted', () => {
    let currentMs = Date.parse('2026-12-04T04:00:00.000Z');
    const clock = { now: () => new Date(currentMs).toISOString() };
    const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger(), clock });
    try {
      app.automationService.configure({
        ...safetySettings({
          watchdogStaleMinutes: 10,
          watchdogMaxRecoveries: 2,
        }),
        baseBranch: 'master',
      });

      // 1. Integrating run with expired lease AND silence > watchdogStaleMinutes -> merge_blocked (not requeued)
      const tInt = app.taskService.createTask({ title: 'Интеграция с истёкшим lease', actor: 'user' });
      app.taskService.attachPlan({ id: tInt.id, planContent: '# Plan', actor: 'agent' });
      const intRun = app.automationService.enqueue(tInt.id, undefined, false);
      let token = app.automationService.claim('w-dev')!.leaseToken!;
      app.automationService.checkout(intRun.id, token, {
        repositoryRoot: '/fixture',
        worktreePath: '/fixture-wt',
        baseSha: 'b'.repeat(40),
        dependencyMode: 'isolated',
      });
      for (let i = 0; i < 2; i++) {
        const attempt = app.automationService.beginStage(intRun.id, token);
        app.automationService.usage(intRun.id, token, attempt, undefined, true);
        app.automationService.completeStage(
          intRun.id,
          token,
          { verdict: 'pass', summary: 'ok', commitMessage: `[#${tInt.id}] - Выполнена проверка этапа, чтобы подготовить интеграцию` },
          `sat/${intRun.id}`,
          'a'.repeat(40),
        );
      }
      assert.equal(app.automationService.detail(intRun.id).run.status, RunStatus.Review);
      app.automationService.reviewTask(tInt.id, 'accept');
      const integratingClaim = app.automationService.claim('w-int')!;
      assert.equal(integratingClaim.status, RunStatus.Integrating);
      app.automationService.integration(intRun.id, integratingClaim.leaseToken!, {
        state: 'preparing',
        sourceSha: 'a'.repeat(40),
        baseSha: 'b'.repeat(40),
        targetBranch: 'master',
        worktreePath: '/fixture-int',
        attempt: 1,
      });

      currentMs += 15 * 60_000;
      const activeQueue = app.automationService.queue(false);
      assert.equal(activeQueue.items.find(item => item.id === intRun.id), undefined);

      const intDetail = app.automationService.detail(intRun.id);
      assert.equal(intDetail.run.status, RunStatus.MergeBlocked);
      assert.equal(intDetail.run.integration?.state, 'blocked');
      assert.equal(intDetail.events.filter(e => e.kind === 'watchdog_requeue').length, 0);

      // 2. Running run with expired lease (< 10m watchdog threshold) -> interrupted
      const tShort = app.taskService.createTask({ title: 'Короткий обрыв lease', actor: 'user' });
      app.taskService.attachPlan({ id: tShort.id, planContent: '# Plan', actor: 'agent' });
      const shortRun = app.automationService.enqueue(tShort.id, undefined, false);
      app.automationService.claim('w-short');
      currentMs += AUTOMATION_TIMING.leaseMs + 1; // expired lease, below watchdog threshold
      app.automationService.queue(false);
      assert.equal(app.automationService.detail(shortRun.id).run.status, RunStatus.Interrupted);

      // 3. Disabled watchdog (watchdogStaleMinutes = 0) -> expired running run becomes interrupted even after 15m
      app.automationService.configure(safetySettings({
        watchdogStaleMinutes: 0,
        watchdogMaxRecoveries: 2,
      }));
      const tDisabled = app.taskService.createTask({ title: 'Выключенный watchdog', actor: 'user' });
      app.taskService.attachPlan({ id: tDisabled.id, planContent: '# Plan', actor: 'agent' });
      const disabledRun = app.automationService.enqueue(tDisabled.id, undefined, false);
      app.automationService.claim('w-disabled');
      currentMs += 15 * 60_000;
      app.automationService.queue(false);
      const disabledDetail = app.automationService.detail(disabledRun.id);
      assert.equal(disabledDetail.run.status, RunStatus.Interrupted);
      assert.equal(disabledDetail.events.filter(e => e.kind === 'watchdog_requeue').length, 0);
    } finally {
      app.close();
    }
  });
});
