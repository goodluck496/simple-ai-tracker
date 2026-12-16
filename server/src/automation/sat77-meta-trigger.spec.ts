import assert from 'node:assert/strict';
import test from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import {
  AGENT_ROLES,
  DEFAULT_AUTOMATION_SETTINGS,
  RunStatus,
  RunnerId,
} from '../../../shared/automation/contracts.js';
import { ProjectAction } from '../../../shared/automation/project.js';
import { TrackerError } from '../core/errors.js';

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

test('SAT-77: auto-trigger enqueues self-improvement meta-graph on K-th repeated failure and prevents recursion', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const feature = await app.taskService.createTask({ title: 'Контур самоулучшения', type: 'feature' });
    const settings = await app.automationService.configure({
      ...baseSettings(),
      improvementFeatureId: feature.id,
      selfImprovement: { enabled: true, minRepeats: 2, autoEnqueueMeta: true },
    });

    // 1st failure -> journal only, below minRepeats=2
    const t1 = await app.taskService.createTask({ title: 'Fail 1' });
    await app.taskService.attachPlan({ id: t1.id, planContent: '# Plan 1', actor: 'agent' });
    const r1 = await app.automationService.enqueue(t1.id, { ...settings, pipeline: ['developer'] }, false);
    const o1 = (await app.automationService.claim('w1'))!;
    await app.automationService.beginStage(r1.id, o1.leaseToken!);
    await app.automationService.fail(r1.id, o1.leaseToken!, 'Worktree lock failure');

    const cardsAfter1 = await app.taskService.listTasks({ parentId: feature.id });
    assert.equal(cardsAfter1.length, 0);

    // 2nd identical failure -> reaches minRepeats=2 -> auto-enqueues meta-graph run!
    const t2 = await app.taskService.createTask({ title: 'Fail 2' });
    await app.taskService.attachPlan({ id: t2.id, planContent: '# Plan 2', actor: 'agent' });
    const r2 = await app.automationService.enqueue(t2.id, { ...settings, pipeline: ['developer'] }, false);
    const o2 = (await app.automationService.claim('w1'))!;
    await app.automationService.beginStage(r2.id, o2.leaseToken!);
    await app.automationService.fail(r2.id, o2.leaseToken!, 'Worktree lock failure');

    const cards = await app.taskService.listTasks({ parentId: feature.id });
    assert.equal(cards.length, 1);
    const improvementTaskId = cards[0].id;
    const metaRuns = await app.automationService.list(improvementTaskId);
    assert.equal(metaRuns.length, 1, 'Meta-graph run must be auto-enqueued on K-th repeat');
    assert.equal(metaRuns[0].status, RunStatus.Queued);
    assert.equal(metaRuns[0].settings.workflowGraph?.id, 'preset-self-improvement');

    // Recursion guard: failing the improvement task itself must NOT create another improvement card or meta-run
    const ownedMeta = (await app.automationService.claim('w1'))!;
    assert.equal(ownedMeta.taskId, improvementTaskId);
    await app.automationService.beginStage(ownedMeta.id, ownedMeta.leaseToken!);
    await app.automationService.fail(ownedMeta.id, ownedMeta.leaseToken!, 'Meta-run failed');
    assert.equal((await app.taskService.listTasks({ parentId: feature.id })).length, 1);
    assert.equal((await app.automationService.list(improvementTaskId)).length, 1);
  } finally {
    await app.close();
  }
});

test('SAT-77: applyImprovementProposal creates a task and optionally enqueues self-improvement meta-graph', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const feature = await app.taskService.createTask({ title: 'Улучшения', type: 'feature' });
    await app.automationService.configure({ ...baseSettings(), improvementFeatureId: feature.id });

    const createdOnly = await app.automationService.applyImprovementProposal({
      kind: 'skill_update',
      causeKey: 'stage-audit:efficiency',
      title: 'Обновить скил чтения файлов',
      rationale: 'Агенты повторно читают файлы без CodeGraph.',
      enqueueMeta: false,
    });
    assert.ok(createdOnly.taskId);
    assert.equal(createdOnly.run, undefined);

    const withMeta = await app.automationService.applyImprovementProposal({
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
    await app.close();
  }
});

