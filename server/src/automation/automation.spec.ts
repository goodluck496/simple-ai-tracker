import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { AutomationSettingsValidator } from './settings.js';
import { AUTOMATION_TIMING, DEFAULT_AUTOMATION_SETTINGS, type AutomationSettings } from '../../../shared/automation/contracts.js';
import { WORKFLOW_LIBRARY_LIMITS, type WorkflowGraph } from '../../../shared/automation/workflow-graph.js';
import { checkFingerprint } from './check-evidence.js';
import { randomUUID } from 'node:crypto';

export function exampleSettings(): AutomationSettings {
  return { ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/project',
    connections: [{ id: 'native', label: 'Native CLI', kind: 'native', supportsImages: false }],
    agents: ['analyst', 'developer', 'tester', 'reviewer'].map((role) => ({ id: role, role: role as 'analyst' | 'developer' | 'tester' | 'reviewer',
      runner: 'codex', connectionId: 'native', model: 'selected-model', instructions: '' })),
    pipeline: ['analyst', 'developer', 'tester', 'reviewer'], checks: [{ command: 'npm', args: ['test'] }] };
}

test('plan review approves the current proposal before creating feature children', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const settings = exampleSettings();
    settings.skillBindings = [{ skillId: 'regression-tests', roles: ['analyst'] }];
    settings.agents.push({ ...settings.agents[0], id: 'plan-reviewer', role: 'plan-reviewer' });
    settings.pipeline.splice(1, 0, 'plan-reviewer');
    await service.configure(settings);
    const task = await app.taskService.createTask({ title: 'Feature with a reviewed split', type: 'feature', description: 'Initial requirements' });
    const queued = await service.enqueue(task.id);
    const run = (await service.claim('fixture'))!;
    const finish = async (outcome: Parameters<typeof service.completeStage>[2]) =>
      await service.completeStage(queued.id, run.leaseToken!, outcome, `sat/${queued.id}`, 'a'.repeat(40));
    const decomposition = [
      { key: 'first', title: 'First', description: 'Implement the first part', plan: '1. Implement first.', dependsOn: [], touchedFiles: ['src/first.ts'] },
      { key: 'second', title: 'Second', description: 'Implement the second part', plan: '1. Implement second.', dependsOn: ['first'], touchedFiles: ['src/second.ts'] },
    ];
    await finish({ verdict: 'pass', summary: 'Draft', plan: '1. Deliver two parts.', decomposition,
      usedSkills: ['regression-tests', 'unknown'], mcpCalls: [{serverName: 'local', toolName: 'test', ok: true}] });
    assert.deepEqual((await service.skillMetrics()).find(s => s.uses)?.roles, ['analyst']);
    assert.deepEqual((await service.mcpMetrics()).find(m => m.calls)?.roles, ['analyst']);
    assert.equal((await app.taskService.getTaskCard(task.id)).subtasks.length, 0);
    await app.taskService.attachPlan({ id: task.id, planContent: 'User supplied newer context.', statusMode: 'none', actor: 'user' });
    const stale = await finish({ verdict: 'pass', summary: 'Reviewed the old draft' });
    assert.equal(stale.stage, 0, 'An updated card requires reanalysis');
    assert.equal((await app.taskService.getTaskCard(task.id)).subtasks.length, 0);
    await finish({ verdict: 'pass', summary: 'Updated draft', plan: '1. Deliver two updated parts.', decomposition });
    const approved = await finish({ verdict: 'pass', summary: 'Reviewed the new draft' });
    assert.equal(approved.status, 'waiting');
    assert.equal(approved.dag?.phase, 'draft');
    assert.equal(approved.planProposal, undefined);
    assert.equal((await app.taskService.getTaskCard(task.id)).subtasks.length, 0, 'Children are created only after DAG confirmation');
    assert.equal((await app.taskService.getTaskCard(task.id)).plan?.content, '1. Deliver two updated parts.');
    const confirmed = await service.confirmDag(approved.id, approved.dag!.revision);
    assert.equal(confirmed.dag.phase, 'confirmed');
    assert.equal((await app.taskService.getTaskCard(task.id)).subtasks.length, 2);
  } finally { await app.close(); }
});

test('resuming with current project checks retains the run and its progress', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const settings = await service.configure(exampleSettings());
    const task = await app.taskService.createTask({ title: 'Update a failed check' });
    const run = await service.enqueue(task.id);
    const owned = (await service.claim('fixture'))!;
    await service.fail(run.id, owned.leaseToken!, 'Configured check script unavailable');
    const checks = [{ command: 'pnpm', args: ['run', 'build:browser'] }];
    await service.configure({ ...settings, checks });
    const resumed = await service.resume(run.id, undefined, undefined, false, true);
    assert.equal(resumed.id, run.id);
    assert.equal(resumed.stage, run.stage);
    assert.equal(resumed.status, 'queued');
    assert.deepEqual(resumed.settings.checks, checks);
    assert.deepEqual(resumed.settings.pipeline, run.settings.pipeline);
  } finally { await app.close(); }
});

