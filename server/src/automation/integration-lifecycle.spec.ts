import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { AUTOMATION_TIMING, DEFAULT_AUTOMATION_SETTINGS } from '../../../shared/automation/contracts.js';
import { RunPhase } from '../../../shared/automation/queue.js';
import { AgentRunRepository } from './run-repository.js';

async function fixture() {
  let time = Date.parse('2026-10-27T00:00:00Z');
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger(), clock: { now: () => new Date(time).toISOString() } });
  const service = app.automationService;
  await service.configure({ ...DEFAULT_AUTOMATION_SETTINGS, repositoryPath: '/fixture', baseBranch: 'master', mergePolicy: 'local', maxRunMinutes: 1,
    connections: [{ id: 'fixture', label: 'Fixture', kind: 'native', supportsImages: false }],
    agents: (['developer', 'tester', 'reviewer'] as const).map(role => ({ id: role, role, runner: 'codex', model: 'fixture', instructions: '', connectionId: 'fixture' })),
    pipeline: ['developer', 'tester', 'reviewer'], checks: [{ command: 'node', args: ['--version'] }] });
  const task = await app.taskService.createTask({ title: 'Integration fixture' });
  await app.taskService.attachPlan({ id: task.id, planContent: '# Fixture', actor: 'agent' });
  const run = await service.enqueue(task.id); const claimed = (await service.claim('fixture'))!; let token = claimed.leaseToken!;
  await service.checkout(run.id, token, { repositoryRoot: '/fixture', worktreePath: '/fixture-worktree', baseSha: 'b'.repeat(40), dependencyMode: 'isolated' });
  const finish = async (accept = true) => {
    for (let i = 0; i < 3; i++) {
      const attempt = await service.beginStage(run.id, token); await service.usage(run.id, token, attempt, undefined, true);
      await service.completeStage(run.id, token, { verdict: 'pass', summary: 'checked', commitMessage: `[#${task.id}] - Изменено поведение задачи, чтобы проверить интеграцию` }, `sat/${run.id}`, 'a'.repeat(40));
    }
    assert.equal((await service.detail(run.id)).run.status, 'review');
    assert.equal((await service.claim('before-acceptance')), null);
    if (accept) {
      await service.reviewTask(task.id, 'accept');
      token = (await service.claim('integration'))!.leaseToken!;
    }
  };
  return { app, service, task, run, get token() { return token; }, finish, advance: (ms: number) => { time += ms; } };
}

for (const acceptBeforeMerge of [true, false]) {
  test(`parent publication accepts delivered DAG children (accept before merge: ${acceptBeforeMerge})`, async () => {
    const f = await fixture();
    try {
      await f.finish();
      const runs = new AgentRunRepository(f.app.db);
      const parent = (await runs.get(f.run.id))!;
      const children = [];
      for (const kind of ['delivered', 'unfinished', 'foreign', 'newer']) {
        const task = await f.app.taskService.createTask({ title: kind, parentId: f.task.id });
        await f.app.taskService.attachPlan({ id: task.id, planContent: '1. Implement', actor: 'agent' });
        for (const status of ['in_progress', 'testing', 'review'] as const) {
          await f.app.taskService.setStatus({ id: task.id, status, actor: 'agent' });
        }
        const child = { ...parent, id: `child-${kind}`, taskId: task.id, status: 'merged' as const,
          dagParentRunId: kind === 'foreign' ? 'other-parent' : parent.id, dagNodeKey: kind, dag: undefined };
        await runs.save(child);
        if (kind === 'newer') await runs.save({ ...child, id: 'newer-attempt', createdAt: '2026-10-28T00:00:00Z' });
        children.push({ task, child, kind });
      }
      await runs.save({ ...parent, acceptedSha: acceptBeforeMerge ? parent.acceptedSha : undefined,
        dag: { version: 2, phase: 'completed', revision: 1, requirementsKey: 'fixture', planContentHash: 'fixture', edges: [],
          nodes: children.map(({ task, child, kind }, order) => ({ key: kind, title: kind, description: kind,
            plan: '1. Implement', dependsOn: [], layer: 0, order, taskId: task.id, childRunId: child.id,
            status: kind === 'unfinished' ? 'review' : 'merged', sourceSha: child.commitSha!, mergedSha: 'd'.repeat(40) })) } });
      assert.equal((await f.app.taskService.getTaskCard(children[0].task.id)).status, 'review');
      await f.service.integration(parent.id, f.token, { state: 'publishing', sourceSha: parent.commitSha!, baseSha: 'b'.repeat(40),
        candidateSha: 'c'.repeat(40), targetBranch: 'master', worktreePath: '/fixture-integration', attempt: 1 });
      assert.equal((await f.app.taskService.getTaskCard(children[0].task.id)).status, 'review');
      await f.service.merged(parent.id, f.token);
      if (!acceptBeforeMerge) {
        assert.equal((await f.app.taskService.getTaskCard(children[0].task.id)).status, 'review');
        await f.service.reviewTask(f.task.id, 'accept');
      }
      assert.equal((await f.app.taskService.getTaskCard(children[0].task.id)).status, 'done');
      for (const { task } of children.slice(1)) assert.equal((await f.app.taskService.getTaskCard(task.id)).status, 'review');
      assert.equal((await f.app.taskService.getTaskCard(f.task.id)).status, 'done');
    } finally { await f.app.close(); }
  });
}

