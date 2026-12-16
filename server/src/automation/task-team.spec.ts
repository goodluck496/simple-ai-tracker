import assert from 'node:assert/strict';
import test from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../../../shared/automation/contracts.js';

test('task team overrides inherit project infrastructure and snapshots never change project defaults', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    await service.configure({ ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/fixture', connections: [{ id: 'n', label: 'Native', kind: 'native', supportsImages: false }],
      agents: (['developer', 'tester', 'reviewer'] as const).map(role => ({ id: role, role, runner: 'codex', connectionId: 'n', model: 'fixture', instructions: '' })), pipeline: ['developer', 'tester', 'reviewer'], checks: [{ command: 'npm', args: ['test'] }] });
    const first = await app.taskService.createTask({ title: 'Single developer' }); const second = await app.taskService.createTask({ title: 'Full team' });
    await app.taskService.attachPlan({ id: first.id, planContent: '# Approved plan', actor: 'agent' });
    const base = await service.settings();
    const override = await service.taskTeam(first.id, { ...base, repositoryPath: '/ignored', pipeline: ['developer'], maxStageToolCalls: 90, timeoutMinutes: 45 });
    assert.equal(override.settings.repositoryPath, '/fixture'); assert.equal(override.overridden, true);
    assert.equal(override.settings.maxStageToolCalls, 90);
    assert.equal(override.settings.timeoutMinutes, 45);
    assert.equal((await service.taskTeam(second.id)).settings.maxStageToolCalls, base.maxStageToolCalls);
    assert.equal((await service.taskTeam(second.id)).overridden, false);
    assert.deepEqual((await service.settings()).pipeline, base.pipeline);
    const run = await service.enqueue(first.id, undefined, false);
    assert.deepEqual(run.settings.pipeline, ['developer']);
    await service.configure({ ...base, baseBranch: 'next' });
    assert.equal((await service.taskTeam(first.id)).settings.baseBranch, 'next');
    assert.equal((await service.detail(run.id)).run.settings.baseBranch, base.baseBranch, 'Existing run is immutable');
    const owned = (await service.claim('fixture'))!; await service.beginStage(run.id, owned.leaseToken!);
    await service.completeStage(run.id, owned.leaseToken!, { verdict: 'pass', summary: 'Implementation and configured checks passed', commitMessage: `[#${first.id}] - Выполнен план для проверки` }, `sat/${run.id}`, 'a'.repeat(40));
    assert.equal((await service.detail(run.id)).run.status, 'review'); assert.equal((await app.taskService.getTaskCard(first.id)).status, 'review');
    assert.equal((await service.taskTeam(first.id, null)).overridden, false);
    assert.deepEqual((await service.taskTeam(first.id)).settings.pipeline, base.pipeline);
    const noPlan = await app.taskService.createTask({ title: 'No approved plan' });
    assert.equal((await service.enqueue(noPlan.id, { ...base, pipeline: ['developer'] }, false)).status, 'queued', 'Developer can own analysis without a separate analyst');
  } finally { await app.close(); }
});
