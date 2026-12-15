import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_AUTOMATION_SETTINGS, RunStatus, type AgentRun } from '../../../shared/automation/contracts.js';
import { AutonomyGuard } from './autonomy-guard.js';
import { PipelineDoctor } from './pipeline-doctor.js';
import { detectQuotaExhausted } from './runners/terminal-agent-error.js';

function makeRun(id: string, status: RunStatus, summary: string, updatedAt: string): AgentRun {
  return {
    id,
    taskId: 'SAT-1',
    status,
    stage: 0,
    revision: 0,
    settings: structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    summary,
    workerId: null,
    leaseToken: null,
    leaseUntil: null,
    branch: null,
    commitSha: null,
    createdAt: updatedAt,
    updatedAt,
  };
}

test('SAT-125: detectQuotaExhausted parses provider quota and Resets in duration', () => {
  const res = detectQuotaExhausted('Error: Individual quota reached. Resets in 2h43m38s.');
  assert.equal(res.matched, true);
  assert.equal(res.resetsIn, '2h43m38s');
  assert.equal(detectQuotaExhausted('SyntaxError: unexpected token').matched, false);
});

test('SAT-125: AutonomyGuard circuit breaker ignores provider quota exhaustion failures', () => {
  const settings = {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    autonomySafety: { circuitBreakerMaxConsecutiveFailures: 2 },
  };
  const runs = [
    makeRun('r1', RunStatus.Failed, 'Исчерпана квота провайдера (antigravity). Сброс через 2h43m38s. Повтор отменён.', '2026-12-13T10:02:00.000Z'),
    makeRun('r2', RunStatus.Failed, 'Individual quota reached. Resets in 1h10m', '2026-12-13T10:01:00.000Z'),
    makeRun('r3', RunStatus.Failed, 'Build failed with TS2304', '2026-12-13T10:00:00.000Z'),
  ];
  const status = AutonomyGuard.evaluate(settings, runs, '2026-12-13T10:05:00.000Z');
  assert.equal(status.allowed, true);
  assert.equal(status.consecutiveFailures, 1);
});

test('SAT-134: PipelineDoctor classifies sandbox/blocked errors separately from build errors', async () => {
  const doctor = new PipelineDoctor();
  const run = makeRun('r-blocked', RunStatus.Failed, 'Execution blocked: taskkill Access denied (EPERM) in sandbox', '2026-12-13T10:00:00.000Z');
  const fix = await doctor.diagnose(run, ['Error: EPERM operation not permitted during build check']);
  assert.equal(fix.title, 'Ограничение среды / песочницы (blocked)');
  assert.equal(fix.applyLabel, 'Проверить на хосте и продолжить');
  assert.equal(fix.action, 'retry_stage');
});

test('SAT-125: PipelineDoctor recognizes Individual quota reached', async () => {
  const doctor = new PipelineDoctor();
  const run = makeRun('r-quota', RunStatus.Failed, 'Individual quota reached. Resets in 2h43m38s', '2026-12-13T10:00:00.000Z');
  const fix = await doctor.diagnose(run, []);
  assert.equal(fix.title, 'Исполнитель ограничен лимитом провайдера');
});
