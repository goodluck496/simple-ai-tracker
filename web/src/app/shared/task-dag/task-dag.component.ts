import { CommonModule } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  HostListener,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AccordionModule } from 'primeng/accordion';
import { ButtonModule } from 'primeng/button';
import { MessageModule } from 'primeng/message';
import { SelectModule } from 'primeng/select';
import { TagModule } from 'primeng/tag';
import { TooltipModule } from 'primeng/tooltip';
import { catchError, exhaustMap, firstValueFrom, of, timer } from 'rxjs';
import { AgentRole } from '../../../../../shared/automation/contracts';
import type {
  DagNodeStatus,
  TaskDagEdge,
  TaskDagNode,
  TaskDagState,
} from '../../../../../shared/automation/decomposition';
import {
  WorkflowEdgeTrigger,
  WorkflowNodeKind,
  WorkflowNodeStatus,
} from '../../../../../shared/automation/workflow-graph';
import { FoblexWorkflowCanvasComponent } from '../workflow-editor/foblex-workflow-canvas.component';
import type {
  CanvasEdgeCreateEvent,
  CanvasEdgeView,
  CanvasNodeMoveEvent,
  CanvasNodeView,
  CanvasPoint,
  CanvasSelectionEvent,
} from '../workflow-editor/workflow-canvas.model';

export interface TaskDagApiResponse {
  runId: string;
  taskId: string;
  runStatus: string;
  maxParallelRuns: number;
  requirementsStale: boolean;
  dag: TaskDagState | null;
}

const NODE_STATUS_META: Record<
  DagNodeStatus,
  { canvasStatus: WorkflowNodeStatus; progress: number; ruLabel: string }
> = {
  backlog: { canvasStatus: WorkflowNodeStatus.Idle, progress: 0, ruLabel: 'В очереди (backlog)' },
  running: { canvasStatus: WorkflowNodeStatus.Pulsing, progress: 50, ruLabel: 'Выполняется (running)' },
  review: { canvasStatus: WorkflowNodeStatus.WaitingHuman, progress: 85, ruLabel: 'На ревью (review)' },
  merged: { canvasStatus: WorkflowNodeStatus.Passed, progress: 100, ruLabel: 'Влита в ветку (merged)' },
  failed: { canvasStatus: WorkflowNodeStatus.Failed, progress: 100, ruLabel: 'Сбой (failed)' },
};

const POLL_INTERVAL_MS = 2500;
const LAYER_X_STEP = 288;
const LAYER_X_START = 36;
const ROW_Y_STEP = 132;
const ROW_Y_START = 36;