test('automation settings allow source-based visual validation and validate provider compatibility and secret references', () => {
  const validator = new AutomationSettingsValidator();
  const config = exampleSettings();
  assert.equal(validator.validate(config).agents[0].runner, 'codex');
  config.agents[0].role = 'visual-validator';
  assert.equal(validator.validate(config).agents[0].role, 'visual-validator');
  config.connections[0].supportsImages = true;
  config.agents[0].runner = 'model-api';
  assert.throws(() => validator.validate(config), /endpoint/);
  config.connections[0].kind = 'ollama'; config.connections[0].baseUrl = 'http://localhost:11434';
  config.agents = [config.agents[0]]; config.pipeline = [config.agents[0].id];
  assert.equal(validator.validate(config).connections[0].kind, 'ollama');
  Object.assign(config.connections[0], { apiKey: 'do-not-persist' });
  assert.throws(() => validator.validate(config), /credentials/);
});

test('automation settings keep a native CLI command only for native connections', () => {
  const validator = new AutomationSettingsValidator();
  const config = exampleSettings();
  config.connections[0].nativeRunner = 'codex';
  config.connections[0].nativeCommand = '  subcodex  ';
  assert.equal(validator.validate(config).connections[0].nativeCommand, 'subcodex');
  config.connections[0].nativeCommand = '   ';
  assert.equal(validator.validate(config).connections[0].nativeCommand, undefined);
  config.connections[0].nativeCommand = `sub${'x'.repeat(300)}`;
  assert.throws(() => validator.validate(config), /Команда CLI/);
  config.connections[0].nativeCommand = 'subcodex\nrm -rf /';
  assert.throws(() => validator.validate(config), /Команда CLI/);
  config.connections[0].nativeCommand = 'subcodex';
  config.connections[0].kind = 'ollama'; config.connections[0].baseUrl = 'http://localhost:11434';
  config.agents[0].runner = 'model-api';
  assert.throws(() => validator.validate(config), /нативного подключения/);
});

test('automation settings require a single validated DeepSeek Harness profile name', () => {
  const validator = new AutomationSettingsValidator();
  const config = exampleSettings();
  config.agents = [config.agents[0]]; config.pipeline = [config.agents[0].id];
  config.agents[0].runner = 'deepseek-harness';
  assert.throws(() => validator.validate(config), /профиля dsh/);
  config.agents[0].nativeProfile = '../web';
  assert.throws(() => validator.validate(config), /профиля dsh/);
  config.agents[0].nativeProfile = 'sat-agent';
  assert.equal(validator.validate(config).agents[0].nativeProfile, 'sat-agent');
});

test('automation settings sanitize the saved graph library and cap its size', () => {
  const validator = new AutomationSettingsValidator();
  const graph: WorkflowGraph = {
    version: 1, id: 'graph-1', name: '  Граф  ', entryNodeId: 'check-1',
    nodes: [{ id: 'check-1', kind: 'check', label: 'Проверки', position: { x: 0, y: 0 } }], edges: [],
  };
  const config = exampleSettings();
  config.workflowGraphs = [
    { id: 'graph-1', name: '  Граф  ', savedAt: '2026-01-01T00:00:00.000Z', graph },
    { id: 'graph-1', name: 'Тот же id', savedAt: '2026-01-01T00:00:00.000Z', graph },
    { id: 'graph-bad' } as never,
    null as never,
  ];
  const validated = validator.validate(config);
  assert.equal(validated.workflowGraphs?.length, 1, 'only the first entry with a real graph survives');
  assert.equal(validated.workflowGraphs?.[0].name, 'Граф');
  assert.equal(validated.workflowGraphs?.[0].graph.nodes.length, 1);
  config.workflowGraphs = Array.from({ length: WORKFLOW_LIBRARY_LIMITS.maxGraphs + 5 },
    (_, index) => ({ id: `graph-${index}`, name: `Граф ${index}`, savedAt: '2026-01-01T00:00:00.000Z', graph }));
  assert.equal(validator.validate(config).workflowGraphs?.length, WORKFLOW_LIBRARY_LIMITS.maxGraphs);
});

