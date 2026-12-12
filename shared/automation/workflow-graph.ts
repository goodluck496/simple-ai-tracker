import type { AgentRole, AgentVerdict, CheckCommand } from './contracts.js';

export const WorkflowNodeKind = {
  Agent: 'agent',
  Check: 'check',
  Condition: 'condition',
  Action: 'action',
  Human: 'human',
  Parallel: 'parallel',
  Join: 'join',
} as const;
export type WorkflowNodeKind = typeof WorkflowNodeKind[keyof typeof WorkflowNodeKind];
export const WORKFLOW_NODE_KINDS = Object.values(WorkflowNodeKind);

export const WorkflowEdgeTrigger = {
  Pass: 'pass',
  ChangesRequested: 'changes_requested',
  Questions: 'questions',
  Blocked: 'blocked',
  CheckFailed: 'check_failed',
  Error: 'error',
  Expr: 'expr',
  True: 'true',
  False: 'false',
  Default: 'default',
} as const;
export type WorkflowEdgeTrigger = typeof WorkflowEdgeTrigger[keyof typeof WorkflowEdgeTrigger];
export const WORKFLOW_EDGE_TRIGGERS = Object.values(WorkflowEdgeTrigger);

export const WorkflowExhaustedAction = {
  Stop: 'stop',
  Ask: 'ask',
  FallbackNode: 'fallback_node',
} as const;
export type WorkflowExhaustedAction = typeof WorkflowExhaustedAction[keyof typeof WorkflowExhaustedAction];
export const WORKFLOW_EXHAUSTED_ACTIONS = Object.values(WorkflowExhaustedAction);

export const WorkflowActionKind = {
  Commit: 'commit',
  DecomposeDag: 'decompose_dag',
  DoctorDiagnose: 'doctor_diagnose',
  SquashMerge: 'squash_merge',
  PostOp: 'post_op',
  McpCall: 'mcp_call',
  ShellCommand: 'shell_command',
  HttpRequest: 'http_request',
} as const;
export type WorkflowActionKind = typeof WorkflowActionKind[keyof typeof WorkflowActionKind];
export const WORKFLOW_ACTION_KINDS = Object.values(WorkflowActionKind);

export interface WorkflowActionConfig {
  /** Shell command executable (for shell_command). */
  command?: string;
  /** Shell command arguments (for shell_command). */
  args?: string[];
  /** Working directory mode for shell_command (default: 'worktree'). */
  cwdMode?: 'worktree' | 'repo';
  /** MCP server name (for mcp_call). */
  mcpServer?: string;
  /** MCP tool name to invoke (for mcp_call). */
  mcpTool?: string;
  /** JSON arguments template for mcp_call (supports {{task.id}}, {{run.branch}}, {{run.commitSha}}). */
  mcpArgsJson?: string;
  /** Target URL for http_request. */
  url?: string;
  /** HTTP method for http_request (default: 'POST'). */
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH';
  /** Env variable name holding Bearer token (secrets are never stored in graph JSON). */
  authTokenEnvVar?: string;
  /** Body template for http_request. */
  bodyTemplate?: string;
  /** Expected HTTP status codes (default: 200-299). */
  expectedStatus?: number[];
  /** Execution timeout in seconds (1..300, default: 30). */
  timeoutSec?: number;
  /** Key under which output is saved for downstream IF / agents. */
  saveOutputAs?: string;
  /** Treat failure as non-fatal and continue along Pass edge. */
  continueOnError?: boolean;
}

export const WorkflowHumanKind = {
  Questions: 'questions',
  PlanApproval: 'plan_approval',
  Review: 'review',
} as const;
export type WorkflowHumanKind = typeof WorkflowHumanKind[keyof typeof WorkflowHumanKind];
export const WORKFLOW_HUMAN_KINDS = Object.values(WorkflowHumanKind);

export const WorkflowConditionField = {
  TaskType: 'taskType',
  Complexity: 'complexity',
  Risk: 'risk',
  Uncertainty: 'uncertainty',
  HasPlan: 'hasPlan',
  ChangedFiles: 'changedFiles',
  Verdict: 'verdict',
  RequiresManualTest: 'requiresManualTest',
  TouchesUi: 'touchesUi',
  /** Router signal: the task introduces or changes architecture/contracts (needs the analyst stage). */
  NeedsArchitecture: 'needsArchitecture',
  /** Router signal: the task changes UI (needs the designer stage). */
  NeedsDesign: 'needsDesign',
} as const;
export type WorkflowConditionField = typeof WorkflowConditionField[keyof typeof WorkflowConditionField];
export const WORKFLOW_CONDITION_FIELDS = Object.values(WorkflowConditionField);

