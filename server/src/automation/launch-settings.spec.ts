import assert from 'node:assert/strict';
import { it } from 'node:test';
import { DEFAULT_AUTOMATION_SETTINGS } from '../../../shared/automation/contracts.js';
import { launchSettings } from '../../../shared/automation/launch-settings.js';
import type { AgentWorkflowNode, WorkflowGraph } from '../../../shared/automation/workflow-graph.js';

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
