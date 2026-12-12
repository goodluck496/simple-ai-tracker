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
  type ActionWorkflowNode,
  type AgentWorkflowNode,
  type CheckWorkflowNode,
  type HumanWorkflowNode,
  type JoinWorkflowNode,
  type ParallelWorkflowNode,
  type WorkflowConditionSpec,
  type WorkflowEdge,
  type WorkflowGraph,
  type WorkflowNode,
  type WorkflowParallelBranchState,
  type WorkflowRunState,
  type WorkflowTraceEntry,
  type WorkflowCheckEvidence,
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
  touchesUi?: boolean;
  /** Router decision flags that let a graph skip analyst/designer for small non-UI work. */
  needsArchitecture?: boolean;
  needsDesign?: boolean;
}

export interface WorkflowStepInput {
  trigger: WorkflowEdgeTrigger;
  now: string;
  verdict?: AgentVerdict;
  tokens?: number;
  summary?: string;
  checkEvidence?: WorkflowCheckEvidence;
  conditionContext?: WorkflowConditionContext;
  /** When true (e.g. trustedExecution), finite edge maxTraversals limits are bypassed. */
  ignoreEdgeLimits?: boolean;
}

export interface WorkflowStepResult {
  state: WorkflowRunState;
  nextNode: WorkflowNode | null;
  traversedEdge: WorkflowEdge | null;
  outcome: 'continue' | 'completed' | 'waiting_human' | 'stop_exhausted' | 'escalated';
}

export interface WorkflowNodeExecutionResult {
  trigger: WorkflowEdgeTrigger;
  verdict?: AgentVerdict;
  tokens?: number;
  summary?: string;
  contextPatch?: Partial<WorkflowConditionContext>;
}

export interface WorkflowGraphHandlers {
  runAgent: (node: AgentWorkflowNode, ctx: WorkflowConditionContext) => Promise<WorkflowNodeExecutionResult> | WorkflowNodeExecutionResult;
  runCheck?: (node: CheckWorkflowNode, ctx: WorkflowConditionContext) => Promise<WorkflowNodeExecutionResult> | WorkflowNodeExecutionResult;
  runAction?: (node: ActionWorkflowNode, ctx: WorkflowConditionContext) => Promise<WorkflowNodeExecutionResult> | WorkflowNodeExecutionResult;
  onHuman?: (node: HumanWorkflowNode, state: WorkflowRunState) => Promise<void> | void;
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
      edges: graph.edges.map(({ waypoints: _wp, labelPosition: _lp, ...rest }) => rest),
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

  /**
   * Initializes a graph run and immediately resolves leading Condition or Parallel nodes
   * so execution begins on the first concrete executable node.
   */
  public static start(
    graph: WorkflowGraph,
    now: string,
    conditionContext?: WorkflowConditionContext,
  ): WorkflowRunState {
    const base = this.initialState(graph, now);
    const nodeMap = new Map(graph.nodes.map(n => [n.id, n]));
    const entry = graph.entryNodeId ? nodeMap.get(graph.entryNodeId) : undefined;
    if (!entry) return base;
    if (entry.kind !== WorkflowNodeKind.Condition && entry.kind !== WorkflowNodeKind.Parallel) return base;

    const edgeTraversals: Record<string, number> = {};
    const trace: WorkflowTraceEntry[] = [];
    const parallelBranches: Record<string, WorkflowParallelBranchState> = {};
    const resolved = this.resolveControlNodes(
      graph,
      nodeMap,
      entry.id,
      null,
      false,
      now,
      conditionContext,
      edgeTraversals,
      trace,
      parallelBranches,
    );
    return {
      ...resolved.state,
      ...(Object.keys(parallelBranches).length ? { parallelBranches } : {}),
    };
  }