test('human rework keeps the branch, run history and prior agent usage', async () => {
  const f = await fixture();
  try {
    await f.finish(false);
    const reviewed = (await f.service.detail(f.run.id)).run;
    const queued = await f.service.reviewTask(f.task.id, 'rework', 'Сайдбар закрывает контент на узком экране.');
    assert.equal(queued.id, reviewed.id);
    assert.equal(queued.branch, reviewed.branch);
    assert.deepEqual(queued.checkout, reviewed.checkout);
    assert.deepEqual(queued.usageAttempts, reviewed.usageAttempts);
    assert.equal(queued.stage, 0);
    assert.equal(queued.revision, reviewed.revision + 1);
    assert.equal((await f.app.taskService.getTaskCard(f.task.id)).status, 'in_progress');
    await f.service.cancel(queued.id);
    assert.equal((await f.service.taskReviewState(f.task.id)).canResumeRework, true);
    await assert.rejects(async () => await f.service.reviewTask(f.task.id, 'rework', ' '), /Опишите/);
    const resumed = await f.service.reviewTask(f.task.id, 'rework', 'Добавлено точное описание проблемы.');
    assert.equal(resumed.id, queued.id);
    assert.equal(resumed.stage, queued.stage);
    assert.equal(resumed.revision, queued.revision);
    assert.equal(resumed.reviewFeedback, 'Добавлено точное описание проблемы.');
    assert.equal((await f.service.taskReviewState(f.task.id)).canResumeRework, false);
    assert.equal((await f.service.claim('rework'))?.status, 'running');
  } finally { await f.app.close(); }
});

test('failed accepted integration can be retried and manual acceptance clears the stale merge request', async () => {
  const f = await fixture();
  try {
    await f.finish();
    await f.service.fail(f.run.id, f.token, 'Commit message rejected');
    assert.equal((await f.service.taskReviewState(f.task.id)).acceptance?.status, 'merge_blocked');
    const retried = await f.service.reviewTask(f.task.id, 'accept');
    assert.equal(retried.status, 'queued');
    assert.equal(retried.stage, retried.settings.pipeline.length);
    const claimed = (await f.service.claim('retry'))!;
    await f.service.fail(f.run.id, claimed.leaseToken!, 'Another recoverable merge failure');
    const accepted = await f.service.acceptManually(f.run.id);
    assert.equal(accepted.acceptedSha, undefined);
    assert.equal((await f.service.taskReviewState(f.task.id)).acceptance, null);
    assert.equal((await f.service.reviewTask(f.task.id, 'accept')).status, 'queued');
  } finally { await f.app.close(); }
});