export const WorkflowConditionOp = {
  Eq: 'eq',
  Neq: 'neq',
  In: 'in',
  Matches: 'matches',
  Truthy: 'truthy',
  Falsy: 'falsy',
} as const;
export type WorkflowConditionOp = typeof WorkflowConditionOp[keyof typeof WorkflowConditionOp];
export const WORKFLOW_CONDITION_OPS = Object.values(WorkflowConditionOp);

export interface WorkflowConditionSpec {
  field: WorkflowConditionField;
  op: WorkflowConditionOp;
  value?: string | string[] | boolean;
}

export interface WorkflowNodePosition {
  x: number;
  y: number;
}

export interface WorkflowNodeBase {
  id: string;
  kind: WorkflowNodeKind;
  label: string;
  description?: string;
  position?: WorkflowNodePosition;
}

export const WorkflowContextInput = {
  Description: 'description',
  Plan: 'plan',
  Attachments: 'attachments',
  Screenshots: 'screenshots',
  DesignMockup: 'design_mockup',
  Comments: 'comments',
  Questions: 'questions',
  Relations: 'relations',
  GitDiff: 'git_diff',
} as const;
export type WorkflowContextInput = typeof WorkflowContextInput[keyof typeof WorkflowContextInput];
export const WORKFLOW_CONTEXT_INPUTS = Object.values(WorkflowContextInput);

export type WorkflowAccessMode = 'read-only' | 'test-write' | 'write';

/** How an agent node relates to the context of the previous agent node. */
export const AgentContextMode = { Fresh: 'fresh', Continue: 'continue', Blind: 'blind' } as const;
export type AgentContextMode = typeof AgentContextMode[keyof typeof AgentContextMode];
export const AGENT_CONTEXT_MODES = Object.values(AgentContextMode);

export interface AgentWorkflowNode extends WorkflowNodeBase {
  kind: typeof WorkflowNodeKind.Agent;
  profileId: string;
  role: AgentRole;
  accessMode: WorkflowAccessMode;
  skillIds?: string[];
  requireCodeMap?: boolean;
  mcpServers?: string[];
  /** Task card fields/artifacts this agent should focus on (e.g. screenshots, design_mockup, plan, attachments). */
  contextInputs?: WorkflowContextInput[];
  maxToolCalls?: number;
  /**
   * How this node relates to the previous agent node's context. `continue` keeps the same work order,
   * closed milestones and — where the runner supports it — the same conversation; `fresh` starts from a
   * bounded summary; `blind` sees only the task and its acceptance criteria (adversarial checks).
   */
  contextMode?: AgentContextMode;
  planRounds?: number;
  minPlanSteps?: number;
  minPlanReviews?: number;
  /** Optional nested step-by-step micro-graph (playbook) executed inside this agent. */
  subGraph?: WorkflowGraph;
}

export interface CheckWorkflowNode extends WorkflowNodeBase {
  kind: typeof WorkflowNodeKind.Check;
  /** Zero-based indices into settings.checks; empty/undefined executes all configured checks. */
  checkIndices?: number[];
  /** Optional node-specific commands instead of referencing settings.checks. */
  commands?: CheckCommand[];
  requireCleanTree?: boolean;
  /** Only a completed non-zero command is accepted as a baseline reproduction. */
  requireReproducedFailure?: boolean;
  /** Verification must run after this baseline on a different commit. */
  baselineCheckId?: string;
}

export interface ConditionWorkflowNode extends WorkflowNodeBase {
  kind: typeof WorkflowNodeKind.Condition;
  condition: WorkflowConditionSpec;
}

export interface ActionWorkflowNode extends WorkflowNodeBase {
  kind: typeof WorkflowNodeKind.Action;
  action: WorkflowActionKind;
  config?: WorkflowActionConfig;
}

export interface HumanWorkflowNode extends WorkflowNodeBase {
  kind: typeof WorkflowNodeKind.Human;
  humanKind: WorkflowHumanKind;
}

