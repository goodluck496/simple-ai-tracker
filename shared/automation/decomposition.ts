import type { AgentRun, AutomationSettings } from './contracts.js';

export interface DecomposedTask {
  key: string;
  title: string;
  description: string;
  plan: string;
  dependsOn: string[];
  touchedFiles?: string[];
}
export interface FeatureChild extends DecomposedTask {
  taskId: string; developerStage: number; reviewerStage: number; state: 'ready' | 'review' | 'merged';
  sourceSha?: string; mergedSha?: string; commitMessage?: string;
}
export interface FeatureCallBudget { planned: number; revisions: number; resolver: number; limit: number; }
export interface FeatureExecution { children: FeatureChild[]; finalDeveloperStage: number; requirementsKey: string; callBudget?: FeatureCallBudget; }

export type DagEdgeReasonKind = 'manual' | 'shared_file' | 'unknown_files';
export interface TaskDagEdge {
  from: string;
  to: string;
  auto: boolean;
  reasonKind: DagEdgeReasonKind;
  reason?: string;
  sharedFiles?: string[];
}
export type DagNodeStatus = 'backlog' | 'running' | 'review' | 'merged' | 'failed';
export interface TaskDagNode extends DecomposedTask {
  layer: number;
  order: number;
  status: DagNodeStatus;
  taskId?: string;
  childRunId?: string;
  sourceSha?: string;
  mergedSha?: string;
  deliveryId?: string;
  error?: string;
}
export type TaskDagPhase = 'draft' | 'confirmed' | 'running' | 'completed' | 'failed';
export interface TaskDagState {
  version: 2;
  phase: TaskDagPhase;
  revision: number;
  requirementsKey: string;
  planContentHash: string;
  nodes: TaskDagNode[];
  edges: TaskDagEdge[];
  confirmedAt?: string;
  finalResumedAt?: string;
  finalStage?: number;
  callBudget?: FeatureCallBudget;
}

export interface ValidateDecompositionOptions {
  mode?: 'dag' | 'legacy';
  caseInsensitive?: boolean;
}

function defaultCaseInsensitive(): boolean {
  const platform = (globalThis as { process?: { platform?: string } }).process?.platform;
  return platform === 'win32' || platform === 'darwin';
}

