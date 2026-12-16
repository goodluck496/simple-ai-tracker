import assert from 'node:assert/strict';
import test from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import {
  AGENT_ROLES,
  AgentVerdict,
  DEFAULT_AUTOMATION_SETTINGS,
  MergePolicy,
  RunStatus,
  RunnerId,
} from '../../../shared/automation/contracts.js';
import { ProjectAction } from '../../../shared/automation/project.js';
import { TaskStatus } from '../../../shared/tasks/status.js';

function baseSettings() {
  return {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    repositoryPath: '/fixture',
    mergePolicy: MergePolicy.Local,
    connections: [{ id: 'n', label: 'Native', kind: 'native' as const, supportsImages: true }],
    agents: AGENT_ROLES.map(role => ({ id: role, role, runner: 'codex' as const, connectionId: 'n', model: 'fixture', instructions: '' })),
    pipeline: ['developer', 'reviewer'],
    checks: [{ command: 'npm', args: ['test'] }],
  };
}

test('SAT-71: autoEnqueue triggers on ready, triggerTag and unblocked without duplicating or bypassing blockers', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    await app.automationService.configure({
      ...baseSettings(),
      autoEnqueue: { enabled: true, onReady: true, onUnblocked: true, triggerTag: 'auto' },
    });

    // 1. Task becoming ready -> auto-enqueued
    const t1 = await app.taskService.createTask({ title: 'Ready task' });
    await app.taskService.attachPlan({ id: t1.id, planContent: '# Plan', actor: 'agent', statusMode: 'none' });
    await app.taskService.setStatus({ id: t1.id, status: TaskStatus.Ready, actor: 'agent' });
    assert.equal((await app.automationService.list(t1.id)).length, 1);

    // 2. Blocked task does NOT auto-enqueue until blocker is Done
    const blocker = await app.taskService.createTask({ title: 'Blocker' });
    const blocked = await app.taskService.createTask({ title: 'Blocked task' });
    await app.taskService.attachPlan({ id: blocked.id, planContent: '# Plan', actor: 'agent', statusMode: 'none' });
    await app.taskService.linkTasks(blocked.id, blocker.id, 'blocked_by');
    await app.taskService.setStatus({ id: blocked.id, status: TaskStatus.Ready, actor: 'agent' });
    assert.equal((await app.automationService.list(blocked.id)).length, 0);

    // Closing blocker triggers onUnblocked -> enqueues blocked task!
    await app.taskService.setStatus({ id: blocker.id, status: TaskStatus.Done, actor: 'user' });
    assert.equal((await app.automationService.list(blocked.id)).length, 1);

    // 3. Adding triggerTag enqueues task
    const tagged = await app.taskService.createTask({ title: 'Tagged task' });
    await app.taskService.attachPlan({ id: tagged.id, planContent: '# Plan', actor: 'agent', statusMode: 'none' });
    await app.taskService.updateTask({ id: tagged.id, addTags: ['auto'], actor: 'user' });
    assert.equal((await app.automationService.list(tagged.id)).length, 1);
  } finally {
    await app.close();
  }
});

