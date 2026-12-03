import assert from 'node:assert/strict';
import test from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import {
  AGENT_ROLES,
  DEFAULT_AUTOMATION_SETTINGS,
  RunStatus,
} from '../../../shared/automation/contracts.js';

function baseSettings() {
  return {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    repositoryPath: '/fixture',
    connections: [{ id: 'n', label: 'Native', kind: 'native' as const, supportsImages: true }],
    agents: AGENT_ROLES.map(role => ({ id: role, role, runner: 'codex' as const, connectionId: 'n', model: 'fixture', instructions: '' })),
    pipeline: ['analyst', 'developer'],
    checks: [{ command: 'npm', args: ['test'] }],
  };
}

test('SAT-77: auto-trigger enqueues self-improvement meta-graph on K-th repeated failure and prevents recursion', () => {
  const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const feature = app.taskService.createTask({ title: 'Контур самоулучшения', type: 'feature' });
    const settings = app.automationService.configure({
      ...baseSettings(),
      improvementFeatureId: feature.id,
      selfImprovement: { enabled: true, minRepeats: 2, autoEnqueueMeta: true },
    });

    // 1st failure -> creates improvement card, below minRepeats=2 -> no meta run yet
    const t1 = app.taskService.createTask({ title: 'Fail 1' });
    app.taskService.attachPlan({ id: t1.id, planContent: '# Plan 1', actor: 'agent' });
    const r1 = app.automationService.enqueue(t1.id, { ...settings, pipeline: ['developer'] }, false);
    const o1 = app.automationService.claim('w1')!;
    app.automationService.beginStage(r1.id, o1.leaseToken!);
    app.automationService.fail(r1.id, o1.leaseToken!, 'Worktree lock failure');

    const cardsAfter1 = app.taskService.listTasks({ parentId: feature.id });
    assert.equal(cardsAfter1.length, 1);
    const improvementTaskId = cardsAfter1[0].id;
    assert.equal(app.automationService.list(improvementTaskId).length, 0);

    // 2nd identical failure -> reaches minRepeats=2 -> auto-enqueues meta-graph run!
    const t2 = app.taskService.createTask({ title: 'Fail 2' });
    app.taskService.attachPlan({ id: t2.id, planContent: '# Plan 2', actor: 'agent' });
    const r2 = app.automationService.enqueue(t2.id, { ...settings, pipeline: ['developer'] }, false);
    const o2 = app.automationService.claim('w1')!;
    app.automationService.beginStage(r2.id, o2.leaseToken!);
    app.automationService.fail(r2.id, o2.leaseToken!, 'Worktree lock failure');

    const metaRuns = app.automationService.list(improvementTaskId);
    assert.equal(metaRuns.length, 1, 'Meta-graph run must be auto-enqueued on K-th repeat');
    assert.equal(metaRuns[0].status, RunStatus.Queued);
    assert.equal(metaRuns[0].settings.workflowGraph?.id, 'preset-self-improvement');

    // Recursion guard: failing the improvement task itself must NOT create another improvement card or meta-run
    const ownedMeta = app.automationService.claim('w1')!;
    assert.equal(ownedMeta.taskId, improvementTaskId);
    app.automationService.beginStage(ownedMeta.id, ownedMeta.leaseToken!);
    app.automationService.fail(ownedMeta.id, ownedMeta.leaseToken!, 'Meta-run failed');
    assert.equal(app.taskService.listTasks({ parentId: feature.id }).length, 1);
    assert.equal(app.automationService.list(improvementTaskId).length, 1);
  } finally {
    app.close();
  }
});

test('SAT-77: applyImprovementProposal creates a task and optionally enqueues self-improvement meta-graph', () => {
  const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const feature = app.taskService.createTask({ title: 'Улучшения', type: 'feature' });
    app.automationService.configure({ ...baseSettings(), improvementFeatureId: feature.id });

    const createdOnly = app.automationService.applyImprovementProposal({
      kind: 'skill_update',
      causeKey: 'stage-audit:efficiency',
      title: 'Обновить скил чтения файлов',
      rationale: 'Агенты повторно читают файлы без CodeGraph.',
      enqueueMeta: false,
    });
    assert.ok(createdOnly.taskId);
    assert.equal(createdOnly.run, undefined);

    const withMeta = app.automationService.applyImprovementProposal({
      kind: 'workflow_tweak',
      causeKey: 'cluster:checks:tester',
      title: 'Добавить pre-check узел',
      rationale: 'Упали тесты 3 раза подряд.',
      enqueueMeta: true,
    });
    assert.ok(withMeta.taskId);
    assert.ok(withMeta.run);
    assert.equal(withMeta.run?.settings.workflowGraph?.id, 'preset-self-improvement');
  } finally {
    app.close();
  }
});
