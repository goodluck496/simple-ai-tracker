import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AgentRole,
  DEFAULT_AUTOMATION_SETTINGS,
  ProviderKind,
  type AutomationSettings,
} from '../../../shared/automation/contracts.js';
import { WorkflowNodeKind, type WorkflowGraph } from '../../../shared/automation/workflow-graph.js';
import { WorkflowRetarget, WorkflowRetargetMode } from '../../../shared/automation/workflow-retarget.js';
import { WorkflowLibrary } from '../../../shared/automation/workflow-library.js';

function graph(id: string, profileIds: string[]): WorkflowGraph {
  const nodes = profileIds.map((profileId, index) => ({
    id: `node-${index + 1}`, kind: WorkflowNodeKind.Agent, label: `Этап ${index + 1}`,
    profileId, role: AgentRole.Developer, accessMode: 'write' as const, position: { x: index * 100, y: 0 },
  }));
  const check = {
    id: 'check-1', kind: WorkflowNodeKind.Check, label: 'Проверки', position: { x: nodes.length * 100, y: 0 },
    commands: [{ command: 'npm', args: ['test'] }],
  };
  const chain = [...nodes.map(node => node.id), check.id];
  return {
    version: 1, id, name: `Граф ${id}`, entryNodeId: chain[0],
    nodes: [...nodes, check],
    edges: chain.slice(1).map((to, index) => ({ id: `edge-${index + 1}`, from: chain[index], to, on: 'pass' as const })),
  };
}

function settings(): AutomationSettings {
  return {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    connections: [
      { id: 'native', label: 'Codex CLI', kind: ProviderKind.Native, supportsImages: false },
      { id: 'dsh', label: 'DeepSeek Harness', kind: ProviderKind.Native, supportsImages: false },
      { id: 'api', label: 'DeepSeek API', kind: ProviderKind.OpenAICompatible, baseUrl: 'https://api.deepseek.com', supportsImages: false },
    ],
    agents: [
      { id: 'dev', role: AgentRole.Developer, runner: 'codex', connectionId: 'native', model: 'gpt-5', instructions: '' },
      { id: 'rev', role: AgentRole.Reviewer, runner: 'codex', connectionId: 'native', model: 'gpt-5', instructions: '' },
    ],
    pipeline: ['dev', 'rev'],
  };
}

test('retarget reuse rewrites the referenced profiles and reports affected graphs', () => {
  const base = settings();
  base.workflowGraph = graph('live', ['dev']);
  base.workflowGraphs = [{ id: 'graph-saved', name: 'Сохранённый', savedAt: '2026-01-01T00:00:00.000Z', graph: graph('saved', ['dev']) }];
  const plan = WorkflowRetarget.plan(base, graph('copy', ['dev', 'rev']), {
    connectionId: 'dsh', runner: 'deepseek-harness', model: 'freellmapi/auto', mode: WorkflowRetargetMode.Reuse,
  }, { graphId: 'graph-copy', graphName: 'Копия' });
  assert.deepEqual(plan.issues, []);
  assert.deepEqual(plan.changes.map(change => change.profileId), ['dev', 'rev']);
  assert.deepEqual(plan.changes[0].after, { connectionId: 'dsh', runner: 'deepseek-harness', model: 'freellmapi/auto' });
  assert.deepEqual(plan.changes[0].before, { connectionId: 'native', runner: 'codex', model: 'gpt-5' });
  assert.deepEqual(plan.sharedWith, ['Сохранённый', 'текущий граф проекта']);
  assert.equal(plan.graph.id, 'graph-copy');
  assert.equal(plan.graph.name, 'Копия');
  const applied = WorkflowRetarget.apply(base, plan);
  assert.equal(applied.agents.find(agent => agent.id === 'dev')?.connectionId, 'dsh');
  assert.equal(base.agents[0].connectionId, 'native', 'the input settings object stays untouched');
});

test('retarget clone creates per-graph profiles and rewrites node references only in the copy', () => {
  const base = settings();
  const original = graph('copy', ['dev']);
  base.workflowGraph = graph('live', ['dev']);
  const ids = ['agent-clone-1'];
  const plan = WorkflowRetarget.plan(base, original, {
    connectionId: 'dsh', runner: 'deepseek-harness', mode: WorkflowRetargetMode.Clone,
  }, { id: () => ids.shift()! });
  assert.deepEqual(plan.issues, []);
  assert.equal(plan.changes[0].clonedProfileId, 'agent-clone-1');
  assert.deepEqual(WorkflowRetarget.profileIds(plan.graph), ['agent-clone-1']);
  assert.deepEqual(WorkflowRetarget.profileIds(original), ['dev'], 'the source graph keeps its references');
  assert.deepEqual(plan.sharedWith, [], 'clone mode isolates the copy');
  const applied = WorkflowRetarget.apply(base, plan);
  const clone = applied.agents.find(agent => agent.id === 'agent-clone-1');
  assert.equal(clone?.runner, 'deepseek-harness');
  assert.equal(clone?.model, 'gpt-5', 'the model is kept when no override is given');
  assert.equal(applied.agents.find(agent => agent.id === 'dev')?.connectionId, 'native');
});

test('retarget surfaces incompatible runners, unknown connections and empty graphs', () => {
  const base = settings();
  const incompatible = WorkflowRetarget.plan(base, graph('copy', ['dev']), {
    connectionId: 'api', runner: 'codex', mode: WorkflowRetargetMode.Reuse,
  });
  assert.match(incompatible.issues.join(' '), /несовместим/);
  const missing = WorkflowRetarget.plan(base, graph('copy', ['dev']), {
    connectionId: 'missing', mode: WorkflowRetargetMode.Reuse,
  });
  assert.match(missing.issues.join(' '), /подключение/i);
  const empty = WorkflowRetarget.plan(base, {
    version: 1, id: 'check-only', name: 'Проверки', entryNodeId: 'c1',
    nodes: [{ id: 'c1', kind: WorkflowNodeKind.Check, label: 'Проверки', position: { x: 0, y: 0 } }], edges: [],
  }, { connectionId: 'dsh', mode: WorkflowRetargetMode.Reuse });
  assert.match(empty.issues.join(' '), /нет агентских блоков/);
  const unknownProfile = WorkflowRetarget.plan(base, graph('copy', ['ghost']), {
    connectionId: 'dsh', mode: WorkflowRetargetMode.Reuse,
  });
  assert.match(unknownProfile.issues.join(' '), /не найден/);
  assert.throws(() => WorkflowRetarget.apply(base, incompatible), /несовместим/);
  const longModel = WorkflowRetarget.plan(base, graph('copy', ['dev']), {
    connectionId: 'dsh', model: 'x'.repeat(201), mode: WorkflowRetargetMode.Reuse,
  });
  assert.match(longModel.issues.join(' '), /200/);
});

test('retargeted graph can be stored in the library and applied later', () => {
  const base = settings();
  const plan = WorkflowRetarget.plan(base, graph('copy', ['dev']), {
    connectionId: 'dsh', runner: 'deepseek-harness', mode: WorkflowRetargetMode.Clone,
  }, { id: () => 'agent-clone-9' });
  const withProfiles = WorkflowRetarget.apply(base, plan);
  const stored = WorkflowLibrary.save(withProfiles, 'DeepSeek-версия', plan.graph, { id: 'graph-dsh' });
  assert.deepEqual(WorkflowRetarget.profileIds(WorkflowLibrary.graphOf(stored, 'graph-dsh')), ['agent-clone-9']);
  assert.equal(stored.agents.find(agent => agent.id === 'agent-clone-9')?.connectionId, 'dsh');
});
