import { Component, EventEmitter, Input, Output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { SelectModule } from 'primeng/select';
import {
  WRITABLE_AGENT_ROLES,
  type AutomationSettings,
} from '../../../../../shared/automation/contracts';
import {
  WORKFLOW_ACTION_KINDS,
  WORKFLOW_CONDITION_FIELDS,
  WORKFLOW_CONDITION_OPS,
  WORKFLOW_EDGE_TRIGGERS,
  WORKFLOW_EXHAUSTED_ACTIONS,
  WORKFLOW_HUMAN_KINDS,
  WorkflowNodeKind,
  type WorkflowEdge,
  type WorkflowGraph,
  type WorkflowNode,
} from '../../../../../shared/automation/workflow-graph';

/**
 * Pure PrimeNG inspector for the selected node or edge.
 * Zero dependency on @foblex/flow.
 */
@Component({
  selector: 'sat-workflow-inspector',
  standalone: true,
  imports: [FormsModule, ButtonModule, InputNumberModule, InputTextModule, SelectModule],
  template: `
    <aside class="inspector-panel" aria-label="Инспектор элемента графа">
      @if (selectedNode; as node) {
        <div class="inspector-head">
          <strong>Узел: {{ node.label }}</strong>
          @if (editable && graph.entryNodeId !== node.id) {
            <button pButton type="button" size="small" severity="danger" [text]="true" icon="pi pi-trash"
              title="Удалить узел" (click)="deleteNode.emit(node.id)"></button>
          }
        </div>

        <label class="field">Название
          <input pInputText type="text" [disabled]="!editable" [ngModel]="node.label"
            (ngModelChange)="updateNode({ label: $event })" />
        </label>

        @if (node.kind === 'agent') {
          <label class="field">Профиль агента
            <p-select [disabled]="!editable" [options]="agentOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.profileId" (ngModelChange)="onProfileChange($event)" appendTo="body" [fluid]="true" />
          </label>
          <p class="hint">Режим доступа: <strong>{{ node.accessMode === 'write' ? 'Запись (write)' : 'Только чтение (read-only)' }}</strong></p>
          @if (allowDrillDown) {
            <button pButton type="button" size="small" severity="info" [outlined]="true"
              icon="pi pi-sitemap" label="Открыть микро-граф агента" (click)="openSubGraph.emit(node.id)"></button>
          }
        }

        @if (node.kind === 'condition') {
          <label class="field">Поле условия
            <p-select [disabled]="!editable" [options]="conditionFieldOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.condition.field" (ngModelChange)="updateCondition({ field: $event })" appendTo="body" [fluid]="true" />
          </label>
          <label class="field">Оператор
            <p-select [disabled]="!editable" [options]="conditionOpOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.condition.op" (ngModelChange)="updateCondition({ op: $event })" appendTo="body" [fluid]="true" />
          </label>
          @if (node.condition.op !== 'truthy' && node.condition.op !== 'falsy') {
            <label class="field">Значение
              <input pInputText type="text" [disabled]="!editable"
                [ngModel]="formatConditionValue(node.condition.value)"
                (ngModelChange)="updateConditionValue($event)" />
            </label>
          }
        }

        @if (node.kind === 'action') {
          <label class="field">Системное действие
            <p-select [disabled]="!editable" [options]="actionOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.action" (ngModelChange)="updateNode({ action: $event })" appendTo="body" [fluid]="true" />
          </label>
        }

        @if (node.kind === 'human') {
          <label class="field">Тип участия человека
            <p-select [disabled]="!editable" [options]="humanOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.humanKind" (ngModelChange)="updateNode({ humanKind: $event })" appendTo="body" [fluid]="true" />
          </label>
        }

        @if (editable && graph.entryNodeId !== node.id) {
          <button pButton type="button" size="small" severity="secondary" [outlined]="true"
            label="Сделать стартовым узлом" (click)="setEntry.emit(node.id)"></button>
        }
      } @else {
        @if (selectedEdge; as edge) {
        <div class="inspector-head">
          <strong>Переход: {{ edge.label || edge.on }}</strong>
          @if (editable) {
            <button pButton type="button" size="small" severity="danger" [text]="true" icon="pi pi-trash"
              title="Удалить переход" (click)="deleteEdge.emit(edge.id)"></button>
          }
        </div>

        <label class="field">Подпись трубы
          <input pInputText type="text" [disabled]="!editable" [ngModel]="edge.label ?? ''"
            (ngModelChange)="updateEdge({ label: $event })" />
        </label>

        <label class="field">Триггер перехода
          <p-select [disabled]="!editable" [options]="triggerOptions" optionLabel="label" optionValue="value"
            [ngModel]="edge.on" (ngModelChange)="updateEdge({ on: $event })" appendTo="body" [fluid]="true" />
        </label>

        <label class="field">Лимит проходов (maxTraversals)
          <p-inputnumber [disabled]="!editable" [min]="0" [max]="10" [step]="1" [useGrouping]="false"
            [ngModel]="edge.maxTraversals ?? null" (ngModelChange)="updateEdge({ maxTraversals: $event ?? undefined })" [fluid]="true" />
        </label>

        @if (edge.maxTraversals !== undefined) {
          <label class="field">При исчерпании лимита
            <p-select [disabled]="!editable" [options]="exhaustedOptions" optionLabel="label" optionValue="value"
              [ngModel]="edge.onExhausted ?? 'stop'" (ngModelChange)="updateEdge({ onExhausted: $event })" appendTo="body" [fluid]="true" />
          </label>
          @if (edge.onExhausted === 'fallback_node') {
            <label class="field">Узел эскалации (fallback)
              <p-select [disabled]="!editable" [options]="nodeOptions" optionLabel="label" optionValue="value"
                [ngModel]="edge.fallbackNodeId ?? ''" (ngModelChange)="updateEdge({ fallbackNodeId: $event })" appendTo="body" [fluid]="true" />
            </label>
          }
        }
        } @else {
          <p class="hint">Нажмите на любой блок или трубу-переход на графе, чтобы посмотреть или изменить параметры. Наведите курсор на блок, чтобы увидеть его мультяшную схему.</p>
        }
      }
    </aside>
  `,
  styles: [`
    .inspector-panel {
      border: 3px solid #1e293b;
      border-radius: 18px;
      background: #fffdf7;
      box-shadow: 5px 5px 0 #1e293b;
      padding: 12px 14px;
      display: grid;
      gap: 10px;
      align-content: start;
      color: #1e293b;
    }
    .inspector-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .field {
      display: grid;
      gap: 4px;
      font-size: 12px;
      font-weight: 700;
    }
    .hint {
      margin: 0;
      font-size: 12px;
      color: #475569;
      line-height: 1.4;
    }
  `],
})
export class WorkflowInspectorComponent {
  @Input({ required: true }) public graph!: WorkflowGraph;
  @Input({ required: true }) public settings!: AutomationSettings;
  @Input() public editable = false;
  @Input() public allowDrillDown = true;
  @Input() public selectedNodeId: string | null = null;
  @Input() public selectedEdgeId: string | null = null;

  @Output() public readonly graphChange = new EventEmitter<WorkflowGraph>();
  @Output() public readonly deleteNode = new EventEmitter<string>();
  @Output() public readonly deleteEdge = new EventEmitter<string>();
  @Output() public readonly setEntry = new EventEmitter<string>();
  @Output() public readonly openSubGraph = new EventEmitter<string>();

  public readonly triggerOptions = WORKFLOW_EDGE_TRIGGERS.map(v => ({ label: v, value: v }));
  public readonly exhaustedOptions = WORKFLOW_EXHAUSTED_ACTIONS.map(v => ({
    label: v === 'stop' ? 'Остановить' : v === 'ask' ? 'Спросить человека' : 'Эскалация на узел (fallback)',
    value: v,
  }));
  public readonly conditionFieldOptions = WORKFLOW_CONDITION_FIELDS.map(v => ({ label: v, value: v }));
  public readonly conditionOpOptions = WORKFLOW_CONDITION_OPS.map(v => ({ label: v, value: v }));
  public readonly actionOptions = WORKFLOW_ACTION_KINDS.map(v => ({ label: v, value: v }));
  public readonly humanOptions = WORKFLOW_HUMAN_KINDS.map(v => ({ label: v, value: v }));

  public get selectedNode(): WorkflowNode | undefined {
    return this.graph.nodes.find(n => n.id === this.selectedNodeId);
  }

  public get selectedEdge(): WorkflowEdge | undefined {
    return this.graph.edges.find(e => e.id === this.selectedEdgeId);
  }

  public get agentOptions() {
    return this.settings.agents.map(a => ({
      label: `${a.name || a.role} · ${a.model || 'без модели'}`,
      value: a.id,
    }));
  }

  public get nodeOptions() {
    return this.graph.nodes.map(n => ({ label: `${n.label} (${n.id})`, value: n.id }));
  }

  public updateNode(patch: Record<string, unknown>): void {
    if (!this.selectedNodeId) return;
    this.graphChange.emit({
      ...this.graph,
      nodes: this.graph.nodes.map(n => n.id === this.selectedNodeId ? ({ ...n, ...patch } as WorkflowNode) : n),
    });
  }

  public onProfileChange(profileId: string): void {
    const profile = this.settings.agents.find(a => a.id === profileId);
    if (!profile) return;
    this.updateNode({
      profileId: profile.id,
      role: profile.role,
      accessMode: WRITABLE_AGENT_ROLES.includes(profile.role) ? 'write' : 'read-only',
    });
  }

  public updateCondition(patch: Record<string, unknown>): void {
    const node = this.selectedNode;
    if (!node || node.kind !== WorkflowNodeKind.Condition) return;
    this.updateNode({ condition: { ...node.condition, ...patch } });
  }

  public formatConditionValue(value: unknown): string {
    if (Array.isArray(value)) return value.join(', ');
    return value === undefined ? '' : String(value);
  }

  public updateConditionValue(raw: string): void {
    const node = this.selectedNode;
    if (!node || node.kind !== WorkflowNodeKind.Condition) return;
    const value = node.condition.op === 'in'
      ? raw.split(',').map(s => s.trim()).filter(Boolean)
      : raw === 'true' ? true : raw === 'false' ? false : raw;
    this.updateCondition({ value });
  }

  public updateEdge(patch: Partial<WorkflowEdge>): void {
    if (!this.selectedEdgeId) return;
    this.graphChange.emit({
      ...this.graph,
      edges: this.graph.edges.map(e => e.id === this.selectedEdgeId ? { ...e, ...patch } : e),
    });
  }
}
