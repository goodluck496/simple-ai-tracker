import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../../../shared/automation/contracts.js';
import { RunBudget } from '../../../shared/automation/budget.js';

test('task trust defaults off, requires user, snapshots per run and bypasses all execution quotas', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const tasks = app.taskService, service = app.automationService;
    await service.configure({ ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/fixture', maxAgentCalls: 1, maxInputTokens: 1, maxRunMinutes: 1, maxRevisions: 0,
      connections: [{ id: 'n', label: 'Native', kind: 'native', supportsImages: false }],
      agents: (['developer', 'tester'] as const).map(role => ({ id: role, role, runner: 'codex', connectionId: 'n', model: 'fixture', instructions: '' })), pipeline: ['developer', 'tester'], checks: [{ command: 'node', args: ['--version'] }] });
    const normal = await tasks.createTask({ title: 'Default limited' });
    assert.equal(normal.trustedExecution, false);
    await assert.rejects(async () => await tasks.updateTask({ id: normal.id, trustedExecution: true, actor: 'agent' }), /Только пользователь/);
    await assert.rejects(async () => await tasks.createTask({ title: 'Escalation', trustedExecution: true, actor: 'agent' }), /Только пользователь/);
    const bounded = await service.enqueue(normal.id);
    await tasks.updateTask({ id: normal.id, trustedExecution: true, actor: 'user' });
    assert.equal((await service.detail(bounded.id)).run.trustedExecution, false, 'Existing snapshot cannot be escalated');
    await service.cancel(bounded.id);
    const trusted = await service.enqueue(normal.id);
    await tasks.updateTask({ id: normal.id, trustedExecution: false, actor: 'user' });
    assert.equal((await service.detail(trusted.id)).run.trustedExecution, true, 'Checkbox applies only to new attempts');
    const run = (await service.claim('fixture'))!, token = run.leaseToken!;
    const attempt = await service.beginStage(run.id, token);
    assert.equal((await tasks.getTaskCard(normal.id)).status, 'planning');
    await service.checkpoint(run.id, token, attempt, { key: 'a'.repeat(64), note: { summary: 'Локализовано изменение', implementationPlan: ['Изменить answer.ts и добавить регрессию', 'Прогнать focused unit test'], nextStep: 'Внести исправление' } });
    assert.equal((await tasks.getTaskCard(normal.id)).status, 'in_progress');
    assert.equal((await tasks.getTaskCard(normal.id)).plan?.version, 1);
    await service.usage(run.id, token, attempt, { inputTokens: 100, outputTokens: 1, source: 'codex-json', reportedRequests: 1, missingRequests: 0 }, true);
    await service.completeStage(run.id, token, { verdict: 'pass', summary: 'Implemented' }, `sat/${run.id}`, 'a'.repeat(40));
    await service.beginStage(run.id, token); // Already above call and token caps.
    const revised = await service.completeStage(run.id, token, { verdict: 'changes_requested', summary: 'Regression in behavior' }, `sat/${run.id}`, 'a'.repeat(40));
    assert.equal(revised.status, 'running'); assert.equal(revised.revision, 1, 'Revision cap is disabled');
    assert.equal(RunBudget.reason({ ...revised, budgetElapsedMs: 999999999 }, Date.now(), true), undefined);
    assert.equal(RunBudget.time(revised, Date.now()).disabled, true);
    await service.cancel(run.id);
    assert.equal((await service.detail(run.id)).run.status, 'cancelled', 'Manual stop still works');
  } finally { await app.close(); }
});

