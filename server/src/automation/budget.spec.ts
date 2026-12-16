import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { DEFAULT_AUTOMATION_SETTINGS, type AutomationSettings } from '../../../shared/automation/contracts.js';
import { RunBudget } from '../../../shared/automation/budget.js';

function exampleSettings(): AutomationSettings {
  return { ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/fixture',
    connections: [{ id: 'native', label: 'Fixture', kind: 'native', supportsImages: false }],
    agents: (['analyst', 'developer', 'tester', 'reviewer'] as const).map(role => ({ id: role, role,
      runner: 'codex', connectionId: 'native', model: 'fixture', instructions: '' })),
    pipeline: ['analyst', 'developer', 'tester', 'reviewer'], checks: [{ command: 'node', args: ['--version'] }] };
}

test('resume can replace only the failed stage using a configured profile for the same role', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const settings = exampleSettings();
    await service.configure(settings);
    const task = await app.taskService.createTask({ title: 'Resume fixture' });
    const queued = await service.enqueue(task.id);
    const claimed = (await service.claim('worker'))!;
    await service.beginStage(claimed.id, claimed.leaseToken!);
    await service.fail(claimed.id, claimed.leaseToken!, 'Provider quota exhausted');
    await service.configure({ ...settings, agents: settings.agents.map(agent =>
      agent.role === 'analyst' ? { ...agent, runner: 'opencode', model: 'ollama/fixture' } : agent) });
    await assert.rejects(async () => await service.resume(queued.id, 'developer'), /same role/);
    const resumed = await service.resume(queued.id, 'analyst', 'ollama/selected');
    assert.equal(resumed.stage, claimed.stage);
    assert.equal(resumed.id, queued.id);
    assert.equal(resumed.usageAttempts?.length, 1);
    assert.deepEqual(resumed.settings.pipeline.slice(1), settings.pipeline.slice(1));
    assert.equal(resumed.settings.agents.find(agent => agent.id === resumed.settings.pipeline[0])?.model, 'ollama/selected');
  } finally { await app.close(); }
});

test('run budgets survive resume, exclude cache reads, and fence new agent calls', async () => {
  let now = '2026-10-25T00:00:00.000Z';
  const app = await createContainer({ config: { dbPath: ':memory:' }, clock: { now: () => now }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    await service.configure({ ...exampleSettings(), maxAgentCalls: 1, maxInputTokens: 100, maxRunMinutes: 1 });
    const task = await app.taskService.createTask({ title: 'Budget fixture' });
    const queued = await service.enqueue(task.id);
    const run = (await service.claim('worker'))!;
    const attempt = await service.beginStage(run.id, run.leaseToken!);
    await service.usage(run.id, run.leaseToken!, attempt, { inputTokens: 99, cachedInputTokens: 90, outputTokens: 1,
      source: 'codex-json', reportedRequests: 1, missingRequests: 0 }, true);
    assert.equal(RunBudget.reason((await service.detail(run.id)).run, Date.parse(now)), undefined);
    now = '2026-10-25T00:00:30.000Z';
    await service.fail(run.id, run.leaseToken!, 'fixture infrastructure failure');
    assert.equal((await service.detail(run.id)).run.budgetElapsedMs, 30000);
    assert.equal((await service.detail(run.id)).item.status, 'failed', 'selected detail must reflect terminal status after leaving active queue');
    assert.equal((await service.detail(run.id)).item.canResume, true);
    assert.equal((await service.queue(false)).items.length, 0);
    now = '2026-10-26T00:00:00.000Z';
    assert.deepEqual(RunBudget.time((await service.detail(run.id)).run, Date.parse(now)), { disabled: false, usedMs: 30000, limitMs: 60000, remainingMs: 30000 });
    await service.resume(queued.id);
    const resumed = (await service.claim('worker-2'))!;
    assert.equal(resumed.budgetElapsedMs, 30000, 'waiting time does not consume active budget');
    await assert.rejects(async () => await service.beginStage(run.id, resumed.leaseToken!), /agent call limit/);
    now = '2026-10-26T00:00:30.000Z';
    await service.heartbeat(run.id, resumed.leaseToken!);
    assert.equal((await service.detail(run.id)).run.budgetElapsedMs, 30000, 'resumed preparation is not agent time');
    assert.equal((await service.detail(run.id)).run.usageAttempts!.length, 1);
  } finally { await app.close(); }
});

test('stopped run resumes with higher stage limits and the original checkpoint budget', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    await service.configure(exampleSettings());
    await service.enqueue((await app.taskService.createTask({ title: 'Stage tool threshold' })).id);
    const run = (await service.claim('fixture'))!;
    await assert.rejects(async () => await service.extendBudget(run.id, { maxStageToolCalls: 90 }), /Stop the run/);
    await service.beginStage(run.id, run.leaseToken!);
    await service.fail(run.id, run.leaseToken!, 'Antigravity tool limit');
    await service.extendBudget(run.id, { maxStageToolCalls: 90, timeoutMinutes: 45 });
    await assert.rejects(async () => await service.extendBudget(run.id, { maxStageToolCalls: 60 }), /only increase/);
    await assert.rejects(async () => await service.extendBudget(run.id, { maxStageToolCalls: 201 }));
    await service.extendBudget(run.id, { maxRevisions: 3 });
    const resumed = await service.resume(run.id);
    assert.equal(resumed.settings.maxStageToolCalls, 90);
    assert.equal(resumed.settings.timeoutMinutes, 45);
    assert.equal(resumed.settings.maxRevisions, 3);
    assert.equal(resumed.checkpointBudgets?.maxRevisions, run.settings.maxRevisions);
    assert.equal(resumed.checkpointBudgets?.maxStageToolCalls, 60);
    assert.equal(resumed.usageAttempts?.length, 1);
    assert.equal((await service.settings()).maxStageToolCalls, 60);
  } finally { await app.close(); }
});

