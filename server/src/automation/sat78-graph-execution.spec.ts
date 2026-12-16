import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createContainer } from '../bootstrap/container.js';
import { ProcessExecutor } from './runners/process-executor.js';
import { executeWorkflowNode } from './worker/workflow-node-executor.js';
import type { WorkflowNodeReceipt } from '../../../shared/automation/workflow-execution.js';
import { SilentLogger } from '../core/logger.js';
import {
  AgentRole,
  AgentVerdict,
  DEFAULT_AUTOMATION_SETTINGS,
  MergePolicy,
  ProviderKind,
  RunStatus,
  RunnerId,
  type AutomationSettings,
} from '../../../shared/automation/contracts.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import { TrackerToolRegistry } from '../mcp/tools.js';
import { WorkflowGraphValidator } from '../../../shared/automation/workflow-validator.js';
import { WorkflowEngine } from '../../../shared/automation/workflow-engine.js';
import { WORKFLOW_PRESETS } from '../../../shared/automation/workflow-migration.js';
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

async function createHarness() {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  return { app, tasks: app.taskService, automation: app.automationService };
}

it('SAT-99 creates the experiment only when the user accepts the research plan', async () => {
  const { app, tasks, automation } = await createHarness();
  try {
    const settings = baseSettings();
    const graph = WORKFLOW_PRESETS.find(preset => preset.id === 'market-research')!.build(settings);
    for (const node of graph.nodes) if (node.kind === WorkflowNodeKind.Agent) assert.equal(node.accessMode, 'read-only');
    const task = await tasks.createTask({ title: 'Research design reviews' });
    await automation.enqueue(task.id, { ...settings, workflowGraph: graph }, false);
    const run = (await automation.claim('research-worker'))!;
    assert.ok(run.leaseToken);
    const sha = '2'.repeat(40);
    await automation.checkout(run.id, run.leaseToken, { repositoryRoot: '/fixture', worktreePath: '/fixture-worktree', baseSha: sha, dependencyMode: 'isolated' });
    await automation.beginStage(run.id, run.leaseToken);
    const evidence = { process: 'Review', problem: 'Delay', source: 'https://example.org/report', date: '2026-01-01',
      observation: 'Weekly reviews', comparison: 'Ad hoc', uncertainty: 'Small sample' };
    const analysis = await automation.completeStage(run.id, run.leaseToken, { verdict: AgentVerdict.Pass, summary: 'Research', plan: JSON.stringify(evidence) }, 'sat/research', sha);
    assert.equal(analysis.workflowState?.activeNodeId, 'market-analyst');
    await automation.beginStage(run.id, run.leaseToken);
    const proposal = { ...evidence, solution: 'Schedule reviews', experiment: 'Try two weeks', metric: 'Days', cost: '1h' };
    const waiting = await automation.completeStage(run.id, run.leaseToken, { verdict: AgentVerdict.Pass, summary: 'Proposal', plan: JSON.stringify(proposal) }, 'sat/research', sha);
    assert.equal(waiting.status, RunStatus.Waiting);
    assert.equal((await tasks.listTasks({})).length, 1);
    await automation.acceptManually(run.id);
    await automation.acceptManually(run.id);
    assert.equal((await tasks.listTasks({})).length, 2);
  } finally { await app.db.close(); }
});

function baseSettings(workflowGraph?: WorkflowGraph): AutomationSettings {
  return {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    repositoryPath: '/fixture',
    baseBranch: 'main',
    mergePolicy: MergePolicy.Local,
    maxRevisions: 2,
    checks: [{ command: 'npm', args: ['test'] }],
    artifactPaths: [],
    connections: [
      { id: 'conn-1', label: 'Local', kind: ProviderKind.Native, supportsImages: true, isLocal: true },
    ],
    agents: [
      { id: 'analyst', role: AgentRole.Analyst, runner: 'codex' as const, connectionId: 'conn-1', model: 'm1', instructions: '' },
      { id: 'dev', role: AgentRole.Developer, runner: 'codex' as const, connectionId: 'conn-1', model: 'm1', instructions: '' },
      { id: 'rev', role: AgentRole.Reviewer, runner: 'codex' as const, connectionId: 'conn-1', model: 'm1', instructions: '' },
      { id: 'tester', role: AgentRole.Tester, runner: 'codex' as const, connectionId: 'conn-1', model: 'm1', instructions: '' },
    ],
    pipeline: ['analyst', 'dev', 'rev'],
    autoMergeTrusted: true,
    ...(workflowGraph ? { workflowGraph } : {}),
  };
}

