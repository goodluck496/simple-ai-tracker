import { RunnerId, type AgentProfile, type AgentRole, type AutomationSettings, type ModelConnection, type PipelineRoute } from './contracts.js';
import { WorkflowNodeKind, type WorkflowGraph } from './workflow-graph.js';

/** Provider binding shared by every role of a team: connection, runner and model. */
export interface ProviderPreset {
  id: string;
  name: string;
  connectionId: string;
  runner: RunnerId;
  model: string;
  /** DeepSeek Harness profile name on the worker; part of the binding, not of the role. */
  nativeProfile?: string;
  /** Provider id inside that native profile: with `model` it pins what the agent really runs. */
  nativeProvider?: string;
}

export interface PresetBinding {
  connectionId: string;
  runner: RunnerId;
  model: string;
  nativeProfile?: string;
  nativeProvider?: string;
}

export const PROVIDER_PRESET_LIMITS = { maxPresets: 16, maxNameLength: 60, maxIdLength: 64, maxModelLength: 200 } as const;

/**
 * Provider binding helpers. A binding is the only provider-specific part of an agent profile:
 * role semantics (instructions, skills, MCP) stay on the role itself.
 */
export class ProviderPresets {
  public static binding(agent: Pick<AgentProfile, 'connectionId' | 'runner' | 'model' | 'nativeProfile' | 'nativeProvider'>): PresetBinding {
    return {
      connectionId: agent.connectionId,
      runner: agent.runner,
      model: agent.model.trim(),
      ...(agent.nativeProfile ? { nativeProfile: agent.nativeProfile } : {}),
      ...(agent.nativeProvider ? { nativeProvider: agent.nativeProvider.trim() } : {}),
    };
  }

  public static key(binding: PresetBinding): string {
    return [binding.connectionId, binding.runner, binding.model, binding.nativeProfile ?? '', binding.nativeProvider ?? ''].join('|');
  }

  /** True when the agent already runs exactly on this preset binding. */
  public static matches(agent: Pick<AgentProfile, 'connectionId' | 'runner' | 'model' | 'nativeProfile' | 'nativeProvider'>, preset: ProviderPreset): boolean {
    return ProviderPresets.key(ProviderPresets.binding(agent)) === ProviderPresets.key(preset);
  }

  /** Applies the preset binding to every agent; role, instructions and profile ids stay intact. */
  public static apply(agents: readonly AgentProfile[], preset: ProviderPreset): AgentProfile[] {
    return agents.map(agent => ({
      ...agent,
      connectionId: preset.connectionId,
      runner: preset.runner,
      model: preset.model,
      nativeProfile: preset.nativeProfile,
      nativeProvider: preset.nativeProvider,
    }));
  }

  /** Agents whose binding deviates from the preset (per-role overrides). */
  public static drift(agents: readonly AgentProfile[], preset: ProviderPreset | undefined): AgentProfile[] {
    if (!preset) return [];
    return agents.filter(agent => !ProviderPresets.matches(agent, preset));
  }

  /** Distinct bindings of the team, in first-seen order, named after the connection and the model. */
  public static fromTeam(agents: readonly AgentProfile[], connections: readonly ModelConnection[]): ProviderPreset[] {
    const seen = new Set<string>();
    const presets: ProviderPreset[] = [];
    for (const agent of agents) {
      const binding = ProviderPresets.binding(agent);
      const key = ProviderPresets.key(binding);
      if (seen.has(key)) continue;
      seen.add(key);
      const preset = ProviderPresets.normalize({
        ...binding,
        id: `preset-${presets.length + 1}`,
        name: ProviderPresets.suggestName(binding, connections),
      });
      // A role that is not fully configured yet (no model) makes no preset: pushing `null` broke every reader of the list.
      if (!preset) continue;
      presets.push(preset);
      if (presets.length >= PROVIDER_PRESET_LIMITS.maxPresets) break;
    }
    return presets;
  }

