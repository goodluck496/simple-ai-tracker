import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { AgentContexts } from './agent-context.js';
import { AgentRunRepository } from './run-repository.js';
import { DEFAULT_AUTOMATION_SETTINGS, type AgentRun } from '../../../shared/automation/contracts.js';

test('memory keeps previous implementation across runs, isolates task and repo, redacts secrets', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const repo = new AgentRunRepository(app.db);
    const contexts = new AgentContexts(repo);
    const taskId = (await app.taskService.createTask({ title: 'Remember implementation' })).id;
    const run = { id: randomUUID(), taskId, settings: { ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/repo' },
      stage: 0, revision: 0, updatedAt: new Date().toISOString(), status: 'review' } as AgentRun;
    run.settings.agents = [{ id: 'dev', role: 'developer', runner: 'codex', model: 'test', instructions: '', connectionId: 'native' }];
    run.settings.pipeline = ['dev'];
    const input = { prompt: 'password=hidden_value', promptChars: 21, mode: 'history' as const, images: 0 };
    await repo.save(run);
    for (let i = 0; i < 10; i++) {
      const id = randomUUID();
      run.usageAttempts = [{ id, stage: 0, revision: 0, contextNodeId: 'a', role: i ? 'reviewer' : 'developer',
        runner: 'codex', model: 'test', startedAt: run.updatedAt, updatedAt: run.updatedAt, finished: true }];
      await contexts.start(run, taskId, id, input);
      if (!i) await contexts.checkpoint(id, { summary: 'Initial fix', files: ['service.ts#refresh'], nextStep: 'Check contention' });
      await contexts.finish(run, { verdict: 'pass', summary: 'Stage ' + i, plan: 'api_key=hidden_value' }, 'a'.repeat(40), run.updatedAt);
      assert.doesNotMatch(JSON.stringify((await contexts.get(run.id, id))), /hidden_value/);
    }
    run.id = randomUUID();
    await repo.save(run);
    const next = await contexts.start(run, taskId, randomUUID(), input);
    assert.match(next.memory, /Stage 0/);
    assert.match(next.memory, /Stage 9/);
    assert.match(next.instruction, /service.ts#refresh/);
    assert.match(next.memory, /Check contention/);
    assert.equal((await contexts.start(run, taskId, randomUUID(), { ...input, mode: 'blind' })).memory, '');
    assert.equal((await contexts.start(run, 'other-task', randomUUID(), input)).memory, '');
    run.settings.repositoryPath = '/other';
    assert.equal((await contexts.start(run, taskId, randomUUID(), input)).memory, '');
  } finally { await app.close(); }
});
