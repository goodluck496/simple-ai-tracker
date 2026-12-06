import type { WorkflowGraph } from './workflow-graph.js';

interface GraphItem {
  id: string;
  label?: string;
}

export interface WorkflowDifference {
  key: string;
  name: string;
  change: 'added' | 'removed' | 'changed';
  fields?: string[];
}

const presentationFields = new Set(['position', 'waypoints', 'labelPosition', 'layout']);

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key, entry]) => !presentationFields.has(key) && entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, normalize(entry)]));
  }
  return value;
}

function compareItems(before: GraphItem[], after: GraphItem[], prefix: string): WorkflowDifference[] {
  const previous = new Map(before.map(item => [item.id, item]));
  const current = new Map(after.map(item => [item.id, item]));
  const changes: WorkflowDifference[] = [];
  for (const id of new Set([...previous.keys(), ...current.keys()])) {
    const left = previous.get(id);
    const right = current.get(id);
    const key = prefix + id;
    const name = right?.label || left?.label || id;
    if (!left || !right) {
      changes.push({ key, name, change: left ? 'removed' : 'added' });
      continue;
    }
    const oldFields = normalize(left) as Record<string, unknown>;
    const newFields = normalize(right) as Record<string, unknown>;
    const fields = [...new Set([...Object.keys(oldFields), ...Object.keys(newFields)])]
      .filter(field => JSON.stringify(oldFields[field]) !== JSON.stringify(newFields[field]));
    if (fields.length) changes.push({ key, name, change: 'changed', fields });
  }
  return changes;
}

export function compareWorkflowGraphs(before: WorkflowGraph, after: WorkflowGraph): WorkflowDifference[] {
  const common = new Set(before.edges.filter(edge => after.edges.some(item => item.id === edge.id)).map(edge => edge.id));
  const edgeOrder = (graph: WorkflowGraph) => graph.edges.filter(edge => common.has(edge.id)).map(edge => edge.id);
  const [left, right] = [before, after].map(({ nodes, edges, ...graph }) => graph);
  return [
    ...compareItems([{ ...left, id: 'graph', label: 'Граф' }], [{ ...right, id: 'graph', label: 'Граф' }], 'graph:'),
    ...compareItems(before.nodes, after.nodes, 'node:'),
    ...compareItems(before.edges, after.edges, 'edge:'),
    ...(JSON.stringify(edgeOrder(before)) === JSON.stringify(edgeOrder(after)) ? [] :
      [{ key: 'edge-order', name: 'Порядок существующих переходов', change: 'changed' as const }]),
  ];
}
