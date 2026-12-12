import assert from 'node:assert/strict';
import test from 'node:test';
import { STAGE_GRACE, StageBudget } from '../../../../shared/automation/stage-budget.js';

const stageMinutes = 10;
const windowMs = stageMinutes * 60_000;

test('SAT-133: soft limit warns at the configured share of the stage window', () => {
  const timing = StageBudget.timing({ windowMs, remainingMs: 60 * 60_000, stageMinutes, runMinutes: 20 });
  assert.equal(timing.softMs, Math.round(windowMs * STAGE_GRACE.softLimitPercent / 100));
  assert.equal(timing.softMs, 528_000);
  assert.equal(timing.runLimited, false);
});

test('SAT-133: hard limit adds the grace buffer on top of the stage window', () => {
  const timing = StageBudget.timing({ windowMs, remainingMs: 60 * 60_000, stageMinutes, runMinutes: 20 });
  assert.equal(timing.hardMs, windowMs + STAGE_GRACE.graceMs);
  assert.equal(timing.hardMessage, 'Run stopped: stage time limit 10 min.');
});

test('SAT-133: grace never extends the remaining run budget', () => {
  const remainingMs = 4 * 60_000;
  const timing = StageBudget.timing({ windowMs, remainingMs, stageMinutes, runMinutes: 20 });
  assert.equal(timing.runLimited, true);
  assert.equal(timing.hardMs, remainingMs);
  assert.equal(timing.hardMessage, 'Run budget exhausted: active time limit 20 min.');
  // The remaining run time wins: no soft warning has time to fire, the run stops at its own limit.
  assert.ok(timing.softMs > timing.hardMs);
});

test('SAT-133: hard limit stays after the soft limit for a tiny window', () => {
  const timing = StageBudget.timing({ windowMs: 1_000, remainingMs: 60 * 60_000, stageMinutes: 1, runMinutes: 20 });
  assert.equal(timing.softMs, Math.round(1_000 * STAGE_GRACE.softLimitPercent / 100));
  assert.ok(timing.hardMs >= timing.softMs);
});

test('SAT-133: tool-call soft ceiling keeps the hard ceiling above it by the grace calls', () => {
  assert.deepEqual(StageBudget.toolCalls(60), { soft: 60, hard: 60 + STAGE_GRACE.graceToolCalls });
  assert.deepEqual(StageBudget.toolCalls(0), { soft: 1, hard: 1 + STAGE_GRACE.graceToolCalls });
});

test('SAT-133: hang detection needs silence longer than the threshold', () => {
  const now = 10_000_000;
  assert.equal(StageBudget.isHung(now - STAGE_GRACE.hangSilenceMs + 1, now), false);
  assert.equal(StageBudget.isHung(now - STAGE_GRACE.hangSilenceMs, now), true);
  assert.equal(StageBudget.isHung(now, now), false);
});

test('SAT-133: notices ask the agent to finalize and explain a silent stop', () => {
  const soft = StageBudget.softNotice();
  assert.match(soft, /88%|Мягкий лимит этапа \(88%\)/);
  assert.match(soft, /checkpoint/);
  assert.match(soft, /3 мин|2\.5 мин/);
  const hung = StageBudget.hungNotice();
  assert.match(hung, /нет вывода агента/);
});
