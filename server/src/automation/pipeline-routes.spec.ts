import assert from 'node:assert/strict';
import test from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { AgentRole, AgentVerdict, DEFAULT_AUTOMATION_SETTINGS, RunStatus, type AutomationSettings } from '../../../shared/automation/contracts.js';

function settings(): AutomationSettings {
  const pipeline = [AgentRole.Developer, AgentRole.Tester, AgentRole.Reviewer];
  return { ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/fixture', pipeline,
    connections: [{ id: 'native', label: 'Native', kind: 'native', supportsImages: false }],
    agents: pipeline.map(role => ({ id: role, role, runner: 'codex', connectionId: 'native', model: 'fixture', instructions: '' })),
    checks: [{ command: 'npm', args: ['test'] }],
  };
}

test('saved workflow retries a check, skips an optional review and finishes on its success route', () => {
  const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const task = app.taskService.createTask({ title: 'Custom route fixture' });
    const draft = settings();
    service.configure(draft);
    draft.pipelineRoutes = [{ from: 'tester', passTo: null, retry: { to: 'developer', limit: 2, exhausted: 'stop' } }];
    const saved = service.taskTeam(task.id, draft).settings;
    assert.deepEqual(saved.pipelineRoutes, draft.pipelineRoutes);
    const run = service.enqueue(task.id, undefined, false);
    const token = service.claim('fixture')!.leaseToken!;
    const finish = (verdict: AgentVerdict, checkFailed = false) => {
      service.beginStage(run.id, token);
      return service.completeStage(run.id, token, { verdict, summary: 'fixture result' }, `sat/${run.id}`, 'a'.repeat(40), undefined, checkFailed);
    };
    assert.equal(finish(AgentVerdict.Pass).stage, 1);
    const returned = finish(AgentVerdict.ChangesRequested, true);
    assert.equal(returned.stage, 0);
    assert.equal(returned.routeRetries?.[1], 1);
    assert.deepEqual(returned.lastRoute, { from: 1, to: 0, kind: 'retry' });
    assert.equal(finish(AgentVerdict.Pass).stage, 1);
    const finished = finish(AgentVerdict.Pass);
    assert.equal(finished.stage, 3);
    assert.equal(finished.status, RunStatus.Review);
    assert.deepEqual(finished.usageAttempts?.map(attempt => attempt.role), ['developer', 'tester', 'developer', 'tester']);
    assert.match(service.detail(run.id).events.find(event => event.kind === 'route' && event.text.includes('Возврат'))!.text, /1\/2/);
  } finally { app.close(); }
});

test('exhausted checks ask for a decision and preserve counters on resume', () => {
  const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const task = app.taskService.createTask({ title: 'Check escalation fixture' });
    const draft = settings();
    draft.pipelineRoutes = [{ from: 'reviewer', retry: { to: 'developer', limit: 1, exhausted: 'ask' } }];
    const run = service.enqueue(task.id, draft, false);
    const token = service.claim('fixture')!.leaseToken!;
    const finish = (verdict: AgentVerdict) => {
      service.beginStage(run.id, token);
      return service.completeStage(run.id, token, { verdict, summary: 'API behavior differs from the plan' }, `sat/${run.id}`, 'a'.repeat(40));
    };
    for (let round = 0; round < 2; round++) {
      finish(AgentVerdict.Pass);
      finish(AgentVerdict.Pass);
      const result = finish(AgentVerdict.ChangesRequested);
      assert.equal(result.routeRetries?.[2], 1);
      assert.equal(result.status, round ? RunStatus.Waiting : RunStatus.Running);
    }
    assert.equal(app.taskService.getTaskCard(task.id).openQuestionsCount, 1);
    assert.equal(service.detail(run.id).run.stage, 2);
    assert.throws(() => service.resume(run.id), /Answer task questions/);
    const question = app.taskService.getTaskCard(task.id).unansweredQuestions[0];
    app.taskService.answerQuestions({ id: task.id, answers: [{ questionId: question.id, answer: 'Update the sample response.' }], actor: 'user' });
    const resumed = service.resume(run.id);
    assert.equal(resumed.stage, 0);
    assert.equal(resumed.revision, 2);
    assert.equal(resumed.routeRetries?.[2], 1);
  } finally { app.close(); }
});

