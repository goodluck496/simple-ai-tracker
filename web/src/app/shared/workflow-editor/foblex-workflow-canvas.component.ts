import { Component, EventEmitter, Input, Output, ViewChild } from '@angular/core';
import {
  FCanvasComponent,
  FFlowModule,
  type FCreateConnectionEvent,
  type FSelectionChangeEvent,
} from '@foblex/flow';
import { ButtonModule } from 'primeng/button';
import type {
  CanvasEdgeCreateEvent,
  CanvasEdgeView,
  CanvasNodeMoveEvent,
  CanvasNodeView,
  CanvasPoint,
  CanvasSelectionEvent,
} from './workflow-canvas.model';
import { WorkflowNodeSchematicComponent } from './workflow-node-schematic.component';

/**
 * Isolated @foblex/flow canvas adapter.
 * This is the ONLY file in the repository that imports from @foblex/flow.
 * Replacing the graph rendering engine only requires swapping this component.
 */
@Component({
  selector: 'sat-foblex-workflow-canvas',
  standalone: true,
  imports: [FFlowModule, ButtonModule, WorkflowNodeSchematicComponent],
  templateUrl: './foblex-workflow-canvas.component.html',
  styleUrl: './foblex-workflow-canvas.component.scss',
})
export class FoblexWorkflowCanvasComponent {
  @ViewChild(FCanvasComponent) public canvas?: FCanvasComponent;

  @Input({ required: true }) public nodes: CanvasNodeView[] = [];
  @Input({ required: true }) public edges: CanvasEdgeView[] = [];
  @Input() public editable = false;
  @Input() public selectedNodeId: string | null = null;
  @Input() public selectedEdgeId: string | null = null;

  @Output() public readonly nodeMoved = new EventEmitter<CanvasNodeMoveEvent>();
  @Output() public readonly edgeCreated = new EventEmitter<CanvasEdgeCreateEvent>();
  @Output() public readonly selectionChange = new EventEmitter<CanvasSelectionEvent>();

  public hoveredNodeId: string | null = null;

  public onLoaded(): void {
    this.fitToScreen();
  }

  public fitToScreen(): void {
    this.canvas?.fitToScreen({ x: 48, y: 48 }, false);
  }

  public resetZoom(): void {
    this.canvas?.resetScaleAndCenter(true);
  }

  public onNodePositionChange(nodeId: string, point: CanvasPoint): void {
    if (!this.editable) return;
    this.nodeMoved.emit({ nodeId, position: { x: Math.round(point.x), y: Math.round(point.y) } });
  }

  public onCreateConnection(event: FCreateConnectionEvent): void {
    if (!this.editable || !event.targetId) return;
    const fromNodeId = event.sourceId.replace(/^out:/, '');
    const toNodeId = event.targetId.replace(/^in:/, '');
    if (!fromNodeId || !toNodeId || fromNodeId === toNodeId) return;
    this.edgeCreated.emit({ fromNodeId, toNodeId });
  }

  public onSelectionChange(event: FSelectionChangeEvent): void {
    const nodeId = event.fNodeIds?.[0] ?? null;
    const edgeId = nodeId ? null : (event.fConnectionIds?.[0] ?? null);
    this.selectionChange.emit({ nodeId, edgeId });
  }

  public selectNode(nodeId: string, event: MouseEvent): void {
    event.stopPropagation();
    this.selectionChange.emit({ nodeId, edgeId: null });
  }

  public selectEdge(edgeId: string, event: MouseEvent): void {
    event.stopPropagation();
    this.selectionChange.emit({ nodeId: null, edgeId });
  }

  public iconForKind(kind: CanvasNodeView['kind']): string {
    const icons: Record<CanvasNodeView['kind'], string> = {
      agent: 'pi pi-microchip-ai',
      check: 'pi pi-check-circle',
      condition: 'pi pi-directions',
      action: 'pi pi-bolt',
      human: 'pi pi-user',
      parallel: 'pi pi-sitemap',
      join: 'pi pi-sliders-h',
    };
    return icons[kind] ?? 'pi pi-circle';
  }
}