test('accepting an applied preview waits for its rollback and queues the reviewed SHA just once', async () => {
  const f = await fixture();
  try {
    await f.finish(false);
    const state = async () => (await f.service.taskReviewState(f.task.id)).patch;
    const accept = async () => await f.service.reviewTask(f.task.id, 'accept');
    const host = async () => (await f.service.projects.poll('host'))!;
    assert.deepEqual((await state()), { status: 'idle' });
    await f.service.requestPreviewPatch(f.task.id, false);
    assert.deepEqual((await state()), { status: 'applying' });
    await assert.rejects(accept, /уже выполняется/);
    const apply = await host();
    await f.service.completeHost(apply.id, apply.token!, { path: '/fixture' });
    assert.deepEqual((await state()), { status: 'applied' });

    await accept();
    await accept();
    const rollback = await host();
    assert.equal(rollback.previewPatch?.runId, f.run.id);
    assert.equal(rollback.previewPatch?.head, apply.previewPatch?.head);
    assert.equal(rollback.previewPatch?.rollback, true);
    assert.equal(rollback.previewPatch?.deployment, undefined);
    assert.deepEqual((await state()), { status: 'rolling_back_for_merge' });
    assert.equal((await host()), null);
    assert.equal((await f.service.claim('integration')), null);
    await f.service.completeHost(rollback.id, rollback.token!, undefined, 'Рабочая копия изменилась после примерки.');
    assert.deepEqual((await state()), { status: 'applied', error: 'Рабочая копия изменилась после примерки.' });
    assert.equal((await f.app.taskService.getTaskCard(f.task.id)).status, 'review');
    assert.equal((await f.service.claim('integration')), null);

    await accept();
    const retry = await host();
    await assert.rejects(async () => await f.service.completeHost(retry.id, 'stale-token'), /другому worker/);
    await f.service.completeHost(retry.id, retry.token!, { path: '/fixture' });
    assert.deepEqual((await state()), { status: 'idle' });
    assert.equal((await accept()).status, 'queued');
    const claimed = (await f.service.claim('integration'))!;
    assert.equal(claimed.status, 'integrating');
    assert.equal(claimed.acceptedSha, apply.previewPatch?.head);
    assert.equal((await accept()).id, f.run.id);
    assert.equal((await f.service.claim('integration')), null);
  } finally { await f.app.close(); }
});

test('a successful rollback still clears the preview if the task is no longer eligible for merge', async () => {
  const f = await fixture();
  try {
    await f.finish(false);
    await f.service.requestPreviewPatch(f.task.id, false);
    const apply = (await f.service.projects.poll('host'))!;
    await f.service.completeHost(apply.id, apply.token!, { path: '/fixture' });
    await f.service.reviewTask(f.task.id, 'accept');
    const rollback = (await f.service.projects.poll('host'))!;
    await f.app.taskService.askQuestions({ id: f.task.id, questions: ['Уточните требования.'] });
    await f.service.completeHost(rollback.id, rollback.token!, { path: '/fixture' });
    const patch = (await f.service.taskReviewState(f.task.id)).patch;
    assert.equal(patch.status, 'idle');
    assert.match(patch.error!, /Патч снят/);
    assert.equal((await f.service.claim('integration')), null);
  } finally { await f.app.close(); }
});