  public static suggestName(binding: PresetBinding, connections: readonly ModelConnection[]): string {
    const connection = connections.find(entry => entry.id === binding.connectionId);
    const label = connection?.label?.trim() || binding.connectionId || 'провайдер';
    const name = binding.model ? `${label} · ${binding.model}` : label;
    return name.slice(0, PROVIDER_PRESET_LIMITS.maxNameLength);
  }

  /** Trims and validates one preset; `null` when the shape is unusable. */
  public static normalize(input: unknown): ProviderPreset | null {
    if (!input || typeof input !== 'object') return null;
    const value = input as Partial<ProviderPreset>;
    const id = typeof value.id === 'string' ? value.id.trim() : '';
    const connectionId = typeof value.connectionId === 'string' ? value.connectionId.trim() : '';
    const model = typeof value.model === 'string' ? value.model.trim() : '';
    const name = typeof value.name === 'string' ? value.name.trim() : '';
    const nativeProfile = typeof value.nativeProfile === 'string' ? value.nativeProfile.trim() : '';
    const nativeProvider = typeof value.nativeProvider === 'string' ? value.nativeProvider.trim() : '';
    if (!id || !/^[\w-]+$/.test(id) || id.length > PROVIDER_PRESET_LIMITS.maxIdLength) return null;
    if (!connectionId || !name || !model || model.length > PROVIDER_PRESET_LIMITS.maxModelLength) return null;
    if (!Object.values(RunnerId).includes(value.runner as RunnerId)) return null;
    return {
      id, name: name.slice(0, PROVIDER_PRESET_LIMITS.maxNameLength), connectionId,
      runner: value.runner as RunnerId, model, ...(nativeProfile ? { nativeProfile } : {}),
      ...(nativeProvider ? { nativeProvider } : {}),
    };
  }

  /** Presets stored on the settings, or the bindings derived from the current team. */
  public static list(settings: Pick<AutomationSettings, 'providerPresets' | 'agents' | 'connections'>): ProviderPreset[] {
    const stored = Array.isArray(settings.providerPresets)
      ? settings.providerPresets.map(entry => ProviderPresets.normalize(entry)).filter((entry): entry is ProviderPreset => !!entry)
      : [];
    return stored.length ? stored : ProviderPresets.fromTeam(settings.agents, settings.connections);
  }

  public static active(settings: Pick<AutomationSettings, 'providerPresets' | 'activePresetId' | 'agents' | 'connections'>): ProviderPreset | undefined {
    const presets = ProviderPresets.list(settings);
    if (settings.activePresetId) {
      const explicit = presets.find(preset => preset.id === settings.activePresetId);
      if (explicit) return explicit;
    }
    return presets.length === 1 ? presets[0] : undefined;
  }
}

export interface RemovedProfile {
  id: string;
  role: AgentRole;
  name: string;
  model: string;
  /** Profile that takes over every reference to the removed one. */
  replacementId: string;
}

export interface TeamConsolidationPlan {
  agents: AgentProfile[];
  pipeline: string[];
  pipelineRoutes?: PipelineRoute[];
  routingProfileIds?: string[];
  workflowGraph?: WorkflowGraph;
  workflowGraphs?: AutomationSettings['workflowGraphs'];
  workflowGraphHistory?: AutomationSettings['workflowGraphHistory'];
  providerPresets: ProviderPreset[];
  activePresetId?: string;
  removed: RemovedProfile[];
  /** Named graphs that referenced a removed profile and were rewritten. */
  affectedGraphs: string[];
  issues: string[];
}

/**
 * Collapses duplicate profiles of the same role down to the number the routes actually need.
 * Every reference (pipeline, routes, routing allowlist, workflow graphs and their library) is remapped,
 * so a consolidated team runs exactly the same stages on the same providers as before.
 */
