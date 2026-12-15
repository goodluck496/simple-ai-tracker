import { TASK_PRESETS, taskPresetSummary } from '../../../shared/automation/migrations/task-presets.js';
import { PipelinePolicy } from '../../../shared/automation/pipeline-policy.js';
import { WorkflowEngine } from '../../../shared/automation/workflow-engine.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  AGENT_ROLES,
  AgentRole,
  DEFAULT_AUTOMATION_SETTINGS,
  MergePolicy,
  type AutomationSettings,
} from '../../../shared/automation/contracts.js';
import {
  WorkflowEdgeTrigger,
  WorkflowExhaustedAction,
  WorkflowHumanKind,
  WorkflowNodeKind,
  type WorkflowGraph,
} from '../../../shared/automation/workflow-graph.js';
import { WorkflowGraphValidator } from '../../../shared/automation/workflow-validator.js';
import { WORKFLOW_PRESETS, WorkflowMigration } from '../../../shared/automation/workflow-migration.js';
import { AutomationSettingsValidator } from './settings.js';

function fixtureSettings(overrides: Partial<AutomationSettings> = {}): AutomationSettings {
  return {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    repositoryPath: '/fixture',
    baseBranch: 'main',
    connections: [{ id: 'n', label: 'Native', kind: 'native', supportsImages: true }],
    agents: AGENT_ROLES.map(role => ({
      id: role,
      role,
      runner: 'codex',
      connectionId: 'n',
      model: 'fixture',
      instructions: '',
    })),
    pipeline: ['developer', 'reviewer'],
    checks: [{ command: 'npm', args: ['test'] }],
    ...overrides,
  };
}

test('WorkflowGraphValidator accepts valid graph with bounded cycle and check barrier', () => {
  const settings = fixtureSettings();
  const graph: WorkflowGraph = {
    version: 1,
    id: 'valid-flow',
    name: 'Валидный граф',
    entryNodeId: 'dev',
    nodes: [
      { id: 'dev', kind: WorkflowNodeKind.Agent, label: 'Разработчик', profileId: 'developer', role: AgentRole.Developer, accessMode: 'write' },
      { id: 'chk', kind: WorkflowNodeKind.Check, label: 'Тесты', requireCleanTree: true },
      { id: 'rev', kind: WorkflowNodeKind.Human, label: 'Приёмка', humanKind: WorkflowHumanKind.Review },
    ],
    edges: [
      { id: 'e1', from: 'dev', to: 'chk', on: WorkflowEdgeTrigger.Pass },
      { id: 'e2', from: 'chk', to: 'rev', on: WorkflowEdgeTrigger.Pass },
      { id: 'e3', from: 'chk', to: 'dev', on: WorkflowEdgeTrigger.CheckFailed, maxTraversals: 2, onExhausted: WorkflowExhaustedAction.Stop },
    ],
  };
  assert.deepEqual(WorkflowGraphValidator.validate(graph, settings), []);
});