describe('SAT-78: Graph-driven workflow execution (IF, Action, Parallel/Join, custom edges)', () => {
  it('waits for a user when the entry is a terminal plan approval', async () => {
    const { tasks, automation } = await createHarness();
    const task = await tasks.createTask({ title: 'Согласование готового плана' });
    await tasks.attachPlan({ id: task.id, planContent: '# План', summary: 'План готов', actor: 'user' });
    await tasks.setStatus({ id: task.id, status: 'ready', actor: 'user' });
    const graph: WorkflowGraph = { version: 1, id: 'startup-approval', name: 'Согласование', entryNodeId: 'approve',
      nodes: [{ id: 'approve', kind: WorkflowNodeKind.Human, label: 'Согласование', humanKind: WorkflowHumanKind.PlanApproval }],
      edges: [] };
    await automation.enqueue(task.id, baseSettings(graph), false);
    const run = (await automation.claim('startup-worker'))!;
    const token = run.leaseToken!;
    const sha = 'a'.repeat(40);
    await automation.checkout(run.id, token, { repositoryRoot: '/fixture', worktreePath: '/worktree', baseSha: sha, dependencyMode: 'isolated' });
    const waiting = await automation.completeWorkflowNode(run.id, token, `sat/${run.id}`, sha, { edgeTraversals: run.workflowState?.edgeTraversals });
    assert.equal(waiting.status, RunStatus.Waiting);
    assert.equal(waiting.workflowState?.nodeStatus, WorkflowNodeStatus.WaitingHuman);
    assert.equal(waiting.usageAttempts?.length, 0);
    assert.equal((await automation.acceptManually(run.id)).workflowState?.nodeStatus, WorkflowNodeStatus.Passed);
  });

  for (const exitCode of [0, 1, 'cancelled'] as const) {
    it(`handles startup check result ${exitCode} before dispatching an agent`, async () => {
      const { tasks, automation } = await createHarness();
      const task = await tasks.createTask({ title: 'Стартовая проверка' });
      await tasks.setStatus({ id: task.id, status: 'ready', actor: 'user' });
      const graph: WorkflowGraph = {
        version: 1, id: 'startup-check', name: 'Стартовая проверка', entryNodeId: 'check',
        nodes: [
          { id: 'check', kind: WorkflowNodeKind.Check, label: 'Проверка' },
          { id: 'agent', kind: WorkflowNodeKind.Agent, label: 'Аналитик', profileId: 'another-analyst', role: AgentRole.Analyst, accessMode: 'read-only' },
        ],
        edges: [{ id: 'pass', from: 'check', to: 'agent', on: WorkflowEdgeTrigger.Pass }],
      };
      const settings = baseSettings(graph);
      settings.agents.push({ ...settings.agents[0], id: 'another-analyst' });
      const queued = await automation.enqueue(task.id, settings, false);
      const run = (await automation.claim('startup-worker'))!;
      const token = run.leaseToken!;
      const sha = 'a'.repeat(40);
      const branch = `sat/${queued.id}`;
      const result = { edgeTraversals: run.workflowState?.edgeTraversals, receipt: {
        nodeId: 'check', trigger: exitCode ? WorkflowEdgeTrigger.CheckFailed : WorkflowEdgeTrigger.Pass,
        summary: 'Результат проверки', checkEvidence: { sha, commands: [{ label: 'fixture', exitCode: exitCode === 'cancelled' ? 0 : exitCode }] },
      } };
      await assert.rejects(async () => await automation.beginStage(run.id, token), /active workflow node/);
      await assert.rejects(async () => await automation.completeWorkflowNode(run.id, token, branch, sha, result), /checkout/);
      await automation.checkout(run.id, token, { repositoryRoot: '/fixture', worktreePath: '/worktree', baseSha: sha, dependencyMode: 'isolated' });
      if (exitCode === 'cancelled') {
        await automation.cancel(run.id);
        await assert.rejects(async () => await automation.completeWorkflowNode(run.id, token, branch, sha, result));
        assert.equal((await automation.detail(run.id)).run.status, RunStatus.Cancelled);
        return;
      }
      await assert.rejects(async () => await automation.completeWorkflowNode(run.id, token, branch, 'b'.repeat(40), result), /checkout/);
      const next = await automation.completeWorkflowNode(run.id, token, branch, sha, result);
      assert.equal(next.status, exitCode ? RunStatus.Failed : RunStatus.Running);
      assert.equal(next.workflowState?.trace.find(entry => entry.nodeId === 'check')?.checkEvidence?.commands[0].exitCode, exitCode);
      if (!exitCode) {
        assert.equal(next.workflowState?.activeNodeId, 'agent');
        assert.equal(next.settings.pipeline[next.stage], 'another-analyst');
      }
      await assert.rejects(async () => await automation.completeWorkflowNode(run.id, token, branch, sha, result));
    });
  }

  it('WorkflowEngine.start resolves leading Condition node and AutomationService starts directly on the chosen branch', async () => {
    const graph: WorkflowGraph = {
      version: 1,
      id: 'cond-entry',
      name: 'Условный старт',
      entryNodeId: 'if-plan',
      nodes: [
        {
          id: 'if-plan',
          kind: WorkflowNodeKind.Condition,
          label: 'Есть план?',
          condition: { field: WorkflowConditionField.HasPlan, op: WorkflowConditionOp.Truthy },
        },
        { id: 'stage-1', kind: WorkflowNodeKind.Agent, label: 'Аналитик', profileId: 'analyst', role: AgentRole.Analyst, accessMode: 'read-only' },
        { id: 'stage-2', kind: WorkflowNodeKind.Agent, label: 'Разработчик', profileId: 'dev', role: AgentRole.Developer, accessMode: 'write' },
        { id: 'check-2', kind: WorkflowNodeKind.Check, label: 'Проверки', commands: [{ command: 'npm', args: ['test'] }] },
        { id: 'stage-3', kind: WorkflowNodeKind.Agent, label: 'Ревьюер', profileId: 'rev', role: AgentRole.Reviewer, accessMode: 'read-only' },
      ],
      edges: [
        { id: 'e-true', from: 'if-plan', to: 'stage-2', on: WorkflowEdgeTrigger.True },
        { id: 'e-false', from: 'if-plan', to: 'stage-1', on: WorkflowEdgeTrigger.False },
        { id: 'e-12', from: 'stage-1', to: 'stage-2', on: WorkflowEdgeTrigger.Pass },
        { id: 'e-2c', from: 'stage-2', to: 'check-2', on: WorkflowEdgeTrigger.Pass },
        { id: 'e-c3', from: 'check-2', to: 'stage-3', on: WorkflowEdgeTrigger.Pass },
      ],
    };

    const { tasks, automation } = await createHarness();
    const taskWithPlan = await tasks.createTask({ title: 'Задача с планом' });
    await tasks.attachPlan({ id: taskWithPlan.id, planContent: '## План\n1. Сделать X', summary: 'План готов', actor: 'user' });
    await tasks.setStatus({ id: taskWithPlan.id, status: 'ready', actor: 'user' });

    const run = await automation.enqueue(taskWithPlan.id, baseSettings(graph), false);
    assert.equal(run.workflowState?.activeNodeId, 'stage-2');
    assert.equal(run.stage, 1, 'Should jump directly to developer stage (index 1), skipping analyst');

    const taskNoPlan = await tasks.createTask({ title: 'Задача без плана' });
    await tasks.setStatus({ id: taskNoPlan.id, status: 'ready', actor: 'user' });
    const runNoPlan = await automation.enqueue(taskNoPlan.id, baseSettings(graph), false);
    assert.equal(runNoPlan.workflowState?.activeNodeId, 'stage-1');
    assert.equal(runNoPlan.stage, 0);
  });

  it('WorkflowEngine.executeGraph runs Parallel branches concurrently and joins (all & any)', async () => {
    const graph: WorkflowGraph = {
      version: 1,
      id: 'parallel-graph',
      name: 'Параллельная проверка',
      entryNodeId: 'fork',
      nodes: [
        { id: 'fork', kind: WorkflowNodeKind.Parallel, label: 'Параллель', branchNodeIds: ['branch-a', 'branch-b'], joinNodeId: 'join-1' },
        { id: 'branch-a', kind: WorkflowNodeKind.Agent, label: 'Ревьюер', profileId: 'rev', role: AgentRole.Reviewer, accessMode: 'read-only' },
        { id: 'branch-b', kind: WorkflowNodeKind.Agent, label: 'Тестировщик', profileId: 'tester', role: AgentRole.Tester, accessMode: 'read-only' },
        { id: 'join-1', kind: WorkflowNodeKind.Join, label: 'Сборка веток', mode: 'all' },
        { id: 'act-merge', kind: WorkflowNodeKind.Action, label: 'Squash Merge', action: WorkflowActionKind.SquashMerge },
      ],
      edges: [
        { id: 'e-aj', from: 'branch-a', to: 'join-1', on: WorkflowEdgeTrigger.Pass },
        { id: 'e-bj', from: 'branch-b', to: 'join-1', on: WorkflowEdgeTrigger.Pass },
        { id: 'e-jm', from: 'join-1', to: 'act-merge', on: WorkflowEdgeTrigger.Pass },
      ],
    };

    const executed: string[] = [];
    const res = await WorkflowEngine.executeGraph(graph, {
      runAgent: async node => {
        executed.push(node.id);
        return { trigger: WorkflowEdgeTrigger.Pass, verdict: AgentVerdict.Pass, summary: `${node.id} ok` };
      },
      runAction: async node => {
        executed.push(`action:${node.action}`);
        return { trigger: WorkflowEdgeTrigger.Pass, summary: 'merged' };
      },
    });

    assert.equal(res.outcome, 'completed');
    assert.ok(executed.includes('branch-a'));
    assert.ok(executed.includes('branch-b'));
    assert.equal(executed.at(-1), 'action:squash_merge');
    assert.ok(res.state.trace.some(t => t.nodeId === 'join-1' && t.status === WorkflowNodeStatus.Passed));
  });

  it('AutomationService executes custom graph Action (squash_merge) and dynamic custom Agent profile routing', async () => {
    const graph: WorkflowGraph = {
      version: 1,
      id: 'custom-action-graph',
      name: 'Граф с тестировщиком и автослиянием',
      entryNodeId: 'node-dev',
      nodes: [
        { id: 'node-dev', kind: WorkflowNodeKind.Agent, label: 'Разработчик', profileId: 'dev', role: AgentRole.Developer, accessMode: 'write' },
        { id: 'node-check', kind: WorkflowNodeKind.Check, label: 'Проверки', commands: [{ command: 'npm', args: ['test'] }] },
        { id: 'node-tester', kind: WorkflowNodeKind.Agent, label: 'Тестировщик (не в pipeline)', profileId: 'tester', role: AgentRole.Tester, accessMode: 'read-only' },
        { id: 'node-merge', kind: WorkflowNodeKind.Action, label: 'Авто-слияние', action: WorkflowActionKind.SquashMerge },
        { id: 'node-review', kind: WorkflowNodeKind.Human, label: 'Ревью', humanKind: WorkflowHumanKind.Review },
      ],
      edges: [
        { id: 'e-dc', from: 'node-dev', to: 'node-check', on: WorkflowEdgeTrigger.Pass },
        { id: 'e-ct', from: 'node-check', to: 'node-tester', on: WorkflowEdgeTrigger.Pass },
        { id: 'e-tm', from: 'node-tester', to: 'node-merge', on: WorkflowEdgeTrigger.Pass },
        { id: 'e-mr', from: 'node-merge', to: 'node-review', on: WorkflowEdgeTrigger.Pass },
      ],
    };

    const { tasks, automation } = await createHarness();
    const task = await tasks.createTask({ title: 'Тест кастомного графа' });
    await tasks.attachPlan({ id: task.id, planContent: '## План\n1. Сделать фичу', summary: 'План', actor: 'user' });
    await tasks.setStatus({ id: task.id, status: 'ready', actor: 'user' });

    const queued = await automation.enqueue(task.id, baseSettings(graph), false);
    assert.equal(queued.stage, 1); // dev
    const claimed = (await automation.claim('w-1'))!;
    assert.ok(claimed.leaseToken);

    // Step 1: dev passes -> custom graph routes to node-tester (dynamically appended to pipeline)
    await automation.beginStage(claimed.id, claimed.leaseToken);
    const afterDev = await automation.completeStage(
      claimed.id,
      claimed.leaseToken,
      { verdict: AgentVerdict.Pass, summary: 'Реализовано' },
      'sat/test',
      '1111111111111111111111111111111111111111',
      undefined, false, undefined, undefined,
      [{ nodeId: 'node-check', trigger: WorkflowEdgeTrigger.Pass, summary: 'Fixture check passed' }],
    );
    assert.equal(afterDev.status, RunStatus.Running);
    assert.equal(afterDev.workflowState?.activeNodeId, 'node-tester');
    assert.equal(afterDev.settings.pipeline[afterDev.stage], 'tester');

    // Step 2: tester passes -> graph executes Action squash_merge -> transitions to Integrating
    await automation.beginStage(claimed.id, claimed.leaseToken);
    const afterTester = await automation.completeStage(
      claimed.id,
      claimed.leaseToken,
      { verdict: AgentVerdict.Pass, summary: 'Тесты зелёные' },
      'sat/test',
      '1111111111111111111111111111111111111111',
    );
    assert.equal(afterTester.status, RunStatus.Integrating);
    assert.equal(afterTester.acceptedSha, '1111111111111111111111111111111111111111');
  });

  it('WorkflowEngine escalates to fallback_node when retry edge maxTraversals is exhausted', async () => {
    const graph: WorkflowGraph = {
      version: 1,
      id: 'escalate-graph',
      name: 'Эскалация',
      entryNodeId: 'dev',
      nodes: [
        { id: 'dev', kind: WorkflowNodeKind.Agent, label: 'Dev', profileId: 'dev', role: AgentRole.Developer, accessMode: 'write' },
        { id: 'rev', kind: WorkflowNodeKind.Agent, label: 'Rev', profileId: 'rev', role: AgentRole.Reviewer, accessMode: 'read-only' },
        { id: 'senior', kind: WorkflowNodeKind.Agent, label: 'Senior', profileId: 'analyst', role: AgentRole.Analyst, accessMode: 'read-only' },
      ],
      edges: [
        { id: 'e-dr', from: 'dev', to: 'rev', on: WorkflowEdgeTrigger.Pass },
        {
          id: 'e-rd',
          from: 'rev',
          to: 'dev',
          on: WorkflowEdgeTrigger.ChangesRequested,
          maxTraversals: 1,
          onExhausted: WorkflowExhaustedAction.FallbackNode,
          fallbackNodeId: 'senior',
        },
      ],
    };

    let revCalls = 0;
    const visited: string[] = [];
    const res = await WorkflowEngine.executeGraph(graph, {
      runAgent: node => {
        visited.push(node.id);
        if (node.id === 'rev') {
          revCalls++;
          return { trigger: WorkflowEdgeTrigger.ChangesRequested, verdict: AgentVerdict.ChangesRequested };
        }
        return { trigger: WorkflowEdgeTrigger.Pass, verdict: AgentVerdict.Pass };
      },
    });

    assert.equal(revCalls, 2);
    assert.deepEqual(visited, ['dev', 'rev', 'dev', 'rev', 'senior']);
    assert.equal(res.outcome, 'completed');
  });

  it('WorkflowEngine.detectTouchesUi routes UI tasks through Designer and skips Designer on backend tasks', async () => {
    assert.equal(WorkflowEngine.detectTouchesUi({ tags: ['ui'] }), true);
    assert.equal(WorkflowEngine.detectTouchesUi({ planContent: 'Обновить web/src/app/board.component.html' }), true);
    assert.equal(WorkflowEngine.detectTouchesUi({ tags: ['automation', 'watchdog'], planContent: 'Правка server/src/automation/service.ts' }), false);

    const { WORKFLOW_PRESETS } = await import('../../../shared/automation/workflow-migration.js');
    const smartPreset = WORKFLOW_PRESETS.find(p => p.id === 'smart-ui-split')!;
    assert.ok(smartPreset, 'smart-ui-split preset must exist');
    const settings = baseSettings();
    settings.agents.push(
      { id: 'designer', role: AgentRole.Designer, runner: 'codex', connectionId: 'conn-1', model: 'm1', instructions: '' },
      { id: 'visual', role: AgentRole.VisualValidator, runner: 'codex', connectionId: 'conn-1', model: 'm1', instructions: '' },
    );
    const graph = smartPreset.build(settings);

    const backendVisited: string[] = [];
    await WorkflowEngine.executeGraph(graph, {
      runAgent: node => { backendVisited.push(node.id); return { trigger: WorkflowEdgeTrigger.Pass, verdict: AgentVerdict.Pass }; },
    }, { conditionContext: { touchesUi: false } });
    assert.ok(!backendVisited.includes('smart-designer'), 'Backend task must skip Designer');
    assert.ok(!backendVisited.includes('smart-visual'), 'Backend task must skip VisualValidator');
    assert.ok(backendVisited.includes('smart-dev'));

    const uiVisited: string[] = [];
    await WorkflowEngine.executeGraph(graph, {
      runAgent: node => { uiVisited.push(node.id); return { trigger: WorkflowEdgeTrigger.Pass, verdict: AgentVerdict.Pass }; },
    }, { conditionContext: { touchesUi: true } });
    assert.ok(uiVisited.includes('smart-designer'), 'UI task must include Designer');
    assert.ok(uiVisited.includes('smart-visual'), 'UI task must include VisualValidator');
  });
});

