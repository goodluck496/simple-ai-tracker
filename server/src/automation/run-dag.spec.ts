import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentRole, DEFAULT_AUTOMATION_SETTINGS, ProviderKind, RunnerId, type AutomationSettings } from '../../../shared/automation/contracts.js';
import { WorkflowEdgeTrigger, WorkflowNodeKind, type WorkflowGraph } from '../../../shared/automation/workflow-graph.js';
import { RunDagService } from './run-dag.service.js';

test('RunDagService.resolveDagFinalTarget follows workflowGraph past check node to reviewer stage', () => {
  const graph: WorkflowGraph = {
    version: 1,
    id: 'preset-feature',
    name: 'Feature',
    entryNodeId: 'rp-analyst',
    nodes: [
      { id: 'rp-analyst', kind: WorkflowNodeKind.Agent, label: 'Analyst', role: AgentRole.Analyst, profileId: 'p-analyst', accessMode: 'read-only', position: { x: 0, y: 0 } },
      { id: 'rp-dev-plan', kind: WorkflowNodeKind.Agent, label: 'Plan', role: AgentRole.Developer, profileId: 'p-dev', accessMode: 'read-only', position: { x: 100, y: 0 } },
      { id: 'rp-dev-exec', kind: WorkflowNodeKind.Agent, label: 'Exec', role: AgentRole.Developer, profileId: 'p-dev', accessMode: 'write', position: { x: 200, y: 0 } },
      { id: 'rp-check', kind: WorkflowNodeKind.Check, label: 'Checks', position: { x: 300, y: 0 } },
      { id: 'rp-reviewer', kind: WorkflowNodeKind.Agent, label: 'Reviewer', role: AgentRole.Reviewer, profileId: 'p-reviewer', accessMode: 'read-only', position: { x: 400, y: 0 } },
    ],
    edges: [
      { id: 'e1', from: 'rp-analyst', to: 'rp-dev-plan', on: WorkflowEdgeTrigger.Pass },
      { id: 'e2', from: 'rp-dev-plan', to: 'rp-dev-exec', on: WorkflowEdgeTrigger.Pass },
      { id: 'e3', from: 'rp-dev-exec', to: 'rp-check', on: WorkflowEdgeTrigger.Pass },
      { id: 'e4', from: 'rp-check', to: 'rp-reviewer', on: WorkflowEdgeTrigger.Pass },
    ],
  };

  const settings: AutomationSettings = {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    connections: [{ id: 'c1', label: 'C1', kind: ProviderKind.Native, supportsImages: false }],
    agents: [
      { id: 'p-dev', role: AgentRole.Developer, runner: RunnerId.Codex, model: 'gpt-5', connectionId: 'c1', instructions: '' },
      { id: 'p-reviewer', role: AgentRole.Reviewer, runner: RunnerId.Codex, model: 'gpt-5', connectionId: 'c1', instructions: '' },
      { id: 'p-analyst', role: AgentRole.Analyst, runner: RunnerId.Codex, model: 'gpt-5', connectionId: 'c1', instructions: '' },
      { id: 'p-extra-analyst', role: AgentRole.Analyst, runner: RunnerId.Codex, model: 'gpt-5', connectionId: 'c1', instructions: '' },
    ],
    pipeline: ['p-dev', 'p-reviewer', 'p-analyst', 'p-extra-analyst'],
    workflowGraph: graph,
  };

  const target = RunDagService.resolveDagFinalTarget(settings, 2);
  assert.deepEqual(target, { stage: 1, activeNodeId: 'rp-reviewer' });
});
