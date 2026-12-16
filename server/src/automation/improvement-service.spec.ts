import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { ImprovementService } from './improvement-service.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../../../shared/automation/contracts.js';

async function setup(workspace = 'simple-ai-tracker') {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  const runs = app.automationService['runs'];
  const service = new ImprovementService(runs, app.taskService, workspace);
  await app.db.prepare(`INSERT INTO tasks(id, seq, type, title, description, status, created_at, updated_at)
    VALUES ('SAT-55', 55, 'feature', 'Самоулучшение', 'Feature', 'backlog', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`).run();
  const task = await app.taskService.createTask({ title: 'Target task' });
  await app.automationService.configure({
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/fixture',
    connections: [{ id: 'n', label: 'Native', kind: 'native', supportsImages: false }],
    agents: [{ id: 'analyst', role: 'analyst', runner: 'codex', connectionId: 'n', model: 'fixture', instructions: '' }],
    pipeline: ['analyst'],
  });
  const run1 = await app.automationService.enqueue(task.id);
  const owned1 = (await app.automationService.claim('w1'))!;
  const event1 = await runs.event(run1.id, 'failed', 'Command failed', '2026-11-19T10:00:00.000Z');
  await app.automationService.cancel(run1.id);
  const run2 = await app.automationService.enqueue(task.id);
  const event2 = await runs.event(run2.id, 'failed', 'Command failed again', '2026-11-19T11:00:00.000Z');
  return { app, runs, service, task, run1, run2, event1, event2, owned1 };
}

test('ImprovementService creates SAT-55 subtask on first failure, deduplicates redelivery, and updates on confirmed repeat', async () => {
  const { app, service, task, run1, run2, event1, event2 } = await setup();
  try {
    const first = await service.recordOccurrence({
      runId: run1.id, eventId: event1, taskId: task.id, at: '2026-11-19T10:00:00.000Z',
      phase: 'checks', fact: 'npm run build exited with 1',
      cause: { key: 'missing-script:build', description: 'Отсутствует скрипт build' },
    });
    assert.equal(first.reviewState, 'new');
    assert.ok(first.improvementTaskId);
    const card1 = await app.taskService.getTaskCard(first.improvementTaskId!);
    assert.equal(card1.parentId, 'SAT-55');
    assert.equal(card1.status, 'backlog');
    assert.match(card1.description, /Отсутствует скрипт build/);
    assert.match(card1.description, new RegExp(`eventId=${event1}`));

    // Redelivery / concurrent duplicate for same (runId, eventId) returns same occurrence without new card or comment
    const duplicate = await service.recordOccurrence({
      runId: run1.id, eventId: event1, taskId: task.id, at: '2026-11-19T10:00:00.000Z',
      phase: 'checks', fact: 'npm run build exited with 1',
      cause: { key: 'missing-script:build', description: 'Отсутствует скрипт build' },
    });
    assert.equal(duplicate.improvementTaskId, first.improvementTaskId);
    assert.equal((await app.taskService.getTaskCard(first.improvementTaskId!)).comments.length, 0);

    // Confirmed repeat with same cause key updates managed section and adds comment
    const repeat = await service.recordOccurrence({
      runId: run2.id, eventId: event2, taskId: task.id, at: '2026-11-19T11:00:00.000Z',
      phase: 'checks', fact: 'npm run build exited with 1 on retry',
      cause: { key: 'missing-script:build', description: 'Отсутствует скрипт build' },
    });
    assert.equal(repeat.reviewState, 'repeated');
    assert.equal(repeat.improvementTaskId, first.improvementTaskId);
    const cardAfterRepeat = await app.taskService.getTaskCard(first.improvementTaskId!);
    assert.equal(cardAfterRepeat.comments.length, 1);
    assert.match(cardAfterRepeat.comments[0].text, new RegExp(`eventId=${event2}`));
  } finally { await app.close(); }
});

test('ImprovementService keeps unclassified observations in the journal', async () => {
  const { app, service, task, run1, run2, event1, event2 } = await setup();
  try {
    const a = await service.recordOccurrence({
      runId: run1.id, eventId: event1, taskId: task.id, at: '2026-11-19T10:00:00.000Z',
      phase: 'developer', fact: 'CLI exited with code 1',
    });
    const b = await service.recordOccurrence({
      runId: run2.id, eventId: event2, taskId: task.id, at: '2026-11-19T11:00:00.000Z',
      phase: 'developer', fact: 'CLI exited with code 1',
    });
    assert.equal(a.improvementTaskId, undefined);
    assert.equal(b.improvementTaskId, undefined);
    assert.equal(ImprovementService.generateProposals([a, b]).length, 0);
    assert.equal(a.confirmedCause, undefined);
    assert.equal(b.confirmedCause, undefined);
  } finally { await app.close(); }
});

