import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import { TaskAutomationReadiness } from '../../../shared/automation/task-readiness.js';
import { DEFAULT_AUTOMATION_SETTINGS, type AutomationSettings } from '../../../shared/automation/contracts.js';
import { FULL_TEAM_ROLES } from '../../../shared/automation/presets.js';

function exampleSettings(): AutomationSettings {
  return { ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/project',
    connections: [{ id: 'native', label: 'CLI', kind: 'native', supportsImages: false }],
    agents: FULL_TEAM_ROLES.map((role) => ({ id: role, role, runner: 'codex', connectionId: 'native', model: 'selected-model', instructions: '' })),
    pipeline: [...FULL_TEAM_ROLES], checks: [{ command: 'npm', args: ['test'] }] };
}

test('task readiness distinguishes DoR, analysis entry, questions, active runs and wrong statuses', () => {
  const settings = exampleSettings();
  const task = { status: TaskStatus.Ready, hasPlan: true, openQuestionsCount: 0 };
  assert.equal(TaskAutomationReadiness.evaluate(task, settings, false).dorReady, true);
  const analysis = TaskAutomationReadiness.evaluate({ ...task, status: TaskStatus.Backlog, hasPlan: false }, settings, false);
  assert.equal(analysis.dorReady, false); assert.equal(analysis.canStart, true); assert.equal(analysis.needsAnalysis, true);
  assert.equal(TaskAutomationReadiness.evaluate({ ...task, openQuestionsCount: 1 }, settings, false).canStart, false);
  assert.equal(TaskAutomationReadiness.evaluate(task, settings, true).canStart, false);
  assert.equal(TaskAutomationReadiness.evaluate({ ...task, status: TaskStatus.Testing }, settings, false).canStart, false);
  settings.pipeline.shift();
  assert.equal(TaskAutomationReadiness.evaluate({ ...task, hasPlan: false }, settings, false).canStart, true);
});

test('enqueue atomically saves the submitted draft and run, leaves settings unchanged on validation and duplicate failures', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    await service.configure(exampleSettings());
    const task = await app.taskService.createTask({ title: 'Launch current form' });
    const draft = exampleSettings(); draft.agents[0].model = '';
    await assert.rejects(async () => await service.enqueue(task.id, draft), /Invalid agent/);
    assert.equal((await service.list(task.id)).length, 0);
    assert.equal((await service.settings()).agents[0].model, 'selected-model');
    draft.agents[0].model = 'unsaved-ui-model';
    const run = await service.enqueue(task.id, draft);
    assert.equal((await service.settings()).agents[0].model, 'unsaved-ui-model');
    assert.equal(run.settings.agents[0].model, 'unsaved-ui-model');
    draft.agents[0].model = 'changed-after-submit';
    assert.equal((await service.detail(run.id)).run.settings.agents[0].model, 'unsaved-ui-model');
    await assert.rejects(async () => await service.enqueue(task.id, draft), /active run/);
    assert.equal((await service.settings()).agents[0].model, 'unsaved-ui-model');
    assert.deepEqual((await service.activeTaskIds()), [task.id]);
    await service.cancel(run.id);
    assert.deepEqual((await service.activeTaskIds()), []);
  } finally { await app.close(); }
});

test('active task IDs are not limited by the recent runs display cap', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    await app.automationService.configure(exampleSettings());
    for (let index = 0; index < 101; index++) await app.automationService.enqueue((await app.taskService.createTask({ title: `Queued ${index}` })).id);
    assert.equal((await app.automationService.list()).length, 100);
    assert.equal((await app.automationService.activeTaskIds()).length, 101);
  } finally { await app.close(); }
});
