import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { DEFAULT_AUTOMATION_SETTINGS, type AutomationSettings } from '../../../shared/automation/contracts.js';
import { PipelinePolicy } from '../../../shared/automation/pipeline-policy.js';
import { TASK_SIZE_LIMITS, TaskSize } from '../../../shared/automation/task-size.js';

const settings = (): AutomationSettings => ({
  ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/project',
  connections: [{ id: 'native', label: 'Native CLI', kind: 'native', supportsImages: false }],
  agents: ['analyst', 'developer', 'tester', 'reviewer'].map((role) => ({
    id: role, role: role as 'analyst' | 'developer' | 'tester' | 'reviewer',
    runner: 'codex', connectionId: 'native', model: 'selected-model', instructions: '',
  })),
  pipeline: ['analyst', 'developer', 'tester', 'reviewer'], checks: [{ command: 'npm', args: ['test'] }],
});

/** A card with several acceptance criteria and repo paths: large by every non-plan signal. */
const largeDescription = [
  'Переделать слой автоматизации.',
  ...Array.from({ length: TASK_SIZE_LIMITS.criteria }, (_, index) => `AC-${index + 1}: поведение ${index + 1} подтверждено тестом.`),
  'Файлы: apps/web/src/app/panel.ts, apps/server/src/api/routes.ts, shared/automation/settings.ts, server/src/automation/run-dag.service.ts, shared/automation/pipeline-policy.ts, docs/ARCHITECTURE.md.',
].join('\n');

const decomposition = [
  { key: 'first', title: 'Первая часть', description: 'Первая часть задачи', plan: '1. Сделать первую часть.', dependsOn: [], touchedFiles: ['shared/automation/a.ts'] },
  { key: 'second', title: 'Вторая часть', description: 'Вторая часть задачи', plan: '1. Сделать вторую часть.', dependsOn: ['first'], touchedFiles: ['shared/automation/b.ts'] },
];

test('task size estimate is deterministic and driven by the card, not by a model', () => {
  const small = TaskSize.estimate({ title: 'Поправить подпись', description: 'Опечатка в кнопке «Сохранить».' });
  assert.equal(small.large, false);
  assert.equal(small.score, 0);
  assert.deepEqual(small.reasons, []);

  const large = TaskSize.estimate({ title: 'Переделать слой', description: largeDescription });
  assert.equal(large.large, true);
  assert.equal(large.signals.paths >= TASK_SIZE_LIMITS.paths, true);
  assert.equal(large.signals.criteria, TASK_SIZE_LIMITS.criteria);
  assert.equal(large.reasons.length >= 2, true);

  const steps = (count: number) => Array.from({ length: count }, (_, index) => `${index + 1}. Шаг ${index + 1}`).join('\n');
  const planSignal = TaskSize.estimate({ title: 'Задача', description: 'Коротко.', criteriaCount: 0, plan: steps(TASK_SIZE_LIMITS.planSteps) });
  assert.equal(planSignal.signals.planSteps, TASK_SIZE_LIMITS.planSteps);
  assert.deepEqual([planSignal.score, planSignal.large], [1, false], 'one signal alone is not enough');

  const planOnly = TaskSize.estimate({ title: 'Задача', description: 'Коротко.', criteriaCount: 0, plan: steps(TASK_SIZE_LIMITS.planSteps + 4) });
  assert.equal(planOnly.large, true, 'a long approved plan alone crosses the hard threshold');
  assert.equal(planOnly.signals.planSteps, TASK_SIZE_LIMITS.planSteps + 4);
  assert.equal(TaskSize.estimate({ plan: { content: 'Мусор без шагов' } }).large, false);
  assert.equal(TaskSize.estimate({ description: largeDescription }).signals.criteria, TASK_SIZE_LIMITS.criteria,
    'criteria are counted once each, not by occurrence');
});

test('SAT-153: context and acceptance lists do not force a small implementation into a DAG', () => {
  const content = [
    '## Исходное поведение', '1. Причина', '2. Симптом',
    '## Границы и совместимость',
    ...Array.from({ length: 10 }, (_, i) => '- web/consumer' + i + '.ts'),
    '## Шаги реализации', '1. Исправить web/editor.ts', '2. Снять выделение',
    '### Проверка поведения', '3. Проверить Esc', '4. Проверить клик',
    '## Критерии приёмки', ...Array.from({ length: 5 }, (_, i) => (i + 1) + '. AC-' + (i + 1)),
  ].join('\n');
  const size = TaskSize.estimate({ description: 'web/canvas.ts', plan: { content } });
  assert.equal(size.signals.planSteps, 4);
  assert.equal(size.signals.paths, 2);
  assert.equal(size.signals.criteria, 5);
  assert.equal(size.large, false);
  assert.equal(PipelinePolicy.decompositionMode({ settings: settings(), taskType: 'feature', size }).required, false);
});