test('ImprovementService preserves user manual edits and done status on repeat after done', async () => {
  const { app, service, task, run1, run2, event1, event2 } = await setup();
  try {
    const first = await service.recordOccurrence({
      runId: run1.id, eventId: event1, taskId: task.id, at: '2026-11-19T10:00:00.000Z',
      phase: 'checks', fact: 'Missing lint script',
      cause: { key: 'missing-script:lint', description: 'Отсутствует скрипт lint' },
    });
    const cardId = first.improvementTaskId!;
    const card = await app.taskService.getTaskCard(cardId);
    await app.taskService.updateTask({ id: cardId, description: `Ручная заметка сверху\n\n${card.description}\n\nРучная заметка снизу` });
    await app.taskService.setStatus({ id: cardId, status: 'done', actor: 'user' });

    const repeat = await service.recordOccurrence({
      runId: run2.id, eventId: event2, taskId: task.id, at: '2026-11-19T11:00:00.000Z',
      phase: 'checks', fact: 'Missing lint script again',
      cause: { key: 'missing-script:lint', description: 'Отсутствует скрипт lint' },
    });
    assert.equal(repeat.reviewState, 'repeated_after_done');
    const updated = await app.taskService.getTaskCard(cardId);
    assert.equal(updated.status, 'done');
    assert.match(updated.description, /Ручная заметка сверху/);
    assert.match(updated.description, /Ручная заметка снизу/);
    assert.match(updated.description, /Сбой повторился после исправления/);
    assert.equal(updated.comments.length, 1);
  } finally { await app.close(); }
});

test('ImprovementService prevents recursion on SAT-55 and its subtasks and isolates other workspaces', async () => {
  const { app, runs, service } = await setup('simple-ai-tracker');
  try {
    const subtask = await app.taskService.createTask({ title: 'Improvement subtask', parentId: 'SAT-55' });
    const runSub = await app.automationService.enqueue(subtask.id);
    const evSub = await runs.event(runSub.id, 'failed', 'Subtask failed', '2026-11-19T12:00:00.000Z');
    const occSub = await service.recordOccurrence({
      runId: runSub.id, eventId: evSub, taskId: subtask.id, at: '2026-11-19T12:00:00.000Z',
      phase: 'developer', fact: 'Subtask failed',
    });
    assert.equal(occSub.improvementTaskId, undefined);

    const runFeature = await app.automationService.enqueue('SAT-55');
    const evFeature = await runs.event(runFeature.id, 'failed', 'Feature failed', '2026-11-19T12:05:00.000Z');
    const occFeature = await service.recordOccurrence({
      runId: runFeature.id, eventId: evFeature, taskId: 'SAT-55', at: '2026-11-19T12:05:00.000Z',
      phase: 'developer', fact: 'Feature failed',
    });
    assert.equal(occFeature.improvementTaskId, undefined);
  } finally { await app.close(); }

  const other = await setup('other-workspace');
  try {
    const occ = await other.service.recordOccurrence({
      runId: other.run1.id, eventId: other.event1, taskId: other.task.id, at: '2026-11-19T10:00:00.000Z',
      phase: 'checks', fact: 'Failure in other workspace',
      cause: { key: 'missing-script:test', description: 'Missing test script' },
    });
    assert.equal(occ.improvementTaskId, undefined);
  } finally { await other.app.close(); }
});

test('SAT-155: routine events remain in history and never feed proposals or cards', async () => {
  const { app, runs, service, task, run1, run2 } = await setup();
  try {
    for (const diagnostic of ['Run budget exhausted: active time limit 60 min.', 'Worker остановлен; checkpoints сохранены.', 'review']) {
      for (const run of [run1, run2]) {
        const at = '2026-11-19T11:00:00.000Z';
        const eventId = await runs.event(run.id, 'failed', diagnostic, at);
        const item = await service.recordOccurrence({ runId: run.id, eventId, at, taskId: task.id, phase: 'agent',
          fact: 'Выполнение остановлено с ошибкой.', diagnostic, cluster: true, journalOnly: diagnostic === 'review' });
        assert.ok(item.journalOnly);
        assert.equal(item.improvementTaskId, undefined);
      }
    }
    const history = [...(await runs.occurrences(run1.id)), ...(await runs.occurrences(run2.id))];
    assert.equal(history.length, 6);
    assert.deepEqual(ImprovementService.generateProposals(history), []);
    assert.equal((await app.taskService.listTasks({ parentId: 'SAT-55' })).length, 0);
  } finally { await app.close(); }
});

test('SAT-155: independent runs, distinct failures of one role, immediate integrity signal and private diagnostics', async () => {
  const { app, runs, service, task, run1, run2 } = await setup();
  try {
    const record = async (runId: string, diagnostic: string) => {
      const at = '2026-11-19T11:00:00.000Z';
      return await service.recordOccurrence({ runId, eventId: (await runs.event(runId, 'failed', diagnostic, at)), at,
        taskId: task.id, phase: 'agent', role: 'developer', fact: 'Выполнение остановлено с ошибкой.', diagnostic, cluster: true });
    };
    const first = await record(run1.id, 'private diagnostic 401');
    assert.equal((await record(run1.id, 'private diagnostic 401')).improvementTaskId, undefined);
    assert.equal((await record(run2.id, 'private diagnostic 403')).improvementTaskId, undefined);
    const repeat = await record(run2.id, 'private diagnostic 401');
    assert.ok(repeat.improvementTaskId);
    assert.ok(!JSON.stringify(repeat).includes('private diagnostic'));
    const card = await app.taskService.getTaskCard(repeat.improvementTaskId);
    assert.ok(card.description.includes(first.runId) && !card.description.includes('private diagnostic'));
    const git = await record(run1.id, 'Тревога безопасности Git [resume/unverified]');
    assert.ok(git.improvementTaskId && git.improvementTaskId !== repeat.improvementTaskId);
    const proposals = ImprovementService.generateProposals([...(await runs.occurrences(run1.id)), ...(await runs.occurrences(run2.id))]);
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].targetId, repeat.improvementTaskId);
  } finally { await app.close(); }
});
