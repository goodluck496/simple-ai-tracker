import test from 'node:test';
import assert from 'node:assert/strict';
import { extractIntentFootprint, detectRunCollisions } from '../../../shared/automation/collision-radar.js';
import { planStackPreview } from '../../../shared/automation/stack-preview.js';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { NotificationOutbox, type NotificationChannel, type NotificationEvent } from './notification-outbox.js';

test('SAT-120: NotificationOutbox coalesces burst events, respects quiet hours, and delivers idempotently', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const outbox = new NotificationOutbox(app.db);
    const e1 = await outbox.enqueue({
      kind: 'task.questions_asked',
      taskId: 'SAT-120',
      title: 'Question 1',
      body: 'Body 1',
      link: '?task=SAT-120',
      now: '2026-12-13T10:00:00.000Z',
    });
    const e2 = await outbox.enqueue({
      kind: 'task.questions_asked',
      taskId: 'SAT-120',
      title: 'Question 2',
      body: 'Body 2',
      link: '?task=SAT-120',
      now: '2026-12-13T10:00:30.000Z',
    });
    assert.equal(e1.id, e2.id, 'events within 60s for same task+kind must coalesce');
    assert.equal((await outbox.listPending()).length, 1);

    const sent: { event: NotificationEvent; key: string }[] = [];
    const channel: NotificationChannel = {
      name: 'telegram',
      target: 'chat-1',
      async send(event, idempotencyKey) {
        sent.push({ event, key: idempotencyKey });
      },
    };

    // Quiet hours 22:00 - 08:00 UTC -> 23:00 UTC should skip
    const quietRes = await outbox.dispatchPending(channel, {
      now: new Date('2026-12-13T23:00:00.000Z'),
      quietHours: { startHour: 22, endHour: 8 },
    });
    assert.equal(quietRes.skippedQuietHours, true);
    assert.equal(sent.length, 0);

    // Active hours 12:00 UTC -> should deliver once
    const activeRes = await outbox.dispatchPending(channel, {
      now: new Date('2026-12-13T12:00:00.000Z'),
      quietHours: { startHour: 22, endHour: 8 },
    });
    assert.equal(activeRes.delivered, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].event.title, 'Question 2');
    assert.equal(sent[0].key, `${e1.id}:telegram:chat-1`);
    assert.equal((await outbox.listPending()).length, 0);
  } finally {
    await app.close();
  }
});

test('SAT-121: extracts intent footprint from plan and detects high/medium collisions with active runs', () => {
  const plan = `
    1. Обновить \`shared/automation/contracts.ts\` и \`server/src/automation/service.ts\`.
    2. Добавить тесты в \`server/src/automation/service.spec.ts\`.
  `;
  const files = extractIntentFootprint(plan);
  assert.deepEqual(files, [
    'server/src/automation/service.spec.ts',
    'server/src/automation/service.ts',
    'shared/automation/contracts.ts',
  ]);

  const warnings = detectRunCollisions(
    { taskId: 'SAT-200', files },
    [
      { runId: 'r1', taskId: 'SAT-199', files: ['shared/automation/contracts.ts'] },
      { runId: 'r2', taskId: 'SAT-198', files: ['server/src/automation/service.ts'] },
      { runId: 'r3', taskId: 'SAT-197', files: ['web/src/app/other.ts'] },
    ],
  );
  assert.equal(warnings.length, 2);
  assert.equal(warnings.find(w => w.conflictingTaskId === 'SAT-199')?.severity, 'high');
  assert.equal(warnings.find(w => w.conflictingTaskId === 'SAT-198')?.severity, 'medium');
});

test('SAT-119: plans isolated _preview stack preview and detects baseBranch drift', () => {
  const plan = planStackPreview({
    baseBranch: 'master',
    baseHeadSha: 'sha-new',
    patches: [
      { runId: 'r1', taskId: 'SAT-1', branch: 'agent/sat-1', baseSha: 'sha-new', headSha: 'h1' },
      { runId: 'r2', taskId: 'SAT-2', branch: 'agent/sat-2', baseSha: 'sha-old', headSha: 'h2' },
    ],
  });
  assert.equal(plan.previewWorktreeName, '_preview');
  assert.equal(plan.touchesMainCheckout, false);
  assert.equal(plan.driftedCount, 1);
  assert.equal(plan.steps[0].action, 'apply_direct');
  assert.equal(plan.steps[1].action, 'rebase_and_apply');
});
