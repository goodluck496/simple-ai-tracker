import type { AutomationSettings } from './contracts.js';
import { TASK_PRESETS } from './migrations/task-presets.js';
import { WorkflowNodeKind } from './workflow-graph.js';

/** Build a per-run snapshot. The worker still indexes profiles by stage. */
export function launchSettings(settings: AutomationSettings, choice = ''): AutomationSettings {
  const preset = TASK_PRESETS.find(item => item.id === choice);
  const graph = !choice ? settings.workflowGraph : preset
    ? preset.build(settings)
    : settings.workflowGraphs?.find(item => 'saved:' + item.id === choice)?.graph;
  if (!graph) {
    if (choice) throw new Error('Выбранный граф больше недоступен. Выберите другой граф.');
    return settings;
  }

  // Node storage order can differ from execution order. Follow every possible
  // transition for indexing only. The workflow engine resolves actual branches.
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const transitions = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const targets = transitions.get(edge.from) ?? [];
    targets.push(edge.to);
    if (edge.fallbackNodeId) targets.push(edge.fallbackNodeId);
    transitions.set(edge.from, targets);
  }
  const pending = new Set([graph.entryNodeId]);
  const profiles = new Set<string>();
  for (const id of pending) {
    const node = nodes.get(id);
    if (node?.kind === WorkflowNodeKind.Agent) profiles.add(node.profileId);
    if (node?.kind === WorkflowNodeKind.Parallel) {
      for (const branch of node.branchNodeIds) pending.add(branch);
      if (node.joinNodeId) pending.add(node.joinNodeId);
    }
    for (const target of transitions.get(id) ?? []) pending.add(target);
  }
  // System-only workflows still need a non-empty worker stage table.
  const pipeline = profiles.size ? [...profiles] : settings.pipeline;
  return { ...settings, workflowGraph: graph, pipeline, pipelineRoutes: [] };
}