it('SAT-91: queue uses actual HTTP and per-node check outcomes', async () => {
  const { createServer } = await import('node:http');
  const { app, tasks, automation } = await createHarness();
  let requests = 0;
  let status = 503;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(status).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const graph: WorkflowGraph = {
      version: 1, id: 'sat91', name: 'HTTP and checks', entryNodeId: 'dev',
      nodes: [
        { id: 'dev', kind: WorkflowNodeKind.Agent, label: 'Dev', profileId: 'dev', role: AgentRole.Developer, accessMode: 'write' },
        { id: 'http', kind: WorkflowNodeKind.Action, label: 'HTTP', action: WorkflowActionKind.HttpRequest,
          config: { url: `http://127.0.0.1:${address.port}/`, method: 'GET' } },
        { id: 'check-a', kind: WorkflowNodeKind.Check, label: 'A', commands: [{ command: process.execPath, args: ['-e', 'process.exit(0)'] }] },
        { id: 'check-b', kind: WorkflowNodeKind.Check, label: 'B', commands: [{ command: process.execPath, args: ['-e', 'process.exit(7)'] }] },
        { id: 'success', kind: WorkflowNodeKind.Human, label: 'Success', humanKind: WorkflowHumanKind.Review },
        { id: 'error', kind: WorkflowNodeKind.Human, label: 'Error', humanKind: WorkflowHumanKind.Questions },
      ],
      edges: [
        { id: 'dev-http', from: 'dev', to: 'http', on: WorkflowEdgeTrigger.Pass },
        { id: 'http-a', from: 'http', to: 'check-a', on: WorkflowEdgeTrigger.Pass },
        { id: 'http-error', from: 'http', to: 'error', on: WorkflowEdgeTrigger.Error },
        { id: 'a-b', from: 'check-a', to: 'check-b', on: WorkflowEdgeTrigger.Pass },
        { id: 'b-success', from: 'check-b', to: 'success', on: WorkflowEdgeTrigger.Pass },
        { id: 'b-error', from: 'check-b', to: 'error', on: WorkflowEdgeTrigger.CheckFailed },
      ],
    };
    const executor = new ProcessExecutor();
    for (const expected of [['http'], ['http', 'check-a', 'check-b']]) {
      const task = await tasks.createTask({ title: 'Functional nodes' });
      await tasks.attachPlan({ id: task.id, planContent: '## Plan', summary: 'Plan', actor: 'user' });
      await tasks.setStatus({ id: task.id, status: 'ready', actor: 'user' });
      await automation.enqueue(task.id, { ...baseSettings(graph), pipeline: ['dev'] }, false);
      const run = (await automation.claim('fixture-worker'))!;
      assert.ok(run.leaseToken);
      await automation.beginStage(run.id, run.leaseToken);
      const sha = '1'.repeat(40);
      const receipts: WorkflowNodeReceipt[] = [];
      let completed;
      for (let index = 0; index <= expected.length; index++) {
        if (index === expected.length && status === 200) {
          const forged = receipts.map(receipt => receipt.checkEvidence
            ? { ...receipt, checkEvidence: { ...receipt.checkEvidence, sha: '0'.repeat(40) } } : receipt);
          await assert.rejects(async () => await automation.completeWorkerStage([run.id, run.leaseToken!, {
            verdict: AgentVerdict.Pass, summary: 'Development finished',
          }, 'sat/fixture', sha], forged), /evidence does not match/);
        }
        const result = await automation.completeWorkerStage([run.id, run.leaseToken, {
          verdict: AgentVerdict.Pass, summary: 'Development finished',
        }, 'sat/fixture', sha], receipts);
        if (!('workflowNode' in result)) {
          completed = result;
          break;
        }
        const { node } = result.workflowNode;
        assert.equal(node.id, expected[index]);
        assert.equal((await automation.detail(run.id)).run.workflowState?.activeNodeId, 'dev');
        receipts.push(await executeWorkflowNode(executor, node, run, {
          cwd: process.cwd(), branch: 'sat/fixture', sha, vars: {}, signal: AbortSignal.timeout(5000),
        }));
      }
      assert.equal(completed?.workflowState?.activeNodeId, 'error');
      assert.equal(receipts.length, expected.length);
      assert.equal(receipts.at(-1)?.trigger, status === 503 ? WorkflowEdgeTrigger.Error : WorkflowEdgeTrigger.CheckFailed);
      if (status === 200) {
        assert.equal(receipts[1]?.trigger, WorkflowEdgeTrigger.Pass);
        const evidence = (await automation.detail(run.id)).run.workflowState?.trace
          .filter(entry => entry.checkEvidence).map(entry => [
            entry.nodeId, entry.checkEvidence?.sha, entry.checkEvidence?.commands.map(command => command.exitCode),
          ]);
        assert.deepEqual(evidence, [['check-a', sha, [0]], ['check-b', sha, [7]]]);
      }
      status = 200;
    }
    assert.equal(requests, 2);
  } finally {
    await app.close();
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
});

