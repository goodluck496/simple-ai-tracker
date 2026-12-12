import assert from 'node:assert/strict';
import test from 'node:test';
import { AGENT_ROLES, AgentRole, DEFAULT_AUTOMATION_SETTINGS } from '../../../shared/automation/contracts.js';
import { routerBranchPreset } from '../../../shared/automation/migrations/presets-router-branch.js';
import { TaskRouting } from '../../../shared/automation/task-routing.js';
import { WorkflowEngine } from '../../../shared/automation/workflow-engine.js';
import {
  WorkflowConditionField,
  WorkflowConditionOp,
  WorkflowEdgeTrigger,
  WorkflowNodeKind,
  type WorkflowGraph,
} from '../../../shared/automation/workflow-graph.js';

const routerStage = 0;

/** A complete team, otherwise the preset cannot build its UI and architecture arms. */
function teamFixture(options: { withoutRouter?: boolean } = {}) {
  const roles = options.withoutRouter ? AGENT_ROLES.filter(role => role !== AgentRole.Router) : AGENT_ROLES;
  return {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    connections: [{ id: 'n', label: 'Native', kind: 'native' as const, supportsImages: true }],
    agents: roles.map(role => ({ id: role, role, runner: 'codex' as const, connectionId: 'n', model: 'fixture', instructions: '' })),
    pipeline: ['developer', 'reviewer'],
    checks: [{ command: 'npm', args: ['test'] }],
  };
}

const settings = teamFixture();

const decision = (extra: Record<string, unknown> = {}) => JSON.stringify({
  version: 1, complexity: 'simple', risk: 'low', uncertainty: 'low',
  reason: 'Small edit of existing source without UI.',
  brief: { goal: 'Edit', scope: 'One file', criteria: [{ id: 'AC-1', requirement: 'Test is green', method: 'unit' }] },
  assignments: [], ...extra,
});

test('SAT-131: router flags are validated and default from complexity for old decisions', () => {
  const simple = TaskRouting.parse(decision(), settings, routerStage);
  assert.equal(simple.needsArchitecture, false);
  assert.equal(simple.needsDesign, false);
  const complex = TaskRouting.parse(decision({ complexity: 'complex' }), settings, routerStage);
  assert.equal(complex.needsArchitecture, true);
  assert.equal(complex.needsDesign, true);
  const explicit = TaskRouting.parse(decision({ needsArchitecture: true, needsDesign: false }), settings, routerStage);
  assert.deepEqual([explicit.needsArchitecture, explicit.needsDesign], [true, false]);
});

test('SAT-131: a non-boolean branch flag is rejected instead of being silently defaulted', () => {
  assert.throws(() => TaskRouting.parse(decision({ needsDesign: 'yes' }), settings, routerStage), /Invalid router decision/);
  assert.throws(() => TaskRouting.parse(decision({ needsArchitecture: 1 }), settings, routerStage), /Invalid router decision/);
});

test('SAT-131: the router preset exposes both branch conditions on the new fields', () => {
  const graph: WorkflowGraph = routerBranchPreset.build(settings);
  const ui = graph.nodes.find(node => node.id === 'rb-needs-ui');
  const arch = graph.nodes.find(node => node.id === 'rb-needs-arch');
  assert.equal(ui?.kind, WorkflowNodeKind.Condition);
  assert.deepEqual((ui as { condition?: unknown }).condition,
    { field: WorkflowConditionField.NeedsDesign, op: WorkflowConditionOp.Truthy });
  assert.deepEqual((arch as { condition?: unknown }).condition,
    { field: WorkflowConditionField.NeedsArchitecture, op: WorkflowConditionOp.Truthy });
});

test('SAT-131: the analyst leaves either to the designer or straight to the developer', () => {
  const graph = routerBranchPreset.build(settings);
  const outgoing = graph.edges.filter(edge => edge.from === 'rb-analyst');
  const toDesigner = WorkflowEngine.selectEdge(outgoing, WorkflowEdgeTrigger.Expr, { needsDesign: true });
  const toDeveloper = WorkflowEngine.selectEdge(outgoing, WorkflowEdgeTrigger.Expr, { needsDesign: false });
  assert.equal(toDesigner?.to, 'rb-designer');
  assert.equal(toDeveloper?.to, 'rb-dev');
});

test('SAT-131: simple non-UI task skips analyst and designer arms', () => {
  const graph = routerBranchPreset.build(settings);
  const started = WorkflowEngine.start(graph, '2026-12-12T00:00:00.000Z', { needsDesign: false, needsArchitecture: false });
  assert.equal(started.activeNodeId, 'rb-router');
  // No UI -> the UI condition sends the run to the architecture condition.
  assert.equal(graph.edges.find(edge => edge.from === 'rb-needs-ui' && edge.on === WorkflowEdgeTrigger.False)?.to, 'rb-needs-arch');
  // No architecture either -> straight to the developer.
  assert.equal(graph.edges.find(edge => edge.from === 'rb-needs-arch' && edge.on === WorkflowEdgeTrigger.False)?.to, 'rb-dev');
});

test('SAT-131: the UI arm keeps analyst and designer before the developer', () => {
  const graph = routerBranchPreset.build(settings);
  assert.equal(graph.edges.find(edge => edge.from === 'rb-needs-ui' && edge.on === WorkflowEdgeTrigger.True)?.to, 'rb-analyst');
  assert.equal(graph.edges.find(edge => edge.from === 'rb-designer' && edge.on === WorkflowEdgeTrigger.Pass)?.to, 'rb-dev');
});

test('SAT-131: absent branch flags keep the full route instead of skipping a stage', () => {
  const graph = routerBranchPreset.build(settings);
  const outgoing = graph.edges.filter(edge => edge.from === 'rb-analyst');
  // Without routing context the flags read as `true`, so the analyst keeps the designer stage.
  assert.equal(WorkflowEngine.selectEdge(outgoing, WorkflowEdgeTrigger.Expr, {})?.to, 'rb-designer');
});

test('SAT-131: a team without a router still has a usable developer entry', () => {
  const withoutRouter = teamFixture({ withoutRouter: true });
  const graph = routerBranchPreset.build(withoutRouter);
  assert.equal(graph.entryNodeId, 'rb-dev');
  assert.ok(graph.edges.some(edge => edge.from === 'rb-dev' && edge.to === 'rb-check'));
});
