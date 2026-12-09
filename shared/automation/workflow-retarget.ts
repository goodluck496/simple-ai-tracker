import { ProviderKind, RunnerId, type AgentProfile, type AutomationSettings } from './contracts.js';
import { WorkflowNodeKind, type WorkflowGraph } from './workflow-graph.js';
import { WorkflowLibrary } from './workflow-library.js';

export const WorkflowRetargetMode = { Reuse: 'reuse', Clone: 'clone' } as const;
export type WorkflowRetargetMode = typeof WorkflowRetargetMode[keyof typeof WorkflowRetargetMode];

export const WORKFLOW_RETARGET_LIMITS = { maxModelLength: 200 } as const;

export interface WorkflowRetargetTarget {
  connectionId: string;
  /** Runner override; omitted keeps the profile runner. */
  runner?: RunnerId;
  /** Model override; omitted keeps the profile model. */
  model?: string;
  /** `reuse` edits the referenced profiles, `clone` copies them for the duplicated graph only. */
  mode: WorkflowRetargetMode;
}

export interface WorkflowProfileChange {
  profileId: string;
  label: string;
  before: { connectionId: string; runner: RunnerId; model: string };
  after: { connectionId: string; runner: RunnerId; model: string };
  /** Clone mode only: identifier of the profile created for the duplicated graph. */
  clonedProfileId?: string;
}

export interface WorkflowRetargetPlan {
  mode: WorkflowRetargetMode;
  /** Graph for the new library entry: clone mode rewrites profileId references to the copies. */
  graph: WorkflowGraph;
  changes: WorkflowProfileChange[];
  /** Resulting agent profiles for the whole project. */
  agents: AgentProfile[];
  /** Names of saved graphs that reference the affected profiles; reuse mode changes them too. */
  sharedWith: string[];
  issues: string[];
}

/**
 * Retarget every agent node of a duplicated graph onto one provider connection.
 * Pure: the caller decides whether to commit `agents` and the returned graph.
 */
export class WorkflowRetarget {
  /** Distinct profiles referenced by agent nodes, in graph order. */
  public static profileIds(graph: WorkflowGraph): string[] {
    const ids = graph.nodes.flatMap(node => (node.kind === WorkflowNodeKind.Agent ? [node.profileId] : []));
    return [...new Set(ids)];
  }

  public static plan(settings: AutomationSettings, graph: WorkflowGraph, target: WorkflowRetargetTarget,
    options: { id?: () => string; graphId?: string; graphName?: string } = {}): WorkflowRetargetPlan {
    const issues: string[] = [];
    const duplicated = structuredClone(graph);
    const profileIds = WorkflowRetarget.profileIds(duplicated);
    const connection = settings.connections.find(entry => entry.id === target.connectionId);
    if (!connection) issues.push('Выберите подключение для перенацеливания.');
    if (!profileIds.length) issues.push('В графе нет агентских блоков — перенацеливать нечего.');
    const runner = target.runner;
    const model = target.model?.trim();
    if (model !== undefined && (!model || model.length > WORKFLOW_RETARGET_LIMITS.maxModelLength)) {
      issues.push(`Модель должна быть непустой строкой до ${WORKFLOW_RETARGET_LIMITS.maxModelLength} символов.`);
    }
    if (connection && runner !== undefined) {
      const compatible = runner === RunnerId.ModelApi
        ? connection.kind !== ProviderKind.Native
        : connection.kind === ProviderKind.Native;
      if (!compatible) issues.push('Раннер несовместим с выбранным подключением: нативные CLI работают с native, API-раннер — с Ollama или совместимым API.');
    }

    const agents = (settings.agents ?? []).map(profile => ({ ...profile }));
    const changes: WorkflowProfileChange[] = [];
    const cloneIds = new Map<string, string>();
    const nextId = options.id ?? (() => `agent-${crypto.randomUUID()}`);

    for (const profileId of profileIds) {
      const profile = agents.find(entry => entry.id === profileId);
      if (!profile) { issues.push(`Профиль «${profileId}» из графа не найден в команде проекта.`); continue; }
      const after = {
        connectionId: target.connectionId,
        runner: runner ?? profile.runner,
        model: model ?? profile.model,
      };
      if (target.mode === WorkflowRetargetMode.Reuse) {
        const index = agents.indexOf(profile);
        agents[index] = { ...profile, ...after };
        changes.push({ profileId, label: WorkflowRetarget.label(profile), before: WorkflowRetarget.snapshot(profile), after });
        continue;
      }
      const cloneId = nextId();
      cloneIds.set(profileId, cloneId);
      agents.push({ ...profile, ...after, id: cloneId });
      changes.push({
        profileId, label: WorkflowRetarget.label(profile), before: WorkflowRetarget.snapshot(profile), after,
        clonedProfileId: cloneId,
      });
    }

    if (target.mode === WorkflowRetargetMode.Clone && cloneIds.size) {
      duplicated.nodes = duplicated.nodes.map(node => (node.kind === WorkflowNodeKind.Agent && cloneIds.has(node.profileId)
        ? { ...node, profileId: cloneIds.get(node.profileId)! }
        : node));
    }
    duplicated.id = options.graphId ?? duplicated.id;
    if (options.graphName) duplicated.name = options.graphName;

    return {
      mode: target.mode,
      graph: duplicated,
      changes,
      agents,
      sharedWith: target.mode === WorkflowRetargetMode.Reuse ? WorkflowRetarget.sharedWith(settings, profileIds) : [],
      issues,
    };
  }

  /** Settings with the plan's profiles applied; the graph stays a caller-side draft. */
  public static apply(settings: AutomationSettings, plan: WorkflowRetargetPlan): AutomationSettings {
    if (plan.issues.length) throw new Error(plan.issues[0]);
    return { ...settings, agents: structuredClone(plan.agents) };
  }

  /** Saved graphs (other than the live one) whose agent nodes use the affected profiles. */
  public static sharedWith(settings: AutomationSettings, profileIds: readonly string[]): string[] {
    const affected = new Set(profileIds);
    const names = WorkflowLibrary.list(settings)
      .filter(entry => WorkflowRetarget.profileIds(entry.graph).some(id => affected.has(id)))
      .map(entry => entry.name);
    const live = settings.workflowGraph;
    if (live && WorkflowRetarget.profileIds(live).some(id => affected.has(id))) names.push('текущий граф проекта');
    return [...new Set(names)];
  }

  private static label(profile: AgentProfile): string {
    return profile.name?.trim() || `${profile.role} · ${profile.model}`;
  }

  private static snapshot(profile: AgentProfile): { connectionId: string; runner: RunnerId; model: string } {
    return { connectionId: profile.connectionId, runner: profile.runner, model: profile.model };
  }
}
