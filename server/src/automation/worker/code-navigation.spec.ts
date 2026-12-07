import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { WorktreeCodeGraph } from './code-navigation.js';
import { ProcessExecutor, type ProcessRequest } from '../runners/process-executor.js';

test('CodeGraph skips unindexed worktrees and syncs only the existing private index', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-graph-test-')); const calls: ProcessRequest[] = []; const logs: string[] = [];
  class Fixture extends ProcessExecutor {
    public override async run(request: ProcessRequest) {
      calls.push(request); assert.equal(request.compactProgress, true);
      return 'PRIVATE_INDEX_OUTPUT';
    }
  }
  try {
    const graph = new WorktreeCodeGraph(new Fixture()); const signal = AbortSignal.timeout(5000);
    await graph.prepare(root, signal, text => logs.push(text));
    assert.equal(calls.length, 0);
    const index = path.join(root, '.codegraph');
    await fs.mkdir(index);
    await graph.prepare(root, signal, text => logs.push(text));
    assert.deepEqual(calls.map(r => r.args), [['sync', '--quiet', root]]);
    assert.doesNotMatch(logs.join(''), /PRIVATE_INDEX_OUTPUT/);
    class Missing extends ProcessExecutor { public override async run(): Promise<string> { throw new Error('missing'); } }
    await assert.rejects(new WorktreeCodeGraph(new Missing()).prepare(root, signal, () => undefined), /before calling the agent/);
    const sibling = await fs.mkdtemp(path.join(root, 'worktree-'));
    await graph.prepare(sibling, signal, () => undefined, root);
    assert.equal(calls.at(-1)?.cwd, sibling);
    assert.deepEqual(calls.at(-1)?.args, ['init', sibling]);
    await graph.syncAfterCommit(root, signal, text => logs.push(text));
    assert.deepEqual(calls.at(-1)?.args, ['sync', '--quiet', root]);
    assert.match(logs.join(''), /обновлён после коммита/);
    await fs.symlink(index, path.join(sibling, '.codegraph'), 'junction');
    await assert.rejects(graph.prepare(sibling, signal, () => undefined), /private worktree directory/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
