import type { CheckWorkflowNode, ActionWorkflowNode, WorkflowCheckEvidence, WorkflowNode } from './workflow-graph.js';
import { WorkflowActionKind, WorkflowEdgeTrigger, WorkflowNodeKind } from './workflow-graph.js';

export type ExecutableWorkflowNode = CheckWorkflowNode | ActionWorkflowNode;
export function isExecutableWorkflowNode(node?: WorkflowNode | null): node is ExecutableWorkflowNode {
  return node?.kind === WorkflowNodeKind.Check || (node?.kind === WorkflowNodeKind.Action && isWorkerAction(node.action));
}
export interface WorkflowNodeRequest {
  index: number;
  node: ExecutableWorkflowNode;
}
export interface WorkflowNodeReceipt {
  nodeId: string;
  trigger: WorkflowEdgeTrigger;
  summary: string;
  checkEvidence?: WorkflowCheckEvidence;
}

export function isWorkerAction(action: WorkflowActionKind): boolean {
  return action === WorkflowActionKind.HttpRequest
    || action === WorkflowActionKind.ShellCommand
    || action === WorkflowActionKind.McpCall;
}