test('automation settings validate and preserve postOperations', () => {
  const validator = new AutomationSettingsValidator();
  const config = exampleSettings();
  config.postOperations = [{ command: 'npm', args: ['run', 'lint'] }];
  const validated = validator.validate(config);
  assert.equal(validated.postOperations?.length, 1);
  assert.equal(validated.postOperations[0].command, 'npm');
  assert.deepEqual(validated.postOperations[0].args, ['run', 'lint']);

  // Invalid post-operation command
  config.postOperations = [{ command: '', args: [] }];
  assert.throws(() => validator.validate(config), /Invalid post-operation command/);
});

test('queued runs snapshot settings, fence workers, survive service access and require answers before resume', async () => {
  let now = '2026-10-25T00:00:00.000Z';
  const app = await createContainer({ config: { dbPath: ':memory:' }, clock: { now: () => now }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    await service.configure(exampleSettings());
    const task = await app.taskService.createTask({ title: 'Pipeline task' });
    const queued = await service.enqueue(task.id);
    assert.equal(queued.startedAt, undefined);
    assert.equal(queued.finishedAt, undefined);
    assert.equal(queued.leaseToken, null);
    await assert.rejects(async () => await service.enqueue(task.id), /active run/);
    await service.configure({ ...exampleSettings(), timeoutMinutes: 45 });
    const run = (await service.claim('worker-1'))!;
    assert.equal(run.startedAt, now);
    assert.equal(run.attemptStartedAt, now);
    assert.equal(run.finishedAt, undefined);
    const projected = (await service.queue()).items.find((item) => item.id === run.id)!;
    assert.equal(projected.startedAt, now);
    assert.equal(projected.attemptStartedAt, now);
    assert.equal(projected.finishedAt, undefined);
    assert.equal(run.settings.timeoutMinutes, 30);
    assert.equal((await service.claim('worker-2')), null);
    await assert.rejects(async () => await service.heartbeat(run.id, 'wrong-token'), /lease/);
    await service.beginStage(run.id, run.leaseToken!);
    now = '2026-10-25T00:01:00.000Z';
    await service.heartbeat(run.id, run.leaseToken!);
    await service.progress(run.id, run.leaseToken!, 'in progress');
    assert.equal((await service.detail(run.id)).run.startedAt, '2026-10-25T00:00:00.000Z');
    assert.equal((await service.detail(run.id)).run.finishedAt, undefined);
    await service.completeStage(run.id, run.leaseToken!, { verdict: 'questions', summary: 'Need requirements', questions: ['Which behavior?'] }, `sat/${run.id}`, 'a'.repeat(40));
    assert.equal((await service.detail(run.id)).run.status, 'waiting');
    assert.equal((await service.detail(run.id)).run.finishedAt, undefined);
    await assert.rejects(async () => await service.resume(run.id), /Answer task questions/);
    const question = (await app.taskService.getTaskCard(task.id)).unansweredQuestions[0];
    await app.taskService.answerQuestions({ id: task.id, answers: [{ questionId: question.id, answer: 'Use the documented behavior.' }], actor: 'user' });
    now = '2026-10-25T00:02:00.000Z';
    await service.resume(run.id);
    assert.equal((await service.detail(run.id)).run.finishedAt, undefined);
    const resumed = (await service.claim('worker-2'))!;
    assert.notEqual(resumed.leaseToken, run.leaseToken);
    assert.equal(resumed.startedAt, '2026-10-25T00:00:00.000Z');
    assert.equal(resumed.attemptStartedAt, now);
    now = new Date(Date.parse(resumed.attemptStartedAt!) + AUTOMATION_TIMING.leaseMs + 1000).toISOString();
    assert.equal((await service.claim('worker-3')), null);
    assert.equal((await service.detail(run.id)).run.status, 'interrupted');
    assert.equal((await service.detail(run.id)).run.finishedAt, now);
    await service.resume(run.id);
    assert.equal((await service.detail(run.id)).run.finishedAt, undefined);
    const finalAttempt = (await service.claim('worker-4'))!;
    assert.equal(finalAttempt.startedAt, '2026-10-25T00:00:00.000Z');
    now = '2026-10-25T00:05:00.000Z';
    await service.fail(finalAttempt.id, finalAttempt.leaseToken!, 'worker failed');
    assert.equal((await service.detail(finalAttempt.id)).run.finishedAt, now);
    assert.equal((await service.queue()).items.find((item) => item.id === run.id)?.finishedAt, now);
    await assert.rejects(async () => await service.progress(run.id, resumed.leaseToken!, 'stale output'), /lease/);
  } finally { await app.close(); }
});

test('pipeline advances through plan, tests and review, bounded revision and cancellation', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    await service.configure({ ...exampleSettings(), maxRevisions: 1, maxAgentCalls: 10 });
    const task = await app.taskService.createTask({ title: 'Full lifecycle' });
    const queued = await service.enqueue(task.id);
    const run = (await service.claim('worker'))!;
    const token = run.leaseToken!;
    const finish = async (verdict: 'pass' | 'changes_requested', plan?: string) => await service.completeStage(run.id, token, { verdict, summary: verdict, plan }, `sat/${run.id}`, 'b'.repeat(40));
    await service.beginStage(run.id, token); await finish('pass', '# Plan\nImplement the requested behavior.');
    assert.equal((await app.taskService.getTaskCard(task.id)).status, 'ready');
    await service.beginStage(run.id, token); await finish('pass');
    await service.beginStage(run.id, token); await finish('pass');
    await service.beginStage(run.id, token);
    assert.equal((await finish('changes_requested')).stage, 1);
    await service.beginStage(run.id, token); await finish('pass');
    await service.beginStage(run.id, token); await finish('pass');
    await service.beginStage(run.id, token); await finish('pass');
    assert.equal((await service.detail(queued.id)).run.status, 'review');
    assert.ok((await service.detail(queued.id)).run.finishedAt);
    assert.equal((await service.detail(queued.id)).run.updatedAt, (await service.detail(queued.id)).run.finishedAt);
    assert.equal((await app.taskService.getTaskCard(task.id)).status, 'review');
    assert.equal((await service.detail(queued.id)).run.leaseToken, null);
    const other = await app.taskService.createTask({ title: 'Cancelled' });
    const cancelled = await service.enqueue(other.id); const owned = (await service.claim('worker'))!;
    await service.cancel(cancelled.id);
    assert.ok((await service.detail(cancelled.id)).run.finishedAt);
    await assert.rejects(async () => await service.heartbeat(cancelled.id, owned.leaseToken!), /lease/);
  } finally { await app.close(); }
});

