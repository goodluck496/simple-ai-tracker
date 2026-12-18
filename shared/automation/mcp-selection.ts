import { AgentRole, type AutomationSettings } from './contracts.js';
import { MCP_CATALOG } from './mcp-catalog.js';
import type { ProjectMcp } from './project-mcp.js';
import { WorkflowEngine } from './workflow-engine.js';
import {
  WorkflowNodeKind,
  type AgentWorkflowNode,
  type WorkflowGraph,
} from './workflow-graph.js';
import { WorkflowNodeContext, type ResolvedWorkflowNodeContext } from './workflow-prompt.js';

export type McpSelectionModelResult = 'provided' | 'empty' | 'missing';

export interface McpSelectionServerDraft {
  name: string;
  tools?: string[];
  reason: string;
}

export interface McpSelectionStageDraft {
  stage: number;
  role?: AgentRole;
  servers: McpSelectionServerDraft[];
  reason: string;
}

export interface McpSelectionDraft {
  version: 1;
  stages: McpSelectionStageDraft[];
}

export interface McpSelectionServer {
  name: string;
  tools: string[];
  reason: string;
  mandatory?: boolean;
}

export interface McpSelectionStage {
  stage: number;
  nodeId?: string;
  role: AgentRole;
  servers: McpSelectionServer[];
  reason: string;
}

export interface McpSelectionIgnored {
  stage: number;
  server: string;
  tool?: string;
  reason: string;
}

export interface McpSelectionSnapshot {
  version: 1;
  sourceRole: typeof AgentRole.Router | typeof AgentRole.Analyst;
  sourceStage: number;
  sourceNodeId: string;
  requirementsKey: string;
  graphVersion: string;
  createdAt: string;
  modelResult: McpSelectionModelResult;
  stages: McpSelectionStage[];
  ignored: McpSelectionIgnored[];
}

export interface McpSelectionCatalogServer {
  name: string;
  tools: string[];
  required: boolean;
  purpose: string;
}

export interface McpSelectionCatalogStage {
  stage: number;
  role: AgentRole;
  nodeId: string;
  servers: McpSelectionCatalogServer[];
}

export interface McpSelectionOwner {
  stage: number;
  nodeId: string;
  role: typeof AgentRole.Router | typeof AgentRole.Analyst;
}

export interface McpSelectionRequirementsInput {
  description?: string;
  type?: string;
  requiresManualTest?: boolean;
  tags?: unknown;
}

export interface McpSelectionParseContext {
  settings: AutomationSettings;
  graph: WorkflowGraph;
  seeds?: string[];
  owner: McpSelectionOwner;
  requirementsKey: string;
  graphVersion: string;
  now: string;
}

export interface McpSelectionEffectiveResult {
  servers: ProjectMcp[] | undefined;
  reasons: Record<string, string>;
}

const MANDATORY_REASON = 'Обязательный MCP этапа по правилам';
const DEFAULT_PURPOSE = 'Пользовательский MCP';
const MAX_REASON_LENGTH = 500;
const MAX_NAME_LENGTH = 200;

function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

function uniqueStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

function declaredTools(server: ProjectMcp): string[] {
  return uniqueStrings((server.tools ?? []).map(t => t.trim()).filter(t => t.length > 0 && t !== '*'));
}

function roleAllowed(server: ProjectMcp, role: AgentRole): boolean {
  return !server.roles || server.roles.includes(role);
}

function lookupPurpose(serverName: string): string {
  const normalized = serverName.trim().toLowerCase();
  const entry = MCP_CATALOG.find(item => item.name.toLowerCase() === normalized);
  return entry?.purpose ?? DEFAULT_PURPOSE;
}

