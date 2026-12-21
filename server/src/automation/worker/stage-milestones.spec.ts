import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { MILESTONE_LIMITS, Milestones } from '../../../../shared/automation/milestones.js';
import { StageMilestones } from './stage-milestones.js';

const plan = '1. Добавить парсер.\n2. Покрыть тестами.\n3. Обновить документацию.';

const withWorktree = async (run: (cwd: string) => Promise<void>): Promise<void> => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'sat-milestones-'));
  try { await run(cwd); } finally { rmSync(cwd, { recursive: true, force: true }); }
};

const write = async (cwd: string, value: unknown, raw = false): Promise<void> => {
  await fs.mkdir(path.join(cwd, '.sat'), { recursive: true });
  await fs.writeFile(StageMilestones.file(cwd), raw ? String(value) : JSON.stringify(value), 'utf8');
};

const CHECKS = [{ command: 'npm', args: ['test'] }];

test('marks are read from the worktree mailbox and verified against the plan', async () => {
  await withWorktree(async cwd => {
    await fs.mkdir(path.join(cwd, 'docs'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'parser.spec.ts'), 'export {};', 'utf8');
    await fs.writeFile(path.join(cwd, 'docs', 'README.md'), '# docs', 'utf8');
    assert.deepEqual(await StageMilestones.read(cwd), [], 'no file means no marks, not an error');
    const open = await StageMilestones.verify(cwd, plan);
    assert.equal(open.ok, false);
    assert.deepEqual(open.missing, ['S1', 'S2', 'S3']);

    await write(cwd, { milestones: [{ stepId: 'S1', status: 'done', evidence: 'npm test: exit 0' }] });
    const partial = await StageMilestones.verify(cwd, plan, CHECKS);
    assert.deepEqual(partial.closed, ['S1']);
    assert.deepEqual(partial.missing, ['S2', 'S3']);

    await write(cwd, { milestones: [
      { stepId: 'S1', status: 'done', evidence: 'npm test: exit 0' },
      { stepId: 'S2', status: 'done', evidence: 'parser.spec.ts' },
      { stepId: 'S3', status: 'done', evidence: 'docs/README.md' },
    ] });
    const closed = await StageMilestones.verify(cwd, plan, CHECKS);
    assert.equal(closed.ok, true);
    assert.deepEqual(closed.closed, ['S1', 'S2', 'S3']);
  });
});

test('unreadable mailbox never blocks the stage and is treated as missing evidence', async () => {
  await withWorktree(async cwd => {
    await write(cwd, '{ this is not json', true);
    assert.deepEqual(await StageMilestones.read(cwd), []);
    assert.equal((await StageMilestones.verify(cwd, plan)).ok, false);

    await write(cwd, '[]', true);
    assert.deepEqual(await StageMilestones.read(cwd), []);

    assert.equal((await StageMilestones.verify(cwd, undefined)).ok, true, 'a task without a plan is never blocked');
    assert.equal((await StageMilestones.verify(cwd, 'Без шагов')).ok, true, 'a plan without numbered steps has no checklist');
    assert.deepEqual(Milestones.fromPlan('1. Единственный шаг'), [], 'one step is not a sequence');
  });
});

test('a stage cannot pass with a claim that has no evidence', async () => {
  await withWorktree(async cwd => {
    await fs.mkdir(path.join(cwd, 'docs'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'parser.spec.ts'), 'export {};\n', 'utf8');
    await fs.writeFile(path.join(cwd, 'docs', 'README.md'), '# docs\n', 'utf8');
    await write(cwd, { milestones: [
      { stepId: 'S1', status: 'done', evidence: '   ' },
      { stepId: 'S2', status: 'done', evidence: 'parser.spec.ts' },
      { stepId: 'S3', status: 'done', evidence: 'docs/README.md' },
    ] });
    const verdict = await StageMilestones.verify(cwd, plan, CHECKS);
    assert.equal(verdict.ok, false);
    assert.deepEqual(verdict.unproven, ['S1']);
    assert.match(Milestones.feedback(verdict), /без доказательства: S1/);
    assert.equal(MILESTONE_LIMITS.file, '.sat/milestones.json');
  });
});

