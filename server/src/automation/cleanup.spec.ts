import assert from 'node:assert/strict';
import test from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../../../shared/automation/contracts.js';
import { STANDARD_TEAM_ROLES } from '../../../shared/automation/presets.js';

test('history, cleanup acknowledgement, discard and permanent delete preserve the task', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    await service.configure({ ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/fixture', connections: [{ id: 'n', label: 'Native', kind: 'native', supportsImages: false }],
      agents: STANDARD_TEAM_ROLES.map(role => ({ id: role, role, runner: 'codex', connectionId: 'n', model: 'fixture', instructions: '' })), pipeline: [...STANDARD_TEAM_ROLES], checks: [{ command: 'npm', args: ['test'] }] });
    const task = await app.taskService.createTask({ title: 'Cleanup fixture' });
    const run = await service.enqueue(task.id); const owned = (await service.claim('worker'))!;
    await assert.rejects(async () => await service.cleanup(run.id, true), /остановите/);
    await assert.rejects(async () => await service.deleteRun(run.id), /Активный/);
    await service.checkout(run.id, owned.leaseToken!, { repositoryRoot: '/fixture', worktreePath: `/work/.sat-worktrees/project/test/${run.id}`, baseSha: 'a'.repeat(40), dependencyMode: 'isolated' });
    await service.fail(run.id, owned.leaseToken!, 'fixture failure');
    assert.equal((await service.queue(false)).items.length, 0);
    await service.hide(run.id);
    assert.equal((await service.queue(true, task.id)).items[0].id, run.id, 'Archived runs remain in task history');
    await assert.rejects(async () => await service.cleanup(run.id), /Подтвердите/);
    await assert.rejects(async () => await service.deleteRun(run.id), /Сначала очистите/);
    const pending = await service.cleanup(run.id, true);
    assert.equal(pending.state, 'queued');
    await assert.rejects(async () => await service.resume(run.id), /очищается/);
    const request = (await service.projects.poll('host'))!;
    await assert.rejects(async () => await service.completeHost(request.id, 'wrong', { path: '' }), /другому/);
    await service.completeHost(request.id, request.token!, undefined, 'locked by process');
    assert.equal((await service.detail(run.id)).run.cleanup?.state, 'failed');
    await assert.rejects(async () => await service.deleteRun(run.id), /очистите/);
    await service.cleanup(run.id, true);
    const expired = (await service.projects.poll('host'))!;
    const state = JSON.parse((await app.repos.meta.get('automation_host_requests_v1'))!);
    state.requests.find((entry: { id: string }) => entry.id === expired.id).createdAt = 0;
    await app.repos.meta.set('automation_host_requests_v1', JSON.stringify(state));
    assert.equal((await service.queue(true, task.id)).items[0].cleanup?.state, 'failed', 'An offline cleanup must become retryable in the UI');
    await service.cleanup(run.id, true);
    const retry = (await service.projects.poll('host'))!;
    await service.completeHost(retry.id, retry.token!, { path: '/fixture', cleanup: { paths: ['owned'], branches: ['sat/fixture'], retainedBranches: [] } });
    assert.equal((await service.detail(run.id)).run.cleanup?.state, 'completed');
    await service.deleteRun(run.id); await service.deleteRun(run.id);
    assert.equal((await service.queue(true, task.id)).items.length, 0);
    assert.equal((await app.taskService.getTaskCard(task.id)).title, 'Cleanup fixture');
  } finally { await app.close(); }
});

test('force delete removes a run even when cleanup is failed or uncompleted', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    await service.configure({ ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/fixture', connections: [{ id: 'n', label: 'Native', kind: 'native', supportsImages: false }],
      agents: STANDARD_TEAM_ROLES.map(role => ({ id: role, role, runner: 'codex', connectionId: 'n', model: 'fixture', instructions: '' })), pipeline: [...STANDARD_TEAM_ROLES], checks: [{ command: 'npm', args: ['test'] }] });
    const task = await app.taskService.createTask({ title: 'Force delete fixture' });
    const run = await service.enqueue(task.id); const owned = (await service.claim('worker'))!;
    await service.checkout(run.id, owned.leaseToken!, { repositoryRoot: '/fixture', worktreePath: `/work/.sat-worktrees/project/test/${run.id}`, baseSha: 'a'.repeat(40), dependencyMode: 'isolated' });
    await service.fail(run.id, owned.leaseToken!, 'fixture failure');
    await assert.rejects(async () => await service.deleteRun(run.id), /Сначала очистите/);
    await service.deleteRun(run.id, true);
    assert.equal((await service.queue(true, task.id)).items.length, 0);
  } finally { await app.close(); }
});