test('WorkflowGraphValidator flags unreachable nodes, unbounded cycles, write without check and invalid fallback', () => {
  const settings = fixtureSettings();

  // 1. Unreachable node
  const unreachable: WorkflowGraph = {
    version: 1,
    id: 'unreachable',
    name: 'Недостижимый узел',
    entryNodeId: 'dev',
    nodes: [
      { id: 'dev', kind: WorkflowNodeKind.Agent, label: 'Разработчик', profileId: 'developer', role: AgentRole.Developer, accessMode: 'write' },
      { id: 'chk', kind: WorkflowNodeKind.Check, label: 'Тесты' },
      { id: 'rev', kind: WorkflowNodeKind.Human, label: 'Приёмка', humanKind: WorkflowHumanKind.Review },
      { id: 'orphan', kind: WorkflowNodeKind.Agent, label: 'Лишний', profileId: 'analyst', role: AgentRole.Analyst, accessMode: 'read-only' },
    ],
    edges: [
      { id: 'e1', from: 'dev', to: 'chk', on: WorkflowEdgeTrigger.Pass },
      { id: 'e2', from: 'chk', to: 'rev', on: WorkflowEdgeTrigger.Pass },
    ],
  };
  const unreachableIssues = WorkflowGraphValidator.validate(unreachable, settings);
  assert.ok(unreachableIssues.some(i => i.code === 'UNREACHABLE_NODE' && i.nodeId === 'orphan'));

  // 2. Unbounded cycle
  const unboundedCycle: WorkflowGraph = {
    version: 1,
    id: 'cycle',
    name: 'Бесконечный цикл',
    entryNodeId: 'dev',
    nodes: [
      { id: 'dev', kind: WorkflowNodeKind.Agent, label: 'Разработчик', profileId: 'developer', role: AgentRole.Developer, accessMode: 'write' },
      { id: 'chk', kind: WorkflowNodeKind.Check, label: 'Тесты' },
      { id: 'rev', kind: WorkflowNodeKind.Human, label: 'Приёмка', humanKind: WorkflowHumanKind.Review },
    ],
    edges: [
      { id: 'e1', from: 'dev', to: 'chk', on: WorkflowEdgeTrigger.Pass },
      { id: 'e2', from: 'chk', to: 'rev', on: WorkflowEdgeTrigger.Pass },
      { id: 'e-loop', from: 'chk', to: 'dev', on: WorkflowEdgeTrigger.CheckFailed },
    ],
  };
  const cycleIssues = WorkflowGraphValidator.validate(unboundedCycle, settings);
  assert.ok(cycleIssues.some(i => i.code === 'UNBOUNDED_CYCLE' && i.edgeId === 'e-loop'));

  // 3. Write agent reaching review without a check node
  const noCheck: WorkflowGraph = {
    version: 1,
    id: 'no-check',
    name: 'Запись без проверки',
    entryNodeId: 'dev',
    nodes: [
      { id: 'dev', kind: WorkflowNodeKind.Agent, label: 'Разработчик', profileId: 'developer', role: AgentRole.Developer, accessMode: 'write' },
      { id: 'rev', kind: WorkflowNodeKind.Human, label: 'Приёмка', humanKind: WorkflowHumanKind.Review },
    ],
    edges: [
      { id: 'e1', from: 'dev', to: 'rev', on: WorkflowEdgeTrigger.Pass },
    ],
  };
  const noCheckIssues = WorkflowGraphValidator.validate(noCheck, settings);
  assert.ok(noCheckIssues.some(i => i.code === 'WRITE_WITHOUT_CHECK' && i.nodeId === 'dev'));

  // 4. Read-only role with write access & missing fallback_node
  const badRoleAndFallback: WorkflowGraph = {
    version: 1,
    id: 'bad-role',
    name: 'Ошибки роли и эскалации',
    entryNodeId: 'an',
    nodes: [
      { id: 'an', kind: WorkflowNodeKind.Agent, label: 'Аналитик', profileId: 'analyst', role: AgentRole.Analyst, accessMode: 'write' },
      { id: 'rev', kind: WorkflowNodeKind.Human, label: 'Приёмка', humanKind: WorkflowHumanKind.Review },
    ],
    edges: [
      { id: 'e1', from: 'an', to: 'rev', on: WorkflowEdgeTrigger.Pass, maxTraversals: 1, onExhausted: WorkflowExhaustedAction.FallbackNode },
    ],
  };
  const badIssues = WorkflowGraphValidator.validate(badRoleAndFallback, settings);
  assert.ok(badIssues.some(i => i.code === 'READONLY_ROLE_WRITE_ACCESS' && i.nodeId === 'an'));
  assert.ok(badIssues.some(i => i.code === 'MISSING_FALLBACK_NODE' && i.edgeId === 'e1'));
});

