import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MILESTONE_LIMITS, Milestones } from '../../../shared/automation/milestones.js';

const plan = `# Цель

Сделать две вещи.

1. Добавить парсер заголовков.
   Подробности: только строки 1-40.
2. Покрыть парсер тестами.
3. Обновить документацию модуля.

## Проверки

- npm test`;

const marks = (value: unknown) => Milestones.parse(value);

test('plan milestones come from the numbered work-order steps only', () => {
  const milestones = Milestones.fromPlan(plan);
  assert.deepEqual(milestones.map(milestone => milestone.id), ['S1', 'S2', 'S3']);
  assert.deepEqual(milestones.map(milestone => milestone.title),
    ['Добавить парсер заголовков.', 'Покрыть парсер тестами.', 'Обновить документацию модуля.']);
  assert.match(milestones[0].hint, /Подробности/, 'step body is kept as the hint');
  assert.equal(milestones[1].hint.includes('Подробности'), false, 'hint belongs to its own step');
  assert.deepEqual(Milestones.fromPlan(undefined), []);
  assert.deepEqual(Milestones.fromPlan({ content: '' }), []);
  assert.deepEqual(Milestones.fromPlan({ plan: 'no content' }), [], 'unreadable plan never throws');
});

test('milestone list is bounded so the checklist stays a checklist', () => {
  const long = Array.from({ length: 20 }, (_, index) => `${index + 1}. Шаг ${index + 1}`).join('\n');
  const milestones = Milestones.fromPlan(long);
  assert.equal(milestones.length, MILESTONE_LIMITS.maxMilestones);
  assert.equal(milestones.at(-1)?.title.length! <= MILESTONE_LIMITS.titleChars, true);
});

test('marks accept a bare array or an object, normalize ids and drop junk', () => {
  assert.deepEqual(marks([{ stepId: 's1', status: 'done', evidence: 'npm test: exit 0' }]),
    [{ stepId: 'S1', status: 'done', evidence: 'npm test: exit 0' }]);
  assert.deepEqual(marks({ milestones: [{ stepId: 'S2', evidence: 'tests/parser.spec.ts' }] }),
    [{ stepId: 'S2', status: 'done', evidence: 'tests/parser.spec.ts' }]);
  assert.deepEqual(marks([{ stepId: 'S1', status: 'skipped', evidence: 'x' }]), [], 'only done marks count');
  assert.deepEqual(marks([{ stepId: '', evidence: 'x' }, { evidence: 'y' }, null]), []);
  assert.deepEqual(marks([{ stepId: 'S1', evidence: 'a' }, { stepId: 's1', evidence: 'b' }]).length, 1, 'duplicates collapse');
  assert.equal(marks([{ stepId: 'S1', evidence: 'x'.repeat(MILESTONE_LIMITS.evidenceChars + 50) }])[0].evidence.length,
    MILESTONE_LIMITS.evidenceChars);
  assert.deepEqual(marks('garbage'), []);
});

test('verify separates closed, missing and unproven traffic lights', () => {
  const milestones = Milestones.fromPlan(plan);
  const open = Milestones.verify(milestones, marks([{ stepId: 'S1', evidence: 'npm test: exit 0' }]));
  assert.equal(open.ok, false);
  assert.deepEqual(open.closed, ['S1']);
  assert.deepEqual(open.missing, ['S2', 'S3']);
  assert.deepEqual(open.unproven, []);

  const unproven = Milestones.verify(milestones, marks([
    { stepId: 'S1', evidence: 'npm test: exit 0' }, { stepId: 'S2', evidence: '  ' }, { stepId: 'S3', evidence: 'docs/README.md#parser' },
  ]));
  assert.equal(unproven.ok, false);
  assert.deepEqual(unproven.unproven, ['S2'], 'a claim without evidence is not a closed step');

  const done = Milestones.verify(milestones, marks(milestones.map(milestone => ({ stepId: milestone.id, evidence: 'npm test: exit 0' }))));
  assert.equal(done.ok, true);
  assert.deepEqual(Milestones.completedIds(milestones, marks([{ stepId: 'S3', evidence: 'docs/README.md' }])), ['S3']);
  assert.equal(Milestones.verify([], []).ok, true, 'a task without plan steps is never blocked');
});

test('prompt block and feedback name the exact steps and the marks file', () => {
  const milestones = Milestones.fromPlan(plan);
  const block = Milestones.promptBlock(milestones);
  assert.match(block, /PLAN TRAFFIC LIGHTS/);
  assert.match(block, /\[S1\] Добавить парсер заголовков\./);
  assert.match(block, new RegExp(MILESTONE_LIMITS.file.replace('.', '\\.')));
  assert.equal(Milestones.promptBlock([]), '', 'no plan steps means no checklist noise');

  const feedback = Milestones.feedback(Milestones.verify(milestones, marks([{ stepId: 'S2', evidence: '' }])));
  assert.match(feedback, /не закрыты светофоры: S1, S3/);
  assert.match(feedback, /без доказательства: S2/);
  assert.match(feedback, /- \[S2\] Покрыть парсер тестами\./);
});