test('integration keeps its lease, fences publication cancellation and acknowledges a verified SHA after the budget deadline', async () => {
  const f = await fixture();
  try {
    assert.equal(f.run.startedAt, undefined);
    assert.equal((await f.service.detail(f.run.id)).run.startedAt, '2026-10-27T00:00:00.000Z');
    assert.equal((await f.service.detail(f.run.id)).run.finishedAt, undefined);
    await f.finish(); assert.equal((await f.service.detail(f.run.id)).run.status, 'integrating');
    assert.equal((await f.service.detail(f.run.id)).run.finishedAt, undefined);
    await f.service.beginStage(f.run.id, f.token, true);
    f.advance(60000);
    await f.service.heartbeat(f.run.id, f.token, true);
    const info = { state: 'publishing' as const, sourceSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), candidateSha: 'c'.repeat(40), targetBranch: 'master', worktreePath: '/fixture-integration', attempt: 1 };
    await f.service.integration(f.run.id, f.token, info);
    await assert.rejects(async () => await f.service.cancel(f.run.id), /publication/);
    f.advance(5000);
    await assert.rejects(async () => await f.service.heartbeat(f.run.id, f.token), /budget/);
    await f.service.heartbeat(f.run.id, f.token, false, true);
    await assert.rejects(async () => await f.service.beginStage(f.run.id, f.token, true), /budget/);
    await f.service.merged(f.run.id, f.token);
    assert.equal((await f.service.detail(f.run.id)).run.status, 'merged');
    assert.equal((await f.service.detail(f.run.id)).run.cleanup?.state, 'queued');
    assert.equal((await f.service.detail(f.run.id)).run.finishedAt, '2026-10-27T00:01:05.000Z');
    assert.ok((await f.service.detail(f.run.id)).run.summary.includes(info.candidateSha), 'Final summary must describe publication instead of a stale interruption');
    assert.equal((await f.app.taskService.getTaskCard(f.task.id)).status, 'done');
    assert.ok((await f.service.detail(f.run.id)).events.some(e => e.kind === 'merged' && e.text.includes(info.candidateSha)));
  } finally { await f.app.close(); }
});

test('blocked merge resumes integration only, explicit restart preserves reviewed source and resolver calls are bounded', async () => {
  const f = await fixture();
  try {
    await f.finish(); const attempt = await f.service.beginStage(f.run.id, f.token, true); await f.service.usage(f.run.id, f.token, attempt, undefined, true);
    await assert.rejects(async () => await f.service.beginStage(f.run.id, f.token, true), /resolver call budget/);
    await f.service.fail(f.run.id, f.token, 'resolver blocked');
    assert.equal((await f.service.detail(f.run.id)).run.status, 'merge_blocked');
    assert.ok((await f.service.detail(f.run.id)).run.finishedAt);
    await f.service.resume(f.run.id); const resumed = (await f.service.claim('second'))!;
    assert.equal(resumed.status, 'integrating'); assert.equal(resumed.stage, 3);
    assert.equal(resumed.startedAt, '2026-10-27T00:00:00.000Z');
    assert.equal(resumed.finishedAt, undefined);
    await assert.rejects(async () => await f.service.beginStage(resumed.id, resumed.leaseToken!), /phase/);
    await f.service.fail(resumed.id, resumed.leaseToken!, 'still blocked');
    const restarted = await f.service.restart(resumed.id);
    assert.equal(restarted.integrationSourceSha, 'a'.repeat(40)); assert.equal(restarted.stage, 3);
    assert.notEqual(restarted.id, resumed.id);
    assert.equal(restarted.startedAt, undefined); assert.equal(restarted.finishedAt, undefined);
    assert.equal(restarted.usageAttempts!.length, 0); assert.equal(restarted.restartedFromId, f.run.id);
    assert.equal((await f.service.claim('third'))!.status, 'integrating');
  } finally { await f.app.close(); }
});

test('waiting for repository capacity pauses the active budget and expired integration leases recover without pipeline replay', async () => {
  const f = await fixture();
  try {
    await f.service.progress(f.run.id, f.token, 'waiting', RunPhase.WaitingSlot);
    for (let i = 0; i < 3; i++) { f.advance(60000); await f.service.heartbeat(f.run.id, f.token); }
    assert.equal((await f.service.detail(f.run.id)).run.budgetElapsedMs, 0);
    await f.service.progress(f.run.id, f.token, 'ready', RunPhase.Preparing); await f.finish();
    await f.service.beginStage(f.run.id, f.token, true);
    f.advance(AUTOMATION_TIMING.leaseMs + 1); assert.equal((await f.service.detail(f.run.id)).run.status, 'merge_blocked');
    await f.service.resume(f.run.id); const recovery = (await f.service.claim('recovery'))!;
    assert.equal(recovery.stage, 3); await f.service.heartbeat(recovery.id, recovery.leaseToken!, true);
    await assert.rejects(async () => await f.service.beginStage(recovery.id, recovery.leaseToken!, true), /budget/);
  } finally { await f.app.close(); }
});