function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export class McpSelection {
  public static readonly instructions =
    'Return top-level field mcpSelection: {version:1,stages:[{stage:1,servers:[{name:"server-name",tools:["tool_a"],reason:"criterion/requirement justification"}],reason:"why this stage needs these MCPs"}]}. '
    + 'Choose ONLY servers and tools from the provided stage catalog; never invent server or tool names. '
    + 'Justify every selected server by a concrete requirement, acceptance criterion, or plan stage. '
    + 'For backend/server tasks without UI verification or design criteria, return stages: [] (mandatory rule-based servers are added automatically). '
    + 'Stage indexes are zero-based and must be >= current stage.';

  /** Collect all potentially reachable node IDs from graph.entryNodeId and seedIds (Parallel branches, fallbackNodeId, all edges). */
  public static reachableNodeIds(graph: WorkflowGraph, seedIds: string[] = []): Set<string> {
    const nodeMap = new Map(graph.nodes.map(n => [n.id, n]));
    const edgesByFrom = new Map<string, WorkflowGraph['edges']>();
    for (const edge of graph.edges) {
      const list = edgesByFrom.get(edge.from) ?? [];
      list.push(edge);
      edgesByFrom.set(edge.from, list);
    }

    const reachable = new Set<string>();
    const queue: string[] = [];
    const enqueue = (id?: string) => {
      if (id && !reachable.has(id) && nodeMap.has(id)) {
        reachable.add(id);
        queue.push(id);
      }
    };

    for (const id of seedIds) enqueue(id);
    enqueue(graph.entryNodeId);

    for (let i = 0; i < queue.length; i++) {
      const id = queue[i];
      const node = nodeMap.get(id);
      if (!node) continue;
      if (node.kind === WorkflowNodeKind.Parallel) {
        for (const branchId of node.branchNodeIds) enqueue(branchId);
        if (node.joinNodeId) enqueue(node.joinNodeId);
      }
      for (const edge of edgesByFrom.get(id) ?? []) {
        enqueue(edge.to);
        if (edge.fallbackNodeId) enqueue(edge.fallbackNodeId);
      }
    }
    return reachable;
  }

  private static reachableAgentNodes(
    settings: AutomationSettings,
    graph: WorkflowGraph,
    seeds: string[] = [],
  ): { node: AgentWorkflowNode; stage: number }[] {
    const reachable = this.reachableNodeIds(graph, seeds);
    const nodeMap = new Map(graph.nodes.map(n => [n.id, n]));
    const ordered: { node: AgentWorkflowNode; stage: number }[] = [];
    for (const id of reachable) {
      const node = nodeMap.get(id);
      if (!node || node.kind !== WorkflowNodeKind.Agent) continue;
      const stage = WorkflowEngine.resolveStageIndex(graph, node.id, settings);
      if (stage >= 0) ordered.push({ node, stage });
    }
    return ordered;
  }

  /** First reachable Router agent node; otherwise first reachable Analyst agent node; otherwise undefined. */
  public static ownerStage(
    settings: AutomationSettings,
    graph: WorkflowGraph,
    seeds: string[] = [],
  ): McpSelectionOwner | undefined {
    const agents = this.reachableAgentNodes(settings, graph, seeds);
    const router = agents.find(item => item.node.role === AgentRole.Router);
    if (router) {
      return { stage: router.stage, nodeId: router.node.id, role: AgentRole.Router };
    }
    const analyst = agents.find(item => item.node.role === AgentRole.Analyst);
    if (analyst) {
      return { stage: analyst.stage, nodeId: analyst.node.id, role: AgentRole.Analyst };
    }
    return undefined;
  }

  /** Secret-free catalog of allowed MCP servers per reachable agent stage. */
  public static catalog(
    settings: AutomationSettings,
    graph: WorkflowGraph,
    seeds: string[] = [],
  ): McpSelectionCatalogStage[] {
    const agents = this.reachableAgentNodes(settings, graph, seeds);
    const byStage = new Map<number, McpSelectionCatalogStage>();
    for (const { node, stage } of agents) {
      if (byStage.has(stage)) continue;
      const filtered = (WorkflowNodeContext.filterMcp(settings.mcpServers, node.mcpServers) ?? [])
        .filter(server => roleAllowed(server, node.role));
      byStage.set(stage, {
        stage,
        role: node.role,
        nodeId: node.id,
        servers: filtered.map(server => ({
          name: server.name,
          tools: declaredTools(server),
          required: server.required === true,
          purpose: lookupPurpose(server.name),
        })),
      });
    }
    return [...byStage.values()].sort((a, b) => a.stage - b.stage);
  }

  /** Rule-mandated MCP servers (required !== false and matching role/node filter) per reachable agent stage. */
  public static stageRules(
    settings: AutomationSettings,
    graph: WorkflowGraph,
    seeds: string[] = [],
  ): McpSelectionStage[] {
    const agents = this.reachableAgentNodes(settings, graph, seeds);
    const byStage = new Map<number, McpSelectionStage>();
    for (const { node, stage } of agents) {
      if (byStage.has(stage)) continue;
      const mandatory = (WorkflowNodeContext.filterMcp(settings.mcpServers, node.mcpServers) ?? [])
        .filter(server => server.required === true && roleAllowed(server, node.role));
      if (!mandatory.length) continue;
      byStage.set(stage, {
        stage,
        nodeId: node.id,
        role: node.role,
        reason: MANDATORY_REASON,
        servers: mandatory.map(server => ({
          name: server.name,
          tools: declaredTools(server),
          reason: MANDATORY_REASON,
          mandatory: true,
        })),
      });
    }
    return [...byStage.values()].sort((a, b) => a.stage - b.stage);
  }

  /** Fingerprint of task requirements (independent of plan) to detect drift after MCP selection. */
  public static requirementsKey(input: McpSelectionRequirementsInput): string {
    const tags = (Array.isArray(input.tags) ? input.tags : [])
      .map((tag: unknown) => typeof tag === 'string' ? tag
        : tag && typeof tag === 'object' && 'name' in tag && typeof tag.name === 'string' ? tag.name : '')
      .map(tag => tag.trim().toLowerCase())
      .filter(Boolean)
      .sort();
    const payload = JSON.stringify({
      description: input.description ?? '',
      type: input.type ?? '',
      requiresManualTest: !!input.requiresManualTest,
      tags,
    });
    return fnv1aHex(payload);
  }

  /** Validate model selection draft, reconstruct only recognized fields, ignore unknown servers/tools, and enforce rules. */
  public static parse(input: unknown, ctx: McpSelectionParseContext): McpSelectionSnapshot {
    const rules = this.stageRules(ctx.settings, ctx.graph, ctx.seeds);
    const catalogStages = this.catalog(ctx.settings, ctx.graph, ctx.seeds);

    if (input === undefined) {
      return {
        version: 1,
        sourceRole: ctx.owner.role,
        sourceStage: ctx.owner.stage,
        sourceNodeId: ctx.owner.nodeId,
        requirementsKey: ctx.requirementsKey,
        graphVersion: ctx.graphVersion,
        createdAt: ctx.now,
        modelResult: 'missing',
        stages: rules,
        ignored: [],
      };
    }

    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Invalid MCP selection: expected an object.');
    }
    const raw = input as Record<string, unknown>;
    if (raw.version !== 1 || !Array.isArray(raw.stages)) {
      throw new Error('Invalid MCP selection: version must be 1 and stages must be an array.');
    }

    const catalogByStage = new Map(catalogStages.map(entry => [entry.stage, entry]));
    const ignored: McpSelectionIgnored[] = [];
    const seenStages = new Set<number>();
    const modelStages = new Map<number, McpSelectionStage>();
    let hasAnyModelServer = false;

    for (const rawStage of raw.stages) {
      if (!rawStage || typeof rawStage !== 'object' || Array.isArray(rawStage)) {
        throw new Error('Invalid MCP selection: stage entry must be an object.');
      }
      const st = rawStage as Record<string, unknown>;
      const stageIndex = st.stage;
      if (
        typeof stageIndex !== 'number'
        || !Number.isSafeInteger(stageIndex)
        || stageIndex < ctx.owner.stage
        || stageIndex >= ctx.settings.pipeline.length
        || seenStages.has(stageIndex)
      ) {
        throw new Error('Invalid MCP selection: invalid or duplicate stage index.');
      }
      seenStages.add(stageIndex);

      const profile = ctx.settings.agents.find(a => a.id === ctx.settings.pipeline[stageIndex]);
      if (!profile) {
        throw new Error('Invalid MCP selection: stage profile not found.');
      }
      if (st.role !== undefined && st.role !== profile.role) {
        throw new Error('Invalid MCP selection: stage role does not match pipeline role.');
      }
      if (!validText(st.reason, MAX_REASON_LENGTH)) {
        throw new Error('Invalid MCP selection: stage reason must be a non-empty string up to 500 characters.');
      }
      if (!Array.isArray(st.servers)) {
        throw new Error('Invalid MCP selection: stage servers must be an array.');
      }

      const catalogStage = catalogByStage.get(stageIndex);
      const selectedServers = new Map<string, McpSelectionServer>();

      for (const rawServer of st.servers) {
        if (!rawServer || typeof rawServer !== 'object' || Array.isArray(rawServer)) {
          throw new Error('Invalid MCP selection: server entry must be an object.');
        }
        const srv = rawServer as Record<string, unknown>;
        if (!validText(srv.name, MAX_NAME_LENGTH) || !validText(srv.reason, MAX_REASON_LENGTH)) {
          throw new Error('Invalid MCP selection: server name and reason must be non-empty strings.');
        }
        if (srv.tools !== undefined) {
          if (!Array.isArray(srv.tools) || !srv.tools.every(t => validText(t, MAX_NAME_LENGTH))) {
            throw new Error('Invalid MCP selection: server tools must be an array of non-empty strings.');
          }
        }
        hasAnyModelServer = true;

        const requestedName = srv.name.trim();
        const catalogServer = catalogStage?.servers.find(
          item => item.name.toLowerCase() === requestedName.toLowerCase(),
        );
        if (!catalogServer) {
          ignored.push({
            stage: stageIndex,
            server: requestedName,
            reason: 'не входит в разрешённый каталог этапа',
          });
          continue;
        }

        const requestedTools = (srv.tools as string[] | undefined)?.map(t => t.trim()) ?? [];
        let allowedTools: string[];
        if (requestedTools.length === 0 || requestedTools.includes('*')) {
          allowedTools = [...catalogServer.tools];
        } else {
          allowedTools = [];
          for (const tool of requestedTools) {
            if (catalogServer.tools.includes(tool)) {
              allowedTools.push(tool);
            } else {
              ignored.push({
                stage: stageIndex,
                server: catalogServer.name,
                tool,
                reason: 'инструмент не входит в разрешённый каталог этапа',
              });
            }
          }
          allowedTools = uniqueStrings(allowedTools);
          if (allowedTools.length === 0 && !catalogServer.required) {
            continue;
          }
        }

        const key = catalogServer.name.toLowerCase();
        const existing = selectedServers.get(key);
        if (existing) {
          existing.tools = uniqueStrings([...existing.tools, ...allowedTools]);
        } else {
          selectedServers.set(key, {
            name: catalogServer.name,
            tools: allowedTools,
            reason: srv.reason.trim(),
            ...(catalogServer.required ? { mandatory: true } : {}),
          });
        }
      }

      if (selectedServers.size > 0) {
        modelStages.set(stageIndex, {
          stage: stageIndex,
          ...(catalogStage?.nodeId ? { nodeId: catalogStage.nodeId } : {}),
          role: profile.role,
          reason: st.reason.trim(),
          servers: [...selectedServers.values()],
        });
      }
    }

    const modelResult: McpSelectionModelResult = hasAnyModelServer ? 'provided' : 'empty';
    const merged = new Map<number, McpSelectionStage>();

    if (modelResult === 'provided') {
      for (const [stageIdx, stageEntry] of modelStages) {
        merged.set(stageIdx, {
          ...stageEntry,
          servers: stageEntry.servers.map(s => ({ ...s, tools: [...s.tools] })),
        });
      }
    }

    // Always enforce mandatory rule-based servers and their declared tools.
    for (const ruleStage of rules) {
      const existing = merged.get(ruleStage.stage);
      if (!existing) {
        merged.set(ruleStage.stage, {
          ...ruleStage,
          servers: ruleStage.servers.map(s => ({ ...s, tools: [...s.tools] })),
        });
        continue;
      }
      for (const mandatoryServer of ruleStage.servers) {
        const current = existing.servers.find(
          s => s.name.toLowerCase() === mandatoryServer.name.toLowerCase(),
        );
        if (current) {
          current.tools = uniqueStrings([...mandatoryServer.tools, ...current.tools]);
          current.mandatory = true;
        } else {
          existing.servers.push({ ...mandatoryServer, tools: [...mandatoryServer.tools] });
        }
      }
    }

    return {
      version: 1,
      sourceRole: ctx.owner.role,
      sourceStage: ctx.owner.stage,
      sourceNodeId: ctx.owner.nodeId,
      requirementsKey: ctx.requirementsKey,
      graphVersion: ctx.graphVersion,
      createdAt: ctx.now,
      modelResult,
      stages: [...merged.values()].sort((a, b) => a.stage - b.stage),
      ignored,
    };
  }

  /** Compute effective MCP servers for a stage: preserves legacy filterMcp when snapshot is absent. */
  public static effective(
    configured: ProjectMcp[] | undefined,
    snapshot: McpSelectionSnapshot | undefined,
    stage: number,
    node?: Pick<ResolvedWorkflowNodeContext, 'nodeId' | 'mcpServers'>,
    role?: AgentRole,
  ): McpSelectionEffectiveResult {
    const baseFiltered = WorkflowNodeContext.filterMcp(configured, node?.mcpServers);
    if (!snapshot) {
      return { servers: baseFiltered, reasons: {} };
    }
    if (!baseFiltered?.length) {
      return { servers: baseFiltered, reasons: {} };
    }

    const stageEntry = node?.nodeId
      ? snapshot.stages.find(entry => entry.nodeId === node.nodeId || (!entry.nodeId && entry.stage === stage))
      : snapshot.stages.find(entry => entry.stage === stage);

    const servers: ProjectMcp[] = [];
    const reasons: Record<string, string> = {};

    for (const server of baseFiltered) {
      if (role && !roleAllowed(server, role)) continue;
      const isMandatory = server.required === true;
      const selected = stageEntry?.servers.find(
        s => s.name.toLowerCase() === server.name.toLowerCase(),
      );
      if (!isMandatory && !selected) continue;

      const declared = declaredTools(server);
      const selectedTools = selected
        ? selected.tools.filter(t => declared.length === 0 || declared.includes(t))
        : [];
      const narrowedTools = isMandatory
        ? uniqueStrings([...declared, ...selectedTools])
        : uniqueStrings(selectedTools);

      servers.push({ ...server, tools: narrowedTools, required: true });
      reasons[server.name] = selected?.reason ?? MANDATORY_REASON;
    }

    return { servers, reasons };
  }
}