test('SAT-164: applyImprovementProposal and evaluateSelfImprovement block invalid meta-graph (offline & online) without recursive meta-runs', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const feature = await app.taskService.createTask({ title: 'Контур самоулучшения SAT-164', type: 'feature' });
    const validRunSettings = {
      ...baseSettings(),
      pipeline: ['developer'],
    };

    // 1. Offline worker + static preflight error in project settings (Codex native + deepseek-chat)
    const invalidStaticSettings = {
      ...baseSettings(),
      agents: AGENT_ROLES.map(role => ({
        id: role,
        role,
        runner: RunnerId.Codex,
        connectionId: 'n',
        model: 'deepseek-chat',
        instructions: '',
      })),
      improvementFeatureId: feature.id,
      selfImprovement: { enabled: true, minRepeats: 2, autoEnqueueMeta: true },
    };
    await app.automationService.configure(invalidStaticSettings);

    // applyImprovementProposal throws VALIDATION_FAILED when static preflight blocks meta-enqueue
    await assert.rejects(
      async () => await app.automationService.applyImprovementProposal({
        kind: 'workflow_tweak',
        causeKey: 'sat164:offline-static',
        title: 'Offline invalid proposal',
        rationale: 'Static preflight must block meta-run.',
        enqueueMeta: true,
      }),
      (err: unknown) => err instanceof TrackerError && err.code === 'VALIDATION_FAILED',
    );
    const offlineTarget = (await app.taskService.listTasks({ parentId: feature.id }))[0];
    assert.ok(offlineTarget);
    assert.equal((await app.automationService.list(offlineTarget.id)).length, 0);

    // applyImprovementProposalWithPreflight rejects with VALIDATION_FAILED + report
    await assert.rejects(
      () => app.automationService.applyImprovementProposalWithPreflight({
        kind: 'workflow_tweak',
        causeKey: 'sat164:offline-static-async',
        title: 'Offline invalid proposal async',
        rationale: 'Static preflight must reject.',
        targetId: offlineTarget.id,
        enqueueMeta: true,
      }),
      (err: unknown) =>
        err instanceof TrackerError
        && err.code === 'VALIDATION_FAILED'
        && typeof err.details['report'] === 'object'
        && (err.details['report'] as { ok: boolean }).ok === false,
    );
    assert.equal((await app.automationService.list(offlineTarget.id)).length, 0);

    // evaluateSelfImprovement on 2 identical failures must not enqueue invalid meta-run or recurse
    for (const label of ['Offline fail 1', 'Offline fail 2']) {
      const t = await app.taskService.createTask({ title: label });
      await app.taskService.attachPlan({ id: t.id, planContent: '# Plan', actor: 'agent' });
      const r = await app.automationService.enqueue(t.id, validRunSettings, false);
      const o = (await app.automationService.claim('w-sat164'))!;
      await app.automationService.beginStage(r.id, o.leaseToken!);
      await app.automationService.fail(r.id, o.leaseToken!, 'Repeated offline failure');
    }
    const cardsOffline = await app.taskService.listTasks({ parentId: feature.id });
    for (const card of cardsOffline) {
      assert.equal((await app.automationService.list(card.id)).length, 0, 'invalid meta-graph must not create runs offline');
    }

    // 2. Online worker + dynamic preflight failure (MODEL_NOT_FOUND in catalog)
    const missingModelSettings = {
      ...baseSettings(),
      agents: AGENT_ROLES.map(role => ({
        id: role,
        role,
        runner: RunnerId.Codex,
        connectionId: 'n',
        model: 'missing-meta-model',
        instructions: '',
      })),
      improvementFeatureId: feature.id,
      selfImprovement: { enabled: true, minRepeats: 2, autoEnqueueMeta: true },
    };
    await app.automationService.configure(missingModelSettings);
    await app.automationService.projects.poll('w-sat164-meta', 'win32');

    const timer = setInterval(async () => {
      const req = await app.automationService.projects.poll('w-sat164-meta', 'win32');
      if (!req || !req.token) return;
      if (req.action === ProjectAction.Models) {
        await app.automationService.projects.complete(req.id, req.token, {
          path: req.path,
          models: [{ id: 'gpt-5', label: 'GPT-5' }],
        });
      }
    }, 10);

    try {
      const beforeOnlineCards = (await app.taskService.listTasks({ parentId: feature.id })).length;
      for (const label of ['Online fail 1', 'Online fail 2']) {
        const t = await app.taskService.createTask({ title: label });
        await app.taskService.attachPlan({ id: t.id, planContent: '# Plan', actor: 'agent' });
        const r = await app.automationService.enqueue(t.id, validRunSettings, false);
        const o = (await app.automationService.claim('w-sat164-meta'))!;
        await app.automationService.beginStage(r.id, o.leaseToken!);
        await app.automationService.fail(r.id, o.leaseToken!, 'Repeated online failure');
      }

      await new Promise(resolve => setTimeout(resolve, 150));
      const cardsOnline = await app.taskService.listTasks({ parentId: feature.id });
      assert.ok(cardsOnline.length <= beforeOnlineCards + 1, 'no recursive improvement cards should be created');
      for (const card of cardsOnline) {
        assert.equal((await app.automationService.list(card.id)).length, 0, 'invalid meta-graph must not create runs online');
      }

      // Calling evaluateSelfImprovement on an improvement card itself never recurses
      const metaCard = cardsOnline[cardsOnline.length - 1];
      if (metaCard) {
        const evalRes = await app.automationService.evaluateSelfImprovement(metaCard.id);
        assert.equal(evalRes.triggered.length, 0);
      }
    } finally {
      clearInterval(timer);
    }
  } finally {
    await app.close();
  }
});
