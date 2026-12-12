import { DatePipe } from '@angular/common';
import { Component, EventEmitter, HostListener, Input, OnChanges, OnDestroy, OnInit, Output, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { MenuItem } from 'primeng/api';
import { ButtonModule } from 'primeng/button';
import { ContextMenu, ContextMenuModule } from 'primeng/contextmenu';
import { DialogModule } from 'primeng/dialog';
import { InputTextModule } from 'primeng/inputtext';
import { SelectModule } from 'primeng/select';
import { TextareaModule } from 'primeng/textarea';
import {
  AgentRole,
  TEST_WRITABLE_AGENT_ROLES,
  WRITABLE_AGENT_ROLES,
  type AgentRun,
  type AutomationSettings,
  type RunnerId,
} from '../../../../../shared/automation/contracts';
import {
  WorkflowActionKind,
  WorkflowConditionField,
  WorkflowConditionOp,
  WorkflowEdgeTrigger,
  WorkflowHumanKind,
  WorkflowNodeKind,
  WorkflowNodeStatus,
  type WorkflowEdge,
  type WorkflowGraph,
  type WorkflowGraphSnapshot,
  type WorkflowNode,
  type WorkflowRunState,
} from '../../../../../shared/automation/workflow-graph';
import { WorkflowEngine } from '../../../../../shared/automation/workflow-engine';
import { compareWorkflowGraphs, type WorkflowDifference } from '../../../../../shared/automation/workflow-diff';
import { AgentPlaybooks } from '../../../../../shared/automation/agent-playbooks';
import { TASK_PRESETS, taskPresetSummary } from '../../../../../shared/automation/migrations/task-presets';
import { WorkflowLibrary } from '../../../../../shared/automation/workflow-library';
import {
  WorkflowRetarget,
  WorkflowRetargetMode,
  type WorkflowRetargetPlan,
} from '../../../../../shared/automation/workflow-retarget';
import { RUNNER_OPTIONS } from '../../../../../shared/automation/presets';
import {
  type SavedWorkflowGraph,
} from '../../../../../shared/automation/workflow-graph';
import { WorkflowGraphValidator, type WorkflowValidationIssue } from '../../../../../shared/automation/workflow-validator';
import { FoblexWorkflowCanvasComponent } from './foblex-workflow-canvas.component';
import { WorkflowScenarioComponent } from './workflow-scenario.component';
import { WorkflowInspectorComponent } from './workflow-inspector.component';
import {
  BLOCK_USAGE_GUIDE_LIST,
  HUMAN_KIND_META,
  describeCondition,
  getEdgeTriggerMeta,
  smartDefaultTriggerForNode,
} from './workflow-labels';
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

/**
 * High-level reusable workflow graph editor & live impulse monitor.
 * Maintains stable view-model arrays so drag-and-drop never resets mid-gesture.
 * Decoupled from @foblex/flow via CanvasNodeView / CanvasEdgeView adapter contract.
 */
@Component({
  selector: 'sat-workflow-editor',
  standalone: true,
  imports: [DatePipe, FormsModule, ButtonModule, ContextMenuModule, DialogModule, InputTextModule, SelectModule, TextareaModule, FoblexWorkflowCanvasComponent, WorkflowInspectorComponent, WorkflowScenarioComponent],
  templateUrl: './workflow-editor.component.html',
  styleUrl: './workflow-editor.component.scss',
})
export class WorkflowEditorComponent implements OnInit, OnChanges, OnDestroy {
  @Input({ required: true }) public settings!: AutomationSettings;
  @Input() public run?: AgentRun;
  @Input() public editable = false;

  @Output() public readonly graphCommitted = new EventEmitter<WorkflowGraph>();
  /** Settings changed outside the graph commit path (graph library, retargeted profiles). */
  @Output() public readonly settingsChanged = new EventEmitter<void>();

  @ViewChild('canvasContextMenu') public canvasContextMenu?: ContextMenu;
  @ViewChild(WorkflowInspectorComponent) public inspector?: WorkflowInspectorComponent;

  public selectedNodeId: string | null = null;
  public selectedEdgeId: string | null = null;
  /** Инспектор открыт только когда есть что показывать: без выбора его колонка отнимала бы место у графа. */
  public get inspectorOpen(): boolean {
    return !!(this.selectedNodeId || this.selectedEdgeId || this.routeDetail);
  }
  public contextMenuItems: MenuItem[] = [];
  public drillStack: { nodeId: string; label: string }[] = [];
  public readonly maxDrillDepth = 1;
  public planProgressSummary = '';
  public presetChoice = '';
  public presetError = '';
  public presetPreview?: { graph: WorkflowGraph; description: string; omittedProfiles: string[] };
  public showPresetPreview = false;
  public addKindChoice: WorkflowNodeKind = WorkflowNodeKind.Agent;
  public fullscreen = false;
  public layoutRevision = 0;
  public isDirty = false;
  public showBlockGuide = false;
  public showHistoryDialog = false;
  public showScenario = false;
  public importJsonText = '';
  public importJsonError = '';
  public showLibraryDialog = false;
  public showRetargetDialog = false;
  public libraryName = '';
  public libraryError = '';
  public libraryStatus = '';
  public libraryRenameId = '';
  public libraryRenameValue = '';
  public libraryConfirmDelete = '';
  public libraryComparison?: { target: string; changes: WorkflowDifference[] };
  public retargetSource?: { libraryId?: string; graph: WorkflowGraph; name: string };
  public retargetName = '';
  public retargetConnectionId = '';
  public retargetRunner = '';
  public retargetModel = '';
  public retargetMode: WorkflowRetargetMode = WorkflowRetargetMode.Clone;
  public retargetError = '';
  public readonly retargetModes = [
    { label: 'Создать копии профилей для нового графа', value: WorkflowRetargetMode.Clone,
      hint: 'Исходные профили и текущий граф не меняются.' },
    { label: 'Изменить существующие профили', value: WorkflowRetargetMode.Reuse,
      hint: 'Быстро, но изменит все графы, которые ссылаются на те же профили.' },
  ];
  public readonly retargetRunnerOptions = [{ label: 'Оставить как есть', value: '' },
    ...RUNNER_OPTIONS.map(option => ({ label: option.label, value: option.value as string }))];
  public readonly blockUsageGuides = BLOCK_USAGE_GUIDE_LIST;
  private draftGraph: WorkflowGraph | null = null;
  private newlyAddedNodeIds = new Set<string>();

  public currentGraph!: WorkflowGraph;
  public issues: WorkflowValidationIssue[] = [];
  public visibleBannerIssues: WorkflowValidationIssue[] = [];
  public canvasNodes: CanvasNodeView[] = [];
  public canvasEdges: CanvasEdgeView[] = [];

  public simulating = false;
  private simTimer?: ReturnType<typeof setInterval>;
  private simState?: WorkflowRunState;
  private simTick = 0;

  public readonly presetOptions = TASK_PRESETS.map(p => ({ label: p.name, value: p.id }));
  public readonly addNodeOptions: { label: string; value: WorkflowNodeKind; icon: string; color: string; description: string }[] = [
    {
      label: 'ИИ-Агент',
      value: WorkflowNodeKind.Agent,
      icon: 'pi pi-microchip-ai',
      color: '#8b5cf6',
      description: 'Запускает агента команды (Аналитик, Дизайнер, Разработчик, Ревьюер) со своей моделью, MCP и промптом.',
    },
    {
      label: 'Проверка (Check)',
      value: WorkflowNodeKind.Check,
      icon: 'pi pi-cog',
      color: '#22c55e',
      description: 'Запускает команды тестов, сборки, линтера и проверяет чистоту Git (0 токенов LLM).',
    },
    {
      label: 'Условие (IF)',
      value: WorkflowNodeKind.Condition,
      icon: 'pi pi-directions',
      color: '#eab308',
      description: 'Ветвит граф на 2 выхода: зелёный «✓ Да» и красный «✕ Нет» (например, «Затрагивает UI?»).',
    },
    {
      label: 'Системное действие',
      value: WorkflowNodeKind.Action,
      icon: 'pi pi-bolt',
      color: '#06b6d4',
      description: 'Операция без LLM (0 токенов): Git Commit, Squash Merge, Shell-команда, MCP-вызов или HTTP-запрос.',
    },
    {
      label: 'Ручной этап',
      value: WorkflowNodeKind.Human,
      icon: 'pi pi-user',
      color: '#f43f5e',
      description: 'Ставит пайплайн на паузу и ждёт человека: ручная приёмка, согласование плана или ответы на вопросы.',
    },
    {
      label: 'Параллель',
      value: WorkflowNodeKind.Parallel,
      icon: 'pi pi-sitemap',
      color: '#6366f1',
      description: 'Запускает одновременно 2+ независимых веток (напр., Ревьюер + UI-валидатор). В конце ставится «Слияние».',
    },
    {
      label: 'Слияние (Join)',
      value: WorkflowNodeKind.Join,
      icon: 'pi pi-sliders-h',
      color: '#6366f1',
      description: 'Не конец графа, а точка сбора после «Параллель»: ждёт окончания веток и ведёт 1 линию дальше.',
    },
  ];

  public ngOnInit(): void {
    this.rebuildView();
  }

  public ngOnChanges(): void {
    this.rebuildView();
  }

  public ngOnDestroy(): void {
    this.stopSimulation();
  }

  @HostListener('document:keydown.escape')
  public onEscape(): void {
    if (this.fullscreen) this.fullscreen = false;
  }

  @HostListener('window:beforeunload', ['$event'])
  public onBeforeUnload(event: BeforeUnloadEvent): void {
    if (this.editable && this.isDirty) {
      event.preventDefault();
      event.returnValue = '';
    }
  }

  public toggleFullscreen(): void {
    this.fullscreen = !this.fullscreen;
  }

  public openSubGraph(nodeId: string): void {
    if (this.drillStack.length >= this.maxDrillDepth) return;
    const node = this.currentGraph?.nodes.find(n => n.id === nodeId);
    if (!node || node.kind !== WorkflowNodeKind.Agent) return;
    this.stopSimulation();
    this.drillStack = [...this.drillStack, { nodeId: node.id, label: node.label }];
    this.selectedNodeId = null;
    this.selectedEdgeId = null;
    this.layoutRevision++;
    this.rebuildView();
  }

  public navigateToCrumb(depth: number): void {
    this.stopSimulation();
    this.drillStack = this.drillStack.slice(0, Math.max(0, depth));
    if (!this.drillStack.length) this.planProgressSummary = '';
    this.selectedNodeId = null;
    this.selectedEdgeId = null;
    this.layoutRevision++;
    this.rebuildView();
  }

  public exitSubGraph(): void {
    this.navigateToCrumb(Math.max(0, this.drillStack.length - 1));
  }

  public get activeRunState(): WorkflowRunState | undefined {
    if (this.simulating) return this.simState;
    if (this.drillStack.length) return this.subGraphRunState;
    return this.run?.workflowState;
  }

  private subGraphRunState?: WorkflowRunState;

  public onGraphChange(next: WorkflowGraph): void {
    if (!this.editable) return;
    this.saveActiveGraph(next);
    this.rebuildView();
    // Clear freshly-added grace flag once the node becomes valid.
    for (const id of [...this.newlyAddedNodeIds]) {
      if (!this.issues.some(i => i.nodeId === id)) {
        this.newlyAddedNodeIds.delete(id);
      }
    }
    this.refreshVisibleBannerIssues();
  }

  public onNodeMoved(event: CanvasNodeMoveEvent): void {
    if (!this.editable) return;
    const graph = this.ensureActiveGraph();
    const target = graph.nodes.find(n => n.id === event.nodeId);
    if (target) {
      target.position = { x: event.position.x, y: event.position.y };
    }
    this.saveActiveGraph(graph);
    // Mutate existing view position in place so @foblex/flow keeps drag continuity.
    const view = this.canvasNodes.find(n => n.id === event.nodeId);
    if (view) {
      view.position.x = event.position.x;
      view.position.y = event.position.y;
    }
  }

  public onEdgeWaypointsChanged(event: CanvasEdgeWaypointsEvent): void {
    if (!this.editable) return;
    const graph = this.ensureActiveGraph();
    const nextWaypoints = event.waypoints.length ? event.waypoints.map(p => ({ x: p.x, y: p.y })) : undefined;
    const target = graph.edges.find(e => e.id === event.edgeId);
    if (target) {
      target.waypoints = nextWaypoints;
    }
    this.saveActiveGraph(graph);
    // Keep existing CanvasEdgeView instance so @foblex/flow keeps waypoint drag continuity.
    const view = this.canvasEdges.find(e => e.id === event.edgeId);
    if (view) {
      view.waypoints = nextWaypoints ? nextWaypoints.map(p => ({ x: p.x, y: p.y })) : [];
      view.edge = target ?? view.edge;
    }
  }

  public resetEdgeWaypoints(edgeId: string): void {
    if (!this.editable) return;
    const graph = this.ensureActiveGraph();
    this.saveActiveGraph({
      ...graph,
      edges: graph.edges.map(e => e.id === edgeId ? { ...e, waypoints: undefined } : e),
    });
    this.layoutRevision++;
    this.rebuildView();
  }

  public onEdgeBadgeMoved(event: CanvasEdgeBadgeMoveEvent): void {
    if (!this.editable) return;
    const graph = this.ensureActiveGraph();
    const target = graph.edges.find(e => e.id === event.edgeId);
    if (target) {
      target.labelPosition = event.position;
    }
    this.saveActiveGraph(graph);
    const view = this.canvasEdges.find(e => e.id === event.edgeId);
    if (view) {
      view.badgePosition = event.position;
      view.edge = target ?? view.edge;
    }
  }

  public onEdgeCreated(event: CanvasEdgeCreateEvent): void {
    if (!this.editable) return;
    const graph = this.ensureActiveGraph();
    const id = `edge-${Date.now().toString(36)}-${Math.floor(Math.random() * 1000)}`;
    const sourceNode = graph.nodes.find(n => n.id === event.fromNodeId);
    const trigger = event.trigger ?? smartDefaultTriggerForNode(sourceNode, graph.edges);
    const meta = getEdgeTriggerMeta(trigger);
    const newEdge: WorkflowEdge = {
      id,
      from: event.fromNodeId,
      to: event.toNodeId,
      on: trigger,
      label: meta.defaultPipeLabel,
    };
    this.saveActiveGraph({ ...graph, edges: [...graph.edges, newEdge] });
    this.selectedNodeId = null;
    this.selectedEdgeId = id;
    this.layoutRevision++;
    this.rebuildView();
  }

  public onSelectionChange(event: CanvasSelectionEvent): void {
    this.selectedNodeId = event.nodeId;
    this.selectedEdgeId = event.edgeId;
  }

  public createEdgeFromInspector(event: { fromNodeId: string; toNodeId: string; trigger: WorkflowEdgeTrigger }): void {
    if (!this.editable || event.fromNodeId === event.toNodeId) return;
    const graph = this.ensureActiveGraph();
    const id = `edge-${Date.now().toString(36)}-${Math.floor(Math.random() * 1000)}`;
    const meta = getEdgeTriggerMeta(event.trigger);
    const newEdge: WorkflowEdge = {
      id,
      from: event.fromNodeId,
      to: event.toNodeId,
      on: event.trigger,
      label: meta.defaultPipeLabel,
    };
    this.saveActiveGraph({ ...graph, edges: [...graph.edges, newEdge] });
    this.selectedNodeId = null;
    this.selectedEdgeId = id;
    this.layoutRevision++;
    this.rebuildView();
  }

  public previewPreset(): void {
    if (!this.editable || !this.presetChoice) return;
    const preset = TASK_PRESETS.find(p => p.id === this.presetChoice);
    if (!preset) return;
    let graph: WorkflowGraph;
    try {
      graph = preset.build(this.settings);
    } catch (error) {
      this.presetError = error instanceof Error ? error.message : String(error);
      return;
    }
    this.presetError = '';
    const included = new Set(graph.nodes.flatMap(node => node.kind === WorkflowNodeKind.Agent ? [node.profileId] : []));
    const omittedProfiles = [...new Set(this.currentGraph.nodes.flatMap(node =>
      node.kind === WorkflowNodeKind.Agent && !included.has(node.profileId) ? [this.profileLabel(node.profileId)] : []))];
    this.presetPreview = { graph, description: preset.description + ' ' + taskPresetSummary(graph), omittedProfiles };
    this.showPresetPreview = true;
  }

  public profileLabel(id: string): string {
    const profile = this.settings.agents.find(agent => agent.id === id);
    return profile?.name || (profile ? `${profile.role} · ${profile.model}` : id);
  }

  public applyPreset(): void {
    if (!this.editable || !this.presetPreview) return;
    this.showPresetPreview = false;
    this.drillStack = [];
    this.planProgressSummary = '';
    this.draftGraph = this.presetPreview.graph;
    this.isDirty = true;
    this.selectedNodeId = this.draftGraph.entryNodeId;
    this.selectedEdgeId = null;
    this.layoutRevision++;
    this.rebuildView();
  }

  public get routeDetail() {
    const state = this.run ? this.activeRunState : undefined;
    if (!state) return undefined;
    const edge = this.currentGraph.edges.find(item => item.id === this.selectedEdgeId);
    const node = this.currentGraph.nodes.find(item => item.id === (edge?.from ?? this.selectedNodeId));
    if (!node) return undefined;
    const previous = state.trace.filter(item => item.nodeId === node.id);
    const arrivals = edge ? state.trace.filter(item => item.edgeId === edge.id) : [];
    const result = edge ? previous.filter(item => item.finishedAt
      && arrivals.some(arrival => Date.parse(arrival.startedAt) >= Date.parse(item.finishedAt!))).at(-1)
      : previous.at(-1);
    const elapsed = result?.finishedAt ? Date.parse(result.finishedAt) - Date.parse(result.startedAt) : NaN;
    const condition = edge?.conditionExpr ?? (node.kind === WorkflowNodeKind.Condition ? node.condition : undefined);
    return {
      label: edge?.label || (edge ? getEdgeTriggerMeta(edge.on).label : node.label),
      trigger: edge ? getEdgeTriggerMeta(edge.on).label : undefined,
      count: edge ? (state.edgeTraversals[edge.id] ?? 0) : undefined,
      limit: edge?.maxTraversals,
      condition: condition ? describeCondition(condition) : undefined,
      actual: result?.conditionValue,
      checkEvidence: result?.checkEvidence,
      summary: result?.summary, verdict: result?.verdict, tokens: result?.tokens,
      elapsedSeconds: Number.isFinite(elapsed) && elapsed >= 0 ? Math.round(elapsed / 1000) : undefined,
    };
  }

  public get graphHistory(): WorkflowGraphSnapshot[] {
    return this.settings?.workflowGraphHistory ?? [];
  }

  public historyComparison?: { version: string; target: string; changes: WorkflowDifference[] };
  public readonly changeNames = { added: 'Добавлено', removed: 'Удалено', changed: 'Изменено' };
  public readonly fieldNames: Partial<Record<string, string>> = {
    name: 'название', label: 'подпись', description: 'инструкции', entryNodeId: 'стартовый узел',
    profileId: 'профиль агента', accessMode: 'права', role: 'роль', kind: 'тип',
    commands: 'команды проверок', checkIndices: 'выбранные проверки', on: 'исход',
    from: 'источник', to: 'назначение', condition: 'условие', conditionExpr: 'условие',
    config: 'настройки действия', maxTraversals: 'лимит проходов', policies: 'правила',
    mcpServers: 'MCP', skillIds: 'навыки', subGraph: 'микро-граф',
  };

  public compareHistorySnapshot(snapshot: WorkflowGraphSnapshot): void {
    const graph = this.draftGraph ?? WorkflowEngine.resolveGraph(this.settings);
    this.historyComparison = {
      version: snapshot.version,
      target: this.draftGraph ? 'текущий черновик' : 'текущий граф',
      changes: compareWorkflowGraphs(snapshot.graph, graph),
    };
  }

  public commitDraft(): void {
    if (!this.editable || !this.draftGraph) return;
    this.newlyAddedNodeIds.clear();
    this.refreshVisibleBannerIssues();
    if (this.issues.length > 0) return;
    const committed = structuredClone(this.draftGraph);
    const prev = this.settings.workflowGraph;
    const history: WorkflowGraphSnapshot[] = [...(this.settings.workflowGraphHistory ?? [])];
    const now = new Date().toISOString();

    if (prev && (!history.length || history[0].version !== WorkflowEngine.version(prev))) {
      history.unshift({
        id: `snap-${Date.now().toString(36)}-prev`,
        savedAt: now,
        version: WorkflowEngine.version(prev),
        name: prev.name || 'Предыдущая версия',
        nodeCount: prev.nodes.length,
        edgeCount: prev.edges.length,
        graph: structuredClone(prev),
      });
    }

    const nextVersion = WorkflowEngine.version(committed);
    history.unshift({
      id: `snap-${Date.now().toString(36)}`,
      savedAt: now,
      version: nextVersion,
      name: committed.name || 'Сохранённая версия',
      nodeCount: committed.nodes.length,
      edgeCount: committed.edges.length,
      graph: structuredClone(committed),
    });

    this.settings.workflowGraph = committed;
    this.settings.workflowGraphHistory = history.slice(0, 15);
    this.draftGraph = null;
    this.isDirty = false;
    this.rebuildView();
    this.graphCommitted.emit(committed);
  }

  public restoreHistorySnapshot(snapshot: WorkflowGraphSnapshot): void {
    if (!this.editable) return;
    this.drillStack = [];
    this.planProgressSummary = '';
    this.newlyAddedNodeIds.clear();
    this.draftGraph = structuredClone(snapshot.graph);
    this.isDirty = true;
    this.selectedNodeId = this.draftGraph.entryNodeId ?? null;
    this.selectedEdgeId = null;
    this.showHistoryDialog = false;
    this.layoutRevision++;
    this.rebuildView();
  }

  public downloadGraphJson(): void {
    const graph = this.currentGraph;
    const blob = new Blob([JSON.stringify(graph, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${graph.id || 'workflow-graph'}-${WorkflowEngine.version(graph)}.json`;
    link.click();
    URL.revokeObjectURL(url);
  }

  public importGraphFromJson(): void {
    this.importJsonError = '';
    if (!this.editable || !this.importJsonText.trim()) return;
    try {
      const parsed = JSON.parse(this.importJsonText) as WorkflowGraph;
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.nodes) || !Array.isArray(parsed.edges)) {
        this.importJsonError = 'JSON должен содержать валидный граф (version: 1, nodes[], edges[]).';
        return;
      }
      this.drillStack = [];
      this.planProgressSummary = '';
      this.newlyAddedNodeIds.clear();
      this.draftGraph = structuredClone(parsed);
      this.isDirty = true;
      this.selectedNodeId = this.draftGraph.entryNodeId ?? null;
      this.selectedEdgeId = null;
      this.importJsonText = '';
      this.showHistoryDialog = false;
      this.layoutRevision++;
      this.rebuildView();
    } catch (err) {
      this.importJsonError = `Ошибка разбора JSON: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  // --- Graph library: named project graphs and provider retargeting -----------------

  public get savedGraphs(): SavedWorkflowGraph[] {
    return WorkflowLibrary.list(this.settings);
  }

  /** Team-level graph for library operations; a drilled-in micro-graph is never saved as a team graph. */
  public get macroGraph(): WorkflowGraph {
    return this.draftGraph ?? WorkflowEngine.resolveGraph(this.settings);
  }

  public get retargetConnectionOptions(): { label: string; value: string }[] {
    return (this.settings?.connections ?? []).map(connection => ({ label: connection.label, value: connection.id }));
  }

  public openLibrary(): void {
    this.libraryError = '';
    this.libraryStatus = '';
    this.libraryComparison = undefined;
    this.libraryRenameId = '';
    this.libraryConfirmDelete = '';
    this.libraryName = this.macroGraph.name ?? '';
    this.showLibraryDialog = true;
  }

  /** Saves the current draft (or the committed graph) under a name; the live graph keeps running. */
  public saveCurrentGraphToLibrary(): void {
    if (!this.editable) return;
    const graph = this.macroGraph;
    const name = this.libraryName.trim() || graph.name;
    try {
      this.settings.workflowGraphs = WorkflowLibrary.save(this.settings, name, graph).workflowGraphs;
      this.libraryError = '';
      this.libraryName = '';
      this.libraryStatus = `Граф «${name}» сохранён в библиотеке проекта.`;
      this.settingsChanged.emit();
    } catch (error) { this.libraryError = (error as Error).message; }
  }

  public applySavedGraph(entry: SavedWorkflowGraph): void {
    if (!this.editable) return;
    let graph: WorkflowGraph;
    try { graph = WorkflowLibrary.graphOf(this.settings, entry.id); }
    catch (error) { this.libraryError = (error as Error).message; return; }
    this.drillStack = [];
    this.planProgressSummary = '';
    this.newlyAddedNodeIds.clear();
    this.draftGraph = structuredClone(graph);
    this.isDirty = true;
    this.selectedNodeId = this.draftGraph.entryNodeId ?? null;
    this.selectedEdgeId = null;
    this.showLibraryDialog = false;
    this.layoutRevision++;
    this.rebuildView();
  }

  public compareSavedGraph(entry: SavedWorkflowGraph): void {
    this.libraryComparison = { target: entry.name, changes: compareWorkflowGraphs(entry.graph, this.macroGraph) };
  }

  public startRenameSavedGraph(entry: SavedWorkflowGraph): void {
    this.libraryRenameId = entry.id;
    this.libraryRenameValue = entry.name;
    this.libraryError = '';
    this.libraryConfirmDelete = '';
  }

  public confirmRenameSavedGraph(entry: SavedWorkflowGraph): void {
    try {
      this.settings.workflowGraphs = WorkflowLibrary.rename(this.settings, entry.id, this.libraryRenameValue).workflowGraphs;
      this.libraryError = '';
      this.libraryStatus = 'Название графа обновлено.';
      this.libraryRenameId = '';
      this.settingsChanged.emit();
    } catch (error) { this.libraryError = (error as Error).message; }
  }

  /** Two-step delete: the first press asks for confirmation instead of a modal. */
  public deleteSavedGraph(entry: SavedWorkflowGraph): void {
    if (!this.editable) return;
    if (this.libraryConfirmDelete !== entry.id) {
      this.libraryConfirmDelete = entry.id;
      this.libraryStatus = `Нажмите «Удалить» ещё раз, чтобы убрать «${entry.name}» из библиотеки.`;
      return;
    }
    try {
      this.settings.workflowGraphs = WorkflowLibrary.remove(this.settings, entry.id).workflowGraphs;
      this.libraryError = '';
      this.libraryStatus = `Граф «${entry.name}» удалён из библиотеки проекта.`;
      this.libraryConfirmDelete = '';
      this.settingsChanged.emit();
    } catch (error) { this.libraryError = (error as Error).message; }
  }

  /** Opens the duplicate dialog: copy the graph and point its agents at one provider. */
  public openRetarget(entry?: SavedWorkflowGraph): void {
    if (!this.editable) return;
    const source = entry ? structuredClone(entry.graph) : this.macroGraph;
    this.retargetSource = { ...(entry ? { libraryId: entry.id } : {}), graph: source, name: entry?.name ?? source.name };
    this.retargetName = `${source.name || 'Граф'} — копия`;
    this.retargetConnectionId = this.settings.connections[0]?.id ?? '';
    this.retargetRunner = '';
    this.retargetModel = '';
    this.retargetMode = WorkflowRetargetMode.Clone;
    this.retargetError = '';
    this.showLibraryDialog = false;
    this.showRetargetDialog = true;
  }

  public get retargetPlan(): WorkflowRetargetPlan | undefined {
    if (!this.retargetSource) return undefined;
    const model = this.retargetModel.trim();
    return WorkflowRetarget.plan(this.settings, this.retargetSource.graph, {
      connectionId: this.retargetConnectionId,
      ...(this.retargetRunner ? { runner: this.retargetRunner as RunnerId } : {}),
      ...(model ? { model } : {}),
      mode: this.retargetMode,
    }, { graphName: this.retargetName.trim() || this.retargetSource.name });
  }

  public confirmRetarget(): void {
    const plan = this.retargetPlan;
    if (!plan) return;
    if (plan.issues.length) { this.retargetError = plan.issues[0]; return; }
    try {
      this.settings.agents = WorkflowRetarget.apply(this.settings, plan).agents;
      const name = this.retargetName.trim() || this.retargetSource!.name;
      this.settings.workflowGraphs = WorkflowLibrary.save(this.settings, name, plan.graph).workflowGraphs;
      this.libraryError = '';
      this.libraryStatus = plan.mode === WorkflowRetargetMode.Clone
        ? `Создан граф «${name}»: у копии свои профили под выбранное подключение, исходные не изменены.`
        : `Создан граф «${name}»: профили графа переведены на выбранное подключение.`;
      this.showRetargetDialog = false;
      this.retargetSource = undefined;
      this.showLibraryDialog = true;
      this.settingsChanged.emit();
    } catch (error) { this.retargetError = (error as Error).message; }
  }

  public closeRetarget(): void {
    this.showRetargetDialog = false;
    this.retargetSource = undefined;
    this.retargetError = '';
  }

  public discardDraft(): void {
    this.draftGraph = null;
    this.isDirty = false;
    this.newlyAddedNodeIds.clear();
    this.drillStack = [];
    this.planProgressSummary = '';
    this.selectedNodeId = null;
    this.selectedEdgeId = null;
    this.layoutRevision++;
    this.rebuildView();
  }

  public autoLayout(): void {
    if (!this.editable) return;
    const graph = this.ensureActiveGraph();
    const perRow = 3;
    const stepX = 340;
    const rowY = 230;
    this.saveActiveGraph({
      ...graph,
      nodes: graph.nodes.map((node, index) => {
        const row = Math.floor(index / perRow);
        const col = index % perRow;
        const visualCol = row % 2 === 0 ? col : (perRow - 1 - col);
        return { ...node, position: { x: 70 + visualCol * stepX, y: 90 + row * rowY } };
      }),
      edges: graph.edges.map(({ waypoints: _wp, ...rest }) => rest),
    });
    this.layoutRevision++;
    this.rebuildView();
  }

  public addNode(kind: WorkflowNodeKind = this.addKindChoice, explicitPos?: CanvasPoint): void {
    if (!this.editable) return;
    const graph = this.ensureActiveGraph();
    const id = `${kind}-${Date.now().toString(36).slice(-4)}`;
    const pos = explicitPos
      ? this.avoidOverlap(graph, explicitPos)
      : this.pickVisibleNodePosition(graph);
    const created = this.createDefaultNode(id, kind, pos);
    this.newlyAddedNodeIds.add(id);
    this.saveActiveGraph({ ...graph, nodes: [...graph.nodes, created] });
    this.selectedNodeId = id;
    this.selectedEdgeId = null;
    this.layoutRevision++;
    this.rebuildView();
  }

  public addNodeAfter(sourceNodeId: string, kind: WorkflowNodeKind): void {
    if (!this.editable) return;
    const graph = this.ensureActiveGraph();
    const sourceNode = graph.nodes.find(n => n.id === sourceNodeId);
    if (!sourceNode) return;
    const id = `${kind}-${Date.now().toString(36).slice(-4)}`;
    const basePos: CanvasPoint = {
      x: (sourceNode.position?.x ?? 100) + 280,
      y: (sourceNode.position?.y ?? 100) + 20,
    };
    const pos = this.avoidOverlap(graph, basePos);
    const created = this.createDefaultNode(id, kind, pos);
    const trigger = smartDefaultTriggerForNode(sourceNode, graph.edges);
    const meta = getEdgeTriggerMeta(trigger);
    const newEdge: WorkflowEdge = {
      id: `edge-${Date.now().toString(36)}-${Math.floor(Math.random() * 1000)}`,
      from: sourceNodeId,
      to: id,
      on: trigger,
      label: meta.defaultPipeLabel,
    };
    this.newlyAddedNodeIds.add(id);
    this.saveActiveGraph({
      ...graph,
      nodes: [...graph.nodes, created],
      edges: [...graph.edges, newEdge],
    });
    this.selectedNodeId = id;
    this.selectedEdgeId = null;
    this.layoutRevision++;
    this.rebuildView();
  }

  public insertNodeOnEdge(edgeId: string, kind: WorkflowNodeKind): void {
    if (!this.editable) return;
    const graph = this.ensureActiveGraph();
    const edge = graph.edges.find(e => e.id === edgeId);
    if (!edge) return;
    const fromNode = graph.nodes.find(n => n.id === edge.from);
    const toNode = graph.nodes.find(n => n.id === edge.to);
    const midPos: CanvasPoint = fromNode?.position && toNode?.position
      ? {
          x: Math.round((fromNode.position.x + toNode.position.x) / 2),
          y: Math.round((fromNode.position.y + toNode.position.y) / 2),
        }
      : this.pickVisibleNodePosition(graph);
    const id = `${kind}-${Date.now().toString(36).slice(-4)}`;
    const pos = this.avoidOverlap(graph, midPos);
    const created = this.createDefaultNode(id, kind, pos);

    const outTrigger = smartDefaultTriggerForNode(created, []);
    const outMeta = getEdgeTriggerMeta(outTrigger);
    const firstHalf: WorkflowEdge = { ...edge, to: id };
    const secondHalf: WorkflowEdge = {
      id: `edge-${Date.now().toString(36)}-${Math.floor(Math.random() * 1000)}`,
      from: id,
      to: edge.to,
      on: outTrigger,
      label: outMeta.defaultPipeLabel,
    };

    this.newlyAddedNodeIds.add(id);
    this.saveActiveGraph({
      ...graph,
      nodes: [...graph.nodes, created],
      edges: graph.edges.flatMap(e => e.id === edgeId ? [firstHalf, secondHalf] : [e]),
    });
    this.selectedNodeId = id;
    this.selectedEdgeId = null;
    this.layoutRevision++;
    this.rebuildView();
  }

  public onCanvasContextMenu(event: CanvasContextMenuEvent): void {
    if (!this.editable) return;

    const buildKindItems = (handler: (kind: WorkflowNodeKind) => void): MenuItem[] =>
      this.addNodeOptions.map(opt => ({
        label: opt.label,
        icon: opt.icon,
        command: () => handler(opt.value),
      }));

    if (event.targetKind === 'node' && event.nodeId) {
      const node = this.currentGraph.nodes.find(n => n.id === event.nodeId);
      if (!node) return;
      const isEntry = this.currentGraph.entryNodeId === node.id;
      const items: MenuItem[] = [
        {
          label: 'Добавить и связать после блока',
          icon: 'pi pi-arrow-right',
          items: buildKindItems(kind => this.addNodeAfter(node.id, kind)),
        },
        {
          label: 'Добавить блок рядом (без связи)',
          icon: 'pi pi-plus',
          items: buildKindItems(kind => this.addNode(kind, {
            x: (node.position?.x ?? 100) + 260,
            y: (node.position?.y ?? 100) + 50,
          })),
        },
      ];
      if (node.kind === WorkflowNodeKind.Agent && this.drillStack.length < this.maxDrillDepth) {
        items.push({ separator: true }, {
          label: 'Открыть микро-граф агента',
          icon: 'pi pi-sitemap',
          command: () => this.openSubGraph(node.id),
        });
      }
      if (!isEntry) {
        items.push(
          { separator: true },
          {
            label: 'Сделать стартовым узлом',
            icon: 'pi pi-flag',
            command: () => this.setEntry(node.id),
          },
          {
            label: 'Удалить блок',
            icon: 'pi pi-trash',
            command: () => {
              this.selectedNodeId = node.id;
              this.selectedEdgeId = null;
              setTimeout(() => this.inspector?.promptDeleteSelectedNode(), 0);
            },
          },
        );
      }
      this.contextMenuItems = items;
    } else if (event.targetKind === 'edge' && event.edgeId) {
      const edgeId = event.edgeId;
      const edgeObj = this.currentGraph.edges.find(e => e.id === edgeId);
      const edgeItems: MenuItem[] = [
        {
          label: 'Вставить блок в эту трубу',
          icon: 'pi pi-plus-circle',
          items: buildKindItems(kind => this.insertNodeOnEdge(edgeId, kind)),
        },
        {
          label: 'Добавить блок рядом с трубой',
          icon: 'pi pi-plus',
          items: buildKindItems(kind => this.addNode(kind, {
            x: event.canvasPosition.x - 108,
            y: event.canvasPosition.y - 45,
          })),
        },
      ];
      if (edgeObj?.waypoints?.length) {
        edgeItems.push({
          label: 'Выпрямить трубу (сбросить изгибы)',
          icon: 'pi pi-refresh',
          command: () => this.resetEdgeWaypoints(edgeId),
        });
      }
      edgeItems.push(
        { separator: true },
        {
          label: 'Удалить переход',
          icon: 'pi pi-trash',
          command: () => {
            this.selectedNodeId = null;
            this.selectedEdgeId = edgeId;
            setTimeout(() => this.inspector?.promptDeleteSelectedEdge(), 0);
          },
        },
      );
      this.contextMenuItems = edgeItems;
    } else {
      const clickPos: CanvasPoint = {
        x: event.canvasPosition.x - 108,
        y: event.canvasPosition.y - 45,
      };
      this.contextMenuItems = [
        {
          label: 'Добавить блок здесь',
          icon: 'pi pi-plus',
          items: buildKindItems(kind => this.addNode(kind, clickPos)),
        },
        { separator: true },
        {
          label: 'Авто-раскладка графа',
          icon: 'pi pi-th-large',
          command: () => this.autoLayout(),
        },
        {
          label: 'Как работают блоки',
          icon: 'pi pi-question-circle',
          command: () => { this.showBlockGuide = true; },
        },
      ];
    }

    this.canvasContextMenu?.show(event.originalEvent);
  }

  private pickVisibleNodePosition(graph: WorkflowGraph): CanvasPoint {
    const selected = graph.nodes.find(n => n.id === this.selectedNodeId);
    let base: CanvasPoint;
    if (selected?.position) {
      base = { x: selected.position.x + 260, y: selected.position.y + 30 };
    } else if (this.selectedEdgeId) {
      const edge = graph.edges.find(e => e.id === this.selectedEdgeId);
      const from = edge ? graph.nodes.find(n => n.id === edge.from) : undefined;
      const to = edge ? graph.nodes.find(n => n.id === edge.to) : undefined;
      if (from?.position && to?.position) {
        base = {
          x: Math.round((from.position.x + to.position.x) / 2),
          y: Math.round((from.position.y + to.position.y) / 2) - 40,
        };
      } else {
        base = { x: 180, y: 140 };
      }
    } else if (graph.nodes.length > 0) {
      const xs = graph.nodes.map(n => n.position?.x ?? 70);
      const ys = graph.nodes.map(n => n.position?.y ?? 90);
      base = { x: Math.min(...xs) + 180, y: Math.min(...ys) + 130 };
    } else {
      base = { x: 100, y: 100 };
    }
    return this.avoidOverlap(graph, base);
  }

  private avoidOverlap(graph: WorkflowGraph, base: CanvasPoint): CanvasPoint {
    let x = Math.round(base.x);
    let y = Math.round(base.y);
    for (let attempt = 0; attempt < 12; attempt++) {
      const occupied = graph.nodes.some(n => {
        const nx = n.position?.x ?? 0;
        const ny = n.position?.y ?? 0;
        return Math.abs(nx - x) < 70 && Math.abs(ny - y) < 60;
      });
      if (!occupied) break;
      x += 36;
      y += 36;
    }
    return { x, y };
  }

  private refreshVisibleBannerIssues(): void {
    this.visibleBannerIssues = this.issues.filter(i => !i.nodeId || !this.newlyAddedNodeIds.has(i.nodeId));
  }

  public deleteNode(nodeId: string): void {
    if (!this.editable) return;
    const graph = this.ensureActiveGraph();
    if (graph.entryNodeId === nodeId) return;
    this.saveActiveGraph({
      ...graph,
      nodes: graph.nodes.filter(n => n.id !== nodeId),
      edges: graph.edges.filter(e => e.from !== nodeId && e.to !== nodeId),
    });
    if (this.selectedNodeId === nodeId) this.selectedNodeId = null;
    this.layoutRevision++;
    this.rebuildView();
  }

  public deleteEdge(edgeId: string): void {
    if (!this.editable) return;
    const graph = this.ensureActiveGraph();
    this.saveActiveGraph({
      ...graph,
      edges: graph.edges.filter(e => e.id !== edgeId),
    });
    if (this.selectedEdgeId === edgeId) this.selectedEdgeId = null;
    this.layoutRevision++;
    this.rebuildView();
  }

  public setEntry(nodeId: string): void {
    if (!this.editable) return;
    const graph = this.ensureActiveGraph();
    this.saveActiveGraph({ ...graph, entryNodeId: nodeId });
    this.rebuildView();
  }

  public toggleSimulation(): void {
    if (this.simulating) {
      this.stopSimulation();
      this.rebuildView();
      return;
    }
    const graph = this.currentGraph;
    this.simulating = true;
    this.simTick = 0;
    this.simState = {
      ...WorkflowEngine.initialState(graph, new Date().toISOString()),
      nodeStatus: WorkflowNodeStatus.Pulsing,
      nodeProgressPercent: 18,
    };
    this.rebuildView();

    const progressSteps = [24, 48, 74, 92, 100];
    this.simTimer = setInterval(() => {
      if (!this.simState) return;
      const g = this.currentGraph;
      const pct = progressSteps[this.simTick % progressSteps.length];
      this.simTick++;

      if (pct < 100) {
        this.simState = { ...this.simState, nodeStatus: WorkflowNodeStatus.Pulsing, nodeProgressPercent: pct };
        this.rebuildView();
        return;
      }

      const next = WorkflowEngine.step(g, this.simState, {
        trigger: WorkflowEdgeTrigger.Pass,
        now: new Date().toISOString(),
        conditionContext: { hasPlan: true, complexity: 'normal', taskType: 'feature' },
      });

      if (!next.state.activeNodeId || next.outcome === 'completed' || next.outcome === 'waiting_human') {
        this.simState = {
          ...WorkflowEngine.initialState(g, new Date().toISOString()),
          nodeStatus: WorkflowNodeStatus.Pulsing,
          nodeProgressPercent: 15,
        };
      } else {
        this.simState = { ...next.state, nodeStatus: WorkflowNodeStatus.Pulsing, nodeProgressPercent: 20 };
      }
      this.rebuildView();
    }, 650);
  }

  private stopSimulation(): void {
    this.simulating = false;
    this.simState = undefined;
    if (this.simTimer) {
      clearInterval(this.simTimer);
      this.simTimer = undefined;
    }
  }

  private rebuildView(): void {
    if (!this.settings) return;
    const macro = this.draftGraph ?? WorkflowEngine.resolveGraph(this.settings);
    this.subGraphRunState = undefined;
    this.planProgressSummary = '';

    if (this.drillStack.length) {
      let graphCursor: WorkflowGraph = macro;
      let validDepth = 0;
      for (let i = 0; i < this.drillStack.length; i++) {
        const entry = this.drillStack[i];
        const parentNode = graphCursor.nodes.find(n => n.id === entry.nodeId);
        if (!parentNode || parentNode.kind !== WorkflowNodeKind.Agent) break;
        entry.label = parentNode.label;
        const baseSub = parentNode.subGraph ?? AgentPlaybooks.defaultForRole(parentNode.role, parentNode.profileId);
        if (i === 0) {
          const planText = this.run?.planProposal?.plan
            ?? (this.run?.stageMemory?.note?.implementationPlan?.length
              ? this.run.stageMemory.note.implementationPlan.map((step, idx) => `${idx + 1}. ${step}`).join('\n')
              : undefined);
          const completed = this.run?.stageMemory?.note?.completedSteps ?? [];
          const isRunningThisAgent = this.run?.workflowState?.activeNodeId === parentNode.id
            && (this.run.workflowState.nodeStatus === WorkflowNodeStatus.Pulsing || this.run.workflowState.nodeStatus === WorkflowNodeStatus.Retrying);
          const expanded = AgentPlaybooks.expandPlanSteps(baseSub, planText, completed, isRunningThisAgent);
          graphCursor = expanded.graph;
          if (this.drillStack.length === 1) {
            const wf = this.run?.workflowState;
            this.subGraphRunState = (isRunningThisAgent && wf?.activeSubNodeId)
              ? {
                  activeNodeId: wf.activeSubNodeId,
                  activeEdgeId: expanded.state?.activeEdgeId ?? null,
                  nodeStatus: wf.subNodeStatus ?? WorkflowNodeStatus.Pulsing,
                  nodeProgressPercent: wf.subNodeProgressPercent ?? expanded.state?.nodeProgressPercent ?? 35,
                  edgeTraversals: expanded.state?.edgeTraversals ?? {},
                  trace: wf.subTrace?.length ? wf.subTrace : (expanded.state?.trace ?? []),
                }
              : expanded.state;
            if (expanded.planStepCount > 0) {
              this.planProgressSummary = `Шаги плана: ${expanded.completedStepCount} / ${expanded.planStepCount}`;
            }
          }
        } else {
          graphCursor = baseSub;
        }
        validDepth++;
      }
      if (validDepth < this.drillStack.length) {
        this.drillStack = this.drillStack.slice(0, validDepth);
      }
      this.currentGraph = graphCursor;
    } else {
      this.currentGraph = macro;
    }

    this.issues = this.drillStack.length ? [] : WorkflowGraphValidator.validate(this.currentGraph, this.settings);
    const state = this.activeRunState;
    const passedNodes = new Set(
      (state?.trace ?? []).filter(t => t.status === WorkflowNodeStatus.Passed).map(t => t.nodeId),
    );
    const passedEdges = new Set((state?.trace ?? []).map(t => t.edgeId).filter((id): id is string => !!id));

    this.canvasNodes = this.currentGraph.nodes.map((node, index) => {
      const nodeIssues = this.issues.filter(i => i.nodeId === node.id);
      const isActive = state?.activeNodeId === node.id;
      const status: WorkflowNodeStatus = isActive
        ? (state?.nodeStatus ?? WorkflowNodeStatus.Pulsing)
        : passedNodes.has(node.id)
          ? WorkflowNodeStatus.Passed
          : WorkflowNodeStatus.Idle;
      const progressPercent = isActive
        ? Math.max(0, Math.min(100, state?.nodeProgressPercent ?? 0))
        : status === WorkflowNodeStatus.Passed
          ? 100
          : 0;

      const row = Math.floor(index / 3);
      const col = index % 3;
      const fallbackPos = { x: 70 + col * 340, y: 90 + row * 230 };

      return {
        id: node.id,
        kind: node.kind,
        label: node.label,
        subtitle: this.subtitleFor(node),
        badge: this.badgeFor(node),
        position: node.position ? { x: node.position.x, y: node.position.y } : fallbackPos,
        status,
        progressPercent,
        isEntry: this.currentGraph.entryNodeId === node.id,
        hasError: nodeIssues.length > 0,
        errorMessages: nodeIssues.map(i => i.message),
        node,
        schematic: this.schematicFor(node),
      };
    });

    this.canvasEdges = this.currentGraph.edges.map((edge, idx, allEdges) => {
      const meta = getEdgeTriggerMeta(edge.on);
      const fromNode = this.currentGraph.nodes.find(n => n.id === edge.from);
      const outputPortId = fromNode?.kind === WorkflowNodeKind.Condition
        ? (edge.on === WorkflowEdgeTrigger.False ? `out-false:${edge.from}` : `out-true:${edge.from}`)
        : `out:${edge.from}`;
      const isRetry = edge.on === WorkflowEdgeTrigger.ChangesRequested || edge.on === WorkflowEdgeTrigger.CheckFailed;
      const isActive = state?.activeEdgeId === edge.id
        || (!!state?.activeNodeId && edge.to === state.activeNodeId
          && (state.nodeStatus === WorkflowNodeStatus.Pulsing || state.nodeStatus === WorkflowNodeStatus.Retrying)
          && !state.activeEdgeId);
      const traversals = state?.edgeTraversals?.[edge.id] ?? 0;
      const rawLabel = (edge.label ?? '').trim();
      const displayLabel = !rawLabel || rawLabel === edge.on || (rawLabel === 'Далее' && edge.on !== WorkflowEdgeTrigger.Pass)
        ? meta.defaultPipeLabel
        : rawLabel;

      // Offset badge away from t = 0.5 (where @foblex/flow places the center bend handle)
      // and stagger opposing/parallel edges so labels never collide.
      const pairKey = [edge.from, edge.to].sort().join('::');
      const siblings = allEdges.filter(e => [e.from, e.to].sort().join('::') === pairKey);
      const siblingIndex = siblings.findIndex(e => e.id === edge.id);
      const slots = [0.32, 0.72, 0.22, 0.80];
      let badgePosition = typeof edge.labelPosition === 'number' && Number.isFinite(edge.labelPosition)
        ? edge.labelPosition
        : (siblings.length > 1 ? slots[siblingIndex % slots.length] : (isRetry ? 0.68 : 0.34));

      return {
        id: edge.id,
        from: edge.from,
        to: edge.to,
        outputPortId,
        label: displayLabel,
        trigger: edge.on,
        triggerIcon: meta.icon,
        triggerShortLabel: meta.shortLabel,
        triggerTone: meta.tone,
        tooltip: `Триггер: ${meta.label} — ${meta.description}`,
        isActive,
        isPassed: passedEdges.has(edge.id) || traversals > 0,
        isRetry,
        hasError: this.issues.some(i => i.edgeId === edge.id),
        traversals,
        maxTraversals: edge.maxTraversals,
        impulsePercent: isActive ? (state?.nodeProgressPercent ?? 0) : 0,
        badgePosition,
        waypoints: edge.waypoints ? edge.waypoints.map(p => ({ x: p.x, y: p.y })) : [],
        edge,
      };
    });
    this.refreshVisibleBannerIssues();
  }

  private ensureExplicitGraph(): WorkflowGraph {
    if (!this.draftGraph) {
      this.draftGraph = structuredClone(WorkflowEngine.resolveGraph(this.settings));
    }
    return this.draftGraph;
  }

  private ensureActiveGraph(): WorkflowGraph {
    let cursor = this.ensureExplicitGraph();
    for (const entry of this.drillStack) {
      const node = cursor.nodes.find(n => n.id === entry.nodeId);
      if (!node || node.kind !== WorkflowNodeKind.Agent) break;
      if (!node.subGraph) {
        node.subGraph = structuredClone(AgentPlaybooks.defaultForRole(node.role, node.profileId));
      }
      cursor = node.subGraph;
    }
    return cursor;
  }

  private saveActiveGraph(next: WorkflowGraph): void {
    this.isDirty = true;
    if (!this.drillStack.length) {
      this.draftGraph = next;
      return;
    }
    const replaceAt = (graph: WorkflowGraph, depth: number): WorkflowGraph => {
      const targetId = this.drillStack[depth].nodeId;
      return {
        ...graph,
        nodes: graph.nodes.map(n => {
          if (n.id !== targetId || n.kind !== WorkflowNodeKind.Agent) return n;
          if (depth === this.drillStack.length - 1) return { ...n, subGraph: next };
          const child = n.subGraph ?? structuredClone(AgentPlaybooks.defaultForRole(n.role, n.profileId));
          return { ...n, subGraph: replaceAt(child, depth + 1) };
        }),
      };
    };
    const macro = this.ensureExplicitGraph();
    this.draftGraph = replaceAt(macro, 0);
  }

  private createDefaultNode(id: string, kind: WorkflowNodeKind, position: { x: number; y: number }): WorkflowNode {
    switch (kind) {
      case WorkflowNodeKind.Agent: {
        const profile = this.settings.agents[0];
        const role = profile?.role ?? AgentRole.Developer;
        return {
          id,
          kind,
          label: profile?.name || 'Новый агент',
          profileId: profile?.id ?? 'developer',
          role,
          accessMode: WRITABLE_AGENT_ROLES.includes(role)
            ? 'write'
            : TEST_WRITABLE_AGENT_ROLES.includes(role)
              ? 'test-write'
              : 'read-only',
          position,
        };
      }
      case WorkflowNodeKind.Check:
        return { id, kind, label: 'Проверки', requireCleanTree: true, position };
      case WorkflowNodeKind.Condition:
        return {
          id,
          kind,
          label: 'Условие?',
          condition: { field: WorkflowConditionField.HasPlan, op: WorkflowConditionOp.Truthy },
          position,
        };
      case WorkflowNodeKind.Action:
        return { id, kind, label: 'Действие', action: WorkflowActionKind.Commit, position };
      case WorkflowNodeKind.Human:
        return { id, kind, label: 'Ручная приёмка', humanKind: WorkflowHumanKind.Review, position };
      case WorkflowNodeKind.Parallel:
        return { id, kind, label: 'Параллельно', branchNodeIds: [], position };
      case WorkflowNodeKind.Join:
        return { id, kind, label: 'Слияние', mode: 'all', position };
    }
  }

  private subtitleFor(node: WorkflowNode): string {
    if (node.kind === WorkflowNodeKind.Agent) {
      const gate = this.run?.planGate;
      if (node.role === 'developer' && node.accessMode === 'read-only') {
        const progress = gate?.nodeId === node.id ? gate : undefined;
        return `План ${progress?.rounds ?? 0}/${node.planRounds ?? 2} · шагов ${progress?.steps ?? 0}/${node.minPlanSteps ?? 2} мин.`;
      }
      if (node.role === 'plan-reviewer' && gate?.reviews.includes(node.id)) return '✓ План одобрен';
      if (node.accessMode !== 'read-only' && this.currentGraph.nodes.some(n => n.kind === 'agent' && n.role === 'developer' && n.accessMode === 'read-only')) {
        return gate?.approvedKey ? `🟢 План принят · ${gate.completedSteps?.length ?? 0}/${gate.steps}` : '🔴 Ожидает утверждения плана';
      }
    }
    switch (node.kind) {
      case WorkflowNodeKind.Agent: {
        const profile = this.settings.agents.find(a => a.id === node.profileId);
        return profile ? `${profile.runner} · ${profile.model || 'модель?'}` : node.role;
      }
      case WorkflowNodeKind.Check:
        return `${(node.commands ?? this.settings.checks).length} команд(ы)`;
      case WorkflowNodeKind.Condition:
        return describeCondition(node.condition);
      case WorkflowNodeKind.Action: {
        if (node.action === 'shell_command') return node.config?.command ? `$ ${node.config.command} ${(node.config.args ?? []).join(' ')}`.trim() : 'shell_command';
        if (node.action === 'mcp_call') return node.config?.mcpServer && node.config?.mcpTool ? `MCP ${node.config.mcpServer}/${node.config.mcpTool}` : 'mcp_call';
        if (node.action === 'http_request') return node.config?.url ? `${node.config.method ?? 'POST'} ${node.config.url}` : 'http_request';
        return node.action;
      }
      case WorkflowNodeKind.Human:
        return HUMAN_KIND_META[node.humanKind]?.shortLabel ?? node.humanKind;
      case WorkflowNodeKind.Parallel:
        return `${node.branchNodeIds.length} веток`;
      case WorkflowNodeKind.Join:
        return `режим: ${node.mode}`;
    }
  }

  private badgeFor(node: WorkflowNode): string {
    if (node.kind === WorkflowNodeKind.Agent) return node.accessMode === 'write' ? 'WRITE' : node.accessMode === 'test-write' ? 'TEST' : 'READ';
    if (node.kind === WorkflowNodeKind.Condition) return 'IF';
    if (node.kind === WorkflowNodeKind.Check) return 'CHK';
    if (node.kind === WorkflowNodeKind.Human) return 'USER';
    if (node.kind === WorkflowNodeKind.Action) return 'ACT';
    return node.kind.toUpperCase();
  }

  private schematicFor(node: WorkflowNode): CanvasNodeView['schematic'] {
    switch (node.kind) {
      case WorkflowNodeKind.Condition:
        return {
          conditionExpr: describeCondition(node.condition),
          detailLines: ['Зелёная труба — «Да» (true), красная — «Нет» (false)', 'Вычисляется мгновенно без вызова LLM'],
        };
      case WorkflowNodeKind.Agent: {
        const profile = this.settings.agents.find(a => a.id === node.profileId);
        return {
          accessMode: node.accessMode,
          detailLines: [
            `Роль: ${node.role}`,
            `Модель: ${profile?.model || 'не выбрана'}`,
            node.accessMode === 'write'
              ? 'Может менять код в worktree'
              : node.accessMode === 'test-write'
                ? 'Запись только в тестовые файлы (**/*.spec.ts, **/*.test.ts, e2e/**)'
                : 'Только чтение и анализ',
            ...(node.contextInputs?.length ? [`Опора: ${node.contextInputs.join(', ')}`] : []),
          ],
        };
      }
      case WorkflowNodeKind.Check: {
        const cmds = (node.commands ?? this.settings.checks).map(c => `${c.command} ${c.args.join(' ')}`);
        return {
          commands: cmds,
          detailLines: cmds.length ? cmds.slice(0, 3) : ['Использует проверки проекта'],
        };
      }
      case WorkflowNodeKind.Human:
        return { detailLines: ['Ожидание решения пользователя', 'Контрольная точка безопасности'] };
      case WorkflowNodeKind.Action:
        return { detailLines: [`Системная операция: ${node.action}`, 'Выполняется воркером детерминированно'] };
      case WorkflowNodeKind.Parallel:
        return { detailLines: [`Запуск веток: ${node.branchNodeIds.join(', ') || 'не выбраны'}`] };
      case WorkflowNodeKind.Join:
        return { detailLines: [`Синхронизация веток (${node.mode})`] };
    }
  }
}