test('multiple implementation sections retain large work and an empty heading cannot hide a free-form plan', () => {
  const steps = Array.from({ length: 5 }, (_, i) => (i + 1) + '. Change code').join('\n');
  for (const plan of [
    '# Plan\n## Implementation steps\n' + steps + '\n## Notes\n## Реализация\n' + steps,
    '## Реализация\n## Other\n' + steps + '\n' + steps,
  ]) {
    const size = TaskSize.estimate({ plan });
    assert.equal(size.signals.planSteps, 10);
    assert.equal(size.large, true);
  }
});

test('a large task requires decomposition even without a router decision', () => {
  const base = settings();
  const routingFree = PipelinePolicy.decompositionMode({ settings: base, taskType: 'task' });
  assert.deepEqual([routingFree.allowed, routingFree.required], [false, false], 'small task keeps the old behaviour');

  const large = TaskSize.estimate({ title: 'Переделать слой', description: largeDescription });
  const policy = PipelinePolicy.decompositionMode({ settings: base, taskType: 'task', size: large });
  assert.deepEqual([policy.allowed, policy.required], [true, true]);
  assert.match(policy.reason ?? '', /большой по размеру/);

  const feature = PipelinePolicy.decompositionMode({ settings: base, taskType: 'feature', size: large });
  assert.deepEqual([feature.allowed, feature.required], [true, true], 'a large feature also becomes required');

  assert.deepEqual([PipelinePolicy.decompositionMode({ settings: base, taskType: 'bug', size: large }).required], [false],
    'bugs are never auto-decomposed');
  assert.deepEqual([PipelinePolicy.decompositionMode({ settings: base, taskType: 'task', isChildRun: true, size: large }).required],
    [false], 'a DAG child never decomposes again');
  const noRoute = { ...base, pipeline: ['developer'], agents: base.agents.slice(1) };
  assert.deepEqual([PipelinePolicy.decompositionMode({ settings: noRoute, taskType: 'task', size: large }).required], [false],
    'a route without analyst and reviewer cannot decompose');
});

test('a large plain task is split by the analyst and its subtasks run one at a time', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    await service.configure({ ...settings(), skillBindings: [{ skillId: 'regression-tests', roles: ['developer'] }] });
    const card = await app.taskService.createTask({ title: 'Переделать слой автоматизации', description: largeDescription });
    const queued = await service.enqueue(card.id);
    assert.equal(queued.decompositionAllowed, true, 'size-based decomposition is unlocked at enqueue');

    const run = (await service.claim('worker-1'))!;
    const finish = async (outcome: Parameters<typeof service.completeStage>[2]) =>
      await service.completeStage(queued.id, run.leaseToken!, outcome, `sat/${queued.id}`, 'a'.repeat(40));

    await assert.rejects(async () => await finish({ verdict: 'pass', summary: 'План без разбиения', plan: '1. Сделать всё сразу.' }),
      /требует декомпозиции/, 'the analyst cannot pass a large task without a split');

    const drafted = await finish({ verdict: 'pass', summary: 'План с разбиением', plan: '1. Разбить на две части.', decomposition });
    assert.equal(drafted.status, 'waiting');
    assert.equal(drafted.dag?.phase, 'draft');
    assert.equal(drafted.dag?.nodes.length, 2);

    const confirmed = await service.confirmDag(drafted.id, drafted.dag!.revision);
    assert.equal(confirmed.dag?.phase, 'confirmed');
    assert.equal((await app.taskService.getTaskCard(card.id)).subtasks.length, 2);

    const first = (await service.claim('worker-1'))!;
    assert.equal(first.dagParentRunId, drafted.id);
    assert.deepEqual(first.skillVersions, drafted.skillVersions);
    assert.deepEqual((await service.stageSkills(first.id, first.leaseToken!)).map(s => s.id), ['regression-tests']);
    assert.equal((await service.skillMetrics()).find(s => s.skillId === 'regression-tests')?.offered, 1);
    assert.equal(first.decompositionAllowed, false, 'a child run never decomposes again');
    assert.equal((await service.claim('worker-2')), null, 'a second subtask does not start while the first is running');

    const childCard = await app.taskService.getTaskCard(first.taskId);
    assert.match(String(childCard.description ?? ''), /Первая часть/);
  } finally { await app.close(); }
});
