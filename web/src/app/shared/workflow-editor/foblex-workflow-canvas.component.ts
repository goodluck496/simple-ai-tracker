import { AfterViewInit, ChangeDetectorRef, Component, ElementRef, EventEmitter, Input, OnChanges, OnDestroy, Output, SimpleChanges, ViewChild, inject } from '@angular/core';
import {
  FCanvasComponent,
  FFlowComponent,
  FFlowModule,
  type FCanvasChangeEvent,
  type FCreateConnectionEvent,
  type FSelectionChangeEvent,
} from '@foblex/flow';
import { ButtonModule } from 'primeng/button';
import type {
  CanvasContextMenuEvent,
  CanvasEdgeBadgeMoveEvent,
  CanvasEdgeCreateEvent,
  CanvasEdgeView,
  CanvasEdgeWaypointsEvent,
  CanvasNodeMoveEvent,
  CanvasNodeView,
  CanvasPoint,
  CanvasSelectionEvent,
} from './workflow-canvas.model';
import { WorkflowNodeSchematicComponent } from './workflow-node-schematic.component';
import { WorkflowNodeEmblemComponent } from './workflow-node-emblem.component';
import type { AgentRole } from '../../../../../shared/automation/contracts';
import { WorkflowEdgeTrigger } from '../../../../../shared/automation/workflow-graph';

/**
 * Isolated @foblex/flow canvas adapter.
 * This is the ONLY file in the repository that imports from @foblex/flow.
 * Replacing the graph rendering engine only requires swapping this component.
 */
@Component({
  selector: 'sat-foblex-workflow-canvas',
  standalone: true,
  imports: [FFlowModule, ButtonModule, WorkflowNodeSchematicComponent, WorkflowNodeEmblemComponent],
  templateUrl: './foblex-workflow-canvas.component.html',
  styleUrl: './foblex-workflow-canvas.component.scss',
})
export class FoblexWorkflowCanvasComponent implements AfterViewInit, OnChanges, OnDestroy {
  private readonly cdr = inject(ChangeDetectorRef);

  @ViewChild('stageEl') public stageEl?: ElementRef<HTMLDivElement>;
  @ViewChild(FFlowComponent) public flow?: FFlowComponent;
  @ViewChild(FCanvasComponent) public canvas?: FCanvasComponent;

  @Input({ required: true }) public nodes: CanvasNodeView[] = [];
  @Input({ required: true }) public edges: CanvasEdgeView[] = [];
  @Input() public editable = false;
  @Input() public fullscreen = false;
  @Input() public layoutRevision = 0;
  @Input() public selectedNodeId: string | null = null;
  @Input() public selectedEdgeId: string | null = null;

  @Output() public readonly nodeMoved = new EventEmitter<CanvasNodeMoveEvent>();
  @Output() public readonly edgeCreated = new EventEmitter<CanvasEdgeCreateEvent>();
  @Output() public readonly edgeWaypointsChanged = new EventEmitter<CanvasEdgeWaypointsEvent>();
  @Output() public readonly edgeBadgeMoved = new EventEmitter<CanvasEdgeBadgeMoveEvent>();
  @Output() public readonly selectionChange = new EventEmitter<CanvasSelectionEvent>();
  @Output() public readonly toggleFullscreen = new EventEmitter<void>();
  @Output() public readonly nodeDrillDown = new EventEmitter<string>();
  @Output() public readonly contextMenuRequest = new EventEmitter<CanvasContextMenuEvent>();

  public hoveredNodeId: string | null = null;
  public draggingBadgeEdgeId: string | null = null;
  public currentScale = 1;
  /** Prevent accidental double-click zoom when interacting with nodes or pipe waypoints. */
  public readonly disableDblClickZoom = (): boolean => false;
  private currentPosition: CanvasPoint = { x: 0, y: 0 };
  private resizeObserver?: ResizeObserver;
  private redrawFrame?: number;
  private suppressBadgeClick = false;
  private cleanupBadgeDrag?: () => void;