export interface ParallelWorkflowNode extends WorkflowNodeBase {
  kind: typeof WorkflowNodeKind.Parallel;
  branchNodeIds: string[];
  joinNodeId?: string;
}

export interface JoinWorkflowNode extends WorkflowNodeBase {
  kind: typeof WorkflowNodeKind.Join;
  mode: 'all' | 'any';
}

export type WorkflowNode =
  | AgentWorkflowNode
  | CheckWorkflowNode
  | ConditionWorkflowNode
  | ActionWorkflowNode
  | HumanWorkflowNode
  | ParallelWorkflowNode
  | JoinWorkflowNode;

export interface WorkflowEdge {
  id: string;
  from: string;
  to: string;
  on: WorkflowEdgeTrigger;
  label?: string;
  conditionExpr?: WorkflowConditionSpec;
  maxTraversals?: number;
  onExhausted?: WorkflowExhaustedAction;
  fallbackNodeId?: string;
  /** Optional intermediate bend points so users can route pipes around nodes and other edges. */
  waypoints?: WorkflowNodePosition[];
  /** Optional normalized badge position along the pipe (0.12..0.88). */
  labelPosition?: number;
}

export interface WorkflowPolicies {
  requireCheckAfterWrite?: boolean;
  requireCycleLimits?: boolean;
}

export interface WorkflowGraph {
  version: 1;
  id: string;
  name: string;
  entryNodeId: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  policies?: WorkflowPolicies;
}

export interface WorkflowGraphSnapshot {
  id: string;
  savedAt: string;
  version: string;
  name: string;
  nodeCount: number;
  edgeCount: number;
  graph: WorkflowGraph;
}

/** Named, user-owned graph kept in project settings next to the live workflow graph. */
export interface SavedWorkflowGraph {
  id: string;
  name: string;
  savedAt: string;
  graph: WorkflowGraph;
}

export const WORKFLOW_LIBRARY_LIMITS = {
  maxGraphs: 20,
  maxNameLength: 60,
  maxIdLength: 64,
} as const;

export const WorkflowNodeStatus = {
  Idle: 'idle',
  Pulsing: 'pulsing',
  Passed: 'passed',
  Failed: 'failed',
  WaitingHuman: 'waiting_human',
  Retrying: 'retrying',
  Skipped: 'skipped',
} as const;
export type WorkflowNodeStatus = typeof WorkflowNodeStatus[keyof typeof WorkflowNodeStatus];

export interface WorkflowCheckEvidence {
  sha: string;
  commands: { label: string; exitCode: number | null }[];
}

export interface WorkflowTraceEntry {
  nodeId: string;
  edgeId?: string;
  status: WorkflowNodeStatus;
  startedAt: string;
  finishedAt?: string;
  verdict?: AgentVerdict;
  tokens?: number;
  summary?: string;
  conditionValue?: string;
  checkEvidence?: WorkflowCheckEvidence;
}

export interface WorkflowParallelBranchState {
  branchNodeIds: string[];
  completed: string[];
  failed: string[];
  joinNodeId?: string;
  mode: 'all' | 'any';
  continuation?: { rootId: string; nodeId: string };
}

/** Live execution state for SVG signal/impulse visualization and replay. */
export interface WorkflowRunState {
  activeNodeId: string | null;
  activeEdgeId?: string | null;
  nodeProgressPercent: number;
  nodeStatus: WorkflowNodeStatus;
  edgeTraversals: Record<string, number>;
  trace: WorkflowTraceEntry[];
  /** Active parallel fork tracking for Parallel/Join graph execution. */
  parallelBranches?: Record<string, WorkflowParallelBranchState>;
  /** Live micro-graph (subGraph / WorkOrder) active step inside the current Agent node. */
  activeSubNodeId?: string | null;
  subNodeStatus?: WorkflowNodeStatus;
  subNodeProgressPercent?: number;
  subTrace?: WorkflowTraceEntry[];
}

export const WORKFLOW_GRAPH_LIMITS = {
  maxNodes: 40,
  maxEdges: 120,
  maxLabelLength: 120,
  maxDescriptionLength: 500,
  idPattern: /^[a-zA-Z0-9][\w-]{0,79}$/,
} as const;