export class TeamConsolidation {
  public static plan(settings: AutomationSettings): TeamConsolidationPlan {
    const agents = settings.agents.map(agent => ({ ...agent }));
    const issues: string[] = [];
    const graphs = TeamConsolidation.graphs(settings);

    const needed = new Map<AgentRole, number>();
    for (const role of agents.map(agent => agent.role)) needed.set(role, 1);
    for (const agentId of settings.pipeline) {
      const role = agents.find(agent => agent.id === agentId)?.role;
      if (role) needed.set(role, Math.max(needed.get(role) ?? 1, TeamConsolidation.pipelineCount(settings, agents, role)));
    }
    for (const graph of graphs) {
      for (const node of graph.nodes) {
        if (!TeamConsolidation.isAgentNode(node)) continue;
        const role = agents.find(agent => agent.id === node.profileId)?.role;
        if (!role) continue;
        const distinct = new Set(graph.nodes
          .filter((entry): entry is typeof node => TeamConsolidation.isAgentNode(entry)
            && agents.find(agent => agent.id === entry.profileId)?.role === role)
          .map(entry => entry.profileId));
        needed.set(role, Math.max(needed.get(role) ?? 1, distinct.size));
      }
    }

    const keepers = new Map<AgentRole, string[]>();
    const ranked = TeamConsolidation.rank(settings, agents);
    for (const agent of ranked) {
      const limit = needed.get(agent.role) ?? 1;
      const kept = keepers.get(agent.role) ?? [];
      if (kept.length < limit) kept.push(agent.id);
      keepers.set(agent.role, kept);
    }

    const removed: RemovedProfile[] = [];
    const remap = new Map<string, string>();
    for (const agent of agents) {
      if (keepers.get(agent.role)?.includes(agent.id)) continue;
      const replacementId = keepers.get(agent.role)?.[0] ?? agent.id;
      remap.set(agent.id, replacementId);
      removed.push({ id: agent.id, role: agent.role, name: agent.name?.trim() || agent.role, model: agent.model, replacementId });
    }

    const keptAgents = agents.filter(agent => !remap.has(agent.id));
    const providerPresets = ProviderPresets.fromTeam(
      [...keptAgents, ...agents.filter(agent => remap.has(agent.id))], settings.connections);
    const shared = keptAgents.length
      ? providerPresets.find(preset => keptAgents.every(agent => ProviderPresets.matches(agent, preset)))
      : undefined;
    const resolve = (id: string): string => {
      let current = id;
      for (let guard = 0; guard < 32 && remap.has(current); guard += 1) current = remap.get(current)!;
      return current;
    };

    const plan: TeamConsolidationPlan = {
      agents: keptAgents,
      pipeline: settings.pipeline.map(resolve),
      pipelineRoutes: settings.pipelineRoutes?.map(route => ({
        ...route, from: resolve(route.from),
        ...(route.passTo === undefined || route.passTo === null ? {} : { passTo: resolve(route.passTo) }),
        ...(route.retry ? { retry: { ...route.retry, to: resolve(route.retry.to) } } : {}),
      })),
      routingProfileIds: settings.routingProfileIds?.map(resolve).filter((id, index, all) => all.indexOf(id) === index),
      workflowGraph: settings.workflowGraph ? TeamConsolidation.remapGraph(settings.workflowGraph, resolve) : undefined,
      workflowGraphs: settings.workflowGraphs?.map(entry => ({ ...entry, graph: TeamConsolidation.remapGraph(entry.graph, resolve) })),
      workflowGraphHistory: settings.workflowGraphHistory?.map(entry => ({ ...entry, graph: TeamConsolidation.remapGraph(entry.graph, resolve) })),
      providerPresets,
      ...(shared ? { activePresetId: shared.id } : {}),
      removed,
      affectedGraphs: removed.length ? TeamConsolidation.affectedGraphNames(settings, new Set(remap.keys())) : [],
      issues,
    };
    if (providerPresets.length > PROVIDER_PRESET_LIMITS.maxPresets) {
      issues.push(`Пресетов больше ${PROVIDER_PRESET_LIMITS.maxPresets}; лишние связки придётся свести вручную.`);
    }
    if (plan.pipeline.some(id => !keptAgents.some(agent => agent.id === id))) {
      issues.push('Маршрут ссылается на профиль, который не удалось сохранить: проверьте этапы после свёртки.');
    }
    return plan;
  }