it('SAT-92: the queue finishes a multi-step branch before moving to the next branch', async () => {
  const { app, tasks, automation } = await createHarness();
  try {
    const agent = (id: string) => ({
      id, kind: WorkflowNodeKind.Agent, label: id, profileId: 'rev', role: AgentRole.Reviewer, accessMode: 'read-only' as const,
    });
    const graph: WorkflowGraph = {
      version: 1, id: 'fork-queue', name: 'Fork queue', entryNodeId: 'fork',
      nodes: [
        { id: 'fork', kind: WorkflowNodeKind.Parallel, label: 'Fork', branchNodeIds: ['a', 'b'], joinNodeId: 'join' },
        agent('a'), agent('a-end'), agent('b'),
        { id: 'join', kind: WorkflowNodeKind.Join, label: 'Join', mode: 'all' },
        { id: 'review', kind: WorkflowNodeKind.Human, label: 'Review', humanKind: WorkflowHumanKind.Review },
      ],
      edges: [
        { id: 'a-end', from: 'a', to: 'a-end', on: WorkflowEdgeTrigger.Pass },
        { id: 'a-join', from: 'a-end', to: 'join', on: WorkflowEdgeTrigger.Pass },
        { id: 'b-join', from: 'b', to: 'join', on: WorkflowEdgeTrigger.Pass },
        { id: 'review', from: 'join', to: 'review', on: WorkflowEdgeTrigger.Pass },
      ],
    };
    const invalid = { ...graph, nodes: graph.nodes.map(node =>
      node.id === 'join' ? agent('join') : node) };
    assert.ok(WorkflowGraphValidator.validate(invalid, baseSettings(graph)).some(issue => issue.code === 'INVALID_JOIN_NODE'));
    const task = await tasks.createTask({ title: 'Fork queue fixture' });
    await tasks.setStatus({ id: task.id, status: 'ready', actor: 'user' });
    await automation.enqueue(task.id, { ...baseSettings(graph), pipeline: ['rev'] }, false);
    const run = (await automation.claim('fork-worker'))!;
    assert.ok(run.leaseToken);
    let active = run;
    for (const nodeId of ['a', 'a-end', 'b']) {
      assert.equal(active.workflowState?.activeNodeId, nodeId);
      await automation.beginStage(run.id, run.leaseToken);
      active = (await automation.completeStage(run.id, run.leaseToken, { verdict: AgentVerdict.Pass, summary: 'OK' },
        'sat/fixture', '1'.repeat(40)));
    }
    assert.equal(active.status, RunStatus.Review);
    assert.equal(active.workflowState?.activeNodeId, 'review');
    assert.ok(active.workflowState?.trace.some(entry => entry.nodeId === 'join' && entry.status === WorkflowNodeStatus.Passed));
  } finally {
    await app.close();
  }
});