  public ngAfterViewInit(): void {
    const el = this.stageEl?.nativeElement;
    if (el && typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.scheduleRedraw());
      this.resizeObserver.observe(el);
    }
  }

  public ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
    this.cleanupBadgeDrag?.();
    if (this.redrawFrame !== undefined) {
      cancelAnimationFrame(this.redrawFrame);
    }
  }

  public ngOnChanges(changes: SimpleChanges): void {
    if ((changes['layoutRevision'] && !changes['layoutRevision'].firstChange)
      || (changes['fullscreen'] && !changes['fullscreen'].firstChange)) {
      this.scheduleRedraw();
    }
  }

  private scheduleRedraw(): void {
    if (this.redrawFrame !== undefined) {
      cancelAnimationFrame(this.redrawFrame);
    }
    this.redrawFrame = requestAnimationFrame(() => {
      this.flow?.redraw();
      this.redrawFrame = requestAnimationFrame(() => {
        this.flow?.redraw();
        this.redrawFrame = undefined;
      });
    });
  }

  public onLoaded(): void {
    // Start at crisp 100% scale centered on the graph rather than shrinking into a microscopic view.
    this.canvas?.resetScaleAndCenter(false);
    this.currentScale = 1;
  }

  public onCanvasChange(event: FCanvasChangeEvent): void {
    if (Number.isFinite(event.scale) && event.scale > 0) {
      this.currentScale = event.scale;
    }
    if (event.position && Number.isFinite(event.position.x) && Number.isFinite(event.position.y)) {
      this.currentPosition = { x: event.position.x, y: event.position.y };
    }
  }

  public zoomIn(): void {
    const next = Math.min(2.2, Number((this.currentScale + 0.2).toFixed(2)));
    this.currentScale = next;
    this.canvas?.setScale(next);
  }

  public zoomOut(): void {
    const next = Math.max(0.35, Number((this.currentScale - 0.2).toFixed(2)));
    this.currentScale = next;
    this.canvas?.setScale(next);
  }

  public fitToScreen(): void {
    this.canvas?.fitToScreen({ x: 48, y: 48 }, true);
  }

  public resetZoom(): void {
    this.currentScale = 1;
    this.canvas?.resetScaleAndCenter(true);
  }

  public onNodePositionChange(nodeId: string, point: CanvasPoint): void {
    if (!this.editable) return;
    this.nodeMoved.emit({ nodeId, position: { x: Math.round(point.x), y: Math.round(point.y) } });
  }

  public onEdgeWaypointsChange(edgeId: string, points: readonly CanvasPoint[]): void {
    if (!this.editable) return;
    const rounded = points.map(p => ({ x: Math.round(p.x), y: Math.round(p.y) }));
    this.edgeWaypointsChanged.emit({ edgeId, waypoints: rounded });
    this.scheduleRedraw();
  }

  public onCreateConnection(event: FCreateConnectionEvent): void {
    if (!this.editable || !event.targetId) return;
    let trigger: WorkflowEdgeTrigger | undefined;
    let fromNodeId = event.sourceId;
    if (fromNodeId.startsWith('out-true:')) {
      fromNodeId = fromNodeId.slice('out-true:'.length);
      trigger = WorkflowEdgeTrigger.True;
    } else if (fromNodeId.startsWith('out-false:')) {
      fromNodeId = fromNodeId.slice('out-false:'.length);
      trigger = WorkflowEdgeTrigger.False;
    } else {
      fromNodeId = fromNodeId.replace(/^out:/, '');
    }
    const toNodeId = event.targetId.replace(/^in:/, '');
    if (!fromNodeId || !toNodeId || fromNodeId === toNodeId) return;
    this.edgeCreated.emit({ fromNodeId, toNodeId, trigger });
  }

  public onSelectionChange(event: FSelectionChangeEvent): void {
    const nodeId = event.fNodeIds?.[0] ?? null;
    const edgeId = nodeId ? null : (event.fConnectionIds?.[0] ?? null);
    this.selectionChange.emit({ nodeId, edgeId });
  }

  public selectNode(nodeId: string): void {
    this.selectionChange.emit({ nodeId, edgeId: null });
  }

  public selectEdge(edgeId: string, event: MouseEvent): void {
    event.stopPropagation();
    if (this.suppressBadgeClick) {
      this.suppressBadgeClick = false;
      return;
    }
    this.selectionChange.emit({ nodeId: null, edgeId });
  }

  public onBadgePointerDown(edge: CanvasEdgeView, event: PointerEvent): void {
    if (!this.editable || event.button !== 0) return;
    const badgeEl = event.currentTarget as HTMLElement | null;
    const pathEl = badgeEl?.closest('f-connection')?.querySelector('.f-connection-path') as SVGPathElement | null;
    if (!pathEl) return;

    event.stopPropagation();
    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    let dragged = false;
    let latestPos = edge.badgePosition;

    const projectPointerToPipe = (clientX: number, clientY: number): number | null => {
      const ctm = pathEl.getScreenCTM();
      const totalLen = pathEl.getTotalLength();
      if (!ctm || !Number.isFinite(totalLen) || totalLen < 10) return null;
      const svgPt = new DOMPoint(clientX, clientY).matrixTransform(ctm.inverse());
      const minLen = totalLen * 0.12;
      const maxLen = totalLen * 0.88;
      const steps = 32;
      let bestLen = minLen;
      let bestDistSq = Infinity;
      for (let i = 0; i <= steps; i++) {
        const len = minLen + ((maxLen - minLen) * i) / steps;
        const p = pathEl.getPointAtLength(len);
        const dx = p.x - svgPt.x;
        const dy = p.y - svgPt.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          bestLen = len;
        }
      }
      const stepSpan = (maxLen - minLen) / steps;
      const fineMin = Math.max(minLen, bestLen - stepSpan);
      const fineMax = Math.min(maxLen, bestLen + stepSpan);
      for (let i = 0; i <= 16; i++) {
        const len = fineMin + ((fineMax - fineMin) * i) / 16;
        const p = pathEl.getPointAtLength(len);
        const dx = p.x - svgPt.x;
        const dy = p.y - svgPt.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          bestLen = len;
        }
      }
      return Math.round(Math.min(0.88, Math.max(0.12, bestLen / totalLen)) * 100) / 100;
    };

    const onMove = (moveEvent: PointerEvent) => {
      if (!dragged) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 4) return;
        dragged = true;
        this.draggingBadgeEdgeId = edge.id;
        this.selectionChange.emit({ nodeId: null, edgeId: edge.id });
      }
      moveEvent.preventDefault();
      const nextPos = projectPointerToPipe(moveEvent.clientX, moveEvent.clientY);
      if (nextPos !== null && nextPos !== latestPos) {
        latestPos = nextPos;
        edge.badgePosition = nextPos;
        this.cdr.detectChanges();
      }
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      this.cleanupBadgeDrag = undefined;
    };

    const onUp = () => {
      cleanup();
      this.draggingBadgeEdgeId = null;
      if (dragged) {
        this.suppressBadgeClick = true;
        this.edgeBadgeMoved.emit({ edgeId: edge.id, position: latestPos });
      }
      this.cdr.detectChanges();
    };

    this.cleanupBadgeDrag?.();
    this.cleanupBadgeDrag = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  public onCanvasContextMenu(event: MouseEvent): void {
    if (!this.editable) return;
    event.preventDefault();
    this.contextMenuRequest.emit({
      originalEvent: event,
      targetKind: 'canvas',
      canvasPosition: this.toCanvasPoint(event),
    });
  }

  public onNodeContextMenu(nodeId: string, event: MouseEvent): void {
    if (!this.editable) return;
    event.preventDefault();
    event.stopPropagation();
    this.selectionChange.emit({ nodeId, edgeId: null });
    this.contextMenuRequest.emit({
      originalEvent: event,
      targetKind: 'node',
      nodeId,
      canvasPosition: this.toCanvasPoint(event),
    });
  }

  public onEdgeContextMenu(edgeId: string, event: MouseEvent): void {
    if (!this.editable) return;
    event.preventDefault();
    event.stopPropagation();
    this.selectionChange.emit({ nodeId: null, edgeId });
    this.contextMenuRequest.emit({
      originalEvent: event,
      targetKind: 'edge',
      edgeId,
      canvasPosition: this.toCanvasPoint(event),
    });
  }

  private toCanvasPoint(event: MouseEvent): CanvasPoint {
    const rect = this.stageEl?.nativeElement.getBoundingClientRect();
    if (!rect || !this.currentScale) {
      return { x: 120, y: 120 };
    }
    return {
      x: Math.round((event.clientX - rect.left - this.currentPosition.x) / this.currentScale),
      y: Math.round((event.clientY - rect.top - this.currentPosition.y) / this.currentScale),
    };
  }

  public get zoomPercent(): number {
    return Math.round(this.currentScale * 100);
  }

  public roleOf(nodeView: CanvasNodeView): AgentRole | undefined {
    return nodeView.node.kind === 'agent' ? nodeView.node.role : undefined;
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

  public actionOf(node: CanvasNodeView): string | undefined {
    return node.node.kind === 'action' ? node.node.action : undefined;
  }
}