test('SAT-118: Developer <-> Saboteur graph cycle enforces maxTraversals normally and bypasses it in trustedExecution', async () => {
  const { WORKFLOW_PRESETS } = await import('../../../shared/automation/workflow-migration.js');
  const { AgentRole, AgentVerdict } = await import('../../../shared/automation/contracts.js');
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const tasks = app.taskService, service = app.automationService;
    const baseSettings = {
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      repositoryPath: '/fixture',
      maxRevisions: 1,
      connections: [{ id: 'n', label: 'Native', kind: 'native' as const, supportsImages: false }],
      agents: [
        { id: 'developer', role: AgentRole.Developer, runner: 'codex' as const, connectionId: 'n', model: 'fixture', instructions: '' },
        { id: 'saboteur', role: AgentRole.Saboteur, runner: 'codex' as const, connectionId: 'n', model: 'fixture', instructions: '' },
      ],
      pipeline: ['developer', 'saboteur'],
      checks: [{ command: 'node', args: ['--version'] }],
      saboteurTypecheck: { command: 'node', args: ['tc.mjs', '{files}'] },
      saboteurTestRun: { command: 'node', args: ['run.mjs', '{files}'] },
    };
    const graph = WORKFLOW_PRESETS.find(p => p.id === 'saboteur-adversarial')!.build(baseSettings);
    await service.configure({ ...baseSettings, workflowGraph: graph });

    // 1. Normal run: 1st changes_requested returns to Developer, 2nd hits maxTraversals=1 and fails
    const normalTask = await tasks.createTask({ title: 'Normal Saboteur cycle' });
    const normalQueued = await service.enqueue(normalTask.id);
    const normalClaimed = (await service.claim('fixture'))!;
    await service.completeWorkerStage([normalQueued.id, normalClaimed.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Dev 1' }, `sat/${normalQueued.id}`, 'a'.repeat(40)], []);
    const r1 = await service.completeWorkerStage([normalQueued.id, normalClaimed.leaseToken!, { verdict: AgentVerdict.ChangesRequested, summary: 'Red 1' }, `sat/${normalQueued.id}`, 'b'.repeat(40)], []);
    assert.ok(!('workflowNode' in r1));
    assert.equal(r1.status, 'running');
    assert.equal(r1.workflowState?.activeNodeId, 'node-dev');
    await service.completeWorkerStage([normalQueued.id, normalClaimed.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Dev 2' }, `sat/${normalQueued.id}`, 'c'.repeat(40)], []);
    const r2 = await service.completeWorkerStage([normalQueued.id, normalClaimed.leaseToken!, { verdict: AgentVerdict.ChangesRequested, summary: 'Red 2' }, `sat/${normalQueued.id}`, 'd'.repeat(40)], []);
    assert.ok(!('workflowNode' in r2));
    assert.equal(r2.status, 'failed', 'Normal run must stop when Developer <-> Saboteur cycle limit is exhausted');

    // 2. Trusted run: bypasses maxTraversals=1 and returns to Developer on 2nd changes_requested
    const trustedTask = await tasks.createTask({ title: 'Trusted Saboteur cycle' });
    await tasks.updateTask({ id: trustedTask.id, trustedExecution: true, actor: 'user' });
    const trustedQueued = await service.enqueue(trustedTask.id);
    const trustedClaimed = (await service.claim('fixture'))!;
    await service.completeWorkerStage([trustedQueued.id, trustedClaimed.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Dev 1' }, `sat/${trustedQueued.id}`, 'a'.repeat(40)], []);
    await service.completeWorkerStage([trustedQueued.id, trustedClaimed.leaseToken!, { verdict: AgentVerdict.ChangesRequested, summary: 'Red 1' }, `sat/${trustedQueued.id}`, 'b'.repeat(40)], []);
    await service.completeWorkerStage([trustedQueued.id, trustedClaimed.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Dev 2' }, `sat/${trustedQueued.id}`, 'c'.repeat(40)], []);
    const tr2 = await service.completeWorkerStage([trustedQueued.id, trustedClaimed.leaseToken!, { verdict: AgentVerdict.ChangesRequested, summary: 'Red 2' }, `sat/${trustedQueued.id}`, 'd'.repeat(40)], []);
    assert.ok(!('workflowNode' in tr2));
    assert.equal(tr2.status, 'running', 'Trusted execution must allow Developer <-> Saboteur return beyond maxTraversals');
    assert.equal(tr2.workflowState?.activeNodeId, 'node-dev');
  } finally { await app.close(); }
});