test('WorkflowMigration converts legacy pipeline, routes, PlanReviewer and Local merge into valid WorkflowGraph', () => {
  const cases: AutomationSettings[] = [
    fixtureSettings({ pipeline: ['developer', 'reviewer'] }),
    fixtureSettings({ pipeline: ['analyst', 'plan-reviewer', 'developer', 'tester', 'reviewer'], mergePolicy: MergePolicy.Local }),
    fixtureSettings({
      pipeline: ['developer', 'tester', 'reviewer'],
      pipelineRoutes: [
        { from: 'tester', passTo: 'reviewer', retry: { to: 'developer', limit: 3, exhausted: 'ask' } },
        { from: 'reviewer', passTo: null, retry: { to: 'developer', limit: 2, exhausted: 'stop' } },
      ],
    }),
    fixtureSettings({ pipeline: ['analyst'], checks: [] }),
  ];

  for (const settings of cases) {
    const graph = WorkflowMigration.fromSettings(settings);
    const issues = WorkflowGraphValidator.validate(graph, settings);
    assert.deepEqual(issues, [], `Migrated graph for [${settings.pipeline.join(',')}] should have 0 issues`);
  }

  // Verify local merge creates squash_merge action node
  const localGraph = WorkflowMigration.fromSettings(fixtureSettings({ pipeline: ['developer', 'reviewer'], mergePolicy: MergePolicy.Local }));
  assert.ok(localGraph.nodes.some(n => n.kind === WorkflowNodeKind.Action && n.action === 'squash_merge'));

  // Verify custom retry limit & exhaustion are preserved
  const routedGraph = WorkflowMigration.fromSettings(fixtureSettings({
    pipeline: ['developer', 'tester', 'reviewer'],
    pipelineRoutes: [{ from: 'reviewer', retry: { to: 'developer', limit: 4, exhausted: 'ask' } }],
  }));
  assert.ok(routedGraph.edges.some(e => e.on === WorkflowEdgeTrigger.ChangesRequested && e.maxTraversals === 4 && e.onExhausted === WorkflowExhaustedAction.Ask));
});

test('all WORKFLOW_PRESETS produce valid graphs passing WorkflowGraphValidator', () => {
  const settings = fixtureSettings();
  assert.ok(WORKFLOW_PRESETS.length >= 4);
  for (const preset of WORKFLOW_PRESETS) {
    const graph = preset.build(settings);
    const issues = WorkflowGraphValidator.validate(graph, settings);
    assert.deepEqual(issues, [], `Preset ${preset.id} should pass validation`);
  }
});

test('AutomationSettingsValidator validates and preserves workflowGraph', () => {
  const validator = new AutomationSettingsValidator();
  const base = fixtureSettings();
  const validGraph = WORKFLOW_PRESETS[0].build(base);
  const validated = validator.validate({ ...base, workflowGraph: validGraph });
  assert.equal(validated.workflowGraph?.id, validGraph.id);
  assert.equal(validated.workflowGraph?.nodes.length, validGraph.nodes.length);

  const invalidGraph: WorkflowGraph = {
    version: 1,
    id: 'bad',
    name: 'Bad',
    entryNodeId: 'dev',
    nodes: [
      { id: 'dev', kind: WorkflowNodeKind.Agent, label: 'Dev', profileId: 'developer', role: AgentRole.Developer, accessMode: 'write' },
      { id: 'rev', kind: WorkflowNodeKind.Human, label: 'Review', humanKind: WorkflowHumanKind.Review },
    ],
    edges: [{ id: 'e1', from: 'dev', to: 'rev', on: WorkflowEdgeTrigger.Pass }],
  };
  assert.throws(() => validator.validate({ ...base, workflowGraph: invalidGraph }), /без узла проверки/);
});

test('SAT-94: clarification preset handles a plan, questions, and bounded plan revisions', () => {
  const preset = WORKFLOW_PRESETS.find(item => item.id === 'clarify-task')!;
  const graph = preset.build(fixtureSettings({ maxRevisions: 1 }));
  const now = new Date().toISOString();
  const initial = WorkflowEngine.start(graph, now, { hasPlan: false });
  assert.equal(initial.activeNodeId, 'clarify');
  assert.equal(WorkflowEngine.step(graph, initial, { now, trigger: WorkflowEdgeTrigger.Questions }).outcome, 'waiting_human');
  const review = WorkflowEngine.start(graph, now, { hasPlan: true });
  assert.equal(review.activeNodeId, 'plan-review');
  assert.equal(WorkflowEngine.step(graph, review, { now, trigger: WorkflowEdgeTrigger.Pass }).nextNode?.id, 'accept-plan');
  const revision = WorkflowEngine.step(graph, review, { now, trigger: WorkflowEdgeTrigger.ChangesRequested });
  assert.equal(revision.nextNode?.id, 'clarify');
  const secondReview = WorkflowEngine.step(graph, revision.state, { now, trigger: WorkflowEdgeTrigger.Pass });
  assert.equal(WorkflowEngine.step(graph, secondReview.state, { now, trigger: WorkflowEdgeTrigger.ChangesRequested }).outcome, 'stop_exhausted');
  assert.throws(() => preset.build(fixtureSettings({ agents: [] })), /Аналитика и Ревьюера/);
});

