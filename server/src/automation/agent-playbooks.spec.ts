import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentRole } from '../../../shared/automation/contracts.js';
import { AgentPlaybooks } from '../../../shared/automation/agent-playbooks.js';
import { WorkflowEdgeTrigger, WorkflowNodeKind, WorkflowNodeStatus, type WorkflowGraph } from '../../../shared/automation/workflow-graph.js';
import { WorkflowGraphValidator } from '../../../shared/automation/workflow-validator.js';

test('AgentPlaybooks provides default micro-graphs for roles and expands WorkOrder plan steps', () => {
  const devPlaybook = AgentPlaybooks.defaultForRole(AgentRole.Developer, 'dev-1');
  assert.ok(devPlaybook.nodes.length >= 4);
  assert.ok(devPlaybook.nodes.some(n => n.id === AgentPlaybooks.PLAN_EXECUTION_NODE_ID));

  const plan = `# План\n1. Добавить схему данных\n2. Написать валидатор\n3. Покрыть тестами`;
  const expanded = AgentPlaybooks.expandPlanSteps(devPlaybook, plan, ['S1'], true);
  assert.equal(expanded.planStepCount, 3);
  assert.equal(expanded.completedStepCount, 1);
  assert.ok(expanded.graph.nodes.some(n => n.id === 'plan-s1'));
  assert.ok(expanded.graph.nodes.some(n => n.id === 'plan-s2'));
  assert.ok(expanded.graph.nodes.some(n => n.id === 'plan-s3'));
  assert.equal(expanded.state?.activeNodeId, 'plan-s2');
  assert.equal(expanded.state?.nodeStatus, WorkflowNodeStatus.Pulsing);
});

test('WorkflowGraphValidator.sanitize preserves nested agent subGraph', () => {
  const sub = AgentPlaybooks.defaultForRole(AgentRole.Developer, 'dev-1');
  const macro: WorkflowGraph = {
    version: 1,
    id: 'macro',
    name: 'Макро',
    entryNodeId: 'dev',
    nodes: [
      { id: 'dev', kind: WorkflowNodeKind.Agent, label: 'Dev', profileId: 'dev-1', role: AgentRole.Developer, accessMode: 'write', subGraph: sub },
      { id: 'chk', kind: WorkflowNodeKind.Check, label: 'Check' },
    ],
    edges: [{ id: 'e1', from: 'dev', to: 'chk', on: WorkflowEdgeTrigger.Pass }],
  };
  const sanitized = WorkflowGraphValidator.sanitize(macro);
  const dev = sanitized.nodes[0];
  assert.equal(dev.kind, WorkflowNodeKind.Agent);
  assert.equal(dev.subGraph?.nodes.length, sub.nodes.length);
});
