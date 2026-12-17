import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MISSING_TASK_TITLE,
  appendUniqueValue,
  buildBlockPayload,
  buildBlockTaskChips,
  buildSelectedBlockTaskOptions,
  extractTaskIdToken,
  filterBlockTagSuggestions,
  filterBlockTaskOptions,
  removeValue,
  resolveBlockTaskId,
  type BlockTaskSource,
} from './pyramid-block-editor.js';

const TASKS: readonly BlockTaskSource[] = [
  { id: 'SAT-29', title: 'Проверять инструкции, скилы и MCP', status: 'done' },
  { id: 'SAT-104', title: 'Предпроверка запуска', status: 'done' },
  { id: 'SAT-200', title: 'Новая задача пирамиды', status: 'backlog' },
];

test('чипы привязанных задач показывают название карточки и помечают отсутствующие', () => {
  const chips = buildBlockTaskChips(['SAT-29', 'SAT-999'], TASKS);

  assert.equal(chips.length, 2);
  assert.deepEqual(chips[0], {
    id: 'SAT-29',
    title: 'Проверять инструкции, скилы и MCP',
    status: 'done',
    exists: true,
  });
  assert.deepEqual(chips[1], {
    id: 'SAT-999',
    title: MISSING_TASK_TITLE,
    status: '',
    exists: false,
  });
});

test('модель мультивыбора содержит выбранные карточки, включая отсутствующие', () => {
  const options = buildSelectedBlockTaskOptions(buildBlockTaskChips(['SAT-29', 'SAT-999'], TASKS));

  assert.deepEqual(options.map((option) => option.id), ['SAT-29', 'SAT-999']);
  assert.equal(options[0].label, 'SAT-29 · Проверять инструкции, скилы и MCP');
  assert.equal(options[0].exists, true);
  assert.equal(options[1].label, `SAT-999 · ${MISSING_TASK_TITLE}`);
  assert.equal(options[1].exists, false);
});

test('список задач ищет по номеру и названию, точный номер — первым', () => {
  assert.deepEqual(
    filterBlockTaskOptions(TASKS, 'sat-1').map((option) => option.id),
    ['SAT-104'],
  );
  assert.deepEqual(
    filterBlockTaskOptions(TASKS, 'пирамид').map((option) => option.id),
    ['SAT-200'],
  );
  // Точный номер выигрывает у задач, где тот же текст встречается в названии.
  const withTitleClash: readonly BlockTaskSource[] = [
    { id: 'SAT-150', title: 'SAT-15 в названии', status: 'backlog' },
    { id: 'SAT-15', title: 'Точное совпадение', status: 'done' },
  ];
  assert.deepEqual(
    filterBlockTaskOptions(withTitleClash, 'SAT-15').map((option) => option.id),
    ['SAT-15', 'SAT-150'],
  );
  // Выбранные задачи остаются в списке — по ним рисуется галочка.
  assert.deepEqual(
    filterBlockTaskOptions(TASKS, '').map((option) => option.id),
    ['SAT-29', 'SAT-104', 'SAT-200'],
  );
  assert.equal(filterBlockTaskOptions(TASKS, '')[0].label, 'SAT-29 · Проверять инструкции, скилы и MCP');
  assert.equal(filterBlockTaskOptions(TASKS, '', 2).length, 2);
});

test('номер задачи приводится к каноническому id только для существующей карточки', () => {
  assert.equal(resolveBlockTaskId(' sat-104 ', TASKS), 'SAT-104');
  assert.equal(resolveBlockTaskId('SAT-777', TASKS), null);
  assert.equal(resolveBlockTaskId('   ', TASKS), null);
});

test('номер задачи извлекается из подписи списка и другого свободного текста', () => {
  assert.equal(extractTaskIdToken('sat-104 · Предпроверка запуска'), 'SAT-104');
  assert.equal(extractTaskIdToken('  SAT-29  '), 'SAT-29');
  assert.equal(extractTaskIdToken('просто текст'), '');
  assert.equal(resolveBlockTaskId('sat-104 · Предпроверка запуска', TASKS), 'SAT-104');
  assert.equal(resolveBlockTaskId('SAT-777 · Чего-то нет', TASKS), null);
});

test('подсказки тегов объединяют источники, сортируются и не дублируются', () => {
  assert.deepEqual(
    filterBlockTagSuggestions(['Надёжность', 'Автоматизация', 'Автоматизация'], ''),
    ['Автоматизация', 'Надёжность'],
  );
  assert.deepEqual(filterBlockTagSuggestions(['UI/UX', '3D', 'Архитектура'], 'ui'), ['UI/UX']);
});

test('список значений пополняется без дублей и пустых строк', () => {
  assert.deepEqual(appendUniqueValue(['SAT-29'], ' SAT-29 '), ['SAT-29']);
  assert.deepEqual(appendUniqueValue(['SAT-29'], 'SAT-104'), ['SAT-29', 'SAT-104']);
  assert.deepEqual(appendUniqueValue(['SAT-29'], '  '), ['SAT-29']);
  assert.deepEqual(removeValue(['SAT-29', 'SAT-104'], 'SAT-29'), ['SAT-104']);
});

test('тело запроса блока собирается из чипов, без разбора строки через запятую', () => {
  const payload = buildBlockPayload({
    layerId: 'layer-1',
    title: '  Preflight-проверка графа  ',
    description: 'Проверка ветвей',
    manualStatus: 'in_progress',
    tags: [' Автоматизация ', 'Надёжность', ''],
    dependsOn: ['block-1'],
    taskIds: ['SAT-29', 'SAT-200', ' '],
  });

  assert.deepEqual(payload, {
    layerId: 'layer-1',
    title: 'Preflight-проверка графа',
    description: 'Проверка ветвей',
    manualStatus: 'in_progress',
    tags: ['Автоматизация', 'Надёжность'],
    dependsOn: ['block-1'],
    taskIds: ['SAT-29', 'SAT-200'],
  });
});