test('the checklist falls back to the plan the agent saved in its own stage note', async () => {
  await withWorktree(async cwd => {
    const note = { key: 'k'.repeat(64), note: { summary: 'План разработчика',
      implementationPlan: ['Изменить apps/web/src/panel.ts', 'Добавить регрессию в panel.spec.ts', 'Прогнать typecheck'] } };
    await fs.mkdir(path.join(cwd, '.sat'), { recursive: true });
    await fs.writeFile(path.join(cwd, '.sat', 'stage-note.json'), JSON.stringify(note), 'utf8');

    assert.equal((await StageMilestones.verify(cwd, undefined)).milestones.length, 3, 'a developer-only route gets a checklist from its own plan');
    const withPlan = await StageMilestones.verify(cwd, '1. Шаг плана карточки.\n2. Второй шаг.');
    assert.deepEqual(withPlan.milestones.map(milestone => milestone.title), ['Шаг плана карточки.', 'Второй шаг.'],
      'an explicit plan always wins over the note');

    await fs.writeFile(path.join(cwd, '.sat', 'milestones.json'), JSON.stringify({ milestones: [
      { stepId: 'S1', evidence: 'panel.ts#update' }, { stepId: 'S2', evidence: 'panel.spec.ts' }, { stepId: 'S3', evidence: 'npm run typecheck: exit 0' },
    ] }), 'utf8');
    await fs.writeFile(path.join(cwd, 'panel.ts'), 'export {};\n', 'utf8');
    await fs.writeFile(path.join(cwd, 'panel.spec.ts'), 'export {};\n', 'utf8');
    assert.equal((await StageMilestones.verify(cwd, undefined, [{ command: 'npm', args: ['run', 'typecheck'] }])).ok, true);
  });
});

test('evidence must name a real artifact or a configured check', async () => {
  await withWorktree(async cwd => {
    await fs.mkdir(path.join(cwd, 'src'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'src', 'panel.ts'), 'export const panel = 1;\n', 'utf8');
    const checks = [{ command: 'npm', args: ['run', 'build:web'] }];
    assert.equal(await StageMilestones.proven(cwd, 'src/panel.ts', checks), true, 'an existing file proves the step');
    assert.equal(await StageMilestones.proven(cwd, 'jest panel.ts: exit 0 (5 passed)', checks), true, 'an existing nested file referenced by basename proves the step');
    assert.equal(await StageMilestones.proven(cwd, 'npm run build:web: exit 0', checks), true, 'a configured check proves the step');
    assert.equal(await StageMilestones.proven(cwd, 'src/missing.ts', checks), false, 'a missing file is not proof');
    assert.equal(await StageMilestones.proven(cwd, 'ok', checks), false, 'a bare claim is not proof');
    assert.equal(await StageMilestones.proven(cwd, 'готово', checks), false);
    assert.equal(await StageMilestones.proven(cwd, 'npm run typecheck: exit 0', checks), false, 'a check that is not configured does not count');

    await fs.mkdir(path.join(cwd, '.sat'), { recursive: true });
    await fs.writeFile(path.join(cwd, '.sat', 'milestones.json'), JSON.stringify({ milestones: [
      { stepId: 'S1', evidence: 'src/panel.ts#update' }, { stepId: 'S2', evidence: 'ok' },
    ] }), 'utf8');
    const verdict = await StageMilestones.verifyMarks(cwd, [{ id: 'S1', title: 'a', hint: 'a' }, { id: 'S2', title: 'b', hint: 'b' }], checks);
    assert.deepEqual(verdict.closed, ['S1']);
    assert.deepEqual(verdict.unproven, ['S2'], 'a claim without proof stays open as unproven');
    assert.equal(verdict.ok, false);
  });
});