test('workflow validation protects required checks and rejects unreachable retry targets', () => {
  const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const draft = settings();
    const designer = { ...draft.agents[0], id: 'designer', role: AgentRole.Designer };
    draft.agents.push(designer);
    draft.pipeline.push(designer.id);
    draft.pipelineRoutes = [{ from: 'tester', passTo: null }];
    assert.throws(() => app.automationService.configure(draft), /обязательные команды/);
    draft.pipeline.pop();
    draft.pipelineRoutes = [
      { from: 'tester', passTo: null },
      { from: 'reviewer', retry: { to: 'developer', limit: 1, exhausted: 'stop' } },
    ];
    assert.throws(() => app.automationService.configure(draft), /повторится исходная проверка/);
  } finally { app.close(); }
});

test('visual validation can be queued without any configured images', () => {
  const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const draft = settings();
    const visual = { ...draft.agents[0], id: 'visual', role: AgentRole.VisualValidator };
    draft.agents.push(visual);
    draft.pipeline.splice(2, 0, visual.id);
    const task = app.taskService.createTask({ title: 'Visual validation fixture' });
    assert.equal(service.enqueue(task.id, draft, false).status, RunStatus.Queued);
    const visualTask = app.taskService.createTask({ title: 'Visual validation with image' });
    const queued = service.enqueue(visualTask.id, { ...draft, artifactPaths: ['screenshots/login.PNG'] }, false);
    assert.equal(queued.status, RunStatus.Queued);
  } finally { app.close(); }
});

