import assert from 'node:assert/strict';
import { it } from 'node:test';
import { AgentRole, DEFAULT_AUTOMATION_SETTINGS, ProviderKind, RunnerId } from '../../../shared/automation/contracts.js';
import { launchSettings } from '../../../shared/automation/launch-settings.js';
import { PipelinePolicy } from '../../../shared/automation/pipeline-policy.js';
import type { AgentWorkflowNode, WorkflowGraph } from '../../../shared/automation/workflow-graph.js';
import { AutomationSettingsValidator } from './settings.js';

function agent(id: string, profileId = id): AgentWorkflowNode {
  return { id, profileId, label: id, kind: 'agent', role: 'analyst', accessMode: 'read-only' };
}

const graph: WorkflowGraph = {
  id: 'graph', version: 1, name: 'Analysis', entryNodeId: 'start',
  nodes: [
    agent('detached'), agent('again', 'start'), agent('fallback'), agent('start'),
    { id: 'fork', kind: 'parallel', label: 'Fork', branchNodeIds: ['left', 'right'], joinNodeId: 'join' },
    agent('left'), agent('right'), { id: 'join', kind: 'join', label: 'Join', mode: 'all' },
    agent('final'),
  ],
  edges: [
    { id: 'a', from: 'start', to: 'fork', on: 'pass', fallbackNodeId: 'fallback' },
    { id: 'b', from: 'join', to: 'again', on: 'pass' },
    { id: 'c', from: 'again', to: 'start', on: 'changes_requested' },
    { id: 'd', from: 'again', to: 'final', on: 'pass' },
  ],
};

it('SAT-154 indexes reachable profiles once across forks, fallback and cycles, independent of old stages', () => {
  for (const pipeline of [[], ['detached']]) {
    const settings = { ...DEFAULT_AUTOMATION_SETTINGS, pipeline, workflowGraph: graph,
      pipelineRoutes: [{ from: 'detached', passTo: null }] };
    const before = structuredClone(settings);
    const run = launchSettings(settings);
    assert.deepEqual(run.pipeline, ['start', 'fallback', 'left', 'right', 'final']);
    assert.deepEqual(run.pipelineRoutes, []);
    assert.deepEqual(settings, before);
  }
});

it('SAT-154 keeps legacy routes and never silently substitutes a missing library graph', () => {
  const settings = { ...DEFAULT_AUTOMATION_SETTINGS, workflowGraph: undefined, pipeline: ['legacy'] };
  assert.deepEqual(launchSettings(settings), settings);
  assert.throws(() => launchSettings(settings, 'saved:deleted'), /недоступен/);
});

it('allows task and feature presets where read-only developer planner precedes plan-reviewer critics', () => {
  const settings = {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    repositoryPath: '/fixture',
    connections: [{ id: 'n', label: 'Native', kind: ProviderKind.Native, supportsImages: false }],
    agents: [AgentRole.Analyst, AgentRole.PlanReviewer, AgentRole.Developer, AgentRole.Reviewer].map(role => ({
      id: role, role, runner: RunnerId.Codex, connectionId: 'n', model: 'fixture', instructions: '',
    })),
    pipeline: [AgentRole.Analyst, AgentRole.PlanReviewer, AgentRole.Developer, AgentRole.Reviewer],
    checks: [{ command: 'npm', args: ['test'] }],
  };
  for (const preset of ['task', 'feature']) {
    const run = launchSettings(settings, preset);
    assert.deepEqual(PipelinePolicy.configurationProblems(run), []);
    assert.doesNotThrow(() => new AutomationSettingsValidator().validate(run));
  }
});
