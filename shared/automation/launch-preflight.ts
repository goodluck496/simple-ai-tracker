import type { AgentRole, RunnerId } from './contracts.js';

export type LaunchPreflightSeverity = 'error' | 'warning';

export type LaunchPreflightStatus = 'ok' | 'warning' | 'error';

export type LaunchPreflightResourceStatus = 'ok' | 'warning' | 'error' | 'unverified';

export type LaunchPreflightIssueCode =
  | 'CONFIG_INVALID'
  | 'OPEN_QUESTIONS'
  | 'PLAN_REQUIRED'
  | 'INVALID_ENTRY_NODE'
  | 'PROFILE_MISSING'
  | 'CONNECTION_MISSING'
  | 'MODEL_INCOMPATIBLE'
  | 'MODEL_NOT_FOUND'
  | 'MODEL_DEPRECATED'
  | 'MODEL_PROBE_FAILED'
  | 'MODEL_PROBE_TIMEOUT'
  | 'MODEL_UNVERIFIED'
  | 'MCP_UNSUPPORTED_RUNNER'
  | 'MCP_UNREACHABLE'
  | 'MCP_TOOL_MISSING'
  | 'MCP_PROBE_FAILED'
  | 'MCP_PROBE_TIMEOUT'
  | 'MCP_UNVERIFIED'
  | 'WORKER_OFFLINE'
  | 'PREFLIGHT_WARNING';

export interface LaunchPreflightIssue {
  severity: LaunchPreflightSeverity;
  code: LaunchPreflightIssueCode;
  message: string;
  action?: string;
  nodeIds?: string[];
  nodeLabels?: string[];
  profileId?: string;
  mcpName?: string;
  toolName?: string;
}

export interface LaunchPreflightNode {
  id: string;
  label: string;
  kind: string;
  isFirst: boolean;
}

export interface LaunchPreflightProfile {
  id: string;
  role: AgentRole;
  model: string;
  runner?: RunnerId;
  nodeIds?: string[];
  nodeLabels?: string[];
  status?: LaunchPreflightResourceStatus;
  reason?: string;
}

export interface LaunchPreflightMcp {
  name: string;
  nodeIds: string[];
  nodeLabels: string[];
  requiredTools?: string[];
  status: LaunchPreflightResourceStatus;
  reason?: string;
}

export interface LaunchPreflightReport {
  ok: boolean;
  status: LaunchPreflightStatus;
  checkedAt: string;
  snapshotId: string;
  graphName?: string;
  workerOnline: boolean;
  workerId?: string;
  firstNode: string | null;
  potentialNodes: LaunchPreflightNode[];
  profiles: LaunchPreflightProfile[];
  requiredMcps: LaunchPreflightMcp[];
  issues: LaunchPreflightIssue[];
  /** Backwards-compatible list of error messages (plus legacy problem strings). */
  problems: string[];
}