  public static apply(settings: AutomationSettings, plan: TeamConsolidationPlan): AutomationSettings {
    return {
      ...settings,
      agents: structuredClone(plan.agents),
      pipeline: [...plan.pipeline],
      ...(plan.pipelineRoutes ? { pipelineRoutes: structuredClone(plan.pipelineRoutes) } : {}),
      ...(plan.routingProfileIds ? { routingProfileIds: [...plan.routingProfileIds] } : { routingProfileIds: undefined }),
      ...(plan.workflowGraph ? { workflowGraph: structuredClone(plan.workflowGraph) } : {}),
      ...(plan.workflowGraphs ? { workflowGraphs: structuredClone(plan.workflowGraphs) } : {}),
      ...(plan.workflowGraphHistory ? { workflowGraphHistory: structuredClone(plan.workflowGraphHistory) } : {}),
      providerPresets: structuredClone(plan.providerPresets),
      ...(plan.activePresetId ? { activePresetId: plan.activePresetId } : {}),
    };
  }

  /** Agent nodes carry a profile reference; every other node kind does not. */
  private static isAgentNode(node: WorkflowGraph['nodes'][number]): node is Extract<WorkflowGraph['nodes'][number], { profileId: string }> {
    return node.kind === WorkflowNodeKind.Agent;
  }

  private static graphs(settings: AutomationSettings): WorkflowGraph[] {
    return [
      ...(settings.workflowGraph ? [settings.workflowGraph] : []),
      ...(settings.workflowGraphs ?? []).map(entry => entry.graph),
      ...(settings.workflowGraphHistory ?? []).map(entry => entry.graph),
    ];
  }

  private static pipelineCount(settings: AutomationSettings, agents: AgentProfile[], role: AgentRole): number {
    return settings.pipeline.filter(id => agents.find(agent => agent.id === id)?.role === role).length;
  }

  /** Pipeline order first, then graph order, then declaration order. */
  private static rank(settings: AutomationSettings, agents: AgentProfile[]): AgentProfile[] {
    const position = new Map<string, number>();
    settings.pipeline.forEach((id, index) => position.set(id, index));
    const graphOrder = new Map<string, number>();
    let graphIndex = 0;
    for (const graph of TeamConsolidation.graphs(settings)) {
      for (const node of graph.nodes) {
        if (node.kind !== WorkflowNodeKind.Agent || graphOrder.has(node.profileId)) continue;
        graphOrder.set(node.profileId, graphIndex + 1);
        graphIndex += 1;
      }
    }
    return [...agents].sort((first, second) => {
      const rank = (agent: AgentProfile) => position.get(agent.id) ?? Number.MAX_SAFE_INTEGER;
      const a = rank(first); const b = rank(second);
      if (a !== b) return a - b;
      const ga = graphOrder.get(first.id) ?? Number.MAX_SAFE_INTEGER;
      const gb = graphOrder.get(second.id) ?? Number.MAX_SAFE_INTEGER;
      if (ga !== gb) return ga - gb;
      return agents.indexOf(first) - agents.indexOf(second);
    });
  }

  private static remapGraph(graph: WorkflowGraph, resolve: (id: string) => string): WorkflowGraph {
    return {
      ...structuredClone(graph),
      nodes: graph.nodes.map(node => (node.kind === WorkflowNodeKind.Agent
        ? { ...node, profileId: resolve(node.profileId) }
        : { ...node })),
    } as WorkflowGraph;
  }

  private static affectedGraphNames(settings: AutomationSettings, removedIds: Set<string>): string[] {
    const names: string[] = [];
    const live = settings.workflowGraph;
    if (live && live.nodes.some(node => node.kind === WorkflowNodeKind.Agent && removedIds.has(node.profileId))) {
      names.push('текущий граф проекта');
    }
    for (const entry of settings.workflowGraphs ?? []) {
      if (entry.graph.nodes.some(node => node.kind === WorkflowNodeKind.Agent && removedIds.has(node.profileId))) {
        names.push(entry.name || entry.id);
      }
    }
    return [...new Set(names)];
  }
}
