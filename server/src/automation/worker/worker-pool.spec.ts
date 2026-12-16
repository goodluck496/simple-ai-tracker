import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PipelineWorker } from './pipeline-worker.js';
import { WorkerPool } from './worker-pool.js';

test('PipelineWorker treats transient SQLite database is locked during claim as retryable without crashing WorkerPool', async () => {
  let claimAttempts = 0;
  let siblingAborted = false;
  let releaseSibling!: () => void;
  const siblingWork = new Promise<void>(resolve => { releaseSibling = resolve; });

  const channel = {
    workspace: 'default',
    async call<T>(): Promise<T> {
      claimAttempts++;
      if (claimAttempts === 1) throw new Error('Внутренняя ошибка: database is locked');
      releaseSibling();
      return null as T;
    },
  };

  const idleWorker = new PipelineWorker(channel, 'executor-2');
  const siblingLane = {
    async tick() {
      await siblingWork;
      return true;
    },
    stop() {
      siblingAborted = true;
      releaseSibling();
    },
  };

  const pool = new WorkerPool([siblingLane, idleWorker]);
  // Run one tick of idleWorker via PipelineWorker directly and verify WorkerPool does not stop siblingLane
  assert.equal(await idleWorker.tick(), false);
  assert.equal(siblingAborted, false);
  await pool.run(true);
  assert.equal(siblingAborted, false);
  assert.equal(claimAttempts, 2);
});