test('queued cancellation is atomic with claim, keeps task and journal, and permits a new run', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService; await service.configure(exampleSettings());
    const task = await app.taskService.createTask({ title: 'Dequeue preserves this task' });
    const queued = await service.enqueue(task.id);
    await service.dequeue(queued.id);
    assert.equal((await service.detail(queued.id)).run.status, 'cancelled');
    assert.equal((await service.claim('worker')), null);
    assert.equal((await app.taskService.getTaskCard(task.id)).title, 'Dequeue preserves this task');
    assert.ok((await service.detail(queued.id)).events.some((event) => event.text.includes('Убрано из очереди')));
    const next = await service.enqueue(task.id);
    assert.notEqual(next.id, queued.id);
    const running = (await service.claim('worker'))!;
    assert.equal(running.id, next.id);
    await assert.rejects(async () => await service.dequeue(running.id), /покинул очередь/);
    assert.equal((await service.detail(running.id)).run.status, 'running');
    await service.cancel(running.id);
    assert.equal((await service.detail(running.id)).run.status, 'cancelled');
  } finally { await app.close(); }
});

test('run archive is persistent, workspace scoped, terminal only, and restores without deleting events', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'sat-archive-'));
  const config = { appRoot: root, dbPath: path.join(root, 'data', 'tracker.db') };
  const app = await createContainer({ config, logger: new SilentLogger() });
  try {
    const service = app.automationService; await service.configure(exampleSettings());
    const task = await app.taskService.createTask({ title: 'Archive lifecycle' });
    const queued = await service.enqueue(task.id);
    await assert.rejects(async () => await service.hide(queued.id), /Active runs cannot be hidden/);
    await service.dequeue(queued.id);
    const before = (await service.detail(queued.id)).events.length;
    await service.hide(queued.id); await service.hide(queued.id);
    assert.equal((await service.queue()).items.some((item) => item.id === queued.id), false);
    assert.equal((await service.list()).some((run) => run.id === queued.id), false);
    assert.equal((await service.archive()).length, 1);
    const reopened = await createContainer({ config, logger: new SilentLogger() });
    try { assert.equal((await reopened.automationService.archive())[0].id, queued.id); } finally { await reopened.close(); }
    assert.equal((await service.detail(queued.id)).events.length, before);
    const task2 = await app.taskService.createTask({ title: 'Workspace isolation' });
    const other = await service.enqueue(task2.id); await service.dequeue(other.id);
    const isolated = 'isolated-' + Date.now(); await app.workspaceManager.create(isolated, 'Isolated workspace');
    await app.workspaceManager.within(isolated, async () => {
      const isolatedService = app.workspaceManager.active.automationService;
      await isolatedService.configure(exampleSettings());
      assert.equal((await isolatedService.archive()).length, 0);
      await assert.rejects(async () => await isolatedService.restore(queued.id), /not found/i);
    });
    await service.restore(queued.id); await service.restore(queued.id);
    assert.equal((await service.queue()).items.some((item) => item.id === queued.id), true);
    assert.equal((await service.archive()).length, 0);
  } finally { await app.close(); rmSync(root, { recursive: true, force: true }); }
});