test('SAT-95: regression diagnosis selects a report based on the check result', () => {
  const preset = WORKFLOW_PRESETS.find(item => item.id === 'regression-diagnosis')!;
  assert.throws(() => preset.build(fixtureSettings({ checks: [] })), /команду/);
  const graph = preset.build(fixtureSettings());
  assert.equal(PipelinePolicy.writes(fixtureSettings({ workflowGraph: graph })), false);
  const now = new Date().toISOString();
  const startup = WorkflowEngine.start(graph, now);
  assert.equal(startup.activeNodeId, 'reproduction');
  const checked = WorkflowEngine.step(graph, startup, { now, trigger: WorkflowEdgeTrigger.Pass });
  assert.equal(checked.nextNode?.id, 'diagnostic-check');
  for (const [trigger, report] of [
    [WorkflowEdgeTrigger.Pass, 'diagnosis-passed'],
    [WorkflowEdgeTrigger.CheckFailed, 'diagnosis-failed'],
  ] as const) {
    const result = WorkflowEngine.step(graph, checked.state, { now, trigger });
    assert.equal(result.nextNode?.id, report);
    assert.equal(WorkflowEngine.step(graph, result.state, { now, trigger: WorkflowEdgeTrigger.Pass }).nextNode?.id, 'diagnosis-review');
  }
});

test('SAT-97: branch acceptance checks before reviewing the diff and branches on manual testing', () => {
  const preset = WORKFLOW_PRESETS.find(item => item.id === 'branch-acceptance')!;
  const graph = preset.build(fixtureSettings());
  assert.equal(PipelinePolicy.writes(fixtureSettings({ workflowGraph: graph })), false);
  const now = new Date().toISOString();
  const initial = WorkflowEngine.start(graph, now);
  assert.equal(initial.activeNodeId, 'branch-context');
  assert.equal(WorkflowEngine.step(graph, initial, { now, trigger: WorkflowEdgeTrigger.Questions }).outcome, 'waiting_human');
  const checks = WorkflowEngine.step(graph, initial, { now, trigger: WorkflowEdgeTrigger.Pass });
  assert.equal(checks.nextNode?.id, 'branch-checks');
  const failure = WorkflowEngine.step(graph, checks.state, { now, trigger: WorkflowEdgeTrigger.CheckFailed });
  assert.equal(failure.nextNode?.id, 'branch-check-report');
  assert.equal(WorkflowEngine.step(graph, failure.state, { now, trigger: WorkflowEdgeTrigger.Blocked }).outcome, 'stop_exhausted');
  const diff = WorkflowEngine.step(graph, checks.state, { now, trigger: WorkflowEdgeTrigger.Pass });
  assert.equal(diff.nextNode?.id, 'branch-diff');
  for (const requiresManualTest of [true, false]) {
    const result = WorkflowEngine.step(graph, diff.state, {
      now, trigger: WorkflowEdgeTrigger.Pass, conditionContext: { requiresManualTest },
    });
    assert.equal(result.nextNode?.id, requiresManualTest ? 'branch-manual-review' : 'branch-report');
  }
});

test('SAT-105: graph comparison reports semantic changes and ignores editor positions', async () => {
  const { compareWorkflowGraphs } = await import('../../../shared/automation/workflow-diff.js');
  const graph = WORKFLOW_PRESETS.find(item => item.id === 'clarify-task')!.build(fixtureSettings());
  const changed = structuredClone(graph);
  changed.nodes[0].position = { x: 5, y: 15 };
  assert.deepEqual(compareWorkflowGraphs(graph, changed), []);
  const removed = changed.edges.pop()!;
  changed.nodes[0].label = 'Изменённое условие';
  assert.deepEqual(compareWorkflowGraphs(graph, changed).map(change => [change.key, change.change, change.fields]),
    [['node:' + changed.nodes[0].id, 'changed', ['label']], ['edge:' + removed.id, 'removed', undefined]]);
});

