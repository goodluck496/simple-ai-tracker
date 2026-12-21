import assert from 'node:assert/strict';
import test from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { AGENT_ROLES, DEFAULT_AUTOMATION_SETTINGS, type AgentRole } from '../../../shared/automation/contracts.js';
import { PipelinePolicy } from '../../../shared/automation/pipeline-policy.js';

test('custom pipelines run only selected roles; readonly results do not merge or fake implementation', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const settings = await service.configure({ ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/fixture', mergePolicy: 'local',
      connections: [{ id: 'n', label: 'Native', kind: 'native', supportsImages: true }], agents: AGENT_ROLES.map(role => ({ id: role, role, runner: 'codex', connectionId: 'n', model: 'fixture', instructions: '' })),
      pipeline: ['developer'], checks: [{ command: 'npm', args: ['test'] }], artifactPaths: ['fixture.png'] });
    const cases: AgentRole[][] = [['analyst'], ['analyst', 'analyst'], ['reviewer'], ['tester', 'reviewer'], ['designer'], ['developer', 'reviewer'], ['tester', 'developer'], ['analyst', 'designer', 'reviewer']];
    for (const pipeline of cases) {
      const task = await app.taskService.createTask({ title: pipeline.join(' → ') });
      if (!pipeline.includes('analyst')) await app.taskService.attachPlan({ id: task.id, planContent: '# Approved fixture plan', actor: 'agent' });
      const run = await service.enqueue(task.id, { ...settings, pipeline }, false); const owned = (await service.claim('fixture'))!;
      assert.deepEqual(owned.settings.pipeline, pipeline);
      for (const role of pipeline) {
        await service.beginStage(run.id, owned.leaseToken!);
        await service.completeStage(run.id, owned.leaseToken!, { verdict: 'pass', summary: `${role} passed`, ...(role === 'analyst' ? { plan: '# Refined plan' } : {}) }, `sat/${run.id}`, 'a'.repeat(40));
      }
      const writes = PipelinePolicy.writes({ ...settings, pipeline });
      assert.equal((await service.detail(run.id)).run.status, 'review');
      assert.equal((await app.taskService.getTaskCard(task.id)).status, writes ? 'review' : 'ready');
    }
    const reviewTask = await app.taskService.createTask({ title: 'Assessment without an implementation plan' });
    const review = await service.enqueue(reviewTask.id, { ...settings, pipeline: ['reviewer'] }, false); const claimed = (await service.claim('fixture'))!;
    await service.beginStage(review.id, claimed.leaseToken!);
    await service.completeStage(review.id, claimed.leaseToken!, { verdict: 'changes_requested', summary: 'Missing implementation found' }, `sat/${review.id}`, 'a'.repeat(40));
    assert.equal((await service.detail(review.id)).run.stage, 0); assert.equal((await service.detail(review.id)).run.status, 'review');
    assert.equal((await app.taskService.getTaskCard(reviewTask.id)).status, 'backlog');
    assert.equal(PipelinePolicy.checkAt({ ...settings, pipeline: ['developer', 'reviewer'] }, 0), true);
    assert.equal(PipelinePolicy.checkAt({ ...settings, pipeline: ['developer', 'reviewer'] }, 0, undefined, false, 'read-only'), false);
    assert.equal(PipelinePolicy.checkAt({ ...settings, pipeline: ['developer', 'reviewer'] }, 0, undefined, false, 'write'), true);
    assert.equal(PipelinePolicy.checkAt({ ...settings, pipeline: ['developer', 'tester'] }, 1, undefined, false, 'read-only'), true);
    assert.equal(PipelinePolicy.checkAt({ ...settings, pipeline: ['developer', 'tester', 'developer'] }, 2), true);
    assert.equal(PipelinePolicy.canDecompose({ ...settings, pipeline: ['analyst'] }), false);
    const smallerTeam = { ...settings, pipeline: ['analyst', 'developer', 'reviewer'] };
    assert.equal(PipelinePolicy.canDecompose(smallerTeam), false, 'Existing snapshots use their original decomposition rules');
    assert.equal(PipelinePolicy.canDecompose(smallerTeam, true), true);

    const routedTeam = { ...settings, pipeline: ['router', 'analyst', 'plan-reviewer', 'developer', 'tester', 'reviewer'] };
    const snap = (complexity: 'simple' | 'normal' | 'complex', estimatedFileCount?: number) => ({
      decision: {
        version: 1 as const,
        complexity,
        risk: 'medium' as const,
        uncertainty: 'low' as const,
        ...(estimatedFileCount !== undefined ? { estimatedFileCount } : {}),
        reason: 'test',
        brief: { goal: 'g', scope: 's', criteria: [{ id: 'AC-1', requirement: 'r', method: 'unit' as const }] },
        assignments: [],
      },
      sourceDescription: '',
      createdAt: '',
    });
    assert.deepEqual(PipelinePolicy.decompositionMode({ settings: routedTeam, taskType: 'task', routing: snap('complex') }), { allowed: true, required: true });
    assert.equal(PipelinePolicy.decompositionMode({ settings: routedTeam, taskType: 'task', routing: snap('normal', 5) }).allowed, false);
    assert.deepEqual(PipelinePolicy.decompositionMode({ settings: routedTeam, taskType: 'task', routing: snap('normal', 6) }), { allowed: true, required: true });
    assert.equal(PipelinePolicy.decompositionMode({ settings: routedTeam, taskType: 'task', routing: snap('normal') }).allowed, false);
    assert.deepEqual(PipelinePolicy.decompositionMode({ settings: routedTeam, taskType: 'feature', routing: snap('normal', 2) }), { allowed: true, required: false });
    assert.equal(PipelinePolicy.decompositionMode({ settings: routedTeam, taskType: 'bug', routing: snap('complex', 10) }).allowed, false);
    assert.equal(PipelinePolicy.decompositionMode({ settings: routedTeam, taskType: 'task', routing: snap('complex', 10), isChildRun: true }).allowed, false);
  } finally { await app.close(); }
});
