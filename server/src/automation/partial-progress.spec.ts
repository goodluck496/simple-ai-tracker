import assert from 'node:assert/strict';
import test from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { AgentRole, AgentVerdict, DEFAULT_AUTOMATION_SETTINGS, RunStatus, type AutomationSettings } from '../../../shared/automation/contracts.js';

async function fixture() {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  const pipeline = [AgentRole.Developer, AgentRole.Tester, AgentRole.Reviewer];
  const settings: AutomationSettings = {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/fixture',
    connections: [{ id: 'native', label: 'Native', kind: 'native', supportsImages: false }],
    agents: pipeline.map(role => ({ id: role, role, runner: 'codex', connectionId: 'native', model: 'fixture', instructions: '' })),
    pipeline, checks: [{ command: 'node', args: ['--version'] }],
  };
  const task = await app.taskService.createTask({ title: 'Partial progress fixture' });
  const service = app.automationService;
  const run = await service.enqueue(task.id, settings, false);
  const token = (await service.claim('fixture'))!.leaseToken!;
  await service.checkout(run.id, token, { repositoryRoot: '/fixture', worktreePath: '/fixture-worktree', baseSha: 'a'.repeat(40), dependencyMode: 'isolated' });
  const finish = async (verdict: AgentVerdict, questions?: string[]) => {
    await service.beginStage(run.id, token);
    return await service.completeStage(run.id, token, { verdict, summary: 'Fixture evidence', ...(questions ? { questions } : {}) }, `sat/${run.id}`, 'b'.repeat(40));
  };
  return { app, service, task, run, token, finish };
}

test('single check retry preserves the snapshot and stops on repeated rejection without routing to developer', async () => {
  const f = await fixture();
  try {
    await assert.rejects(async () => await f.service.resume(f.run.id, undefined, undefined, false, false, true), /resumed/);
    await f.finish(AgentVerdict.Pass);
    const waiting = await f.finish(AgentVerdict.Questions, ['How should we proceed?']);
    assert.equal(waiting.status, RunStatus.Waiting);
    await assert.rejects(async () => await f.service.resume(f.run.id, undefined, undefined, false, false, true), /Answer task questions/);
    const question = (await f.app.taskService.getTaskCard(f.task.id)).unansweredQuestions[0];
    await f.app.taskService.answerQuestions({ id: f.task.id, answers: [{ questionId: question.id, answer: 'Repeat this check against the saved source.' }], actor: 'user' });
    const retried = await f.service.resume(f.run.id, undefined, undefined, false, false, true);
    assert.equal(retried.stage, 1);
    assert.equal(retried.revision, waiting.revision + 1);
    assert.equal(retried.commitSha, waiting.commitSha);
    assert.deepEqual(retried.settings, waiting.settings);
    assert.deepEqual(retried.routeRetries, waiting.routeRetries);
    const token = (await f.service.claim('retry'))!.leaseToken!;
    await f.service.beginStage(f.run.id, token);
    const rejected = await f.service.completeStage(f.run.id, token, { verdict: AgentVerdict.ChangesRequested, summary: 'Still failing' }, `sat/${f.run.id}`, 'b'.repeat(40));
    assert.equal(rejected.status, RunStatus.Failed);
    assert.equal(rejected.stage, 1);
    assert.equal(rejected.retryCurrentStage, undefined);
    assert.deepEqual(rejected.routeRetries, waiting.routeRetries);
  } finally { await f.app.close(); }
});

test('successful single check retry follows the saved success route', async () => {
  const f = await fixture();
  try {
    await f.finish(AgentVerdict.Pass);
    await f.service.fail(f.run.id, f.token, 'Check interrupted');
    await f.service.resume(f.run.id, undefined, undefined, false, false, true);
    const token = (await f.service.claim('retry'))!.leaseToken!;
    await f.service.beginStage(f.run.id, token);
    const result = await f.service.completeStage(f.run.id, token, { verdict: AgentVerdict.Pass, summary: 'Verified' }, `sat/${f.run.id}`, 'b'.repeat(40));
    assert.equal(result.stage, 2);
    assert.equal(result.retryCurrentStage, undefined);
  } finally { await f.app.close(); }
});

