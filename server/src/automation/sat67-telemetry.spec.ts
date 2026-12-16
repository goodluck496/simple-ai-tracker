import assert from 'node:assert/strict';
import test from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import {
  AGENT_ROLES,
  AgentVerdict,
  DEFAULT_AUTOMATION_SETTINGS,
  RunStatus,
} from '../../../shared/automation/contracts.js';
import { ImprovementService } from './improvement-service.js';

function baseSettings() {
  return {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    repositoryPath: '/fixture',
    connections: [{ id: 'n', label: 'Native', kind: 'native' as const, supportsImages: true }],
    agents: AGENT_ROLES.map(role => ({ id: role, role, runner: 'codex' as const, connectionId: 'n', model: 'fixture', instructions: '' })),
    pipeline: ['analyst', 'developer', 'reviewer'],
    checks: [{ command: 'npm', args: ['test'] }],
  };
}

test('SAT-67: autoResumeOnAnswer automatically resumes Waiting run when all questions are answered', () => {
  const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const settings = app.automationService.configure({ ...baseSettings(), autoResumeOnAnswer: true });
    const task = app.taskService.createTask({ title: 'Task with questions' });
    const run = app.automationService.enqueue(task.id, settings, false);
    const owned = app.automationService.claim('worker-1')!;
    app.automationService.beginStage(run.id, owned.leaseToken!);
    app.automationService.completeStage(
      run.id,
      owned.leaseToken!,
      { verdict: AgentVerdict.Questions, summary: 'Need clarification', questions: ['Question 1?', 'Question 2?'] },
      `sat/${run.id}`,
      'a'.repeat(40),
    );
    assert.equal(app.automationService.detail(run.id).run.status, RunStatus.Waiting);

    const card = app.taskService.getTaskCard(task.id);
    // Answering only 1 of 2 questions keeps run Waiting
    app.taskService.answerQuestions({ id: task.id, answers: [{ questionId: card.questions[0].id, answer: 'Yes' }] });
    assert.equal(app.automationService.detail(run.id).run.status, RunStatus.Waiting);

    // Answering the 2nd question automatically moves Waiting -> Queued
    app.taskService.answerQuestions({ id: task.id, answers: [{ questionId: card.questions[1].id, answer: 'No' }] });
    assert.equal(app.automationService.detail(run.id).run.status, RunStatus.Queued);
  } finally {
    app.close();
  }
});

test('SAT-67: ImprovementService clusters repeated failures into one card in any workspace with improvementFeatureId', () => {
  const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const feature = app.taskService.createTask({ title: 'Контур улучшений', type: 'feature' });
    const settings = app.automationService.configure({ ...baseSettings(), improvementFeatureId: feature.id });
    const task1 = app.taskService.createTask({ title: 'Failing task 1' });
    const task2 = app.taskService.createTask({ title: 'Failing task 2' });
    app.taskService.attachPlan({ id: task1.id, planContent: '# Plan 1', actor: 'agent' });
    app.taskService.attachPlan({ id: task2.id, planContent: '# Plan 2', actor: 'agent' });

    const run1 = app.automationService.enqueue(task1.id, { ...settings, pipeline: ['developer'] }, false);
    const owned1 = app.automationService.claim('w1')!;
    app.automationService.beginStage(run1.id, owned1.leaseToken!);
    app.automationService.fail(run1.id, owned1.leaseToken!, 'Timeout on test runner');

    const run2 = app.automationService.enqueue(task2.id, { ...settings, pipeline: ['developer'] }, false);
    const owned2 = app.automationService.claim('w1')!;
    app.automationService.beginStage(run2.id, owned2.leaseToken!);
    app.automationService.fail(run2.id, owned2.leaseToken!, 'Timeout on test runner');

    const subtasks = app.taskService.listTasks({ parentId: feature.id });
    assert.equal(subtasks.length, 1, 'Repeated failures with identical cluster key must update a single card');

    const k1 = ImprovementService.clusterKey({ phase: 'agent', role: 'developer', fact: 'Error in SAT-62 at abc1234567' });
    const k2 = ImprovementService.clusterKey({ phase: 'agent', role: 'developer', fact: 'Error in SAT-99 at def9876543' });
    assert.equal(k1, k2);
  } finally {
    app.close();
  }
});

test('SAT-67: StageAudit records persist in SQLite and aggregate into ImprovementMetrics', () => {
  const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const settings = app.automationService.configure(baseSettings());
    const task = app.taskService.createTask({ title: 'Audited task' });
    app.taskService.attachPlan({ id: task.id, planContent: '# Plan', actor: 'agent' });
    const run = app.automationService.enqueue(task.id, { ...settings, pipeline: ['developer'] }, false);
    const now = new Date().toISOString();

    app.automationService.recordStageAudit({
      id: 'audit-1',
      runId: run.id,
      taskId: task.id,
      stage: 0,
      role: 'developer',
      model: 'fixture',
      at: now,
      repeatedReads: 4,
      repeatedChecks: 1,
      inputGrowth: 12000,
      elapsedMs: 4200,
      findings: [{ signal: 'repeatedReads', observed: 4, suggestion: 'Кэшировать чтение файла' }],
    });

    const metrics = app.automationService.metrics({ from: now, to: new Date(Date.parse(now) + 1000).toISOString() });
    assert.equal(metrics.stageAudit?.totalAudits, 1);
    assert.equal(metrics.stageAudit?.repeatedReads, 4);
    assert.equal(metrics.stageAudit?.repeatedChecks, 1);
    assert.equal(metrics.stageAudit?.avgInputGrowth, 12000);
    assert.equal(metrics.stageAudit?.topFindings[0]?.suggestion, 'Кэшировать чтение файла');
  } finally {
    app.close();
  }
});
