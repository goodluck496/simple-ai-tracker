import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AgentRole,
  DEFAULT_AUTOMATION_SETTINGS,
  ProviderKind,
  type AutomationSettings,
} from '../../../shared/automation/contracts.js';
import {
  WorkflowNodeKind,
  WORKFLOW_LIBRARY_LIMITS,
  type WorkflowGraph,
} from '../../../shared/automation/workflow-graph.js';
import { WorkflowLibrary } from '../../../shared/automation/workflow-library.js';

function graph(id: string, profileIds: string[] = ['dev']): WorkflowGraph {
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
    connections: [{ id: 'native', label: 'Native', kind: ProviderKind.Native, supportsImages: false }],
    agents: [{ id: 'dev', role: AgentRole.Developer, runner: 'codex', connectionId: 'native', model: 'm', instructions: '' }],
    pipeline: ['dev'],
  };
}

test('library saves a graph copy and keeps the live workflow graph untouched', () => {
  const base = settings();
  const live = graph('live');
  base.workflowGraph = live;
  const next = WorkflowLibrary.save(base, '  Мой граф  ', live, { id: 'graph-1', now: '2026-01-01T00:00:00.000Z' });
  assert.equal(base.workflowGraphs, undefined, 'the input settings object is not mutated');
  assert.deepEqual(next.workflowGraph, live);
  assert.equal(next.workflowGraphs?.length, 1);
  assert.equal(next.workflowGraphs?.[0].name, 'Мой граф');
  assert.equal(next.workflowGraphs?.[0].savedAt, '2026-01-01T00:00:00.000Z');
  assert.notEqual(next.workflowGraphs?.[0].graph, live, 'the saved graph is a sanitized copy');
});

test('library rejects empty, duplicate and overlong names and respects the graph limit', () => {
  let current = WorkflowLibrary.save(settings(), 'Первый', graph('a'), { id: 'graph-1' });
  assert.throws(() => WorkflowLibrary.save(current, '   ', graph('b'), { id: 'graph-2' }), /название графа/i);
  assert.throws(() => WorkflowLibrary.save(current, 'первый', graph('b'), { id: 'graph-2' }), /уже есть/);
  assert.throws(() => WorkflowLibrary.save(current, 'x'.repeat(WORKFLOW_LIBRARY_LIMITS.maxNameLength + 1), graph('b'),
    { id: 'graph-2' }), /не длиннее/);
  for (let index = 2; index <= WORKFLOW_LIBRARY_LIMITS.maxGraphs; index += 1) {
    current = WorkflowLibrary.save(current, `Граф ${index}`, graph(`g${index}`), { id: `graph-${index}` });
  }
  assert.throws(() => WorkflowLibrary.save(current, 'Переполнение', graph('overflow'), { id: 'graph-overflow' }),
    /удалите ненужный/);
});

test('library renames, duplicates and removes entries without touching neighbours', () => {
  let current = WorkflowLibrary.save(settings(), 'Первый', graph('a'), { id: 'graph-1' });
  current = WorkflowLibrary.save(current, 'Второй', graph('b'), { id: 'graph-2' });
  current = WorkflowLibrary.rename(current, 'graph-2', '  Второй переименованный ');
  assert.deepEqual(current.workflowGraphs?.map(entry => entry.name), ['Первый', 'Второй переименованный']);
  assert.throws(() => WorkflowLibrary.rename(current, 'graph-2', 'первый'), /уже есть/);
  assert.equal(WorkflowLibrary.rename(current, 'graph-2', 'второй переименованный').workflowGraphs?.length, 2,
    'renaming to its own name is allowed');
  current = WorkflowLibrary.duplicate(current, 'graph-1', 'Копия', { id: 'graph-3' });
  assert.equal(current.workflowGraphs?.length, 3);
  assert.equal(current.workflowGraphs?.[2].id, 'graph-3');
  assert.notEqual(current.workflowGraphs?.[2].graph, current.workflowGraphs?.[0].graph);
  current = WorkflowLibrary.remove(current, 'graph-1');
  assert.deepEqual(current.workflowGraphs?.map(entry => entry.id), ['graph-2', 'graph-3']);
  assert.throws(() => WorkflowLibrary.remove(current, 'graph-1'), /не найден/);
});

test('library validates the stored graph and refuses structurally invalid ones', () => {
  assert.throws(() => WorkflowLibrary.save(settings(), 'Пустой', { ...graph('a'), nodes: [] }, { id: 'graph-1' }),
    /от 1 до/);
  assert.throws(() => WorkflowLibrary.save(settings(), 'Битый', null as unknown as WorkflowGraph, { id: 'graph-1' }),
    /не передан/);
  const stored = WorkflowLibrary.save(settings(), 'Норм', graph('a'), { id: 'graph-1' });
  assert.equal(WorkflowLibrary.graphOf(stored, 'graph-1').nodes.length, 2);
  assert.equal(WorkflowLibrary.entry(stored, 'graph-1')?.name, 'Норм');
  assert.equal(WorkflowLibrary.entry(stored, 'missing'), undefined);
  assert.throws(() => WorkflowLibrary.graphOf(stored, 'missing'), /не найден/);
});