  /**
   * Maps an Agent workflow node back to its stage index in settings.pipeline.
   * Returns -1 when the custom graph references an agent profile not currently in pipeline[].
   */
  public static resolveStageIndex(
    graph: WorkflowGraph,
    nodeId: string,
    settings: Pick<AutomationSettings, 'pipeline' | 'agents'>,
  ): number {
    const node = graph.nodes.find(n => n.id === nodeId);
    if (!node || node.kind !== WorkflowNodeKind.Agent) return -1;
    const match = /^stage-(\d+)$/.exec(nodeId);
    if (match) {
      const idx = Number(match[1]) - 1;
      if (idx >= 0 && idx < settings.pipeline.length && settings.pipeline[idx] === node.profileId) {
        return idx;
      }
    }
    return settings.pipeline.indexOf(node.profileId);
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
   * Automatically resolves chained Condition, Parallel, and Join nodes and enforces edge.maxTraversals + onExhausted.
   */
  public static step(graph: WorkflowGraph, state: WorkflowRunState, input: WorkflowStepInput): WorkflowStepResult {
    const nodeMap = new Map(graph.nodes.map(node => [node.id, node]));
    const currentId = state.activeNodeId;
    const edgeTraversals = { ...state.edgeTraversals };
    const trace: WorkflowTraceEntry[] = state.trace.map(entry => ({ ...entry }));
    const parallelBranches: Record<string, WorkflowParallelBranchState> = {};
    if (state.parallelBranches) {
      for (const [key, val] of Object.entries(state.parallelBranches)) {
        parallelBranches[key] = {
          ...val,
          branchNodeIds: [...val.branchNodeIds],
          completed: [...val.completed],
          failed: [...val.failed],
        };
      }
    }

    const withParallel = (nextState: WorkflowRunState): WorkflowRunState =>
      Object.keys(parallelBranches).length ? { ...nextState, parallelBranches } : nextState;

    if (!currentId || !nodeMap.has(currentId)) {
      return {
        state: withParallel({ ...state, activeNodeId: null, activeEdgeId: null, nodeProgressPercent: 100, nodeStatus: WorkflowNodeStatus.Passed }),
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
        if (input.checkEvidence) last.checkEvidence = input.checkEvidence;
      } else {
        trace.push({
          nodeId: currentId,
          status,
          startedAt: input.now,
          finishedAt: input.now,
          ...(input.verdict ? { verdict: input.verdict } : {}),
          ...(input.tokens !== undefined ? { tokens: input.tokens } : {}),
          ...(input.summary ? { summary: input.summary.slice(0, 400) } : {}),
          ...(input.checkEvidence ? { checkEvidence: input.checkEvidence } : {}),
        });
      }
    };

    // Check if currentId is a branch inside an active Parallel fork
    const activeParallelEntry = Object.entries(parallelBranches).find(
      ([, pb]) => pb.branchNodeIds.includes(currentId) || pb.continuation?.nodeId === currentId,
    );
    const outgoing = graph.edges.filter(e => e.from === currentId);
    const chosen = this.selectEdge(outgoing, input.trigger, input.conditionContext);

    if (activeParallelEntry) {
      const [forkId, pb] = activeParallelEntry;
      const leadsToJoin = !chosen || (pb.joinNodeId && chosen.to === pb.joinNodeId)
        || nodeMap.get(chosen.to)?.kind === WorkflowNodeKind.Join;
      if (leadsToJoin) {
        const branchId = pb.continuation?.nodeId === currentId ? pb.continuation.rootId : currentId;
        delete pb.continuation;
        const succeeded = input.trigger === WorkflowEdgeTrigger.Pass;
        closeLastTrace(succeeded ? WorkflowNodeStatus.Passed : WorkflowNodeStatus.Failed);
        if (succeeded) {
          if (!pb.completed.includes(branchId)) pb.completed.push(branchId);
        } else {
          if (!pb.failed.includes(branchId)) pb.failed.push(branchId);
        }
        const joinSatisfied = pb.mode === 'any'
          ? pb.completed.length > 0 || (pb.completed.length + pb.failed.length >= pb.branchNodeIds.length)
          : (pb.completed.length + pb.failed.length >= pb.branchNodeIds.length);

        if (!joinSatisfied) {
          const nextBranchId = pb.branchNodeIds.find(
            id => !pb.completed.includes(id) && !pb.failed.includes(id),
          );
          if (nextBranchId && nodeMap.has(nextBranchId)) {
            const nextBranch = nodeMap.get(nextBranchId)!;
            trace.push({ nodeId: nextBranch.id, status: WorkflowNodeStatus.Pulsing, startedAt: input.now });
            return {
              state: withParallel({
                activeNodeId: nextBranch.id,
                activeEdgeId: chosen?.id ?? null,
                nodeProgressPercent: Math.round(((pb.completed.length + pb.failed.length) / pb.branchNodeIds.length) * 100),
                nodeStatus: WorkflowNodeStatus.Pulsing,
                edgeTraversals,
                trace: trace.slice(-MAX_TRACE_ENTRIES),
              }),
              nextNode: nextBranch,
              traversedEdge: chosen ?? null,
              outcome: 'continue',
            };
          }
        }

        // Fork is complete — advance past Join node (or finish)
        delete parallelBranches[forkId];
        const joinPassed = pb.mode === 'any' ? pb.completed.length > 0 : pb.failed.length === 0;
        const joinId = pb.joinNodeId ?? (chosen && nodeMap.get(chosen.to)?.kind === WorkflowNodeKind.Join ? chosen.to : undefined);
        if (joinId && nodeMap.has(joinId)) {
          trace.push({
            nodeId: joinId,
            edgeId: chosen?.id,
            status: joinPassed ? WorkflowNodeStatus.Passed : WorkflowNodeStatus.Failed,
            startedAt: input.now,
            finishedAt: input.now,
            summary: `Join (${pb.mode}): ${pb.completed.length}/${pb.branchNodeIds.length} успешно`,
          });
          const joinOutgoing = graph.edges.filter(e => e.from === joinId);
          const joinEdge = this.selectEdge(
            joinOutgoing,
            joinPassed ? WorkflowEdgeTrigger.Pass : WorkflowEdgeTrigger.Error,
            input.conditionContext,
          );
          if (!joinEdge) {
            return {
              state: withParallel({
                activeNodeId: joinPassed ? null : joinId,
                activeEdgeId: chosen?.id ?? null,
                nodeProgressPercent: joinPassed ? 100 : state.nodeProgressPercent,
                nodeStatus: joinPassed ? WorkflowNodeStatus.Passed : WorkflowNodeStatus.Failed,
                edgeTraversals,
                trace: trace.slice(-MAX_TRACE_ENTRIES),
              }),
              nextNode: null,
              traversedEdge: chosen ?? null,
              outcome: joinPassed ? 'completed' : 'stop_exhausted',
            };
          }
          edgeTraversals[joinEdge.id] = (edgeTraversals[joinEdge.id] ?? 0) + 1;
          const resolved = this.resolveControlNodes(
            graph, nodeMap, joinEdge.to, joinEdge, !joinPassed, input.now, input.conditionContext,
            edgeTraversals, trace, parallelBranches,
          );
          return { ...resolved, state: withParallel(resolved.state) };
        }
        return {
          state: withParallel({
            activeNodeId: joinPassed ? null : currentId,
            activeEdgeId: chosen?.id ?? null,
            nodeProgressPercent: joinPassed ? 100 : state.nodeProgressPercent,
            nodeStatus: joinPassed ? WorkflowNodeStatus.Passed : WorkflowNodeStatus.Failed,
            edgeTraversals,
            trace: trace.slice(-MAX_TRACE_ENTRIES),
          }),
          nextNode: null,
          traversedEdge: chosen ?? null,
          outcome: joinPassed ? 'completed' : 'stop_exhausted',
        };
      }
    }

    if (!chosen) {
      const terminalStatus = input.trigger === WorkflowEdgeTrigger.Pass
        ? WorkflowNodeStatus.Passed
        : input.trigger === WorkflowEdgeTrigger.Questions
          ? WorkflowNodeStatus.WaitingHuman
          : WorkflowNodeStatus.Failed;
      closeLastTrace(terminalStatus);
      return {
        state: withParallel({
          activeNodeId: terminalStatus === WorkflowNodeStatus.Passed ? null : currentId,
          activeEdgeId: null,
          nodeProgressPercent: terminalStatus === WorkflowNodeStatus.Passed ? 100 : state.nodeProgressPercent,
          nodeStatus: terminalStatus,
          edgeTraversals,
          trace: trace.slice(-MAX_TRACE_ENTRIES),
        }),
        nextNode: null,
        traversedEdge: null,
        outcome: terminalStatus === WorkflowNodeStatus.Passed ? 'completed'
          : terminalStatus === WorkflowNodeStatus.WaitingHuman ? 'waiting_human' : 'stop_exhausted',
      };
    }

    // Check maxTraversals on chosen edge
    const used = edgeTraversals[chosen.id] ?? 0;
    if (!input.ignoreEdgeLimits && chosen.maxTraversals !== undefined && used >= chosen.maxTraversals) {
      if (chosen.onExhausted === WorkflowExhaustedAction.FallbackNode && chosen.fallbackNodeId && nodeMap.has(chosen.fallbackNodeId)) {
        closeLastTrace(WorkflowNodeStatus.Retrying);
        const target = nodeMap.get(chosen.fallbackNodeId)!;
        trace.push({ nodeId: target.id, edgeId: chosen.id, status: WorkflowNodeStatus.Pulsing, startedAt: input.now });
        return {
          state: withParallel({
            activeNodeId: target.id,
            activeEdgeId: chosen.id,
            nodeProgressPercent: 10,
            nodeStatus: WorkflowNodeStatus.Pulsing,
            edgeTraversals,
            trace: trace.slice(-MAX_TRACE_ENTRIES),
          }),
          nextNode: target,
          traversedEdge: chosen,
          outcome: 'escalated',
        };
      }
      if (chosen.onExhausted === WorkflowExhaustedAction.Ask) {
        closeLastTrace(WorkflowNodeStatus.WaitingHuman);
        return {
          state: withParallel({
            activeNodeId: currentId,
            activeEdgeId: chosen.id,
            nodeProgressPercent: state.nodeProgressPercent,
            nodeStatus: WorkflowNodeStatus.WaitingHuman,
            edgeTraversals,
            trace: trace.slice(-MAX_TRACE_ENTRIES),
          }),
          nextNode: null,
          traversedEdge: chosen,
          outcome: 'waiting_human',
        };
      }
      closeLastTrace(WorkflowNodeStatus.Failed);
      return {
        state: withParallel({
          activeNodeId: currentId,
          activeEdgeId: chosen.id,
          nodeProgressPercent: state.nodeProgressPercent,
          nodeStatus: WorkflowNodeStatus.Failed,
          edgeTraversals,
          trace: trace.slice(-MAX_TRACE_ENTRIES),
        }),
        nextNode: null,
        traversedEdge: chosen,
        outcome: 'stop_exhausted',
      };
    }

    edgeTraversals[chosen.id] = used + 1;
    const isRetryEdge = chosen.on === WorkflowEdgeTrigger.ChangesRequested || chosen.on === WorkflowEdgeTrigger.CheckFailed;
    closeLastTrace(isRetryEdge ? WorkflowNodeStatus.Retrying : WorkflowNodeStatus.Passed);

    const resolved = this.resolveControlNodes(
      graph, nodeMap, chosen.to, chosen, isRetryEdge, input.now, input.conditionContext,
      edgeTraversals, trace, parallelBranches,
    );
    if (activeParallelEntry && resolved.nextNode && resolved.outcome === 'continue') {
      const [, fork] = activeParallelEntry;
      fork.continuation = { rootId: fork.continuation?.rootId ?? currentId, nodeId: resolved.nextNode.id };
    }
    return { ...resolved, state: withParallel(resolved.state) };
  }

  private static resolveControlNodes(
    graph: WorkflowGraph,
    nodeMap: Map<string, WorkflowNode>,
    startTargetId: string,
    initialEdge: WorkflowEdge | null,
    isRetryEdge: boolean,
    now: string,
    conditionContext: WorkflowConditionContext | undefined,
    edgeTraversals: Record<string, number>,
    trace: WorkflowTraceEntry[],
    parallelBranches: Record<string, WorkflowParallelBranchState>,
  ): WorkflowStepResult {
    let targetId = startTargetId;
    let lastEdge: WorkflowEdge | null = initialEdge;

    for (let hop = 0; hop < MAX_CONDITION_HOPS; hop++) {
      const target = nodeMap.get(targetId);
      if (!target) break;

      if (target.kind === WorkflowNodeKind.Condition) {
        const matched = this.evaluateCondition(target.condition, conditionContext ?? {});
        const value = this.fieldValue(target.condition.field, conditionContext ?? {});
        const condEdges = graph.edges.filter(e => e.from === target.id);
        const branch = condEdges.find(e => e.on === (matched ? WorkflowEdgeTrigger.True : WorkflowEdgeTrigger.False))
          ?? condEdges.find(e => e.on === WorkflowEdgeTrigger.Default);
        trace.push({
          nodeId: target.id,
          edgeId: lastEdge?.id,
          status: WorkflowNodeStatus.Passed,
          startedAt: now,
          finishedAt: now,
          summary: `${target.label}: ${matched ? 'Да' : 'Нет'}`,
          conditionValue: value === undefined ? 'не задано' : JSON.stringify(value).slice(0, 240),
        });
        if (!branch) {
          return {
            state: {
              activeNodeId: null,
              activeEdgeId: lastEdge?.id ?? null,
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
        continue;
      }

      if (target.kind === WorkflowNodeKind.Parallel) {
        const pNode = target as ParallelWorkflowNode;
        const validBranches = (pNode.branchNodeIds.length
          ? pNode.branchNodeIds
          : graph.edges.filter(e => e.from === pNode.id).map(e => e.to)
        ).filter(id => nodeMap.has(id));
        const joinNode = pNode.joinNodeId ? nodeMap.get(pNode.joinNodeId) as JoinWorkflowNode | undefined : undefined;
        trace.push({
          nodeId: pNode.id,
          edgeId: lastEdge?.id,
          status: WorkflowNodeStatus.Passed,
          startedAt: now,
          finishedAt: now,
          summary: `Параллельный запуск: ${validBranches.length} ветки`,
        });
        if (!validBranches.length) {
          if (pNode.joinNodeId && nodeMap.has(pNode.joinNodeId)) {
            targetId = pNode.joinNodeId;
            continue;
          }
          return {
            state: {
              activeNodeId: null,
              activeEdgeId: lastEdge?.id ?? null,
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
        parallelBranches[pNode.id] = {
          branchNodeIds: validBranches,
          completed: [],
          failed: [],
          joinNodeId: pNode.joinNodeId,
          mode: joinNode?.mode ?? 'all',
        };
        targetId = validBranches[0];
        continue;
      }

      const nextStatus = target.kind === WorkflowNodeKind.Human
        ? WorkflowNodeStatus.WaitingHuman
        : isRetryEdge ? WorkflowNodeStatus.Retrying : WorkflowNodeStatus.Pulsing;
      trace.push({ nodeId: target.id, edgeId: lastEdge?.id, status: nextStatus, startedAt: now });
      return {
        state: {
          activeNodeId: target.id,
          activeEdgeId: lastEdge?.id ?? null,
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

    return {
      state: {
        activeNodeId: targetId,
        activeEdgeId: lastEdge?.id ?? null,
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

  /**
   * Executes an entire WorkflowGraph end-to-end with pluggable async node handlers,
   * supporting Condition, Action, Check, Agent, Human, and concurrent Parallel/Join execution.
   */
  public static async executeGraph(
    graph: WorkflowGraph,
    handlers: WorkflowGraphHandlers,
    options: {
      conditionContext?: WorkflowConditionContext;
      maxSteps?: number;
      now?: () => string;
      onState?: (state: WorkflowRunState, node: WorkflowNode | null) => void | Promise<void>;
    } = {},
  ): Promise<{ state: WorkflowRunState; outcome: WorkflowStepResult['outcome']; stepsExecuted: number }> {
    const nowFn = options.now ?? (() => new Date().toISOString());
    const maxSteps = options.maxSteps ?? 64;
    const nodeMap = new Map(graph.nodes.map(n => [n.id, n]));
    const ctx: WorkflowConditionContext = { ...(options.conditionContext ?? {}) };
    let state = this.start(graph, nowFn(), ctx);
    let outcome: WorkflowStepResult['outcome'] = 'continue';
    let stepsExecuted = 0;

    while (state.activeNodeId && stepsExecuted < maxSteps) {
      const node = nodeMap.get(state.activeNodeId);
      if (!node) break;
      await options.onState?.(state, node);

      // Concurrent Parallel execution when a Parallel node is active (or has multiple pending branches)
      const activeForkEntry = state.parallelBranches
        ? Object.entries(state.parallelBranches).find(([, pb]) => pb.branchNodeIds.includes(node.id))
        : undefined;
      const fork = activeForkEntry?.[1];
      // Execute independent one-step handlers concurrently. Routes within a branch must resolve before the next branch starts.
      if (fork?.mode === 'all' && fork.branchNodeIds.length > 1 && !fork.completed.length && !fork.failed.length
        && !fork.continuation && fork.branchNodeIds.every(id => nodeMap.get(id)?.kind !== WorkflowNodeKind.Human
          && graph.edges.filter(edge => edge.from === id).every(edge => !edge.conditionExpr && edge.to === fork.joinNodeId))) {
        const branchResults = await Promise.all(
          fork.branchNodeIds.map(async branchId => {
            const branchNode = nodeMap.get(branchId);
            if (!branchNode) return { branchId, trigger: WorkflowEdgeTrigger.Error, summary: 'Branch node missing' };
            const res = await this.invokeNodeHandler(branchNode, handlers, ctx);
            return { branchId, ...res };
          }),
        );
        for (const res of branchResults) {
          stepsExecuted++;
          if (res.contextPatch) Object.assign(ctx, res.contextPatch);
          const stepRes = this.step(graph, { ...state, activeNodeId: res.branchId }, {
            trigger: res.trigger,
            now: nowFn(),
            verdict: res.verdict,
            tokens: res.tokens,
            summary: res.summary,
            conditionContext: ctx,
          });
          state = stepRes.state;
          outcome = stepRes.outcome;
          if (outcome !== 'continue') return { state, outcome, stepsExecuted };
          if (!state.parallelBranches || !Object.keys(state.parallelBranches).length) break;
        }
        continue;
      }

      if (node.kind === WorkflowNodeKind.Human) {
        await handlers.onHuman?.(node as HumanWorkflowNode, state);
        return { state, outcome: 'waiting_human', stepsExecuted };
      }

      const exec = await this.invokeNodeHandler(node, handlers, ctx);
      stepsExecuted++;
      if (exec.contextPatch) Object.assign(ctx, exec.contextPatch);
      const stepRes = this.step(graph, state, {
        trigger: exec.trigger,
        now: nowFn(),
        verdict: exec.verdict,
        tokens: exec.tokens,
        summary: exec.summary,
        conditionContext: ctx,
      });
      state = stepRes.state;
      outcome = stepRes.outcome;
      await options.onState?.(state, stepRes.nextNode);
      if (outcome !== 'continue' && outcome !== 'escalated') {
        return { state, outcome, stepsExecuted };
      }
    }

    return { state, outcome: state.activeNodeId ? 'stop_exhausted' : 'completed', stepsExecuted };
  }

  private static async invokeNodeHandler(
    node: WorkflowNode,
    handlers: WorkflowGraphHandlers,
    ctx: WorkflowConditionContext,
  ): Promise<WorkflowNodeExecutionResult> {
    switch (node.kind) {
      case WorkflowNodeKind.Agent:
        return handlers.runAgent(node as AgentWorkflowNode, ctx);
      case WorkflowNodeKind.Check:
        return handlers.runCheck
          ? handlers.runCheck(node as CheckWorkflowNode, ctx)
          : { trigger: WorkflowEdgeTrigger.Pass, summary: `Check ${node.label} passed` };
      case WorkflowNodeKind.Action:
        return handlers.runAction
          ? handlers.runAction(node as ActionWorkflowNode, ctx)
          : { trigger: WorkflowEdgeTrigger.Pass, summary: `Action ${node.action} executed` };
      default:
        return { trigger: WorkflowEdgeTrigger.Pass };
    }
  }

  public static selectEdge(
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
      case WorkflowConditionField.TouchesUi: return ctx.touchesUi;
      // Unknown routing flags keep the full route: an unset flag must never skip a stage.
      case WorkflowConditionField.NeedsArchitecture: return ctx.needsArchitecture ?? true;
      case WorkflowConditionField.NeedsDesign: return ctx.needsDesign ?? true;
    }
  }

  /**
   * Determines whether a task/plan touches UI/frontend layers (to route through Designer/VisualValidator
   * or skip them on pure backend/infra tasks).
   */
  public static detectTouchesUi(input: {
    tags?: ReadonlyArray<string | { name: string }>;
    planContent?: string | null;
    changedFiles?: readonly string[];
  }): boolean {
    const uiTagPattern = /^(ui|ux|frontend|design|css|scss|angular|web|layout|верстка|дизайн)$/i;
    if (input.tags?.some(t => uiTagPattern.test((typeof t === 'string' ? t : t.name).trim()))) {
      return true;
    }
    const uiFilePattern = /(?:^|\/)(?:web|frontend|client)\/|\.(?:component\.ts|html|scss|css|vue|tsx|jsx)$/i;
    if (input.changedFiles?.some(f => uiFilePattern.test(f.replace(/\\/g, '/')))) {
      return true;
    }
    if (input.planContent && /(?:web\/src\/|\.component\.ts|\.component\.html|\.component\.scss|\bp-table\b|\bp-dialog\b|\bp-select\b|PrimeNG)/i.test(input.planContent)) {
      return true;
    }
    return false;
  }
}
