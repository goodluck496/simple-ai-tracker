import {
  RunStatus,
  type AgentVerdict,
  type AutomationSettings,
} from './contracts.js';
import { RunPhase } from './queue.js';
import { WorkflowMigration } from './workflow-migration.js';
import {
  WorkflowConditionField,
  WorkflowConditionOp,
  WorkflowEdgeTrigger,
  WorkflowExhaustedAction,
  WorkflowNodeKind,
  WorkflowNodeStatus,
  type WorkflowConditionSpec,
  type WorkflowEdge,
  type WorkflowGraph,
  type WorkflowNode,
  type WorkflowRunState,
  type WorkflowTraceEntry,
} from './workflow-graph.js';

export interface WorkflowConditionContext {
  taskType?: string;
  complexity?: 'simple' | 'normal' | 'complex';
  risk?: 'low' | 'medium' | 'high';
  uncertainty?: 'low' | 'medium' | 'high';
  hasPlan?: boolean;
  changedFiles?: string[];
  verdict?: AgentVerdict;
  requiresManualTest?: boolean;
}

export interface WorkflowStepInput {
  trigger: WorkflowEdgeTrigger;
  now: string;
  verdict?: AgentVerdict;
  tokens?: number;
  summary?: string;
  conditionContext?: WorkflowConditionContext;
}

export interface WorkflowStepResult {
  state: WorkflowRunState;
  nextNode: WorkflowNode | null;
  traversedEdge: WorkflowEdge | null;
  outcome: 'continue' | 'completed' | 'waiting_human' | 'stop_exhausted' | 'escalated';
}