test('SAT-118: Saboteur preset builds, validates, persists and rejects full write access elevation', () => {
  const settings = fixtureSettings({
    saboteurTypecheck: { command: 'node', args: ['scripts/tc.mjs', '{files}'] },
    saboteurTestRun: { command: 'node', args: ['scripts/test.mjs', '{files}'] },
  });
  const preset = WORKFLOW_PRESETS.find(item => item.id === 'saboteur-adversarial')!;
  assert.ok(preset, 'Saboteur preset must exist');
  assert.equal(preset.name, 'Разработка со взломом тестами (Developer → Saboteur → Check)');

  const graph = preset.build(settings);
  assert.deepEqual(WorkflowGraphValidator.validate(graph, settings), []);
  const saboteurNode = graph.nodes.find(n => n.kind === WorkflowNodeKind.Agent && n.role === AgentRole.Saboteur);
  assert.ok(saboteurNode && saboteurNode.kind === WorkflowNodeKind.Agent);
  assert.equal(saboteurNode.accessMode, 'test-write');

  // Round-trip through AutomationSettingsValidator (save & reopen)
  const validator = new AutomationSettingsValidator();
  const validated = validator.validate({ ...settings, workflowGraph: graph });
  assert.equal(validated.workflowGraph?.id, 'preset-saboteur-adversarial');
  assert.deepEqual(validated.saboteurTypecheck, settings.saboteurTypecheck);
  assert.deepEqual(validated.saboteurTestRun, settings.saboteurTestRun);

  // Reject full write elevation for Saboteur
  const elevated = structuredClone(graph);
  const elevatedNode = elevated.nodes.find(n => n.kind === WorkflowNodeKind.Agent && n.role === AgentRole.Saboteur)!;
  if (elevatedNode.kind === WorkflowNodeKind.Agent) elevatedNode.accessMode = 'write';
  const issues = WorkflowGraphValidator.validate(elevated, settings);
  assert.ok(issues.some(i => i.code === 'READONLY_ROLE_WRITE_ACCESS'));

  // Reject saboteurTypecheck/saboteurTestRun without {files}
  assert.throws(() => validator.validate({ ...settings, saboteurTypecheck: { command: 'npm', args: ['run', 'typecheck'] } }), /\{files\}/);
  assert.throws(() => validator.validate({ ...settings, saboteurTestRun: { command: 'npm', args: ['test'] } }), /\{files\}/);

  // Preflight requires both commands when graph contains Saboteur
  const missingBoth = PipelinePolicy.saboteurConfigurationProblems(fixtureSettings({ workflowGraph: graph }));
  assert.equal(missingBoth.length, 2);
  assert.ok(missingBoth.some(m => m.includes('saboteurTypecheck')));
  assert.ok(missingBoth.some(m => m.includes('saboteurTestRun')));

  // Old settings without Saboteur continue to validate cleanly
  const legacyValidated = validator.validate(fixtureSettings());
  assert.equal(legacyValidated.saboteurTypecheck, undefined);
  assert.equal(legacyValidated.saboteurTestRun, undefined);
});