for (const role of [AgentRole.Reviewer, AgentRole.PlanReviewer]) {
  it(`SAT-96: manual approval after ${role} leaves the plan ready for implementation`, async () => {
    const { WORKFLOW_PRESETS } = await import('../../../shared/automation/workflow-migration.js');
    const { app, tasks, automation } = await createHarness();
    try {
      const settings = baseSettings();
      settings.pipeline = ['analyst', 'dev', 'tester', 'rev'];
      if (role === AgentRole.PlanReviewer) {
        settings.agents.push({ ...settings.agents.find(agent => agent.role === AgentRole.Reviewer)!, id: 'plan-reviewer', role });
      }
      settings.workflowGraph = WORKFLOW_PRESETS.find(preset => preset.id === 'migration-api-plan')!.build(settings);
      const task = await tasks.createTask({ title: 'Plan an API migration' });
      const queued = await automation.enqueue(task.id, settings, false);
      assert.equal(queued.decompositionAllowed, false);
      const run = (await automation.claim('plan-worker'))!;
      assert.ok(run.leaseToken);
      const sha = '2'.repeat(40);
      await automation.checkout(run.id, run.leaseToken, {
        repositoryRoot: '/fixture', worktreePath: '/fixture-worktree', baseSha: sha, dependencyMode: 'isolated',
      });
      await automation.beginStage(run.id, run.leaseToken);
      const plan = '# Migration plan\nCompatibility, rollout and rollback.';
      const review = await automation.completeStage(run.id, run.leaseToken, {
        verdict: AgentVerdict.Pass, summary: 'Migration plan', plan,
      }, 'sat/migration', sha);
      const reviewer = settings.workflowGraph.nodes.find(node => node.id === review.workflowState?.activeNodeId);
      assert.equal(reviewer?.kind === WorkflowNodeKind.Agent ? reviewer.role : null, role);
      assert.equal((await tasks.getTaskCard(task.id)).plan?.content, role === AgentRole.PlanReviewer ? undefined : plan);
      await automation.beginStage(run.id, run.leaseToken);
      const retry = await automation.completeStage(run.id, run.leaseToken, {
        verdict: AgentVerdict.ChangesRequested, summary: 'Add detailed rollback steps',
      }, 'sat/migration', sha);
      assert.equal(retry.workflowState?.activeNodeId, settings.workflowGraph.entryNodeId);
      await automation.beginStage(run.id, run.leaseToken);
      const revisedPlan = plan + '\nRollback steps.';
      await automation.completeStage(run.id, run.leaseToken, {
        verdict: AgentVerdict.Pass, summary: 'Revised plan', plan: revisedPlan,
      }, 'sat/migration', sha);
      await automation.beginStage(run.id, run.leaseToken);
      const waiting = await automation.completeStage(run.id, run.leaseToken, {
        verdict: AgentVerdict.Pass, summary: 'Plan checked',
      }, 'sat/migration', sha);
      assert.equal(waiting.status, RunStatus.Waiting);
      assert.equal((await automation.queue()).items.find(item => item.id === run.id)?.canResume, false);
      await assert.rejects(async () => await automation.resume(run.id), /Согласуйте план/);
      const accepted = await automation.acceptManually(run.id);
      assert.equal(accepted.status, RunStatus.Review);
      assert.equal(accepted.workflowState?.activeNodeId, null);
      assert.equal((await tasks.getTaskCard(task.id)).status, 'ready');
      assert.equal((await tasks.getTaskCard(task.id)).plan?.content, revisedPlan);
    } finally {
      await app.close();
    }
  });
}

