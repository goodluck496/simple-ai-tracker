import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { TrackerToolRegistry } from '../mcp/tools.js';
import { AgentRole, DEFAULT_AUTOMATION_SETTINGS, ProviderKind, RunnerId, type AutomationSettings } from '../../../shared/automation/contracts.js';
import { ProjectAction } from '../../../shared/automation/project.js';
import { TrackerError } from '../core/errors.js';

test('batch enqueue is atomic, bounded, immutable and idempotent through MCP', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const settings = { ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/fixture',
      connections: [{ id: 'n', label: 'Native', kind: 'native' as const, supportsImages: false }],
      agents: (['analyst', 'developer'] as const).map(role => ({ id: role, role, runner: 'codex' as const, connectionId: 'n', model: 'fixture', instructions: '' })),
      pipeline: ['analyst', 'developer'], checks: [{ command: 'npm', args: ['test'] }] };
    await service.configure(settings);
    const a = await app.taskService.createTask({ title: 'A' }); const b = await app.taskService.createTask({ title: 'B' });
    const blocked = await app.taskService.createTask({ title: 'Blocked' });
    await app.taskService.askQuestions({ id: blocked.id, questions: ['Why?'], actor: 'agent' });
    const analysis = { ...settings, pipeline: ['analyst'], checks: [] };
    await assert.rejects(async () => await service.enqueueBatch([a.id, blocked.id], analysis), /Ни одна задача/);
    assert.equal((await service.list()).length, 0);
    for (const ids of [[], [a.id, a.id], Array(51).fill(a.id), [5], 'bad']) await assert.rejects(async () => await service.enqueueBatch(ids, analysis), /разных задач/);
    await assert.rejects(async () => await service.enqueueBatch([a.id, b.id], { ...settings, pipeline: ['developer'], checks: [] }), /Ни одна задача/);
    assert.equal((await service.list()).length, 0);
    const registry = new TrackerToolRegistry(app); const requestId = randomUUID();
    const response = await registry.call('tracker_automation_enqueue_batch', { taskIds: [a.id, b.id], settings: analysis, requestId });
    assert.equal(response.isError, undefined);
    const runs = await service.list(); assert.equal(runs.length, 2);
    assert.ok(runs.every(run => run.settings.pipeline.join() === 'analyst' && run.settings.checks.length === 0));
    assert.deepEqual((await service.settings()), settings, 'Group snapshot cannot overwrite project defaults');
    const repeated = await service.enqueueBatch([a.id, b.id], analysis, requestId);
    assert.deepEqual(repeated.map(r => r.id).sort(), runs.map(r => r.id).sort());
    assert.equal((await service.list()).length, 2);
    await assert.rejects(async () => await service.enqueueBatch([a.id], analysis, requestId), /другим составом/);
    const c = await app.taskService.createTask({ title: 'C' });
    await assert.rejects(async () => await service.enqueueBatch([c.id, a.id], analysis), /Ни одна задача/);
    assert.equal((await service.list(c.id)).length, 0, 'An active duplicate rolls back earlier new runs');
    await assert.rejects(async () => await service.enqueueBatch([c.id, 'MISSING-9'], analysis), /Ни одна задача/);
    assert.equal((await service.list(c.id)).length, 0);
    for (let i = 0; i < 2; i++) {
      const owned = (await service.claim('fixture'))!; await service.beginStage(owned.id, owned.leaseToken!);
      await service.completeStage(owned.id, owned.leaseToken!, { verdict: 'pass', summary: 'Plan', plan: '# Plan' }, 'sat/fixture', 'a'.repeat(40));
    }
    assert.equal((await service.enqueueBatch([a.id, b.id], analysis, requestId)).length, 2, 'Same request remains idempotent after analysis completes');
    assert.equal((await service.list()).length, 2);
  } finally { await app.close(); }
});

test('SAT-164: enqueueBatchWithPreflight rejects entire group when one task fails preflight, allows warnings, and preserves requestId idempotency', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    // Worker offline (WORKER_OFFLINE warning) + ClaudeCode native CLI without catalog (MODEL_UNVERIFIED warning)
    const warningSettings: AutomationSettings = {
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      repositoryPath: '/fixture',
      connections: [{ id: 'c-claude', label: 'Claude', kind: ProviderKind.Native, supportsImages: false }],
      agents: [
        { id: 'analyst', role: AgentRole.Analyst, runner: RunnerId.ClaudeCode, connectionId: 'c-claude', model: 'claude-sonnet', instructions: '' },
        { id: 'developer', role: AgentRole.Developer, runner: RunnerId.ClaudeCode, connectionId: 'c-claude', model: 'claude-sonnet', instructions: '' },
      ],
      pipeline: ['analyst', 'developer'],
      checks: [{ command: 'npm', args: ['test'] }],
    };
    await service.configure(warningSettings);

    const good = await app.taskService.createTask({ title: 'Good task' });
    const withQuestions = await app.taskService.createTask({ title: 'Has open question' });
    await app.taskService.askQuestions({ id: withQuestions.id, questions: ['Clarify scope?'], actor: 'agent' });

    // First task passes preflight, second fails with OPEN_QUESTIONS -> entire group must be rejected
    await assert.rejects(
      () => service.enqueueBatchWithPreflight([good.id, withQuestions.id]),
      (err: unknown) =>
        err instanceof TrackerError
        && err.code === 'VALIDATION_FAILED'
        && err.details['taskId'] === withQuestions.id
        && typeof err.details['report'] === 'object'
        && (err.details['report'] as { ok: boolean }).ok === false,
    );
    assert.equal((await service.list()).length, 0, 'no runs should be created when any task in the batch fails preflight');

    // Batch with warnings only (WORKER_OFFLINE + MODEL_UNVERIFIED) is admitted
    const secondGood = await app.taskService.createTask({ title: 'Second good task' });
    const requestId = randomUUID();
    const created = await service.enqueueBatchWithPreflight([good.id, secondGood.id], undefined, requestId);
    assert.equal(created.length, 2);
    assert.equal((await service.list()).length, 2);

    // Repeating the same requestId returns existing runs idempotently even if settings later become invalid
    await service.configure({
      ...warningSettings,
      agents: [
        { id: 'analyst', role: AgentRole.Analyst, runner: RunnerId.Codex, connectionId: 'c-claude', model: 'deepseek-chat', instructions: '' },
      ],
      pipeline: ['analyst'],
    });
    const repeated = await service.enqueueBatchWithPreflight([good.id, secondGood.id], undefined, requestId);
    assert.deepEqual(repeated.map(r => r.id).sort(), created.map(r => r.id).sort());
    assert.equal((await service.list()).length, 2);
  } finally {
    await app.close();
  }
});