test('metrics track two runs of one task before and after user done, both done paths, reopen, first attempt, boundaries, >200 runs, legacy unknown and detail eventId', async () => {
  let nowMs = Date.parse('2026-11-10T10:00:00.000Z');
  const clock = { now: () => new Date(nowMs).toISOString() };
  const app = await createContainer({ config: { dbPath: ':memory:' }, clock, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const cfg: AutomationSettings = {
      ...exampleSettings(),
      mergePolicy: 'manual',
      pipeline: ['developer', 'tester'],
      agents: [
        { id: 'developer', role: 'developer', runner: 'codex', connectionId: 'native', model: 'm', instructions: '' },
        { id: 'tester', role: 'tester', runner: 'codex', connectionId: 'native', model: 'm', instructions: '' },
      ],
      checks: [{ command: 'npm', args: ['test'] }],
    };
    await service.configure(cfg);
    const fp = checkFingerprint(cfg.checks);
    const sha = 'a'.repeat(40);

    const recordStageCheck = async (runId: string, token: string, stage: number, revision: number, code: number) => {
      const id = randomUUID();
      const base = {
        id, runId, attempt: 1, stage, phase: 'stage' as const, revision, sha,
        fingerprint: fp, position: 0, command: 'npm', args: ['test'], at: clock.now(),
      };
      await service.checkExecution(runId, token, { ...base, outcome: { kind: 'unknown' } }, true);
      await service.checkExecution(runId, token, { ...base, outcome: { kind: 'exit', code } }, false);
      return id;
    };

    // 1. Two runs of one task: first fails on check, second passes and awaits user
    const task1 = await app.taskService.createTask({ title: 'Two-run task' });
    await app.taskService.attachPlan({ id: task1.id, planContent: '# Plan\n1. Do work.' });
    const r1 = await service.enqueue(task1.id);
    const c1 = (await service.claim('w1'))!;
    await service.beginStage(r1.id, c1.leaseToken!);
    await service.completeStage(r1.id, c1.leaseToken!, { verdict: 'pass', summary: 'dev ok' }, `sat/${r1.id}`, sha);
    await service.beginStage(r1.id, c1.leaseToken!);
    await recordStageCheck(r1.id, c1.leaseToken!, 1, 0, 1);
    await service.fail(r1.id, c1.leaseToken!, 'test failed');

    nowMs += 60_000;
    await app.taskService.setStatus({ id: task1.id, status: 'ready', actor: 'user' });
    const r2 = await service.enqueue(task1.id);
    const c2 = (await service.claim('w1'))!;
    await service.beginStage(r2.id, c2.leaseToken!);
    await service.completeStage(r2.id, c2.leaseToken!, { verdict: 'pass', summary: 'dev ok' }, `sat/${r2.id}`, sha);
    await service.beginStage(r2.id, c2.leaseToken!);
    const checkId2 = await recordStageCheck(r2.id, c2.leaseToken!, 1, 0, 0);
    await service.completeStage(r2.id, c2.leaseToken!, { verdict: 'pass', summary: 'tests ok' }, `sat/${r2.id}`, sha, undefined, false, [checkId2]);

    const beforeDone = await service.metrics({ from: '2026-11-01T00:00:00.000Z', to: '2026-11-20T00:00:00.000Z' });
    assert.equal(beforeDone.runs, 2);
    assert.equal(beforeDone.tasks, 1);
    assert.deepEqual(beforeDone.technical, { numerator: 1, denominator: 2 });
    assert.deepEqual(beforeDone.acceptance, { numerator: 0, denominator: 1 });
    assert.equal(beforeDone.awaitingAcceptance, 1);
    assert.equal(beforeDone.acceptedFirstAttempt, 0);

    // User marks done -> acceptance 1/1, technical still 1/2, first attempt still 0
    nowMs += 60_000;
    await app.taskService.setStatus({ id: task1.id, status: 'done', actor: 'user' });
    const afterDone = await service.metrics({ from: '2026-11-01T00:00:00.000Z', to: '2026-11-20T00:00:00.000Z' });
    assert.deepEqual(afterDone.technical, { numerator: 1, denominator: 2 });
    assert.deepEqual(afterDone.acceptance, { numerator: 1, denominator: 1 });
    assert.equal(afterDone.awaitingAcceptance, 0);
    assert.equal(afterDone.acceptedFirstAttempt, 0);

    // Reopening removes task from acceptance numerator
    nowMs += 60_000;
    await app.taskService.setStatus({ id: task1.id, status: 'in_progress', actor: 'user' });
    assert.equal((await service.metrics({ from: '2026-11-01T00:00:00.000Z', to: '2026-11-20T00:00:00.000Z' })).acceptance.numerator, 0);

    // Move to done via moveTask counts as acceptance; reorder inside done does not break it
    nowMs += 60_000;
    await app.taskService.moveTask({ id: task1.id, status: 'done', actor: 'user' });
    await app.taskService.moveTask({ id: task1.id, status: 'done', actor: 'user' });
    assert.equal((await service.metrics({ from: '2026-11-01T00:00:00.000Z', to: '2026-11-20T00:00:00.000Z' })).acceptance.numerator, 1);

    // 2. First-attempt acceptance with repeated claim (lease expiry) still counts as first attempt
    nowMs += 60_000;
    const task2 = await app.taskService.createTask({ title: 'First attempt task' });
    await app.taskService.attachPlan({ id: task2.id, planContent: '# Plan\n1. Clean pass.' });
    const r3 = await service.enqueue(task2.id);
    const c3a = (await service.claim('w1'))!;
    const firstStartedAt = c3a.startedAt;
    nowMs += 10 * 60_000; // expire lease
    await service.detail(r3.id);
    await service.resume(r3.id);
    const c3b = (await service.claim('w2'))!;
    assert.equal(c3b.startedAt, firstStartedAt, 'Repeated claim preserves first startedAt');
    await service.beginStage(r3.id, c3b.leaseToken!);
    await service.completeStage(r3.id, c3b.leaseToken!, { verdict: 'pass', summary: 'dev ok' }, `sat/${r3.id}`, sha);
    await service.beginStage(r3.id, c3b.leaseToken!);
    const checkId3 = await recordStageCheck(r3.id, c3b.leaseToken!, 1, 0, 0);
    await service.completeStage(r3.id, c3b.leaseToken!, { verdict: 'pass', summary: 'tests ok' }, `sat/${r3.id}`, sha, undefined, false, [checkId3]);
    nowMs += 60_000;
    await app.taskService.setStatus({ id: task2.id, status: 'done', actor: 'user' });
    // Archive r3 and verify archived runs remain included
    await service.hide(r3.id);

    const withFirst = await service.metrics({ from: '2026-11-01T00:00:00.000Z', to: '2026-11-20T00:00:00.000Z' });
    assert.equal(withFirst.runs, 3);
    assert.equal(withFirst.acceptedFirstAttempt, 1);

    // 3. Period validation and empty cohort
    await assert.rejects(async () => await service.metrics({ from: '2026-11-20T00:00:00.000Z', to: '2026-11-01T00:00:00.000Z' }), /Начало должно быть раньше конца/);
    await assert.rejects(async () => await service.metrics({ from: 'not-a-date', to: '2026-11-20T00:00:00.000Z' }), /корректные даты/);
    const empty = await service.metrics({ from: '2025-01-01T00:00:00.000Z', to: '2025-01-02T00:00:00.000Z' });
    assert.equal(empty.runs, 0);
    assert.deepEqual(empty.technical, { numerator: 0, denominator: 0 });
    assert.deepEqual(empty.acceptance, { numerator: 0, denominator: 0 });

    // 4. Legacy run without check facts counts as unknown, and >200 runs are all counted
    const runsRepo = service['runs'];
    for (let i = 0; i < 205; i++) {
      const legacyId = `legacy-${i}`;
      const startedAt = '2026-10-15T12:00:00.000Z';
      await runsRepo.save({
        ...r2, id: legacyId, status: 'review', startedAt, updatedAt: startedAt, finishedAt: startedAt,
        stageChecks: undefined,
      });
      if (i % 2 === 0) await service.hide(legacyId);
    }
    const oct = await service.metrics({ from: '2026-10-01T00:00:00.000Z', to: '2026-10-31T00:00:00.000Z' });
    assert.equal(oct.runs, 205);
    assert.equal(oct.unknown, 205);
    assert.deepEqual(oct.technical, { numerator: 0, denominator: 0 });

    // 5. detail(runId, eventId) fetches event outside last 200 events and rejects wrong runId
    const earlyEventId = await runsRepo.event(r1.id, 'note', 'very old event', '2026-11-10T10:00:01.000Z');
    for (let i = 0; i < 210; i++) await runsRepo.event(r1.id, 'note', `filler ${i}`, '2026-11-10T10:01:00.000Z');
    const detail = await service.detail(r1.id, earlyEventId);
    assert.equal(detail.selectedEvent?.id, earlyEventId);
    assert.equal(detail.events.some(e => e.id === earlyEventId), false);
    assert.equal((await service.detail(r2.id, earlyEventId)).selectedEvent, undefined);
  } finally { await app.close(); }
});

import { continuingThread } from './agent-thread.js';
import { planReviewPanelPreset } from '../../../shared/automation/migrations/presets-plan-panel.js';

test('plan gate: separate passes, rework, all critics, stale approval', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const settings = exampleSettings();
    settings.agents.push({ ...settings.agents[0], id: 'plan-reviewer', role: 'plan-reviewer' });
    settings.workflowGraph = planReviewPanelPreset.build(settings);
    const planner = settings.workflowGraph.nodes.find(n => n.id === 'rp-dev-plan')!;
    if (planner.kind !== 'agent') throw new Error('Expected planner');
    planner.minPlanReviews = 3;
    planner.planRounds = 1;
    await assert.rejects(async () => await service.configure(settings), /проходов/);
    planner.planRounds = 2;
    await service.configure(settings);
    const task = await app.taskService.createTask({ title: 'Review before implementation', type: 'task', description: 'Test' });
    await service.enqueue(task.id);
    const run = (await service.claim('fixture'))!;
    const begin = async () => await service.beginStage(run.id, run.leaseToken!);
    const finish = async (plan = '', verdict: 'pass' | 'changes_requested' = 'pass') =>
      await service.completeStage(run.id, run.leaseToken!, { verdict, summary: 'Checked requirements', plan }, `sat/${run.id}`, 'a'.repeat(40));
    const plan = '1. Edit a.ts. Verify: typecheck\n2. Add test. Verify: npm test';
    await begin();
    await assert.rejects(async () => await finish('Requirements'), /проверенной карты/);
    const analysis = await service.completeStage(run.id, run.leaseToken!, { verdict: 'pass', summary: 'Checked', plan: 'Requirements',
      verifiedMap: { sha: 'a'.repeat(40), skills: [], references: [{ kind: 'entry', file: 'src/main.ts', symbol: 'main',
        line: 1, reason: 'Entry', indexed: false, digest: 'b'.repeat(64) }] } }, `sat/${run.id}`, 'a'.repeat(40));
    assert.equal(analysis.workflowState?.activeNodeId, 'rp-dev-plan');
    await begin();
    await assert.rejects(async () => await finish('1. Missing checks'), /нумерованных/);
    assert.equal((await finish(plan)).planGate?.rounds, 1);
    await assert.rejects(async () => await finish(plan), /новый проход/);
    await begin();
    assert.equal((await finish(plan)).workflowState?.activeNodeId, 'rp-critic-code');
    await begin();
    assert.equal((await finish()).planProposal?.plan, plan);
    await begin();
    assert.equal((await finish('', 'changes_requested')).workflowState?.activeNodeId, 'rp-dev-plan');
    await begin();
    assert.equal((await finish(plan)).planGate?.rounds, 1);
    await begin();
    await finish(plan);
    for (const count of [1, 2]) {
      await begin();
      assert.equal((await finish()).planGate?.reviews.length, count);
      assert.equal((await app.taskService.getTaskCard(task.id)).plan?.content, 'Requirements');
    }
    await begin();
    const approved = await finish();
    assert.equal(approved.workflowState?.activeNodeId, 'rp-dev-exec');
    assert.equal(approved.planGate?.reviews.length, 3);
    const developer = settings.agents.find(p => p.role === 'developer')!;
    const history = continuingThread(approved, task.id, developer);
    assert.equal(history?.turns.length, 4, 'Both planning cycles survive the independent critics');
    assert.ok(history?.turns.every(turn => turn.plan === plan));
    assert.equal(continuingThread(approved, 'another-task', developer), undefined);
    assert.equal(continuingThread(approved, task.id, { ...developer, model: 'different' }), undefined);
    assert.equal(continuingThread({ ...approved, id: 'other-run' }, task.id, developer), undefined);
    const isolated = structuredClone(approved);
    const executor = isolated.settings.workflowGraph?.nodes.find(n => n.id === 'rp-dev-exec');
    if (executor?.kind !== 'agent') throw new Error('Expected executor');
    for (const mode of ['fresh', 'blind'] as const) {
      executor.contextMode = mode;
      assert.equal(continuingThread(isolated, task.id, developer), undefined);
    }
    assert.equal((await app.taskService.getTaskCard(task.id)).plan?.content, plan);
    await begin();
    await assert.rejects(async () => await finish(), /не подтвердил/);
    await app.taskService.attachPlan({ id: task.id, planContent: 'Changed', statusMode: 'none', actor: 'user' });
    await assert.rejects(begin, /Запись заблокирована/);
    await assert.rejects(async () => await finish(), /Запись заблокирована/);
  } finally { await app.close(); }
});