it('SAT-104: preflight and enqueue use the selected graph without replacing the project graph', async () => {
  const { WORKFLOW_PRESETS } = await import('../../../shared/automation/workflow-migration.js');
  const { app, tasks, automation } = await createHarness();
  try {
    const settings = await automation.configure(baseSettings());
    const task = await tasks.createTask({ title: 'Pick a launch graph' });
    const workflowGraph = WORKFLOW_PRESETS.find(preset => preset.id === 'clarify-task')!.build(settings);
    const draft = { ...settings, workflowGraph };
    const report = await automation.launchPreflight(task.id, draft);
    assert.equal(report.firstNode, workflowGraph.nodes.find(node => node.id === 'clarify')?.label);
    assert.deepEqual(report.profiles.map(profile => profile.role).sort(), ['analyst', 'reviewer']);
    assert.deepEqual(report.problems, []);
    assert.equal((await automation.list(task.id)).length, 0);
    const run = await automation.enqueue(task.id, draft, false);
    assert.equal(run.settings.workflowGraph?.id, workflowGraph.id);
    assert.equal((await automation.settings()).workflowGraph, undefined);
  } finally {
    await app.close();
  }
});

it('SAT-106: an unsuccessful baseline must be reproduced and verified on another commit', async () => {
  const { WORKFLOW_PRESETS } = await import('../../../shared/automation/workflow-migration.js');
  for (const scenario of ['not-reproduced', 'did-not-run', 'same-sha', 'still-failing', 'fixed']) {
    const { app, tasks, automation } = await createHarness();
    try {
      const settings = baseSettings();
      const workflowGraph = WORKFLOW_PRESETS.find(preset => preset.id === 'regression-before-after')!.build(settings);
      const task = await tasks.createTask({ title: scenario });
      await automation.enqueue(task.id, { ...settings, workflowGraph, autoMergeTrusted: false }, false);
      const run = (await automation.claim('fixture-worker'))!;
      const token = run.leaseToken!;
      const baseline = '1'.repeat(40);
      const fixed = '2'.repeat(40);
      const branch = 'sat/fixture';
      const result = (verdict: AgentVerdict) => ({ verdict, summary: 'Fixture', plan: '# Reproduction plan' });
      await automation.beginStage(run.id, token);
      const exitCode = scenario === 'not-reproduced' ? 0 : scenario === 'did-not-run' ? null : 1;
      const analyzed = await automation.completeWorkerStage([run.id, token, result(AgentVerdict.Pass), branch, baseline], [{
        nodeId: 'baseline',
        trigger: exitCode === 0 ? WorkflowEdgeTrigger.Pass : WorkflowEdgeTrigger.CheckFailed,
        summary: 'Baseline fixture',
        checkEvidence: { sha: baseline, commands: [{ label: 'npm test', exitCode }] },
      }]);
      assert.ok(!('workflowNode' in analyzed));
      if (exitCode !== 1) {
        assert.equal(analyzed.status, RunStatus.Failed);
        assert.match(analyzed.summary, /не воспроизведена/);
        continue;
      }
      assert.equal(analyzed.workflowState?.activeNodeId, 'fix');
      await automation.beginStage(run.id, token);
      const sha = scenario === 'same-sha' ? baseline : fixed;
      const completed = await automation.completeWorkerStage([run.id, token, result(AgentVerdict.Pass), branch, sha], [{
        nodeId: 'verify',
        trigger: scenario === 'still-failing' ? WorkflowEdgeTrigger.CheckFailed : WorkflowEdgeTrigger.Pass,
        summary: 'Verification fixture',
        checkEvidence: { sha, commands: [{ label: 'npm test', exitCode: scenario === 'still-failing' ? 1 : 0 }] },
      }]);
      assert.ok(!('workflowNode' in completed));
      assert.equal(completed.status, scenario === 'fixed' ? RunStatus.Review : RunStatus.Failed);
      assert.deepEqual(completed.workflowState?.trace.filter(entry => entry.checkEvidence).map(entry => entry.checkEvidence?.sha),
        [baseline, sha]);
    } finally { await app.close(); }
  }
});