test('SAT-164: enqueueBatchWithPreflight fails with CONFLICT if settings change while waiting on preflight probes', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const baseSettings: AutomationSettings = {
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      repositoryPath: '/fixture',
      connections: [{ id: 'c-codex', label: 'Codex', kind: ProviderKind.Native, supportsImages: false }],
      agents: [
        { id: 'analyst', role: AgentRole.Analyst, runner: RunnerId.Codex, connectionId: 'c-codex', model: 'gpt-5', instructions: '' },
      ],
      pipeline: ['analyst'],
      checks: [{ command: 'npm', args: ['test'] }],
    };
    await service.configure(baseSettings);
    await service.projects.poll('worker-batch-1', 'win32');

    const t1 = await app.taskService.createTask({ title: 'Batch drift T1' });
    const t2 = await app.taskService.createTask({ title: 'Batch drift T2' });

    let probesCompleted = 0;
    const timer = setInterval(async () => {
      const req = await service.projects.poll('worker-batch-1', 'win32');
      if (!req || !req.token) return;
      if (req.action === ProjectAction.Models) {
        probesCompleted += 1;
        await service.projects.complete(req.id, req.token, {
          path: req.path,
          models: [{ id: 'gpt-5', label: 'GPT-5' }, { id: 'gpt-5-mini', label: 'GPT-5 Mini' }],
        });
        if (probesCompleted === 1) {
          // Mutate project settings (model in snapshot) after first task's snapshot was computed
          await service.configure({
            ...baseSettings,
            agents: baseSettings.agents.map(a => ({ ...a, model: 'gpt-5-mini' })),
          });
        }
      }
    }, 10);

    try {
      await assert.rejects(
        () => service.enqueueBatchWithPreflight([t1.id, t2.id], undefined, undefined, { probeTimeoutMs: 2000, pollIntervalMs: 10 }),
        (err: unknown) => err instanceof TrackerError && err.code === 'CONFLICT',
      );
      assert.equal((await service.list()).length, 0);
    } finally {
      clearInterval(timer);
    }
  } finally {
    await app.close();
  }
});

test('SAT-164: enqueueBatchWithPreflight fails with CONFLICT if worker state changes while waiting on preflight probes', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const baseSettings: AutomationSettings = {
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      repositoryPath: '/fixture',
      connections: [{ id: 'c-codex', label: 'Codex', kind: ProviderKind.Native, supportsImages: false }],
      agents: [
        { id: 'analyst', role: AgentRole.Analyst, runner: RunnerId.Codex, connectionId: 'c-codex', model: 'gpt-5', instructions: '' },
      ],
      pipeline: ['analyst'],
      checks: [{ command: 'npm', args: ['test'] }],
    };
    await service.configure(baseSettings);
    const sharedProjects = service.projects;
    await sharedProjects.poll('worker-batch-2', 'win32');

    let workerOnline = true;
    const origStatus = sharedProjects.status.bind(sharedProjects);
    sharedProjects.status = async () => ({ ...(await origStatus()), online: workerOnline });
    Object.defineProperty(service, 'projects', { get: () => sharedProjects, configurable: true });

    const t1 = await app.taskService.createTask({ title: 'Worker flip T1' });
    const t2 = await app.taskService.createTask({ title: 'Worker flip T2' });

    let probesCompleted = 0;
    const timer = setInterval(async () => {
      if (!workerOnline) return;
      const req = await service.projects.poll('worker-batch-2', 'win32');
      if (!req || !req.token) return;
      if (req.action === ProjectAction.Models) {
        probesCompleted += 1;
        await service.projects.complete(req.id, req.token, { path: req.path, models: [{ id: 'gpt-5', label: 'GPT-5' }] });
        if (probesCompleted === 1) {
          // Worker disconnects after t1's snapshot was computed with workerOnline=true
          workerOnline = false;
        }
      }
    }, 10);

    try {
      await assert.rejects(
        () => service.enqueueBatchWithPreflight([t1.id, t2.id], undefined, undefined, { probeTimeoutMs: 2000, pollIntervalMs: 10 }),
        (err: unknown) => err instanceof TrackerError && err.code === 'CONFLICT',
      );
      assert.equal((await service.list()).length, 0);
    } finally {
      clearInterval(timer);
    }
  } finally {
    await app.close();
  }
});