@Component({
  selector: 'sat-task-dag',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    AccordionModule,
    ButtonModule,
    MessageModule,
    SelectModule,
    TagModule,
    TooltipModule,
    FoblexWorkflowCanvasComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (loadFailed()) {
      <p-message severity="warn" role="alert" text="Не удалось загрузить подзадачи. Повторяем автоматически…" />
    }
    @if (loading() && !dagState()) {
      <section class="task-dag-card dag-loading" role="status" aria-busy="true">
        <i class="pi pi-spin pi-spinner" aria-hidden="true"></i>
        <span>Загружаем граф подзадач…</span>
      </section>
    }
    @if (dagState(); as state) {
      <section
        class="task-dag-card"
        [class.dag-fullscreen]="fullscreen()"
        role="region"
        aria-label="Граф декомпозиции подзадач"
        data-testid="task-dag-section"
      >
        <header class="dag-header">
          <div class="dag-header-title">
            <span class="dag-title">Подзадачи ({{ state.nodes.length }})</span>
            <p-tag
              [value]="phaseTag().label"
              [severity]="phaseTag().severity"
              [icon]="phaseTag().icon"
              data-testid="task-dag-phase-tag"
            />
            <p-tag
              severity="secondary"
              [rounded]="true"
              [value]="'Рев. ' + state.revision"
              data-testid="task-dag-revision-tag"
            />
          </div>
          <div class="dag-header-actions">
            <p-button
              icon="pi pi-th-large"
              label="Авто-раскладка"
              severity="secondary"
              [outlined]="true"
              size="small"
              (onClick)="resetLayout()"
            />
            <p-button
              [icon]="fullscreen() ? 'pi pi-window-minimize' : 'pi pi-window-maximize'"
              severity="secondary"
              [outlined]="true"
              size="small"
              [ariaLabel]="fullscreen() ? 'Свернуть граф' : 'Развернуть граф на весь экран'"
              (onClick)="toggleFullscreen()"
            />
          </div>
        </header>

        @if (state.phase === 'draft') {
          <div class="dag-draft-bar">
            <span>Проверьте порядок выполнения. После подтверждения появятся отдельные карточки и начнётся работа.</span>
          </div>
        }

        @if (isDraft()) {
          <p-accordion [multiple]="true" class="dag-draft-accordion" data-testid="draft-subtasks">
            @for (part of state.nodes; track part.key; let idx = $index) {
              <p-accordion-panel [value]="part.key">
                <p-accordion-header>
                  <div class="dag-draft-acc-head">
                    <span class="dag-draft-acc-title">{{ idx + 1 }}. {{ part.title }}</span>
                    <span class="dag-meta">{{ dependencyText(part.dependsOn) }}</span>
                  </div>
                </p-accordion-header>
                <p-accordion-content>
                  @if (part.description) {
                    <p class="dag-part-desc">{{ part.description }}</p>
                  }
                  <pre class="dag-part-plan">{{ part.plan }}</pre>
                </p-accordion-content>
              </p-accordion-panel>
            }
          </p-accordion>
          <div class="dag-footer">
            <p-button
              label="Подтвердить и запустить"
              icon="pi pi-play"
              severity="success"
              size="small"
              [loading]="confirming()"
              [disabled]="confirming() || submitting() || requirementsStale() || loadFailed()"
              (onClick)="confirmDag()"
              data-testid="dag-confirm-btn"
            />
            <span class="dag-meta">Изменить зависимости можно на схеме ниже.</span>
          </div>
        }

        @if (requirementsStale()) {
          <p-message
            severity="error"
            role="alert"
            text="Описание или план задачи изменились после построения черновика. Дождитесь пересборки плана аналитиком."
          />
        }

        @if (errorMessage(); as err) {
          <p-message severity="error" role="alert" [text]="err" data-testid="task-dag-error" />
        }

        <div class="dag-canvas-shell" [class.dag-canvas-shell-fullscreen]="fullscreen()">
          <sat-foblex-workflow-canvas
            [nodes]="canvasNodes()"
            [edges]="canvasEdges()"
            [editable]="isDraft() && !submitting()"
            [fullscreen]="fullscreen()"
            [layoutRevision]="layoutRevision()"
            [selectedNodeId]="selectedNodeKey()"
            [selectedEdgeId]="selectedEdgeId()"
            (nodeMoved)="onNodeMoved($event)"
            (edgeCreated)="onCanvasEdgeCreated($event)"
            (selectionChange)="onSelectionChange($event)"
            (toggleFullscreen)="toggleFullscreen()"
            (nodeDrillDown)="onNodeDrillDown($event)"
          />
        </div>

        @if (isDraft()) {
          <div class="dag-controls" aria-label="Управление зависимостями с клавиатуры">
            <div class="dag-controls-row">
              <p-select
                inputId="dag-from-node"
                [options]="nodeOptions()"
                optionLabel="label"
                optionValue="key"
                placeholder="Сначала выполнить (предшественник)…"
                appendTo="body"
                [overlayOptions]="{ baseZIndex: 1300 }"
                [disabled]="submitting()"
                [ngModel]="fromNodeKey()"
                (ngModelChange)="fromNodeKey.set($event)"
                data-testid="dag-from-select"
              />
              <i class="pi pi-arrow-right dag-arrow-icon" aria-hidden="true"></i>
              <p-select
                inputId="dag-to-node"
                [options]="targetNodeOptions()"
                optionLabel="label"
                optionValue="key"
                placeholder="Затем запустить (зависимый)…"
                appendTo="body"
                [overlayOptions]="{ baseZIndex: 1300 }"
                [disabled]="submitting()"
                [ngModel]="toNodeKey()"
                (ngModelChange)="toNodeKey.set($event)"
                data-testid="dag-to-select"
              />
              <p-button
                label="Добавить связь"
                icon="pi pi-plus"
                severity="secondary"
                [outlined]="true"
                size="small"
                [disabled]="!canSubmitEdge() || submitting()"
                (onClick)="addDependencyFromControls()"
                data-testid="dag-add-edge-btn"
              />
            </div>

            @if (state.edges.length) {
              <div class="dag-edges-list" role="list" aria-label="Список зависимостей">
                @for (edge of state.edges; track edge.from + '->' + edge.to) {
                  <div class="dag-edge-chip" role="listitem" [attr.data-edge]="edge.from + '->' + edge.to">
                    <span class="dag-edge-label">
                      <strong>{{ edge.from }}</strong> → <strong>{{ edge.to }}</strong>
                    </span>
                    @if (edge.reasonKind === 'shared_file') {
                      <p-tag
                        severity="warn"
                        [value]="'🔒 ' + (edge.reason || 'Общий файл')"
                        [pTooltip]="'Авто-ограничение: общий файл ' + (edge.reason || '')"
                        tooltipPosition="top"
                      />
                    } @else if (edge.reasonKind === 'unknown_files') {
                      <p-tag
                        severity="warn"
                        value="⚠ Файлы не указаны"
                        pTooltip="У узла не указан touchedFiles — выполняется последовательно"
                        tooltipPosition="top"
                      />
                    } @else {
                      <p-tag severity="secondary" value="Зависимость" />
                    }
                    <p-button
                      icon="pi pi-times"
                      severity="danger"
                      [text]="true"
                      [rounded]="true"
                      size="small"
                      [disabled]="submitting()"
                      [ariaLabel]="'Удалить зависимость ' + edge.from + ' перед ' + edge.to"
                      (onClick)="removeDependency(edge)"
                    />
                  </div>
                }
              </div>
            }
          </div>
        }

        @if (selectedNode(); as node) {
          <div class="dag-node-detail">
            <div class="dag-node-detail-head">
              <div>
                <strong>{{ node.key }}: {{ node.title }}</strong>
                <span class="dag-node-status-text"> · {{ statusRuLabel(node.status) }}</span>
              </div>
              @if (node.taskId) {
                <p-button
                  [link]="true"
                  icon="pi pi-external-link"
                  [label]="node.taskId"
                  size="small"
                  (onClick)="taskOpened.emit(node.taskId!)"
                />
              }
            </div>
            <div class="dag-node-files">
              @if (node.touchedFiles === undefined) {
                <span class="dag-file-warn">⚠ Файлы не указаны (выполняется эксклюзивно)</span>
              } @else if (node.touchedFiles.length === 0) {
                <span class="dag-file-muted">Файлы: [] (без файловых правок)</span>
              } @else {
                @for (file of node.touchedFiles; track file) {
                  <code class="dag-file-pill" [pTooltip]="file" tooltipPosition="top">{{ file }}</code>
                }
              }
            </div>
            @if (node.error) {
              <p-message severity="error" [text]="node.error" />
            }
            <p-accordion>
              <p-accordion-panel value="plan">
                <p-accordion-header>Индивидуальный план подзадачи</p-accordion-header>
                <p-accordion-content>
                  <pre class="dag-plan-pre">{{ node.plan }}</pre>
                </p-accordion-content>
              </p-accordion-panel>
            </p-accordion>
          </div>
        }

        <footer class="dag-footer">
          @if (isDraft()) {
            <span class="dag-meta">
              Параллельных слотов: до {{ maxParallelRuns() }} · Слоёв: {{ layerCount() }}
            </span>
          } @else {
            <span class="dag-meta" role="status" aria-live="polite" data-testid="dag-live-summary">
              В работе: {{ runningCount() }} · На ревью: {{ reviewCount() }} · Влито: {{ mergedCount() }} из {{ state.nodes.length }}
            </span>
          }
        </footer>
      </section>
    }
  `,
  styles: [`
    .task-dag-card {
      background: var(--sat-surface, #0f172a);
      border: 1px solid var(--sat-border-strong, #334155);
      border-radius: var(--sat-radius, 12px);
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      margin-bottom: 12px;
    }
    .task-dag-card.dag-fullscreen {
      position: fixed;
      inset: 14px;
      z-index: 1200;
      margin: 0;
      overflow: auto;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
    }
    .dag-loading {
      min-height: 120px;
      align-items: center;
      justify-content: center;
      flex-direction: row;
      color: var(--sat-text-muted, #94a3b8);
    }
    .dag-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
    }
    .dag-header-title, .dag-header-actions {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }
    .dag-title {
      font-size: 0.9rem;
      font-weight: 700;
      color: var(--sat-text, #f8fafc);
    }
    .dag-draft-accordion {
      display: block;
    }
    .dag-draft-acc-head {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
      text-align: left;
      overflow-wrap: anywhere;
    }
    .dag-draft-acc-title {
      font-weight: 600;
      font-size: 0.86rem;
      color: var(--sat-text, #f8fafc);
    }
    .dag-part-desc {
      margin: 0 0 8px;
      font-size: 0.82rem;
      line-height: 1.45;
      color: var(--sat-text, #e2e8f0);
    }
    .dag-part-plan {
      margin: 0;
      white-space: pre-wrap;
      max-height: 14rem;
      overflow: auto;
      font-size: 0.78rem;
      line-height: 1.45;
    }
    .dag-draft-bar {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      padding: 8px 10px;
      border-radius: 8px;
      background: rgba(245, 158, 11, 0.14);
      border: 1px solid rgba(245, 158, 11, 0.5);
      color: #f8fafc;
      font-size: 0.82rem;
    }
    .dag-draft-pill {
      background: #f59e0b;
      color: #0f172a;
      font-weight: 700;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 0.72rem;
    }
    .dag-canvas-shell {
      display: flex;
      flex-direction: column;
      height: 380px;
      border-radius: 10px;
      overflow: hidden;
      border: 1px solid var(--sat-border, #1e293b);
    }
    .dag-canvas-shell > sat-foblex-workflow-canvas {
      display: block;
      flex: 1 1 auto;
      min-height: 0;
      height: 100%;
    }
    .dag-canvas-shell-fullscreen {
      flex: 1 1 560px;
      min-height: 520px;
      height: 62vh;
    }
    .dag-controls {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .dag-controls-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }
    .dag-arrow-icon {
      color: var(--sat-text-muted, #94a3b8);
    }
    .dag-edges-list {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .dag-edge-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 6px 3px 10px;
      border-radius: 8px;
      background: rgba(30, 41, 59, 0.75);
      border: 1px solid var(--sat-border-strong, #334155);
      font-size: 0.78rem;
      color: var(--sat-text, #f8fafc);
    }
    .dag-node-detail {
      padding: 10px;
      border-radius: 8px;
      background: rgba(15, 23, 42, 0.7);
      border: 1px solid var(--sat-border, #1e293b);
      display: flex;
      flex-direction: column;
      gap: 8px;
      font-size: 0.82rem;
    }
    .dag-node-detail-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 6px;
    }
    .dag-node-status-text, .dag-file-muted, .dag-meta {
      color: var(--sat-text-muted, #94a3b8);
      font-size: 0.78rem;
    }
    .dag-node-files {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .dag-file-pill {
      font-family: var(--sat-font-mono, monospace);
      font-size: 0.74rem;
      padding: 2px 6px;
      border-radius: 6px;
      background: rgba(51, 65, 85, 0.7);
      color: #e2e8f0;
      max-width: 100%;
      overflow-wrap: anywhere;
    }
    .dag-file-warn {
      color: #fbbf24;
      font-size: 0.78rem;
    }
    .dag-plan-pre {
      margin: 0;
      white-space: pre-wrap;
      font-size: 0.78rem;
      line-height: 1.45;
    }
    .dag-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
    }
    :focus-visible {
      outline: 2px solid var(--sat-accent, #38bdf8);
      outline-offset: 2px;
    }
    @media (max-width: 640px) {
      .dag-controls-row {
        flex-direction: column;
        align-items: stretch;
      }
      .dag-arrow-icon {
        display: none;
      }
    }
  `],
})
export class TaskDagComponent {
  private readonly http = inject(HttpClient);

  public readonly draftRunId = input<string>();
  public readonly loadFailed = signal(false);
  public readonly taskId = input.required<string>();
  public readonly taskOpened = output<string>();
  public readonly confirmed = output<void>();
  public readonly draftDetected = output<boolean>();

  public readonly loading = signal(false);
  public readonly submitting = signal(false);
  public readonly confirming = signal(false);
  public readonly fullscreen = signal(false);
  public readonly layoutRevision = signal(0);
  public readonly errorMessage = signal<string | null>(null);
  public readonly runId = signal<string | null>(null);
  public readonly maxParallelRuns = signal(2);
  public readonly requirementsStale = signal(false);
  public readonly dagState = signal<TaskDagState | null>(null);

  public readonly selectedNodeKey = signal<string | null>(null);
  public readonly selectedEdgeId = signal<string | null>(null);
  public readonly fromNodeKey = signal<string | null>(null);
  public readonly toNodeKey = signal<string | null>(null);

  private readonly userPositions = new Map<string, CanvasPoint>();
  private lastLoadedUrl: string | null = null;

  public readonly isDraft = computed(() => this.dagState()?.phase === 'draft');

  public dependencyText(keys: readonly string[]): string {
    const nodes = this.dagState()?.nodes ?? [];
    if (!keys.length) return 'Можно начать сразу';
    return 'После выполнения № ' + keys.map(key => nodes.findIndex(node => node.key === key) + 1).join(', ');
  }

  public readonly layerCount = computed(() => {
    const dag = this.dagState();
    if (!dag?.nodes.length) return 0;
    return Math.max(...dag.nodes.map(n => n.layer)) + 1;
  });

  public readonly runningCount = computed(() => this.dagState()?.nodes.filter(n => n.status === 'running').length ?? 0);
  public readonly reviewCount = computed(() => this.dagState()?.nodes.filter(n => n.status === 'review').length ?? 0);
  public readonly mergedCount = computed(() => this.dagState()?.nodes.filter(n => n.status === 'merged').length ?? 0);

  public readonly phaseTag = computed<{ label: string; severity: 'warn' | 'info' | 'danger' | 'success'; icon: string }>(() => {
    const dag = this.dagState();
    if (!dag) return { label: '', severity: 'info', icon: '' };
    if (dag.phase === 'draft') return { label: 'Черновик · ждёт подтверждения', severity: 'warn', icon: 'pi pi-clock' };
    if (dag.phase === 'completed') return { label: `Все подзадачи влиты (${dag.nodes.length}/${dag.nodes.length})`, severity: 'success', icon: 'pi pi-check-circle' };
    if (dag.phase === 'failed') return { label: 'Приостановлен · сбой в узле', severity: 'danger', icon: 'pi pi-exclamation-triangle' };
    return { label: `Исполняется · влито ${this.mergedCount()} из ${dag.nodes.length}`, severity: 'info', icon: 'pi pi-spin pi-cog' };
  });

  public readonly nodeOptions = computed(() =>
    (this.dagState()?.nodes ?? []).map(n => ({ key: n.key, label: `${n.key} — ${n.title}` })),
  );

  public readonly targetNodeOptions = computed(() => {
    const from = this.fromNodeKey();
    return this.nodeOptions().filter(o => o.key !== from);
  });

  public readonly canSubmitEdge = computed(() => {
    const from = this.fromNodeKey();
    const to = this.toNodeKey();
    const dag = this.dagState();
    if (!from || !to || from === to || !dag) return false;
    return !dag.edges.some(e => e.from === from && e.to === to);
  });

  public readonly selectedNode = computed<TaskDagNode | null>(() => {
    const key = this.selectedNodeKey();
    if (!key) return null;
    return this.dagState()?.nodes.find(n => n.key === key) ?? null;
  });

  public readonly canvasNodes = computed<CanvasNodeView[]>(() => {
    const dag = this.dagState();
    if (!dag) return [];
    const byLayer = new Map<number, TaskDagNode[]>();
    for (const node of dag.nodes) {
      const list = byLayer.get(node.layer) ?? [];
      list.push(node);
      byLayer.set(node.layer, list);
    }
    let maxRows = 1;
    for (const list of byLayer.values()) {
      list.sort((a, b) => a.order - b.order);
      maxRows = Math.max(maxRows, list.length);
    }
    const views: CanvasNodeView[] = [];
    for (const [layer, list] of [...byLayer.entries()].sort((a, b) => a[0] - b[0])) {
      const offsetY = (maxRows - list.length) * (ROW_Y_STEP / 2);
      list.forEach((node, rowIndex) => {
        const defaultPos: CanvasPoint = {
          x: LAYER_X_START + layer * LAYER_X_STEP,
          y: ROW_Y_START + offsetY + rowIndex * ROW_Y_STEP,
        };
        const position = this.userPositions.get(node.key) ?? defaultPos;
        const meta = NODE_STATUS_META[node.status] ?? NODE_STATUS_META.backlog;
        const filesSummary = node.touchedFiles === undefined
          ? '⚠ файлы не указаны'
          : node.touchedFiles.length === 0
            ? '[] без правок'
            : `${node.touchedFiles.length} файл.`;
        const subtitle = `${meta.ruLabel} · ${filesSummary}`;
        const detailLines = [
          `${node.key}: ${node.title}`,
          `Статус: ${meta.ruLabel}`,
          node.touchedFiles === undefined
            ? '⚠ Файлы не указаны — выполняется эксклюзивно'
            : node.touchedFiles.length === 0
              ? 'Файлы: [] (без файловых правок)'
              : `Файлы: ${node.touchedFiles.slice(0, 3).join(', ')}${node.touchedFiles.length > 3 ? ` + ещё ${node.touchedFiles.length - 3}` : ''}`,
        ];
        views.push({
          id: node.key,
          kind: WorkflowNodeKind.Agent,
          label: node.title,
          subtitle,
          badge: node.taskId ?? `СЛОЙ ${layer + 1}`,
          position,
          status: meta.canvasStatus,
          progressPercent: meta.progress,
          isEntry: node.dependsOn.length === 0,
          hasError: node.status === 'failed',
          errorMessages: node.error ? [node.error] : [],
          node: {
            id: node.key,
            kind: WorkflowNodeKind.Agent,
            label: node.title,
            role: AgentRole.Developer,
            profileId: 'developer',
            accessMode: node.touchedFiles && node.touchedFiles.length === 0 ? 'read-only' : 'write',
            position,
          },
          schematic: {
            detailLines,
            accessMode: node.touchedFiles && node.touchedFiles.length === 0 ? 'read-only' : 'write',
          },
        });
      });
    }
    return views;
  });

  public readonly canvasEdges = computed<CanvasEdgeView[]>(() => {
    const dag = this.dagState();
    if (!dag) return [];
    const byKey = new Map(dag.nodes.map(n => [n.key, n]));
    return dag.edges.map((edge, idx) => {
      const fromNode = byKey.get(edge.from);
      const toNode = byKey.get(edge.to);
      const isPassed = fromNode?.status === 'merged';
      const isActive = isPassed && toNode?.status === 'running';
      const triggerTone = edge.reasonKind === 'shared_file'
        ? 'questions'
        : edge.reasonKind === 'unknown_files'
          ? 'retry'
          : isPassed ? 'pass' : 'default';
      const triggerIcon = edge.reasonKind === 'shared_file' ? '🔒' : edge.reasonKind === 'unknown_files' ? '⚠' : '→';
      const label = edge.reasonKind === 'shared_file'
        ? 'Общий файл'
        : edge.reasonKind === 'unknown_files'
          ? 'Файлы не указаны'
          : 'Зависит';
      const tooltip = edge.reasonKind === 'shared_file'
        ? `Авто-порядок: общий путь ${edge.reason ?? ''}`
        : edge.reasonKind === 'unknown_files'
          ? 'Авто-порядок: у узла не указан touchedFiles, выполняется отдельно'
          : `Подзадача «${toNode?.title ?? edge.to}» стартует после слияния «${fromNode?.title ?? edge.from}»`;
      const id = `${edge.from}->${edge.to}`;
      return {
        id,
        from: edge.from,
        to: edge.to,
        outputPortId: `out:${edge.from}`,
        label,
        trigger: WorkflowEdgeTrigger.Pass,
        triggerIcon,
        triggerShortLabel: label,
        triggerTone,
        tooltip,
        isActive,
        isPassed,
        isRetry: false,
        hasError: false,
        traversals: isPassed ? 1 : 0,
        impulsePercent: isActive ? 60 : isPassed ? 100 : 0,
        badgePosition: 0.45 + (idx % 2) * 0.1,
        waypoints: [],
        edge: { id, from: edge.from, to: edge.to, on: WorkflowEdgeTrigger.Pass },
      };
    });
  });

  public constructor() {
    effect(onCleanup => {
      const id = this.taskId();
      if (!id) return;
      const runId = this.draftRunId();
      const url = runId ? `/api/automation/runs/${encodeURIComponent(runId)}/dag`
        : `/api/automation/tasks/${encodeURIComponent(id)}/dag`;
      if (this.lastLoadedUrl !== url) {
        this.lastLoadedUrl = url;
        this.loadFailed.set(false);
        this.userPositions.clear();
        this.selectedNodeKey.set(null);
        this.selectedEdgeId.set(null);
        this.fromNodeKey.set(null);
        this.toNodeKey.set(null);
        this.errorMessage.set(null);
        this.dagState.set(null);
        this.runId.set(null);
        this.loading.set(true);
      }

      const sub = timer(0, POLL_INTERVAL_MS)
        .pipe(
          exhaustMap(() =>
            this.http
              .get<TaskDagApiResponse>(url)
              .pipe(catchError(() => of(null))),
          ),
        )
        .subscribe(res => {
          this.loading.set(false);
          this.loadFailed.set(!res);
          if (!res) return;
          if (!res.dag) {
            this.dagState.set(null);
            this.runId.set(null);
            this.draftDetected.emit(false);
            return;
          }
          this.applyResponse(res);
        });

      onCleanup(() => sub.unsubscribe());
    });
  }

  @HostListener('document:keydown', ['$event'])
  public onDocumentKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && this.fullscreen()) {
      event.preventDefault();
      event.stopPropagation();
      this.fullscreen.set(false);
      return;
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && this.isDraft() && this.selectedEdgeId()) {
      const target = event.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      const edge = this.dagState()?.edges.find(e => `${e.from}->${e.to}` === this.selectedEdgeId());
      if (edge) {
        event.preventDefault();
        void this.removeDependency(edge);
      }
    }
  }

  public statusRuLabel(status: DagNodeStatus): string {
    return NODE_STATUS_META[status]?.ruLabel ?? status;
  }

  public onNodeMoved(event: CanvasNodeMoveEvent): void {
    this.userPositions.set(event.nodeId, event.position);
  }

  public onSelectionChange(event: CanvasSelectionEvent): void {
    this.selectedNodeKey.set(event.nodeId);
    this.selectedEdgeId.set(event.edgeId);
  }

  public onNodeDrillDown(nodeKey: string): void {
    const node = this.dagState()?.nodes.find(n => n.key === nodeKey);
    if (node?.taskId) this.taskOpened.emit(node.taskId);
  }

  public resetLayout(): void {
    this.userPositions.clear();
    this.layoutRevision.update(v => v + 1);
  }

  public toggleFullscreen(): void {
    this.fullscreen.update(v => !v);
    this.layoutRevision.update(v => v + 1);
  }

  public onCanvasEdgeCreated(event: CanvasEdgeCreateEvent): void {
    if (!this.isDraft() || this.submitting()) return;
    if (event.fromNodeId === event.toNodeId) return;
    const dag = this.dagState();
    if (!dag) return;
    if (dag.edges.some(e => e.from === event.fromNodeId && e.to === event.toNodeId)) return;
    const nextEdges = [
      ...dag.edges.map(e => ({ from: e.from, to: e.to })),
      { from: event.fromNodeId, to: event.toNodeId },
    ];
    void this.patchEdges(nextEdges);
  }

  public addDependencyFromControls(): void {
    const from = this.fromNodeKey();
    const to = this.toNodeKey();
    const dag = this.dagState();
    if (!from || !to || !dag || !this.canSubmitEdge()) return;
    const nextEdges = [...dag.edges.map(e => ({ from: e.from, to: e.to })), { from, to }];
    void this.patchEdges(nextEdges).then(ok => {
      if (ok) this.toNodeKey.set(null);
    });
  }

  public async removeDependency(edge: TaskDagEdge): Promise<void> {
    const dag = this.dagState();
    if (!dag || !this.isDraft() || this.submitting()) return;
    const nextEdges = dag.edges
      .filter(e => !(e.from === edge.from && e.to === edge.to))
      .map(e => ({ from: e.from, to: e.to }));
    await this.patchEdges(nextEdges);
  }

  public async confirmDag(): Promise<void> {
    const id = this.runId();
    const dag = this.dagState();
    if (!id || !dag || !this.isDraft() || this.confirming()) return;
    this.confirming.set(true);
    this.errorMessage.set(null);
    try {
      const res = await firstValueFrom(
        this.http.post<TaskDagApiResponse>(
          `/api/automation/runs/${encodeURIComponent(id)}/dag/confirm`,
          { expectedRevision: dag.revision },
        ),
      );
      this.applyResponse(res);
      this.confirmed.emit();
    } catch (err) {
      this.handleApiError(err);
    } finally {
      this.confirming.set(false);
    }
  }

  private async patchEdges(edges: { from: string; to: string }[]): Promise<boolean> {
    const id = this.runId();
    const dag = this.dagState();
    if (!id || !dag) return false;
    this.submitting.set(true);
    this.errorMessage.set(null);
    try {
      const res = await firstValueFrom(
        this.http.patch<TaskDagApiResponse>(
          `/api/automation/runs/${encodeURIComponent(id)}/dag`,
          { expectedRevision: dag.revision, edges },
        ),
      );
      this.applyResponse(res);
      return true;
    } catch (err) {
      this.handleApiError(err);
      return false;
    } finally {
      this.submitting.set(false);
    }
  }

  private applyResponse(res: TaskDagApiResponse): void {
    this.runId.set(res.runId);
    this.maxParallelRuns.set(res.maxParallelRuns ?? 2);
    this.requirementsStale.set(res.requirementsStale === true);
    this.dagState.set(res.dag);
    this.draftDetected.emit(res.dag?.phase === 'draft');
  }

  private handleApiError(err: unknown): void {
    if (err instanceof HttpErrorResponse) {
      const body = err.error as {
        message?: string;
        details?: { dag?: TaskDagApiResponse };
        error?: { message?: string; details?: { dag?: TaskDagApiResponse } };
      } | undefined;
      const latestDag = body?.error?.details?.dag ?? body?.details?.dag;
      if (latestDag?.dag) {
        this.applyResponse(latestDag);
      }
      this.errorMessage.set(
        body?.error?.message ?? body?.message ?? err.message ?? 'Не удалось обновить граф зависимостей.',
      );
      return;
    }
    this.errorMessage.set(err instanceof Error ? err.message : String(err));
  }
}
