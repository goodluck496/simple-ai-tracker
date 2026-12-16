import assert from 'node:assert/strict';
import test from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { ProjectAction } from '../../../shared/automation/project.js';

test('worker controls reject offline/legacy hosts and fence commands to the owning supervisor', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const projects = app.automationService.projects;
    await assert.rejects(async () => await projects.enqueue({ action: ProjectAction.StartWorker, path: '' }), /не подключён/);
    await projects.poll('legacy', 'win32');
    await assert.rejects(async () => await projects.enqueue({ action: ProjectAction.StartWorker, path: '' }), /Старый worker/);
    await projects.poll('supervisor', 'win32', { state: 'stopped' });
    const first = await projects.enqueue({ action: ProjectAction.StartWorker, path: '' });
    assert.equal((await projects.enqueue({ action: ProjectAction.StartWorker, path: '' })).id, first.id);
    assert.equal((await projects.poll('other-host', 'win32', { state: 'stopped' })), null);
    const claimed = (await projects.poll('supervisor', 'win32', { state: 'stopped' }))!;
    assert.equal((await projects.status()).execution?.state, 'starting');
    await assert.rejects(async () => await projects.complete(first.id, 'wrong', { path: '', execution: { state: 'running' } }), /другому/);
    await projects.complete(first.id, claimed.token!, { path: '', execution: { state: 'running', pid: 123 } });
    assert.equal((await projects.status()).execution?.state, 'running');
    const stop = await projects.enqueue({ action: ProjectAction.StopWorker, path: '' });
    assert.equal((await projects.status()).executionDesired, false, 'Stop intent is durable before acknowledgement');
    const stopped = (await projects.poll('supervisor', 'win32', { state: 'running' }))!;
    await projects.complete(stop.id, stopped.token!, { path: '', execution: { state: 'stopped' } });
    assert.equal((await projects.status()).online, true); assert.equal((await projects.status()).execution?.state, 'stopped');
  } finally { await app.close(); }
});
