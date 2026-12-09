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

test('marks are read from the worktree mailbox and verified against the plan', async () => {
  await withWorktree(async cwd => {
    assert.deepEqual(await StageMilestones.read(cwd), [], 'no file means no marks, not an error');
    const open = await StageMilestones.verify(cwd, plan);
    assert.equal(open.ok, false);
    assert.deepEqual(open.missing, ['S1', 'S2', 'S3']);

    await write(cwd, { milestones: [{ stepId: 'S1', status: 'done', evidence: 'npm test: exit 0' }] });
    const partial = await StageMilestones.verify(cwd, plan);
    assert.deepEqual(partial.closed, ['S1']);
    assert.deepEqual(partial.missing, ['S2', 'S3']);

    await write(cwd, { milestones: [
      { stepId: 'S1', status: 'done', evidence: 'npm test: exit 0' },
      { stepId: 'S2', status: 'done', evidence: 'parser.spec.ts' },
      { stepId: 'S3', status: 'done', evidence: 'docs/README.md' },
    ] });
    const closed = await StageMilestones.verify(cwd, plan);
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
    await write(cwd, { milestones: [
      { stepId: 'S1', status: 'done', evidence: '   ' },
      { stepId: 'S2', status: 'done', evidence: 'parser.spec.ts' },
      { stepId: 'S3', status: 'done', evidence: 'docs/README.md' },
    ] });
    const verdict = await StageMilestones.verify(cwd, plan);
    assert.equal(verdict.ok, false);
    assert.deepEqual(verdict.unproven, ['S1']);
    assert.match(Milestones.feedback(verdict), /без доказательства: S1/);
    assert.equal(MILESTONE_LIMITS.file, '.sat/milestones.json');
  });
});
