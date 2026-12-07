import type {
  WorkflowEdge,
  WorkflowNode,
  WorkflowNodeKind,
  WorkflowNodeStatus,
} from '../../../../../shared/automation/workflow-graph';
import type { WorkflowValidationIssue } from '../../../../../shared/automation/workflow-validator';

export interface CanvasPoint {
  x: number;
  y: number;
}

/**
 * Library-agnostic view model for any workflow canvas renderer
 * (@foblex/flow, ngx-vflow, PixiJS, or custom SVG).
 */
export interface CanvasNodeView {
  id: string;
  kind: WorkflowNodeKind;
  label: string;
  subtitle: string;
  badge: string;
  position: CanvasPoint;
  status: WorkflowNodeStatus;
  progressPercent: number;
  isEntry: boolean;
  hasError: boolean;
  errorMessages: string[];
  node: WorkflowNode;
  /** Structured preview metadata for the cartoon hover schematic. */
  schematic: {
    detailLines: string[];
    conditionExpr?: string;
    accessMode?: 'read-only' | 'test-write' | 'write';
    commands?: string[];
  };
}

import type { EdgeVisualTone } from './workflow-labels';

export interface CanvasEdgeView {
  id: string;
  from: string;
  to: string;
  outputPortId: string;
  label: string;
  trigger: WorkflowEdge['on'];
  triggerIcon: string;
  triggerShortLabel: string;
  triggerTone: EdgeVisualTone;
  tooltip: string;
  isActive: boolean;
  isPassed: boolean;
  isRetry: boolean;
  hasError: boolean;
  traversals: number;
  maxTraversals?: number;
  /** 0..100 fill level along the active pipe when nerve impulse is flowing. */
  impulsePercent: number;
  /** Position along the pipe (0..1) for the label badge, offset from 0.5 so the center bend handle stays unobstructed. */
  badgePosition: number;
  waypoints: CanvasPoint[];
  edge: WorkflowEdge;
}

export interface CanvasEdgeWaypointsEvent {
  edgeId: string;
  waypoints: CanvasPoint[];
}

export interface CanvasEdgeBadgeMoveEvent {
  edgeId: string;
  position: number;
}

export interface CanvasNodeMoveEvent {
  nodeId: string;
  position: CanvasPoint;
}

export interface CanvasEdgeCreateEvent {
  fromNodeId: string;
  toNodeId: string;
  trigger?: WorkflowEdge['on'];
}

export interface CanvasSelectionEvent {
  nodeId: string | null;
  edgeId: string | null;
}

export interface CanvasContextMenuEvent {
  originalEvent: MouseEvent;
  targetKind: 'canvas' | 'node' | 'edge';
  nodeId?: string;
  edgeId?: string;
  canvasPosition: CanvasPoint;
}

export interface CanvasGuardrailSummary {
  issues: WorkflowValidationIssue[];
  byNode: Map<string, WorkflowValidationIssue[]>;
  byEdge: Map<string, WorkflowValidationIssue[]>;
}
