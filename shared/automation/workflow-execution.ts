import type { CheckWorkflowNode, ActionWorkflowNode } from './workflow-graph.js';
import { WorkflowActionKind, WorkflowEdgeTrigger } from './workflow-graph.js';

export type ExecutableWorkflowNode = CheckWorkflowNode | ActionWorkflowNode;
export interface WorkflowNodeRequest {
  index: number;
  node: ExecutableWorkflowNode;
}
export interface WorkflowNodeReceipt {
  nodeId: string;
  trigger: WorkflowEdgeTrigger;
  summary: string;
}

export function isWorkerAction(action: WorkflowActionKind): boolean {
  return action === WorkflowActionKind.HttpRequest
    || action === WorkflowActionKind.ShellCommand
    || action === WorkflowActionKind.McpCall;
}
