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
} from '../../../shared/automation/contracts.js';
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

test('SAT-71: autoEnqueue triggers on ready, triggerTag and unblocked without duplicating or bypassing blockers', () => {
  const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    app.automationService.configure({
      ...baseSettings(),
      autoEnqueue: { enabled: true, onReady: true, onUnblocked: true, triggerTag: 'auto' },
    });

    // 1. Task becoming ready -> auto-enqueued
    const t1 = app.taskService.createTask({ title: 'Ready task' });
    app.taskService.attachPlan({ id: t1.id, planContent: '# Plan', actor: 'agent', statusMode: 'none' });
    app.taskService.setStatus({ id: t1.id, status: TaskStatus.Ready, actor: 'agent' });
    assert.equal(app.automationService.list(t1.id).length, 1);

    // 2. Blocked task does NOT auto-enqueue until blocker is Done
    const blocker = app.taskService.createTask({ title: 'Blocker' });
    const blocked = app.taskService.createTask({ title: 'Blocked task' });
    app.taskService.attachPlan({ id: blocked.id, planContent: '# Plan', actor: 'agent', statusMode: 'none' });
    app.taskService.linkTasks(blocked.id, blocker.id, 'blocked_by');
    app.taskService.setStatus({ id: blocked.id, status: TaskStatus.Ready, actor: 'agent' });
    assert.equal(app.automationService.list(blocked.id).length, 0);

    // Closing blocker triggers onUnblocked -> enqueues blocked task!
    app.taskService.setStatus({ id: blocker.id, status: TaskStatus.Done, actor: 'user' });
    assert.equal(app.automationService.list(blocked.id).length, 1);

    // 3. Adding triggerTag enqueues task
    const tagged = app.taskService.createTask({ title: 'Tagged task' });
    app.taskService.attachPlan({ id: tagged.id, planContent: '# Plan', actor: 'agent', statusMode: 'none' });
    app.taskService.updateTask({ id: tagged.id, addTags: ['auto'], actor: 'user' });
    assert.equal(app.automationService.list(tagged.id).length, 1);
  } finally {
    app.close();
  }
});

test('SAT-71: autoMergeTrusted transitions trustedExecution task without manual test straight to Integrating, but blocks untrusted/manual', () => {
  const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const settings = app.automationService.configure({
      ...baseSettings(),
      autoMergeTrusted: true,
    });

    // Case A: trusted + no manual test + Reviewer + Local merge -> Integrating with acceptedSha
    const trusted = app.taskService.createTask({ title: 'Trusted auto-merge', trustedExecution: true, requiresManualTest: false, actor: 'user' });
    app.taskService.attachPlan({ id: trusted.id, planContent: '# Plan', actor: 'agent' });
    const r1 = app.automationService.enqueue(trusted.id, settings, false);
    const o1 = app.automationService.claim('w1')!;
    app.automationService.beginStage(r1.id, o1.leaseToken!);
    app.automationService.completeStage(r1.id, o1.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Dev ok' }, `sat/${r1.id}`, 'a'.repeat(40));
    app.automationService.beginStage(r1.id, o1.leaseToken!);
    app.automationService.completeStage(r1.id, o1.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Review ok' }, `sat/${r1.id}`, 'a'.repeat(40));
    const after1 = app.automationService.detail(r1.id).run;
    assert.equal(after1.status, RunStatus.Integrating);
    assert.equal(after1.acceptedSha, 'a'.repeat(40));

    // Case B: requiresManualTest = true -> stays in Review (never auto-merges!)
    const manual = app.taskService.createTask({ title: 'Manual test task', trustedExecution: true, requiresManualTest: true, actor: 'user' });
    app.taskService.attachPlan({ id: manual.id, planContent: '# Plan', actor: 'agent' });
    const r2 = app.automationService.enqueue(manual.id, settings, false);
    const o2 = app.automationService.claim('w1')!;
    app.automationService.beginStage(r2.id, o2.leaseToken!);
    app.automationService.completeStage(r2.id, o2.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Dev ok' }, `sat/${r2.id}`, 'b'.repeat(40));
    app.automationService.beginStage(r2.id, o2.leaseToken!);
    app.automationService.completeStage(r2.id, o2.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Review ok' }, `sat/${r2.id}`, 'b'.repeat(40));
    assert.equal(app.automationService.detail(r2.id).run.status, RunStatus.Review);

    // Case C: trustedExecution = false -> stays in Review
    const untrusted = app.taskService.createTask({ title: 'Untrusted task', trustedExecution: false, requiresManualTest: false, actor: 'user' });
    app.taskService.attachPlan({ id: untrusted.id, planContent: '# Plan', actor: 'agent' });
    const r3 = app.automationService.enqueue(untrusted.id, settings, false);
    const o3 = app.automationService.claim('w1')!;
    app.automationService.beginStage(r3.id, o3.leaseToken!);
    app.automationService.completeStage(r3.id, o3.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Dev ok' }, `sat/${r3.id}`, 'c'.repeat(40));
    app.automationService.beginStage(r3.id, o3.leaseToken!);
    app.automationService.completeStage(r3.id, o3.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Review ok' }, `sat/${r3.id}`, 'c'.repeat(40));
    assert.equal(app.automationService.detail(r3.id).run.status, RunStatus.Review);
  } finally {
    app.close();
  }
});