test('only agent execution consumes time across preparation, checks and resume', async () => {
  let milliseconds = Date.parse('2026-10-30T00:00:00Z');
  const app = await createContainer({ config: { dbPath: ':memory:' }, clock: { now: () => new Date(milliseconds).toISOString() }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    await service.configure({ ...exampleSettings(), maxRunMinutes: 1 });
    const task = await app.taskService.createTask({ title: 'Agent execution clock' });
    await service.enqueue(task.id);
    let run = (await service.claim('worker'))!;
    const advance = (seconds: number) => { milliseconds += seconds * 1000; };
    for (const phase of ['preparing', 'waiting-slot', 'setup'] as const) {
      await service.progress(run.id, run.leaseToken!, 'Administrative work', phase);
      advance(30);
      await service.heartbeat(run.id, run.leaseToken!);
      assert.equal((await service.detail(run.id)).run.budgetElapsedMs, 0);
    }
    await service.beginStage(run.id, run.leaseToken!);
    advance(20);
    await service.progress(run.id, run.leaseToken!, 'Agent returned', 'checks');
    advance(30);
    await service.heartbeat(run.id, run.leaseToken!);
    assert.equal((await service.detail(run.id)).run.budgetElapsedMs, 20000);
    await service.fail(run.id, run.leaseToken!, 'Infrastructure stopped');
    advance(60);
    await service.resume(run.id);
    run = (await service.claim('worker'))!;
    advance(30);
    await service.heartbeat(run.id, run.leaseToken!);
    await service.beginStage(run.id, run.leaseToken!);
    advance(40);
    await assert.rejects(async () => await service.heartbeat(run.id, run.leaseToken!), /active time limit/);
    await service.fail(run.id, run.leaseToken!, 'Time budget exhausted');
    assert.equal((await service.detail(run.id)).run.budgetElapsedMs, 60000);
    await assert.rejects(async () => await service.resume(run.id), /active time limit/);
  } finally { await app.close(); }
});

test('token budget blocks new calls at exact boundary and blocked verdict never loops developer', async () => {
  for (const verdict of ['blocked', 'changes_requested'] as const) {
    const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
    try {
      const service = app.automationService;
      await service.configure({ ...exampleSettings(), pipeline: ['developer', 'tester', 'reviewer'], maxInputTokens: 100 });
      const task = await app.taskService.createTask({ title: verdict });
      await app.taskService.attachPlan({ id: task.id, planContent: '# Fixture plan', actor: 'agent' });
      await service.enqueue(task.id);
      const run = (await service.claim('fixture'))!; const token = run.leaseToken!;
      const attempt = await service.beginStage(run.id, token);
      if (verdict === 'blocked') {
        await service.usage(run.id, token, attempt, { inputTokens: 200, cachedInputTokens: 100, outputTokens: 0,
          source: 'codex-json', reportedRequests: 1, missingRequests: 0 }, true);
        await assert.rejects(async () => await service.beginStage(run.id, token), /input token limit/);
      }
      const result = await service.completeStage(run.id, token, { verdict, summary: 'Docker access denied' }, `sat/${run.id}`, 'a'.repeat(40));
      assert.equal(result.status, 'failed'); assert.equal(result.revision, 0);
      assert.ok((await service.detail(run.id)).events.some(e => e.kind === 'failed'));
    } finally { await app.close(); }
  }
});