test('plan gate: minimum approvals cannot be skipped by routing directly to a writer', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const settings = exampleSettings();
    settings.workflowGraph = planReviewPanelPreset.build(settings);
    const node = settings.workflowGraph.nodes.find(n => n.id === 'rp-dev-plan');
    if (node?.kind !== 'agent') throw new Error('Missing planner');
    node.minPlanReviews = 1;
    const analyst = settings.workflowGraph.nodes.find(n => n.id === 'rp-analyst');
    if (analyst?.kind === 'agent') analyst.requireCodeMap = false;
    await service.configure(settings);
    const task = await app.taskService.createTask({ title: 'Missing reviewer' });
    await service.enqueue(task.id);
    const run = (await service.claim('fixture'))!;
    const step = async (plan: string) => {
      await service.beginStage(run.id, run.leaseToken!);
      return await service.completeStage(run.id, run.leaseToken!, { verdict: 'pass', summary: 'Checked', plan }, `sat/${run.id}`, 'a'.repeat(40));
    };
    await step('Requirements');
    const draft = '1. Edit a.txt. Verify: text is blue\n2. Check a.txt. Verify: exact match';
    await step(draft);
    await assert.rejects(async () => await step(draft), /Нужно одобрений/);
    assert.equal((await app.taskService.getTaskCard(task.id)).plan?.content, 'Requirements');
  } finally { await app.close(); }
});