test('S1: WORKFLOW_PRESETS order, graphs, versions, legacy fromSettings and explicit workflowGraph match baseline', () => {
  const baselinePath = path.resolve(import.meta.dirname, '__fixtures__/workflow-migration.baseline.json');
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as {
    presetIds: string[];
    presets: Record<string, { graph: WorkflowGraph; version: string }>;
    legacyCases: Record<string, WorkflowGraph>;
  };

  const base = fixtureSettings({
    saboteurTypecheck: { command: 'node', args: ['tc.mjs', '{files}'] },
    saboteurTestRun: { command: 'node', args: ['test.mjs', '{files}'] },
  });

  // SAT-131 added `router-branch`, SAT-99 added `market-research`: the pinned catalog has 16 entries.
  assert.equal(WORKFLOW_PRESETS.length, 16);
  assert.deepEqual(WORKFLOW_PRESETS.map((p) => p.id), baseline.presetIds);

  for (const preset of WORKFLOW_PRESETS) {
    const graph = preset.build(base);
    assert.deepEqual(graph, baseline.presets[preset.id].graph, `Preset ${preset.id} graph must match baseline`);
    assert.equal(WorkflowEngine.version(graph), baseline.presets[preset.id].version, `Preset ${preset.id} version must match baseline`);
  }

  assert.deepEqual(WorkflowMigration.fromSettings(base), baseline.legacyCases.basic);
  assert.deepEqual(
    WorkflowMigration.fromSettings({
      ...base,
      pipeline: ['analyst', 'plan-reviewer', 'developer', 'tester', 'reviewer'],
      mergePolicy: MergePolicy.Local,
    }),
    baseline.legacyCases.localFull,
  );
  assert.deepEqual(
    WorkflowMigration.fromSettings({
      ...base,
      pipeline: ['developer', 'tester', 'reviewer'],
      pipelineRoutes: [
        { from: 'tester', passTo: 'reviewer', retry: { to: 'developer', limit: 3, exhausted: 'ask' } },
        { from: 'reviewer', passTo: null, retry: { to: 'developer', limit: 2, exhausted: 'stop' } },
      ],
    }),
    baseline.legacyCases.customRoutes,
  );

  // Explicit workflowGraph overrides legacy pipeline
  const explicitGraph = WORKFLOW_PRESETS[0].build(base);
  const resolvedExplicit = WorkflowEngine.resolveGraph({ ...base, workflowGraph: explicitGraph });
  assert.deepEqual(resolvedExplicit, explicitGraph);
  assert.equal(WorkflowEngine.version(resolvedExplicit), baseline.presets[WORKFLOW_PRESETS[0].id].version);

  const resolvedLegacy = WorkflowEngine.resolveGraph(base);
  assert.deepEqual(resolvedLegacy, baseline.legacyCases.basic);
});

test('context mode is an explicit node property with three valid values', () => {
  const settings = { ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/project',
    connections: [{ id: 'native', label: 'Native CLI', kind: 'native' as const, supportsImages: false }],
    agents: [{ id: 'dev', role: 'developer' as const, runner: 'codex' as const, connectionId: 'native', model: 'm', instructions: '' }],
    pipeline: ['dev'], checks: [{ command: 'npm', args: ['test'] }] };
  const graph = (contextMode?: string) => ({ version: 1 as const, id: 'g', name: 'Graph', entryNodeId: 'n1',
    nodes: [{ id: 'n1', kind: 'agent' as const, label: 'Разработчик', position: { x: 0, y: 0 }, profileId: 'dev',
      role: 'developer' as const, accessMode: 'write' as const, ...(contextMode ? { contextMode } : {}) }],
    edges: [], policies: { requireCheckAfterWrite: false, requireCycleLimits: true } });
  for (const mode of ['fresh', 'continue', 'blind']) {
    const sanitized = WorkflowGraphValidator.sanitize(graph(mode) as never) as { nodes: { contextMode?: string }[] };
    assert.equal(sanitized.nodes[0].contextMode, mode, mode + ' survives sanitizing');
  }
  const clean = WorkflowGraphValidator.sanitize(graph() as never) as { nodes: { contextMode?: string }[] };
  assert.equal(clean.nodes[0].contextMode, undefined, 'the default is not stored');
  const issues = WorkflowGraphValidator.validate(graph('stale') as never, settings as never);
  assert.equal(issues.some(issue => issue.code === 'INVALID_CONTEXT_MODE'), true, 'an unknown mode is rejected');
  const okIssues = WorkflowGraphValidator.validate(graph('continue') as never, settings as never);
  assert.equal(okIssues.some(issue => issue.code === 'INVALID_CONTEXT_MODE'), false);
});