test('partial preview works while awaiting answers and fences continuation until rollback', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.service.detail(f.run.id)).previewPatch.available, false);
    await f.finish(AgentVerdict.Pass);
    await f.finish(AgentVerdict.Questions, ['How should we proceed?']);
    assert.equal((await f.service.detail(f.run.id)).previewPatch.available, true);
    const request = await f.service.requestPreviewPatch(f.task.id, false, false, f.run.id);
    assert.equal(request.previewPatch?.head, 'b'.repeat(40));
    assert.equal((await f.service.detail(f.run.id)).run.status, RunStatus.Waiting);
    await assert.rejects(async () => await f.service.requestPreviewPatch(f.task.id, false, false, f.run.id), /уже выполняется/);
    const hostRequest = (await f.service.projects.poll('host'))!;
    await f.service.projects.complete(hostRequest.id, hostRequest.token!, { path: '/fixture' });
    assert.equal((await f.service.detail(f.run.id)).previewPatch.active, true);
    await assert.rejects(async () => await f.service.resume(f.run.id), /откатите/);
    const rollback = await f.service.requestPreviewPatch(f.task.id, true, false, f.run.id);
    const hostRollback = (await f.service.projects.poll('host'))!;
    assert.equal(hostRollback.id, rollback.id);
    await f.service.projects.complete(hostRollback.id, hostRollback.token!, { path: '/fixture' });
    assert.equal((await f.service.detail(f.run.id)).previewPatch.active, false);
    assert.equal((await f.app.taskService.getTaskCard(f.task.id)).openQuestionsCount, 1);
    assert.equal((await f.service.detail(f.run.id)).run.stage, 1);
  } finally { await f.app.close(); }
});

test('developer stages cannot use the check-only retry', async () => {
  const f = await fixture();
  try {
    await f.service.fail(f.run.id, f.token, 'Writer interrupted');
    await assert.rejects(async () => await f.service.resume(f.run.id, undefined, undefined, false, false, true), /этапа проверки/);
  } finally { await f.app.close(); }
});

test('manual acceptance finishes a stopped run without claiming the remaining checks passed', async () => {
  const f = await fixture();
  try {
    await assert.rejects(async () => await f.service.acceptManually(f.run.id), /остановленный/);
    await f.finish(AgentVerdict.Pass);
    await f.finish(AgentVerdict.Questions, ['How should we proceed?']);
    await assert.rejects(async () => await f.service.acceptManually(f.run.id), /отвеченными вопросами/);
    const question = (await f.app.taskService.getTaskCard(f.task.id)).unansweredQuestions[0];
    await f.app.taskService.answerQuestions({ id: f.task.id, answers: [{ questionId: question.id, answer: 'Manually tested, works correctly.' }], actor: 'user' });
    const before = (await f.service.detail(f.run.id)).run;
    const accepted = await f.service.acceptManually(f.run.id);
    assert.equal(accepted.status, RunStatus.Review);
    assert.equal(accepted.stage, before.stage);
    assert.equal(accepted.commitSha, before.commitSha);
    assert.deepEqual(accepted.usageAttempts, before.usageAttempts);
    assert.equal(accepted.manualAcceptance?.sha, before.commitSha);
    assert.equal((await f.app.taskService.getTaskCard(f.task.id)).status, 'review');
    assert.ok((await f.service.detail(f.run.id)).events.some(event => event.kind === 'manual_acceptance'));
    assert.equal((await f.service.queue(true, f.task.id)).items[0].manualAcceptance?.sha, before.commitSha);
    await f.service.acceptManually(f.run.id);
    assert.equal((await f.service.detail(f.run.id)).events.filter(event => event.kind === 'manual_acceptance').length, 1);
    const integration = await f.service.reviewTask(f.task.id, 'accept');
    assert.equal(integration.stage, integration.settings.pipeline.length);
    assert.equal(integration.acceptedSha, before.commitSha);
  } finally { await f.app.close(); }
});