it('SAT-164: MCP tracker_automation_enqueue blocks invalid workflow graph without manual preflight and leaves task untouched', async () => {
  const { app, tasks, automation } = await createHarness();
  try {
    const invalidSettings = baseSettings();
    invalidSettings.agents = [
      { id: 'analyst', role: AgentRole.Analyst, runner: RunnerId.Codex, connectionId: 'conn-1', model: 'deepseek-chat', instructions: '' },
      { id: 'dev', role: AgentRole.Developer, runner: RunnerId.Codex, connectionId: 'conn-1', model: 'gpt-5', instructions: '' },
    ];
    invalidSettings.pipeline = ['analyst', 'dev'];
    await automation.configure(invalidSettings);

    const task = await tasks.createTask({ title: 'SAT-164 MCP preflight block', status: TaskStatus.Ready });
    const before = await tasks.getTaskCard(task.id);
    const registry = new TrackerToolRegistry(app);

    const rejected = await registry.call('tracker_automation_enqueue', {
      workspace: 'default',
      taskId: task.id,
    });
    assert.equal(rejected.isError, true);
    const errText = rejected.content.map(c => ('text' in c ? c.text : '')).join('\n');
    assert.ok(errText.length > 0, 'MCP error response must keep non-empty message');
    assert.equal((await automation.list(task.id)).length, 0);
    const afterReject = await tasks.getTaskCard(task.id);
    assert.equal(afterReject.status, before.status);
    assert.equal(afterReject.comments.length, before.comments.length);
    assert.equal(afterReject.events.length, before.events.length);

    // Valid settings with offline worker (warning only) still succeeds via MCP
    const validSettings: AutomationSettings = {
      ...invalidSettings,
      agents: invalidSettings.agents.map(a => ({ ...a, model: 'gpt-5' })),
    };
    await automation.configure(validSettings);
    const ok = await registry.call('tracker_automation_enqueue', {
      workspace: 'default',
      taskId: task.id,
    });
    assert.equal(ok.isError, undefined);
    const payload = JSON.parse(ok.content.map(c => ('text' in c ? c.text : '')).join('\n')) as { id: string; taskId: string };
    assert.equal(payload.taskId, task.id);
    assert.equal((await automation.list(task.id)).length, 1);
  } finally {
    await app.close();
  }
});