test('SAT-71: autoMergeTrusted transitions trustedExecution task without manual test straight to Integrating, but blocks untrusted/manual', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const settings = await app.automationService.configure({
      ...baseSettings(),
      autoMergeTrusted: true,
    });

    // Case A: trusted + no manual test + Reviewer + Local merge -> Integrating with acceptedSha
    const trusted = await app.taskService.createTask({ title: 'Trusted auto-merge', trustedExecution: true, requiresManualTest: false, actor: 'user' });
    await app.taskService.attachPlan({ id: trusted.id, planContent: '# Plan', actor: 'agent' });
    const r1 = await app.automationService.enqueue(trusted.id, settings, false);
    const o1 = (await app.automationService.claim('w1'))!;
    await app.automationService.beginStage(r1.id, o1.leaseToken!);
    await app.automationService.completeStage(r1.id, o1.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Dev ok' }, `sat/${r1.id}`, 'a'.repeat(40));
    await app.automationService.beginStage(r1.id, o1.leaseToken!);
    await app.automationService.completeStage(r1.id, o1.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Review ok' }, `sat/${r1.id}`, 'a'.repeat(40));
    const after1 = (await app.automationService.detail(r1.id)).run;
    assert.equal(after1.status, RunStatus.Integrating);
    assert.equal(after1.acceptedSha, 'a'.repeat(40));

    // Case B: requiresManualTest = true -> stays in Review (never auto-merges!)
    const manual = await app.taskService.createTask({ title: 'Manual test task', trustedExecution: true, requiresManualTest: true, actor: 'user' });
    await app.taskService.attachPlan({ id: manual.id, planContent: '# Plan', actor: 'agent' });
    const r2 = await app.automationService.enqueue(manual.id, settings, false);
    const o2 = (await app.automationService.claim('w1'))!;
    await app.automationService.beginStage(r2.id, o2.leaseToken!);
    await app.automationService.completeStage(r2.id, o2.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Dev ok' }, `sat/${r2.id}`, 'b'.repeat(40));
    await app.automationService.beginStage(r2.id, o2.leaseToken!);
    await app.automationService.completeStage(r2.id, o2.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Review ok' }, `sat/${r2.id}`, 'b'.repeat(40));
    assert.equal((await app.automationService.detail(r2.id)).run.status, RunStatus.Review);

    // Case C: trustedExecution = false -> stays in Review
    const untrusted = await app.taskService.createTask({ title: 'Untrusted task', trustedExecution: false, requiresManualTest: false, actor: 'user' });
    await app.taskService.attachPlan({ id: untrusted.id, planContent: '# Plan', actor: 'agent' });
    const r3 = await app.automationService.enqueue(untrusted.id, settings, false);
    const o3 = (await app.automationService.claim('w1'))!;
    await app.automationService.beginStage(r3.id, o3.leaseToken!);
    await app.automationService.completeStage(r3.id, o3.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Dev ok' }, `sat/${r3.id}`, 'c'.repeat(40));
    await app.automationService.beginStage(r3.id, o3.leaseToken!);
    await app.automationService.completeStage(r3.id, o3.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Review ok' }, `sat/${r3.id}`, 'c'.repeat(40));
    assert.equal((await app.automationService.detail(r3.id)).run.status, RunStatus.Review);
  } finally {
    await app.close();
  }
});

test('SAT-164: handleTaskChanged blocks autoEnqueue on invalid graph with offline and online worker', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    // 1. Offline worker + static preflight error (Codex native + deepseek-chat)
    const invalidStatic = {
      ...baseSettings(),
      agents: AGENT_ROLES.map(role => ({
        id: role,
        role,
        runner: RunnerId.Codex,
        connectionId: 'n',
        model: 'deepseek-chat',
        instructions: '',
      })),
      autoEnqueue: { enabled: true, onReady: true, onUnblocked: true, triggerTag: 'auto' },
    };
    await app.automationService.configure(invalidStatic);

    const tOffline = await app.taskService.createTask({ title: 'Offline invalid auto' });
    await app.taskService.attachPlan({ id: tOffline.id, planContent: '# Plan', actor: 'agent', statusMode: 'none' });
    await app.taskService.setStatus({ id: tOffline.id, status: TaskStatus.Ready, actor: 'agent' });
    assert.equal((await app.automationService.list(tOffline.id)).length, 0);
    assert.equal((await app.taskService.getTaskCard(tOffline.id)).status, TaskStatus.Ready);

    await app.taskService.updateTask({ id: tOffline.id, addTags: ['auto'], actor: 'user' });
    assert.equal((await app.automationService.list(tOffline.id)).length, 0);

    // 2. Online worker + dynamic preflight failure (MODEL_NOT_FOUND in catalog)
    const missingModelSettings = {
      ...baseSettings(),
      agents: AGENT_ROLES.map(role => ({
        id: role,
        role,
        runner: RunnerId.Codex,
        connectionId: 'n',
        model: 'missing-model',
        instructions: '',
      })),
      autoEnqueue: { enabled: true, onReady: true, onUnblocked: false },
    };
    await app.automationService.configure(missingModelSettings);
    await app.automationService.projects.poll('w-sat164-auto', 'win32');

    const timer = setInterval(async () => {
      const req = await app.automationService.projects.poll('w-sat164-auto', 'win32');
      if (!req || !req.token) return;
      if (req.action === ProjectAction.Models) {
        await app.automationService.projects.complete(req.id, req.token, {
          path: req.path,
          models: [{ id: 'gpt-5', label: 'GPT-5' }],
        });
      }
    }, 10);

    try {
      const tOnlineBad = await app.taskService.createTask({ title: 'Online invalid auto' });
      await app.taskService.attachPlan({ id: tOnlineBad.id, planContent: '# Plan', actor: 'agent', statusMode: 'none' });
      await app.taskService.setStatus({ id: tOnlineBad.id, status: TaskStatus.Ready, actor: 'agent' });

      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal((await app.automationService.list(tOnlineBad.id)).length, 0);
      assert.equal((await app.taskService.getTaskCard(tOnlineBad.id)).status, TaskStatus.Ready);

      // Switching to a model present in the catalog allows background autoEnqueue
      await app.automationService.configure({
        ...missingModelSettings,
        agents: missingModelSettings.agents.map(a => ({ ...a, model: 'gpt-5' })),
      });
      const tOnlineGood = await app.taskService.createTask({ title: 'Online valid auto' });
      await app.taskService.attachPlan({ id: tOnlineGood.id, planContent: '# Plan', actor: 'agent', statusMode: 'none' });
      await app.taskService.setStatus({ id: tOnlineGood.id, status: TaskStatus.Ready, actor: 'agent' });

      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal((await app.automationService.list(tOnlineGood.id)).length, 1);
    } finally {
      clearInterval(timer);
    }
  } finally {
    await app.close();
  }
});