test('complexity route preset branches on the router decision and stays valid without a router', () => {
  const settings = { ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/project',
    connections: [{ id: 'native', label: 'Native CLI', kind: 'native' as const, supportsImages: false }],
    agents: ['router', 'analyst', 'plan-reviewer', 'developer', 'saboteur', 'reviewer'].map(role => ({
      id: role, role: role as never, runner: 'codex' as const, connectionId: 'native', model: 'm', instructions: '',
    })),
    pipeline: [], checks: [{ command: 'npm', args: ['test'] }] };
  const preset = WORKFLOW_PRESETS.find(entry => entry.id === 'complexity-route');
  assert.ok(preset, 'the preset is registered');
  const graph = preset!.build(settings as never);
  assert.equal(graph.entryNodeId, 'cx-router', 'the router evaluates complexity first');
  const condition = graph.nodes.find(node => node.id === 'cx-complex');
  assert.ok(condition && condition.kind === 'condition', 'the branch is a condition node');
  assert.deepEqual((condition as { condition: unknown }).condition, { field: 'complexity', op: 'eq', value: 'complex' });
  assert.equal(graph.edges.some(edge => edge.from === 'cx-complex' && edge.on === 'true'), true, 'complex arm exists');
  assert.equal(graph.edges.some(edge => edge.from === 'cx-complex' && edge.on === 'false'), true, 'simple arm exists');
  assert.deepEqual(WorkflowGraphValidator.validate(graph, settings as never), [], 'the branching graph is valid');
  assert.equal(graph.nodes.filter(node => node.kind === 'agent' && (node as { role: string }).role === 'developer').length, 1,
    'both arms reuse one developer node instead of duplicating it');

  const withoutRouter = { ...settings, agents: settings.agents.filter(agent => agent.role !== 'router') };
  const flat = preset!.build(withoutRouter as never);
  assert.equal(flat.entryNodeId, 'cx-dev', 'without a router the route starts at the developer');
  assert.deepEqual(WorkflowGraphValidator.validate(flat, withoutRouter as never), []);
});

test('three user presets keep the source map, planning gate and project checks with or without plan critics', () => {
  assert.deepEqual(TASK_PRESETS.map(item => item.name), ['Фича', 'Задача', 'Баг']);
  for (const includeCritics of [true, false]) {
    const settings = fixtureSettings();
    if (!includeCritics) settings.agents = settings.agents.filter(a => a.role !== 'plan-reviewer');
    const original = structuredClone(settings);
    for (const preset of TASK_PRESETS) {
      const graph = preset.build(settings);
      const issues = WorkflowGraphValidator.validate(graph, settings).filter(i => i.severity === 'error');
      assert.deepEqual(issues, [], preset.name + JSON.stringify(issues));
      const validated = new AutomationSettingsValidator().validate({ ...settings, workflowGraph: graph });
      assert.equal(validated.workflowGraph?.id, graph.id);
      const analyst = graph.nodes.find(n => n.id === graph.entryNodeId);
      const planner = graph.nodes.find(n => n.id === 'rp-dev-plan');
      const writer = graph.nodes.find(n => n.id === 'rp-dev-exec');
      assert.ok(analyst?.kind === 'agent' && analyst.requireCodeMap);
      assert.ok(planner?.kind === 'agent' && planner.accessMode === 'read-only');
      assert.ok(writer?.kind === 'agent' && writer.accessMode === 'write' && writer.contextMode === 'continue');
      assert.equal(planner.profileId, writer.profileId);
      assert.equal(planner.planRounds, preset.id === 'feature' ? 3 : 2);
      const count = includeCritics ? ({feature: 3, task: 1, bug: 0})[preset.id as 'feature'|'task'|'bug'] : 0;
      assert.equal(planner.minPlanReviews, count);
      if (!count) assert.match(taskPresetSummary(graph), /без внешнего ревью/);
      const path: string[] = [];
      let id: string | undefined = graph.entryNodeId;
      while (id) {
        assert.ok(!path.includes(id), 'No cycle on success');
        path.push(id);
        id = graph.edges.find(e => e.from === id && e.on === 'pass')?.to;
      }
      assert.equal(path.filter(n => n.startsWith('rp-critic-')).length, count);
      assert.deepEqual(path.slice(-3), preset.id === 'bug'
        ? ['rp-dev-exec', 'rp-check', 'rp-review'] : ['rp-check', 'rp-reviewer', 'rp-review']);
    }
    assert.deepEqual(settings, original);
  }
});