test('checkExecution tolerates PostgreSQL JSONB key reordering on intent and replay', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const settings = {
      ...exampleSettings(),
      pipeline: ['developer'],
      agents: [{ id: 'developer', role: 'developer' as const, runner: 'codex' as const, connectionId: 'native', model: 'm', instructions: '' }],
      checks: [{ command: 'npm', args: ['run', 'build'] }],
    };
    await service.configure(settings);
    const task = await app.taskService.createTask({ title: 'JSONB key order check' });
    await app.taskService.attachPlan({ id: task.id, planContent: '# Plan\n1. Build.' });
    await service.enqueue(task.id);
    const run = (await service.claim('fixture'))!;
    await service.beginStage(run.id, run.leaseToken!);

    const checkId = randomUUID();
    const sha = 'a'.repeat(40);
    const fp = checkFingerprint(settings.checks);
    const at = '2026-12-20T12:49:11.010Z';
    const beginPayload = {
      runId: run.id, phase: 'stage' as const, revision: 0, sha, id: checkId, stage: 0, attempt: 1,
      fingerprint: fp, position: 0, args: ['run', 'build'], command: 'npm',
      outcome: { kind: 'unknown' as const }, at,
    };
    await service.checkExecution(run.id, run.leaseToken!, beginPayload, true);

    // Simulate PostgreSQL JSONB reordering keys (shorter keys first, then lexicographical)
    const reorderedIntent = JSON.stringify({
      id: checkId, at, sha, args: ['run', 'build'], phase: 'stage', runId: run.id, stage: 0,
      attempt: 1, command: 'npm', outcome: { kind: 'unknown' }, position: 0, revision: 0, fingerprint: fp,
    });
    await app.db.prepare('UPDATE automation_check_intents SET payload = ? WHERE id = ?').run([reorderedIntent, checkId]);

    const donePayload = { ...beginPayload, outcome: { kind: 'exit' as const, code: 0 } };
    const recorded = await service.checkExecution(run.id, run.leaseToken!, donePayload, false);
    assert.equal('id' in recorded ? recorded.id : undefined, checkId);

    // Simulate PostgreSQL JSONB key reordering on stored check execution for idempotent replay
    const reorderedStored = JSON.stringify({
      id: checkId, at, sha, args: ['run', 'build'], phase: 'stage', runId: run.id, stage: 0,
      attempt: 1, command: 'npm', outcome: { code: 0, kind: 'exit' }, position: 0, revision: 0, fingerprint: fp,
    });
    await app.db.prepare('UPDATE automation_check_executions SET payload = ? WHERE id = ?').run([reorderedStored, checkId]);

    const replayed = await service.checkExecution(run.id, run.leaseToken!, donePayload, false);
    assert.equal('id' in replayed ? replayed.id : undefined, checkId);
  } finally { await app.close(); }
});
