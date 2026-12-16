import assert from 'node:assert/strict';
import test from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import {
  AGENT_ROLES,
  AgentRole,
  AgentVerdict,
  DEFAULT_AUTOMATION_SETTINGS,
  RunStatus,
} from '../../../shared/automation/contracts.js';
import { RunPhase } from '../../../shared/automation/queue.js';
import {
  WorkflowActionKind,
  WorkflowConditionField,
  WorkflowConditionOp,
  WorkflowEdgeTrigger,
  WorkflowExhaustedAction,
  WorkflowHumanKind,
  WorkflowNodeKind,
  WorkflowNodeStatus,
  type WorkflowGraph,
} from '../../../shared/automation/workflow-graph.js';
import { WorkflowEngine } from '../../../shared/automation/workflow-engine.js';

test('WorkflowEngine evaluates conditions including changedFiles globs and multi-hop branching', () => {
  assert.equal(WorkflowEngine.evaluateCondition(
    { field: WorkflowConditionField.ChangedFiles, op: WorkflowConditionOp.Matches, value: 'web/**/*.scss' },
    { changedFiles: ['server/src/a.ts', 'web/src/app/board.scss'] },
  ), true);
  assert.equal(WorkflowEngine.evaluateCondition(
    { field: WorkflowConditionField.Complexity, op: WorkflowConditionOp.In, value: ['normal', 'complex'] },
    { complexity: 'simple' },
  ), false);

  const graph: WorkflowGraph = {
    version: 1,
    id: 'branch-flow',
    name: 'Ветвление по плану',
    entryNodeId: 'router',
    nodes: [
      { id: 'router', kind: WorkflowNodeKind.Agent, label: 'Роутер', profileId: 'router', role: AgentRole.Router, accessMode: 'read-only' },
      { id: 'cond-plan', kind: WorkflowNodeKind.Condition, label: 'Есть план?', condition: { field: WorkflowConditionField.HasPlan, op: WorkflowConditionOp.Truthy } },
      { id: 'analyst', kind: WorkflowNodeKind.Agent, label: 'Аналитик', profileId: 'analyst', role: AgentRole.Analyst, accessMode: 'read-only' },
      { id: 'dev', kind: WorkflowNodeKind.Agent, label: 'Разработчик', profileId: 'developer', role: AgentRole.Developer, accessMode: 'write' },
    ],
    edges: [
      { id: 'e-r-c', from: 'router', to: 'cond-plan', on: WorkflowEdgeTrigger.Pass },
      { id: 'e-c-true', from: 'cond-plan', to: 'dev', on: WorkflowEdgeTrigger.True },
      { id: 'e-c-false', from: 'cond-plan', to: 'analyst', on: WorkflowEdgeTrigger.False },
    ],
  };

  const init = WorkflowEngine.initialState(graph, '2026-12-03T00:00:00.000Z');
  const withPlan = WorkflowEngine.step(graph, init, {
    trigger: WorkflowEdgeTrigger.Pass,
    now: '2026-12-03T00:01:00.000Z',
    conditionContext: { hasPlan: true },
  });
  assert.equal(withPlan.outcome, 'continue');
  assert.equal(withPlan.nextNode?.id, 'dev');
  assert.equal(withPlan.state.activeNodeId, 'dev');
  assert.equal(withPlan.state.activeEdgeId, 'e-c-true');

  const withoutPlan = WorkflowEngine.step(graph, init, {
    trigger: WorkflowEdgeTrigger.Pass,
    now: '2026-12-03T00:01:00.000Z',
    conditionContext: { hasPlan: false },
  });
  assert.equal(withoutPlan.nextNode?.id, 'analyst');
  assert.equal(withoutPlan.state.activeEdgeId, 'e-c-false');
});

test('WorkflowEngine enforces maxTraversals and escalates via fallback_node, ask, or stop', () => {
  const graph: WorkflowGraph = {
    version: 1,
    id: 'escalation-flow',
    name: 'Эскалация на Доктора',
    entryNodeId: 'chk',
    nodes: [
      { id: 'chk', kind: WorkflowNodeKind.Check, label: 'Тесты' },
      { id: 'dev', kind: WorkflowNodeKind.Agent, label: 'Разработчик', profileId: 'developer', role: AgentRole.Developer, accessMode: 'write' },
      { id: 'doctor', kind: WorkflowNodeKind.Action, label: 'Доктор', action: WorkflowActionKind.DoctorDiagnose },
    ],
    edges: [
      {
        id: 'e-retry',
        from: 'chk',
        to: 'dev',
        on: WorkflowEdgeTrigger.CheckFailed,
        maxTraversals: 1,
        onExhausted: WorkflowExhaustedAction.FallbackNode,
        fallbackNodeId: 'doctor',
      },
      { id: 'e-dev-chk', from: 'dev', to: 'chk', on: WorkflowEdgeTrigger.Pass },
    ],
  };

  const t0 = WorkflowEngine.initialState(graph, '2026-12-03T00:00:00.000Z');
  // 1st failure -> retry dev
  const s1 = WorkflowEngine.step(graph, t0, { trigger: WorkflowEdgeTrigger.CheckFailed, now: '2026-12-03T00:01:00.000Z' });
  assert.equal(s1.outcome, 'continue');
  assert.equal(s1.nextNode?.id, 'dev');
  assert.equal(s1.state.edgeTraversals['e-retry'], 1);

  // dev passes -> back to chk
  const s2 = WorkflowEngine.step(graph, s1.state, { trigger: WorkflowEdgeTrigger.Pass, now: '2026-12-03T00:02:00.000Z' });
  assert.equal(s2.nextNode?.id, 'chk');

  // 2nd failure -> exhausted -> escalate to doctor
  const s3 = WorkflowEngine.step(graph, s2.state, { trigger: WorkflowEdgeTrigger.CheckFailed, now: '2026-12-03T00:03:00.000Z' });
  assert.equal(s3.outcome, 'escalated');
  assert.equal(s3.nextNode?.id, 'doctor');
  assert.equal(s3.state.activeNodeId, 'doctor');
  assert.equal(s3.state.nodeStatus, WorkflowNodeStatus.Pulsing);
});