function pathCompareKey(normalized: string, caseInsensitive: boolean): string {
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

function isReachable(adj: Map<string, Set<string>>, start: string, target: string): boolean {
  if (start === target) return true;
  const visited = new Set<string>([start]);
  const queue = [start];
  while (queue.length) {
    const cur = queue.shift()!;
    const next = adj.get(cur);
    if (!next) continue;
    for (const n of next) {
      if (n === target) return true;
      if (!visited.has(n)) {
        visited.add(n);
        queue.push(n);
      }
    }
  }
  return false;
}

function pairConflict(
  a: Pick<DecomposedTask, 'touchedFiles'>,
  b: Pick<DecomposedTask, 'touchedFiles'>,
  caseInsensitive: boolean,
): { reasonKind: 'shared_file' | 'unknown_files'; reason: string; sharedFiles?: string[] } | null {
  if (a.touchedFiles === undefined || b.touchedFiles === undefined) {
    return { reasonKind: 'unknown_files', reason: 'Файлы не указаны' };
  }
  if (!a.touchedFiles.length || !b.touchedFiles.length) return null;
  const bKeys = new Map<string, string>();
  for (const file of b.touchedFiles) bKeys.set(pathCompareKey(file, caseInsensitive), file);
  const shared: string[] = [];
  for (const file of a.touchedFiles) {
    if (bKeys.has(pathCompareKey(file, caseInsensitive))) shared.push(file);
  }
  if (!shared.length) return null;
  return { reasonKind: 'shared_file', reason: shared.join(', '), sharedFiles: shared };
}

/** Bounded, deterministic DAG: no recursive analysts or independent child budgets. */
export class Decomposition {
  public static readonly MIN_DAG_TASKS = 2;
  public static readonly MAX_DAG_TASKS = 6;
  public static readonly MAX_LEGACY_TASKS = 12;

  public static normalizePath(raw: string): string {
    if (typeof raw !== 'string') throw new Error('Each touchedFiles entry must be a relative repository path string.');
    const trimmed = raw.trim();
    if (!trimmed) throw new Error('touchedFiles entries cannot be empty.');
    const slashed = trimmed.replace(/\\/g, '/');
    if (slashed.startsWith('/') || slashed.startsWith('~') || /^[a-zA-Z]:/.test(slashed) || slashed.startsWith('//')) {
      throw new Error(`touchedFiles path must be relative to the repository root: "${raw}".`);
    }
    const rawParts = slashed.split('/');
    const stack: string[] = [];
    for (const part of rawParts) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (!stack.length) throw new Error(`touchedFiles path escapes repository root: "${raw}".`);
        stack.pop();
      } else {
        stack.push(part);
      }
    }
    if (!stack.length) throw new Error(`touchedFiles path cannot resolve to repository root: "${raw}".`);
    return stack.join('/');
  }

  public static normalizeTouchedFiles(value: unknown, caseInsensitive = defaultCaseInsensitive()): string[] | undefined {
    if (value === undefined || value === null) return undefined;
    if (!Array.isArray(value)) throw new Error('touchedFiles must be an array of relative repository paths.');
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of value) {
      const normalized = this.normalizePath(item as string);
      const cmp = pathCompareKey(normalized, caseInsensitive);
      if (!seen.has(cmp)) {
        seen.add(cmp);
        result.push(normalized);
      }
    }
    return result;
  }

  public static validate(value: unknown, options: ValidateDecompositionOptions = {}): DecomposedTask[] {
    const mode = options.mode ?? 'dag';
    const caseInsensitive = options.caseInsensitive ?? defaultCaseInsensitive();
    const maxTasks = mode === 'legacy' ? this.MAX_LEGACY_TASKS : this.MAX_DAG_TASKS;
    if (!Array.isArray(value) || value.length < this.MIN_DAG_TASKS || value.length > maxTasks) {
      throw new Error(`Decomposition requires ${this.MIN_DAG_TASKS}–${maxTasks} small tasks.`);
    }
    const tasks = value.map(v => {
      if (!v || typeof v !== 'object' || typeof v.key !== 'string' || !/^[a-zA-Z][\w-]{0,39}$/.test(v.key)
        || !['title', 'description', 'plan'].every(k => typeof v[k] === 'string' && v[k].trim())
        || v.title.length > 240 || v.description.length > 8000 || v.plan.length > 16000
        || !Array.isArray(v.dependsOn) || !v.dependsOn.every((k: unknown) => typeof k === 'string')) {
        throw new Error('Each child needs a key, title, description, complete plan and dependencies.');
      }
      const touchedFiles = this.normalizeTouchedFiles(v.touchedFiles, caseInsensitive);
      return {
        key: v.key,
        title: v.title,
        description: v.description,
        plan: v.plan,
        dependsOn: [...new Set<string>(v.dependsOn)],
        ...(touchedFiles !== undefined ? { touchedFiles } : {}),
      };
    });
    const keys = new Set(tasks.map(t => t.key));
    if (keys.size !== tasks.length || new Set(tasks.map(t => t.key.toLowerCase())).size !== tasks.length || tasks.some(t => t.dependsOn.some(k => !keys.has(k) || k === t.key))) {
      throw new Error('Duplicate keys or unknown/self dependencies.');
    }
    const ordered: DecomposedTask[] = [];
    const seen = new Set<string>();
    while (ordered.length < tasks.length) {
      const next = tasks.find(t => !seen.has(t.key) && t.dependsOn.every(k => seen.has(k)));
      if (!next) throw new Error('Decomposition dependencies contain a cycle.');
      seen.add(next.key);
      ordered.push(next);
    }
    if (JSON.stringify(ordered).length > 32000) {
      throw new Error('Decomposition exceeds the context packet limit; use smaller tasks.');
    }
    return ordered;
  }

  public static computeLayers(nodes: Pick<TaskDagNode, 'key' | 'dependsOn'>[]): Map<string, number> {
    const byKey = new Map(nodes.map(n => [n.key, n]));
    const layers = new Map<string, number>();
    const visit = (key: string, stack: Set<string>): number => {
      if (layers.has(key)) return layers.get(key)!;
      if (stack.has(key)) throw new Error('Decomposition dependencies contain a cycle.');
      stack.add(key);
      const node = byKey.get(key);
      if (!node) throw new Error(`Unknown node key: ${key}`);
      let layer = 0;
      for (const dep of node.dependsOn) {
        layer = Math.max(layer, visit(dep, stack) + 1);
      }
      stack.delete(key);
      layers.set(key, layer);
      return layer;
    };
    for (const node of nodes) visit(node.key, new Set());
    return layers;
  }

  public static buildDraft(
    rawTasks: unknown,
    meta: { requirementsKey: string; planContentHash: string; caseInsensitive?: boolean },
  ): TaskDagState {
    const caseInsensitive = meta.caseInsensitive ?? defaultCaseInsensitive();
    const validated = this.validate(rawTasks, { mode: 'dag', caseInsensitive });
    // Preserve stable topological order (validate already resolves ties by original analyst order)
    const nodes: TaskDagNode[] = validated.map((t, idx) => ({
      ...t,
      dependsOn: [...t.dependsOn],
      layer: 0,
      order: idx,
      status: 'backlog',
    }));

    const adj = new Map<string, Set<string>>(nodes.map(n => [n.key, new Set<string>()]));
    const edges: TaskDagEdge[] = [];
    for (const node of nodes) {
      for (const dep of node.dependsOn) {
        adj.get(dep)!.add(node.key);
        edges.push({ from: dep, to: node.key, auto: false, reasonKind: 'manual' });
      }
    }

    // Add deterministic safety edges for unordered conflicting pairs
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const u = nodes[i];
        const v = nodes[j];
        if (isReachable(adj, u.key, v.key) || isReachable(adj, v.key, u.key)) continue;
        const conflict = pairConflict(u, v, caseInsensitive);
        if (!conflict) continue;
        adj.get(u.key)!.add(v.key);
        v.dependsOn.push(u.key);
        edges.push({
          from: u.key,
          to: v.key,
          auto: true,
          reasonKind: conflict.reasonKind,
          reason: conflict.reason,
          ...(conflict.sharedFiles ? { sharedFiles: conflict.sharedFiles } : {}),
        });
      }
    }

    const layers = this.computeLayers(nodes);
    for (const node of nodes) node.layer = layers.get(node.key)!;

    return {
      version: 2,
      phase: 'draft',
      revision: 1,
      requirementsKey: meta.requirementsKey,
      planContentHash: meta.planContentHash,
      nodes,
      edges,
    };
  }

  public static applyDraftEdges(
    dag: TaskDagState,
    nextEdgesInput: { from: string; to: string }[],
    caseInsensitive = defaultCaseInsensitive(),
  ): TaskDagState {
    if (dag.phase !== 'draft') {
      throw new Error('Редактирование зависимостей доступно только в режиме черновика до подтверждения запуска.');
    }
    const byKey = new Map(dag.nodes.map(n => [n.key, n]));
    const dedup = new Set<string>();
    const adj = new Map<string, Set<string>>(dag.nodes.map(n => [n.key, new Set<string>()]));
    const prevEdges = new Map(dag.edges.map(e => [`${e.from}->${e.to}`, e]));
    const cleaned: { from: string; to: string }[] = [];

    for (const edge of nextEdgesInput) {
      if (!edge || typeof edge.from !== 'string' || typeof edge.to !== 'string') {
        throw new Error('Укажите корректные ключи узлов зависимости (from и to).');
      }
      if (!byKey.has(edge.from) || !byKey.has(edge.to)) {
        throw new Error(`Указан неизвестный узел зависимости: ${edge.from} → ${edge.to}.`);
      }
      if (edge.from === edge.to) {
        throw new Error(`Узел «${edge.from}» не может зависеть сам от себя.`);
      }
      const pairKey = `${edge.from}->${edge.to}`;
      if (dedup.has(pairKey)) continue;
      dedup.add(pairKey);
      if (isReachable(adj, edge.to, edge.from)) {
        throw new Error(`Цикл между узлами «${edge.from}» и «${edge.to}». Удалите обратную связь, чтобы граф оставался направленным.`);
      }
      adj.get(edge.from)!.add(edge.to);
      cleaned.push({ from: edge.from, to: edge.to });
    }

    // Verify all conflicting pairs still have a valid ordering (direct or transitive)
    for (let i = 0; i < dag.nodes.length; i++) {
      for (let j = i + 1; j < dag.nodes.length; j++) {
        const u = dag.nodes[i];
        const v = dag.nodes[j];
        const conflict = pairConflict(u, v, caseInsensitive);
        if (!conflict) continue;
        if (!isReachable(adj, u.key, v.key) && !isReachable(adj, v.key, u.key)) {
          if (conflict.reasonKind === 'unknown_files') {
            throw new Error(`Узлы «${u.key}» и «${v.key}» не могут идти параллельно: Файлы не указаны (touchedFiles отсутствует). Сохраните порядок напрямую или через промежуточный узел.`);
          }
          throw new Error(`Узлы «${u.key}» и «${v.key}» изменяют общий файл (${conflict.reason}) и не могут идти параллельно. Оставьте связь или задайте порядок через промежуточный узел.`);
        }
      }
    }

    const dependsMap = new Map<string, string[]>(dag.nodes.map(n => [n.key, []]));
    const edges: TaskDagEdge[] = cleaned.map(({ from, to }) => {
      dependsMap.get(to)!.push(from);
      const prev = prevEdges.get(`${from}->${to}`);
      if (prev) return { ...prev };
      const conflict = pairConflict(byKey.get(from)!, byKey.get(to)!, caseInsensitive);
      if (conflict) {
        return {
          from,
          to,
          auto: false,
          reasonKind: conflict.reasonKind,
          reason: conflict.reason,
          ...(conflict.sharedFiles ? { sharedFiles: conflict.sharedFiles } : {}),
        };
      }
      return { from, to, auto: false, reasonKind: 'manual' };
    });

    const nodes: TaskDagNode[] = dag.nodes.map(node => ({
      ...node,
      dependsOn: dependsMap.get(node.key)!,
    }));
    const layers = this.computeLayers(nodes);
    for (const node of nodes) node.layer = layers.get(node.key)!;

    return {
      ...dag,
      revision: dag.revision + 1,
      nodes,
      edges,
    };
  }

  public static child(run: AgentRun): FeatureChild | undefined {
    return run.feature?.children.find(c => c.developerStage === run.stage || c.reviewerStage === run.stage);
  }
  public static schedule(settings: AutomationSettings, stage: number, count: number) {
    const role = (name: string) => settings.pipeline.find(id => settings.agents.find(a => a.id === id)?.role === name)!;
    const developer = role('developer'); const reviewer = role('reviewer');
    const tail = settings.pipeline.slice(stage + 1).filter(id => settings.agents.find(a => a.id === id)?.role !== 'developer');
    return [...settings.pipeline.slice(0, stage + 1), ...Array.from({ length: count }, () => [developer, reviewer]).flat(), developer, ...tail];
  }
}