test('Task DAG draft editing and confirmation are atomic, revision-checked, and support task under feature', () => {
  const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const cfg = settings();
    cfg.agents.push({ ...cfg.agents[0], id: 'router', role: AgentRole.Router });
    cfg.agents.push({ ...cfg.agents[0], id: 'analyst', role: AgentRole.Analyst });
    cfg.pipeline = ['router', 'analyst', 'developer', 'reviewer'];
    service.configure(cfg);

    const parentFeature = app.taskService.createTask({ title: 'Parent epic feature', type: 'feature' });
    const complexTask = app.taskService.createTask({
      title: 'Complex task under feature',
      type: 'task',
      parentId: parentFeature.id,
      description: 'Original complex requirements',
    });
    const queued = service.enqueue(complexTask.id);
    const run = service.claim('dag-worker')!;
    const token = run.leaseToken!;
    service.beginStage(run.id, token);
    service.completeStage(run.id, token, {
      verdict: 'pass',
      summary: 'Complex task',
      plan: JSON.stringify({
        version: 1, complexity: 'complex', risk: 'medium', uncertainty: 'low', estimatedFileCount: 7, reason: 'Many files',
        brief: { goal: 'Deliver DAG', scope: 'A, B, C', criteria: [{ id: 'AC-1', requirement: 'Works', method: 'unit' }] },
        assignments: [],
      }),
    }, `sat/${run.id}`, 'a'.repeat(40));

    service.beginStage(run.id, token);
    const drafted = service.completeStage(run.id, token, {
      verdict: 'pass',
      summary: 'Decomposed',
      plan: '# Master Plan\nDeliver A, B, C',
      decomposition: [
        { key: 'A', title: 'Part A', description: 'Do A', plan: '1. Implement A', dependsOn: [], touchedFiles: ['src/a.ts'] },
        { key: 'B', title: 'Part B', description: 'Do B', plan: '1. Implement B', dependsOn: [], touchedFiles: ['src/b.ts'] },
        { key: 'C', title: 'Part C', description: 'Do C', plan: '1. Implement C', dependsOn: ['A', 'B'], touchedFiles: ['src/c.ts'] },
      ],
    }, `sat/${run.id}`, 'a'.repeat(40));
    assert.equal(drafted.dag?.revision, 1);

    // Editor 1 adds edge A -> B (revision 1 -> 2)
    const rev2 = service.updateDagEdges(run.id, 1, [{ from: 'A', to: 'B' }, { from: 'A', to: 'C' }, { from: 'B', to: 'C' }]);
    assert.equal(rev2.dag.revision, 2);

    // Editor 2 with stale revision 1 receives CONFLICT with latest dag
    assert.throws(() => service.updateDagEdges(run.id, 1, [{ from: 'A', to: 'C' }, { from: 'B', to: 'C' }]), (err: unknown) => {
      const e = err as { code?: string; details?: { dag?: { dag?: { revision?: number } } } };
      return e.code === 'CONFLICT' && e.details?.dag?.dag?.revision === 2;
    });

    // Editor 1 removes A -> B back to parallel (revision 2 -> 3)
    const rev3 = service.updateDagEdges(run.id, 2, [{ from: 'A', to: 'C' }, { from: 'B', to: 'C' }]);
    assert.equal(rev3.dag.revision, 3);

    // Changing requirements blocks confirmation until reanalyzed
    app.taskService.updateTask({ id: complexTask.id, description: 'Mutated requirements', actor: 'user' });
    assert.throws(() => service.confirmDag(run.id, 3), /изменились/);
    assert.equal(app.taskService.getTaskCard(complexTask.id).subtasks.length, 0);
    // Restore original description so confirmation can proceed
    app.taskService.updateTask({ id: complexTask.id, description: 'Original complex requirements', actor: 'user' });

    // Simulated mid-creation failure rolls back all created cards atomically
    const origCreate = app.taskService.createTask.bind(app.taskService);
    let createCount = 0;
    app.taskService.createTask = ((input: Parameters<typeof origCreate>[0]) => {
      createCount++;
      if (createCount === 2) throw new Error('Simulated DB failure on 2nd child');
      return origCreate(input);
    }) as typeof app.taskService.createTask;
    assert.throws(() => service.confirmDag(run.id, 3), /Simulated DB failure/);
    app.taskService.createTask = origCreate;
    assert.equal(app.taskService.getTaskCard(complexTask.id).subtasks.length, 0, 'Failed confirmation must roll back all child cards');

    // Confirm atomically
    const confirmed1 = service.confirmDag(run.id, 3);
    assert.equal(confirmed1.dag.phase, 'confirmed');
    // Double confirmation is idempotent and returns same result
    const confirmed2 = service.confirmDag(run.id, 3);
    assert.deepEqual(confirmed2.dag.nodes.map(n => n.taskId), confirmed1.dag.nodes.map(n => n.taskId));
    // Editing after confirmation is forbidden
    assert.throws(() => service.updateDagEdges(run.id, 3, [{ from: 'A', to: 'C' }]), /недоступно после подтверждения/);

    // Verify real parentId, attached individual plans, and blocked_by link direction
    const parentCard = app.taskService.getTaskCard(complexTask.id);
    assert.equal(parentCard.subtasks.length, 3);
    const nodeA = confirmed1.dag.nodes.find(n => n.key === 'A')!;
    const nodeB = confirmed1.dag.nodes.find(n => n.key === 'B')!;
    const nodeC = confirmed1.dag.nodes.find(n => n.key === 'C')!;
    const cardC = app.taskService.getTaskCard(nodeC.taskId!);
    assert.equal(cardC.parentId, complexTask.id);
    assert.equal(cardC.plan?.content, '1. Implement C');
    const blockers = cardC.links.filter(l => l.relation === 'blocked_by').map(l => l.linkedTaskId).sort();
    assert.deepEqual(blockers, [nodeA.taskId!, nodeB.taskId!].sort());
  } finally { app.close(); }
});