const MAX_TRACE_ENTRIES = 100;
const MAX_CONDITION_HOPS = 16;

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '.')
    .replace(/::DOUBLE_STAR::/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

export class WorkflowEngine {
  /** Always yields a concrete WorkflowGraph (explicit or migrated from legacy pipeline). */
  public static resolveGraph(settings: AutomationSettings): WorkflowGraph {
    return settings.workflowGraph ?? WorkflowMigration.fromSettings(settings);
  }

  /** Browser-safe deterministic FNV-1a version fingerprint for a WorkflowGraph. */
  public static version(graph: WorkflowGraph): string {
    const canonical = JSON.stringify({
      version: graph.version,
      id: graph.id,
      entryNodeId: graph.entryNodeId,
      nodes: graph.nodes.map(({ position: _pos, ...rest }) => rest),
      edges: graph.edges,
      policies: graph.policies,
    });
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < canonical.length; i++) {
      const ch = canonical.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= ch;
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    return `wf-${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
  }

  public static initialState(graph: WorkflowGraph, now: string): WorkflowRunState {
    return {
      activeNodeId: graph.entryNodeId,
      activeEdgeId: null,
      nodeProgressPercent: 0,
      nodeStatus: WorkflowNodeStatus.Idle,
      edgeTraversals: {},
      trace: graph.entryNodeId ? [{
        nodeId: graph.entryNodeId,
        status: WorkflowNodeStatus.Idle,
        startedAt: now,
      }] : [],
    };
  }

  public static evaluateCondition(spec: WorkflowConditionSpec, ctx: WorkflowConditionContext): boolean {
    const raw = this.fieldValue(spec.field, ctx);
    switch (spec.op) {
      case WorkflowConditionOp.Truthy:
        return Array.isArray(raw) ? raw.length > 0 : Boolean(raw);
      case WorkflowConditionOp.Falsy:
        return Array.isArray(raw) ? raw.length === 0 : !raw;
      case WorkflowConditionOp.Eq:
        return raw === spec.value;
      case WorkflowConditionOp.Neq:
        return raw !== spec.value;
      case WorkflowConditionOp.In:
        return Array.isArray(spec.value) && typeof raw === 'string' && spec.value.includes(raw);
      case WorkflowConditionOp.Matches: {
        if (typeof spec.value !== 'string' || !spec.value.trim()) return false;
        const regex = globToRegExp(spec.value.trim());
        if (Array.isArray(raw)) return raw.some(item => regex.test(item.replace(/\\/g, '/')));
        return typeof raw === 'string' && regex.test(raw);
      }
      default:
        return false;
    }
  }

  public static estimateProgress(
    phase: RunPhase | undefined,
    status: RunStatus,
    completedSteps?: number,
    totalSteps?: number,
    currentPercent = 0,
  ): number {
    if (status === RunStatus.Review || status === RunStatus.Merged) return 100;
    if (status === RunStatus.Queued) return 0;
    if (status === RunStatus.Waiting) return Math.max(currentPercent, 50);

    if (totalSteps && totalSteps > 0 && completedSteps !== undefined && completedSteps >= 0) {
      const ratio = Math.min(1, completedSteps / totalSteps);
      return Math.round(35 + ratio * 55);
    }

    switch (phase) {
      case RunPhase.WaitingSlot: return 8;
      case RunPhase.Preparing: return 18;
      case RunPhase.Setup: return 32;
      case RunPhase.Agent: return Math.min(86, Math.max(45, currentPercent + 6));
      case RunPhase.Checks: return Math.min(94, Math.max(82, currentPercent + 4));
      case RunPhase.Merge: return 92;
      case RunPhase.PostOp: return 96;
      default: return Math.max(currentPercent, 10);
    }
  }

  public static resolveStageNodeId(graph: WorkflowGraph, stage: number, phase?: RunPhase): string | null {
    const checkId = `check-${stage + 1}`;
    if (phase === RunPhase.Checks && graph.nodes.some(n => n.id === checkId)) return checkId;
    const stageId = `stage-${stage + 1}`;
    if (graph.nodes.some(n => n.id === stageId)) return stageId;
    if (phase === RunPhase.Merge) {
      const mergeNode = graph.nodes.find(n => n.kind === WorkflowNodeKind.Action && n.action === 'squash_merge');
      if (mergeNode) return mergeNode.id;
    }
    const reviewNode = graph.nodes.find(n => n.kind === WorkflowNodeKind.Human && n.humanKind === 'review');
    if (reviewNode && stage >= graph.nodes.filter(n => n.kind === WorkflowNodeKind.Agent).length) return reviewNode.id;
    return graph.entryNodeId ?? null;
  }

  /**
   * Advances the workflow state machine from the current activeNodeId using the supplied trigger.
   * Automatically resolves chained Condition nodes and enforces edge.maxTraversals + onExhausted.
   */
  public static step(graph: WorkflowGraph, state: WorkflowRunState, input: WorkflowStepInput): WorkflowStepResult {
    const nodeMap = new Map(graph.nodes.map(node => [node.id, node]));
    const currentId = state.activeNodeId;
    const edgeTraversals = { ...state.edgeTraversals };
    const trace: WorkflowTraceEntry[] = state.trace.map(entry => ({ ...entry }));

    if (!currentId || !nodeMap.has(currentId)) {
      return {
        state: { ...state, activeNodeId: null, activeEdgeId: null, nodeProgressPercent: 100, nodeStatus: WorkflowNodeStatus.Passed },
        nextNode: null,
        traversedEdge: null,
        outcome: 'completed',
      };
    }

    const closeLastTrace = (status: WorkflowNodeStatus) => {
      const last = trace.at(-1);
      if (last && last.nodeId === currentId && !last.finishedAt) {
        last.status = status;
        last.finishedAt = input.now;
        if (input.verdict) last.verdict = input.verdict;
        if (input.tokens !== undefined) last.tokens = input.tokens;
        if (input.summary) last.summary = input.summary.slice(0, 400);
      } else {
        trace.push({
          nodeId: currentId,
          status,
          startedAt: input.now,
          finishedAt: input.now,
          ...(input.verdict ? { verdict: input.verdict } : {}),
          ...(input.tokens !== undefined ? { tokens: input.tokens } : {}),
          ...(input.summary ? { summary: input.summary.slice(0, 400) } : {}),
        });
      }
    };

    const outgoing = graph.edges.filter(e => e.from === currentId);
    const chosen = this.selectEdge(outgoing, input.trigger, input.conditionContext);

    if (!chosen) {
      const terminalStatus = input.trigger === WorkflowEdgeTrigger.Pass
        ? WorkflowNodeStatus.Passed
        : input.trigger === WorkflowEdgeTrigger.Questions
          ? WorkflowNodeStatus.WaitingHuman
          : WorkflowNodeStatus.Failed;
      closeLastTrace(terminalStatus);
      return {
        state: {
          activeNodeId: terminalStatus === WorkflowNodeStatus.Passed ? null : currentId,
          activeEdgeId: null,
          nodeProgressPercent: terminalStatus === WorkflowNodeStatus.Passed ? 100 : state.nodeProgressPercent,
          nodeStatus: terminalStatus,
          edgeTraversals,
          trace: trace.slice(-MAX_TRACE_ENTRIES),
        },
        nextNode: null,
        traversedEdge: null,
        outcome: terminalStatus === WorkflowNodeStatus.Passed ? 'completed'
          : terminalStatus === WorkflowNodeStatus.WaitingHuman ? 'waiting_human' : 'stop_exhausted',
      };
    }

    // Check maxTraversals on chosen edge
    const used = edgeTraversals[chosen.id] ?? 0;
    if (chosen.maxTraversals !== undefined && used >= chosen.maxTraversals) {
      if (chosen.onExhausted === WorkflowExhaustedAction.FallbackNode && chosen.fallbackNodeId && nodeMap.has(chosen.fallbackNodeId)) {
        closeLastTrace(WorkflowNodeStatus.Retrying);
        const target = nodeMap.get(chosen.fallbackNodeId)!;
        trace.push({ nodeId: target.id, edgeId: chosen.id, status: WorkflowNodeStatus.Pulsing, startedAt: input.now });
        return {
          state: {
            activeNodeId: target.id,
            activeEdgeId: chosen.id,
            nodeProgressPercent: 10,
            nodeStatus: WorkflowNodeStatus.Pulsing,
            edgeTraversals,
            trace: trace.slice(-MAX_TRACE_ENTRIES),
          },
          nextNode: target,
          traversedEdge: chosen,
          outcome: 'escalated',
        };
      }
      if (chosen.onExhausted === WorkflowExhaustedAction.Ask) {
        closeLastTrace(WorkflowNodeStatus.WaitingHuman);
        return {
          state: {
            activeNodeId: currentId,
            activeEdgeId: chosen.id,
            nodeProgressPercent: state.nodeProgressPercent,
            nodeStatus: WorkflowNodeStatus.WaitingHuman,
            edgeTraversals,
            trace: trace.slice(-MAX_TRACE_ENTRIES),
          },
          nextNode: null,
          traversedEdge: chosen,
          outcome: 'waiting_human',
        };
      }
      closeLastTrace(WorkflowNodeStatus.Failed);
      return {
        state: {
          activeNodeId: currentId,
          activeEdgeId: chosen.id,
          nodeProgressPercent: state.nodeProgressPercent,
          nodeStatus: WorkflowNodeStatus.Failed,
          edgeTraversals,
          trace: trace.slice(-MAX_TRACE_ENTRIES),
        },
        nextNode: null,
        traversedEdge: chosen,
        outcome: 'stop_exhausted',
      };
    }

    edgeTraversals[chosen.id] = used + 1;
    const isRetryEdge = chosen.on === WorkflowEdgeTrigger.ChangesRequested || chosen.on === WorkflowEdgeTrigger.CheckFailed;
    closeLastTrace(isRetryEdge ? WorkflowNodeStatus.Retrying : WorkflowNodeStatus.Passed);

    // Traverse into target and auto-resolve chained Condition nodes
    let targetId = chosen.to;
    let lastEdge: WorkflowEdge = chosen;
    for (let hop = 0; hop < MAX_CONDITION_HOPS; hop++) {
      const target = nodeMap.get(targetId);
      if (!target) break;
      if (target.kind !== WorkflowNodeKind.Condition) {
        const nextStatus = target.kind === WorkflowNodeKind.Human
          ? WorkflowNodeStatus.WaitingHuman
          : isRetryEdge ? WorkflowNodeStatus.Retrying : WorkflowNodeStatus.Pulsing;
        trace.push({ nodeId: target.id, edgeId: lastEdge.id, status: nextStatus, startedAt: input.now });
        return {
          state: {
            activeNodeId: target.id,
            activeEdgeId: lastEdge.id,
            nodeProgressPercent: target.kind === WorkflowNodeKind.Human ? 100 : 12,
            nodeStatus: nextStatus,
            edgeTraversals,
            trace: trace.slice(-MAX_TRACE_ENTRIES),
          },
          nextNode: target,
          traversedEdge: lastEdge,
          outcome: target.kind === WorkflowNodeKind.Human ? 'waiting_human' : 'continue',
        };
      }
      const matched = this.evaluateCondition(target.condition, input.conditionContext ?? {});
      const condEdges = graph.edges.filter(e => e.from === target.id);
      const branch = condEdges.find(e => e.on === (matched ? WorkflowEdgeTrigger.True : WorkflowEdgeTrigger.False))
        ?? condEdges.find(e => e.on === WorkflowEdgeTrigger.Default);
      trace.push({
        nodeId: target.id,
        edgeId: lastEdge.id,
        status: WorkflowNodeStatus.Passed,
        startedAt: input.now,
        finishedAt: input.now,
        summary: `${target.label}: ${matched ? 'Да' : 'Нет'}`,
      });
      if (!branch) {
        return {
          state: {
            activeNodeId: null,
            activeEdgeId: lastEdge.id,
            nodeProgressPercent: 100,
            nodeStatus: WorkflowNodeStatus.Passed,
            edgeTraversals,
            trace: trace.slice(-MAX_TRACE_ENTRIES),
          },
          nextNode: null,
          traversedEdge: lastEdge,
          outcome: 'completed',
        };
      }
      edgeTraversals[branch.id] = (edgeTraversals[branch.id] ?? 0) + 1;
      targetId = branch.to;
      lastEdge = branch;
    }

    return {
      state: {
        activeNodeId: targetId,
        activeEdgeId: lastEdge.id,
        nodeProgressPercent: 10,
        nodeStatus: WorkflowNodeStatus.Pulsing,
        edgeTraversals,
        trace: trace.slice(-MAX_TRACE_ENTRIES),
      },
      nextNode: nodeMap.get(targetId) ?? null,
      traversedEdge: lastEdge,
      outcome: 'continue',
    };
  }

  private static selectEdge(
    outgoing: WorkflowEdge[],
    trigger: WorkflowEdgeTrigger,
    ctx?: WorkflowConditionContext,
  ): WorkflowEdge | undefined {
    const exact = outgoing.filter(e => e.on === trigger);
    for (const edge of exact) {
      if (!edge.conditionExpr || this.evaluateCondition(edge.conditionExpr, ctx ?? {})) return edge;
    }
    const exprEdges = outgoing.filter(e => e.on === WorkflowEdgeTrigger.Expr && e.conditionExpr);
    for (const edge of exprEdges) {
      if (this.evaluateCondition(edge.conditionExpr!, ctx ?? {})) return edge;
    }
    return outgoing.find(e => e.on === WorkflowEdgeTrigger.Default);
  }

  private static fieldValue(field: WorkflowConditionField, ctx: WorkflowConditionContext): unknown {
    switch (field) {
      case WorkflowConditionField.TaskType: return ctx.taskType;
      case WorkflowConditionField.Complexity: return ctx.complexity;
      case WorkflowConditionField.Risk: return ctx.risk;
      case WorkflowConditionField.Uncertainty: return ctx.uncertainty;
      case WorkflowConditionField.HasPlan: return ctx.hasPlan;
      case WorkflowConditionField.ChangedFiles: return ctx.changedFiles;
      case WorkflowConditionField.Verdict: return ctx.verdict;
      case WorkflowConditionField.RequiresManualTest: return ctx.requiresManualTest;
    }
  }
}