test('WorkflowEngine.version is deterministic and ignores layout coordinates', () => {
  const g1: WorkflowGraph = {
    version: 1,
    id: 'v-test',
    name: 'Тест версии',
    entryNodeId: 'rev',
    nodes: [{ id: 'rev', kind: WorkflowNodeKind.Human, label: 'Приёмка', humanKind: WorkflowHumanKind.Review, position: { x: 10, y: 20 } }],
    edges: [],
  };
  const g2: WorkflowGraph = {
    ...g1,
    nodes: [{ ...g1.nodes[0], position: { x: 400, y: 300 } }],
  };
  assert.equal(WorkflowEngine.version(g1), WorkflowEngine.version(g2));
});

test('AutomationService updates live workflowState across lifecycle and exposes it in QueueItem', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const settings = await service.configure({
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      repositoryPath: '/fixture',
      connections: [{ id: 'n', label: 'Native', kind: 'native', supportsImages: true }],
      agents: AGENT_ROLES.map(role => ({ id: role, role, runner: 'codex', connectionId: 'n', model: 'fixture', instructions: '' })),
      pipeline: ['developer', 'reviewer'],
      checks: [{ command: 'npm', args: ['test'] }],
    });
    const task = await app.taskService.createTask({ title: 'Live workflow progress test' });
    await app.taskService.attachPlan({ id: task.id, planContent: '# Plan\n1. Do work', actor: 'agent' });

    const queued = await service.enqueue(task.id, settings, false);
    assert.ok(queued.workflowVersion?.startsWith('wf-'));
    assert.equal(queued.workflowState?.activeNodeId, 'stage-1');
    assert.equal(queued.workflowState?.nodeProgressPercent, 0);

    const owned = (await service.claim('worker-1'))!;
    await service.progress(owned.id, owned.leaseToken!, 'Подготовка...', RunPhase.Preparing);
    const preparing = (await service.detail(owned.id)).run;
    assert.equal(preparing.workflowState?.nodeStatus, WorkflowNodeStatus.Pulsing);
    assert.equal(preparing.workflowState?.nodeProgressPercent, 18);

    await service.beginStage(owned.id, owned.leaseToken!);
    const running = (await service.detail(owned.id)).run;
    assert.equal(running.workflowState?.activeNodeId, 'stage-1');
    assert.equal(running.workflowState?.nodeProgressPercent, 45);

    const queueItem = (await service.queue()).items.find(i => i.id === owned.id)!;
    assert.equal(queueItem.workflowState?.activeNodeId, 'stage-1');
    assert.equal(queueItem.workflowState?.nodeStatus, WorkflowNodeStatus.Pulsing);

    await service.completeStage(owned.id, owned.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Dev done' }, `sat/${owned.id}`, 'a'.repeat(40));
    const afterDev = (await service.detail(owned.id)).run;
    assert.ok(afterDev.workflowState!.trace.length >= 2);
    assert.ok(Object.keys(afterDev.workflowState!.edgeTraversals).length >= 1);

    await service.beginStage(owned.id, owned.leaseToken!);
    await service.completeStage(owned.id, owned.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Review done' }, `sat/${owned.id}`, 'a'.repeat(40));
    const finished = (await service.detail(owned.id)).run;
    assert.equal(finished.status, RunStatus.Review);
    assert.equal(finished.workflowState?.nodeProgressPercent, 100);
    assert.equal(finished.workflowState?.nodeStatus, WorkflowNodeStatus.WaitingHuman);
  } finally {
    await app.close();
  }
});

test('SAT-92: Join any skips a delayed remaining branch after the first success', async () => {
  const graph: WorkflowGraph = {
    version: 1, id: 'any', name: 'Any', entryNodeId: 'fork',
    nodes: [
      { id: 'fork', kind: WorkflowNodeKind.Parallel, label: 'Fork', branchNodeIds: ['fast', 'slow'], joinNodeId: 'join' },
      { id: 'fast', kind: WorkflowNodeKind.Check, label: 'Fast' },
      { id: 'slow', kind: WorkflowNodeKind.Check, label: 'Slow' },
      { id: 'join', kind: WorkflowNodeKind.Join, label: 'Join', mode: 'any' },
    ],
    edges: [
      { id: 'fast-join', from: 'fast', to: 'join', on: WorkflowEdgeTrigger.Pass },
      { id: 'slow-join', from: 'slow', to: 'join', on: WorkflowEdgeTrigger.Pass },
    ],
  };
  const calls: string[] = [];
  const result = await WorkflowEngine.executeGraph(graph, {
    runAgent: () => { throw new Error('Unexpected agent'); },
    runCheck: async node => {
      calls.push(node.id);
      if (node.id === 'slow') await new Promise(resolve => setTimeout(resolve, 50));
      return { trigger: WorkflowEdgeTrigger.Pass };
    },
  });
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(calls, ['fast']);
});
