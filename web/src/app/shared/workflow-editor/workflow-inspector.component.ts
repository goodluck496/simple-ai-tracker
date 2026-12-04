import { Component, EventEmitter, Input, Output, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ConfirmationService } from 'primeng/api';
import { ButtonModule } from 'primeng/button';
import { CheckboxModule } from 'primeng/checkbox';
import { ConfirmPopupModule } from 'primeng/confirmpopup';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { MultiSelectModule } from 'primeng/multiselect';
import { SelectModule } from 'primeng/select';
import { TextareaModule } from 'primeng/textarea';
import {
  WRITABLE_AGENT_ROLES,
  type AutomationSettings,
  type CheckCommand,
} from '../../../../../shared/automation/contracts';
import {
  WORKFLOW_ACTION_KINDS,
  WORKFLOW_CONDITION_FIELDS,
  WORKFLOW_CONDITION_OPS,
  WORKFLOW_EDGE_TRIGGERS,
  WORKFLOW_EXHAUSTED_ACTIONS,
  WORKFLOW_HUMAN_KINDS,
  WorkflowEdgeTrigger,
  WorkflowNodeKind,
  type WorkflowEdge,
  type WorkflowGraph,
  type WorkflowNode,
} from '../../../../../shared/automation/workflow-graph';

/**
 * Rich PrimeNG inspector for editing nodes (prompts/instructions, MCP servers,
 * skills, tool limits, check commands, conditions, quick edge linking) and edges.
 * Zero dependency on @foblex/flow.
 */
@Component({
  selector: 'sat-workflow-inspector',
  standalone: true,
  imports: [
    FormsModule,
    ButtonModule,
    CheckboxModule,
    ConfirmPopupModule,
    InputNumberModule,
    InputTextModule,
    MultiSelectModule,
    SelectModule,
    TextareaModule,
  ],
  providers: [ConfirmationService],
  template: `
    <p-confirmpopup />
    <aside class="inspector-panel" aria-label="Инспектор элемента графа">
      @if (selectedNode; as node) {
        <div class="inspector-head">
          <strong>Узел: {{ node.label }}</strong>
          @if (editable && graph.entryNodeId !== node.id) {
            <button pButton type="button" size="small" severity="danger" [text]="true" icon="pi pi-trash"
              title="Удалить узел" (click)="confirmDeleteNode($event, node)"></button>
          }
        </div>

        <label class="field">Название
          <input pInputText type="text" [disabled]="!editable" [ngModel]="node.label"
            (ngModelChange)="updateNode({ label: $event })" />
        </label>

        <label class="field">Инструкции / промпт узла
          <textarea pTextarea rows="4" [disabled]="!editable" [ngModel]="node.description ?? ''"
            placeholder="Что именно должен сделать этот блок, правила, критерии или промпт..."
            (ngModelChange)="updateNode({ description: $event })"></textarea>
        </label>

        @if (node.kind === 'agent') {
          <label class="field">Профиль агента
            <p-select [disabled]="!editable" [options]="agentOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.profileId" (ngModelChange)="onProfileChange($event)" appendTo="body" [fluid]="true" />
          </label>
          <p class="hint">Режим доступа: <strong>{{ node.accessMode === 'write' ? 'Запись (write)' : 'Только чтение (read-only)' }}</strong></p>

          @if (mcpOptions.length) {
            <label class="field">MCP-серверы узла
              <p-multiselect [disabled]="!editable" [options]="mcpOptions" optionLabel="label" optionValue="value"
                [ngModel]="node.mcpServers ?? []" (ngModelChange)="updateNode({ mcpServers: $event })"
                placeholder="Все доступные MCP проекта" appendTo="body" [fluid]="true" />
            </label>
          } @else {
            <label class="field">MCP-серверы (через запятую)
              <input pInputText type="text" [disabled]="!editable"
                [ngModel]="(node.mcpServers ?? []).join(', ')"
                placeholder="simple-ai-tracker, codegraph"
                (ngModelChange)="updateCsvField('mcpServers', $event)" />
            </label>
          }

          @if (skillOptions.length) {
            <label class="field">Скилы узла
              <p-multiselect [disabled]="!editable" [options]="skillOptions" optionLabel="label" optionValue="value"
                [ngModel]="node.skillIds ?? []" (ngModelChange)="updateNode({ skillIds: $event })"
                placeholder="Скилы по роли" appendTo="body" [fluid]="true" />
            </label>
          } @else {
            <label class="field">Скилы (ID через запятую)
              <input pInputText type="text" [disabled]="!editable"
                [ngModel]="(node.skillIds ?? []).join(', ')"
                placeholder="manage-repo-patch, tdd"
                (ngModelChange)="updateCsvField('skillIds', $event)" />
            </label>
          }

          <label class="field">Лимит вызовов инструментов (maxToolCalls)
            <p-inputnumber [disabled]="!editable" [min]="1" [max]="200" [step]="5" [useGrouping]="false"
              [ngModel]="node.maxToolCalls ?? null"
              (ngModelChange)="updateNode({ maxToolCalls: $event ?? undefined })" [fluid]="true" />
          </label>

          @if (allowDrillDown) {
            <button pButton type="button" size="small" severity="info" [outlined]="true"
              icon="pi pi-sitemap" label="Открыть микро-граф агента" (click)="openSubGraph.emit(node.id)"></button>
          }
        }

        @if (node.kind === 'check') {
          <div class="field">
            <span>Команды проверки / скрипты</span>
            @if (node.commands?.length) {
              <div class="cmd-list">
                @for (cmd of node.commands; track $index) {
                  <div class="cmd-row">
                    <input pInputText type="text" [disabled]="!editable" [ngModel]="cmd.command"
                      placeholder="npm" (ngModelChange)="updateCommand($index, $event, cmd.args.join(' '))" />
                    <input pInputText type="text" [disabled]="!editable" [ngModel]="cmd.args.join(' ')"
                      placeholder="test" (ngModelChange)="updateCommand($index, cmd.command, $event)" />
                    @if (editable) {
                      <button pButton type="button" size="small" severity="danger" [text]="true" icon="pi pi-times"
                        (click)="removeCommand($index)"></button>
                    }
                  </div>
                }
              </div>
            } @else {
              <p class="hint">Используются все общие проверки проекта (checks).</p>
            }
            @if (editable) {
              <button pButton type="button" size="small" severity="secondary" [outlined]="true"
                icon="pi pi-plus" label="Добавить команду" (click)="addCommand()"></button>
            }
          </div>
          <label class="checkbox-field">
            <p-checkbox [binary]="true" [disabled]="!editable"
              [ngModel]="node.requireCleanTree !== false"
              (ngModelChange)="updateNode({ requireCleanTree: $event })" />
            <span>Требовать чистое дерево Git</span>
          </label>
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
          <label class="field">Тип действия / функции (0 токенов LLM)
            <p-select [disabled]="!editable" [options]="actionOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.action" (ngModelChange)="updateNode({ action: $event })" appendTo="body" [fluid]="true" />
          </label>

          @if (node.action === 'shell_command') {
            <label class="field">Команда (command)
              <input pInputText type="text" [disabled]="!editable" [ngModel]="node.config?.command ?? ''"
                placeholder="npm" (ngModelChange)="updateActionConfig({ command: $event })" />
            </label>
            <label class="field">Аргументы (через пробел, доступны {{ '{{task.id}}' }}, {{ '{{run.branch}}' }})
              <input pInputText type="text" [disabled]="!editable" [ngModel]="(node.config?.args ?? []).join(' ')"
                placeholder="run build" (ngModelChange)="updateActionArgs($event)" />
            </label>
          }

          @if (node.action === 'mcp_call') {
            <label class="field">MCP-сервер
              <input pInputText type="text" [disabled]="!editable" [ngModel]="node.config?.mcpServer ?? ''"
                placeholder="playwright или simple-ai-tracker" (ngModelChange)="updateActionConfig({ mcpServer: $event })" />
            </label>
            <label class="field">Инструмент MCP (tool)
              <input pInputText type="text" [disabled]="!editable" [ngModel]="node.config?.mcpTool ?? ''"
                placeholder="browser_take_screenshot" (ngModelChange)="updateActionConfig({ mcpTool: $event })" />
            </label>
            <label class="field">JSON-аргументы (поддерживают {{ '{{task.id}}' }}, {{ '{{run.branch}}' }})
              <textarea pTextarea rows="3" [disabled]="!editable" [ngModel]="node.config?.mcpArgsJson ?? ''"
                [placeholder]="mcpArgsPlaceholder" (ngModelChange)="updateActionConfig({ mcpArgsJson: $event })"></textarea>
            </label>
          }

          @if (node.action === 'http_request') {
            <label class="field">HTTP-метод
              <p-select [disabled]="!editable" [options]="httpMethodOptions" optionLabel="label" optionValue="value"
                [ngModel]="node.config?.method ?? 'POST'" (ngModelChange)="updateActionConfig({ method: $event })" appendTo="body" [fluid]="true" />
            </label>
            <label class="field">URL (поддерживает {{ '{{task.id}}' }})
              <input pInputText type="text" [disabled]="!editable" [ngModel]="node.config?.url ?? ''"
                placeholder="https://hooks.example.com/notify" (ngModelChange)="updateActionConfig({ url: $event })" />
            </label>
            <label class="field">Env-переменная Bearer-токена (без самого секрета)
              <input pInputText type="text" [disabled]="!editable" [ngModel]="node.config?.authTokenEnvVar ?? ''"
                placeholder="WEBHOOK_TOKEN" (ngModelChange)="updateActionConfig({ authTokenEnvVar: $event.trim() || undefined })" />
            </label>
            <label class="field">Тело запроса (шаблон JSON)
              <textarea pTextarea rows="3" [disabled]="!editable" [ngModel]="node.config?.bodyTemplate ?? ''"
                [placeholder]="httpBodyPlaceholder"
                (ngModelChange)="updateActionConfig({ bodyTemplate: $event })"></textarea>
            </label>
          }

          @if (node.action === 'shell_command' || node.action === 'mcp_call' || node.action === 'http_request') {
            <label class="field">Сохранить вывод в переменную (saveOutputAs)
              <input pInputText type="text" [disabled]="!editable" [ngModel]="node.config?.saveOutputAs ?? ''"
                placeholder="например, healthResult" (ngModelChange)="updateActionConfig({ saveOutputAs: $event.trim() || undefined })" />
            </label>
            <label class="field">Таймаут, сек (1–300)
              <p-inputnumber [disabled]="!editable" [min]="1" [max]="300" [step]="5" [useGrouping]="false"
                [ngModel]="node.config?.timeoutSec ?? 30" (ngModelChange)="updateActionConfig({ timeoutSec: $event ?? 30 })" [fluid]="true" />
            </label>
            <label class="checkbox-row">
              <p-checkbox [binary]="true" [disabled]="!editable" [ngModel]="node.config?.continueOnError === true"
                (ngModelChange)="updateActionConfig({ continueOnError: $event })" />
              <span>Продолжать по ветке Pass при ошибке (continueOnError)</span>
            </label>
          }
        }

        @if (node.kind === 'human') {
          <label class="field">Тип участия человека
            <p-select [disabled]="!editable" [options]="humanOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.humanKind" (ngModelChange)="updateNode({ humanKind: $event })" appendTo="body" [fluid]="true" />
          </label>
        }

        @if (node.kind === 'parallel') {
          <label class="field">Параллельные ветки
            <p-multiselect [disabled]="!editable" [options]="otherNodeOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.branchNodeIds" (ngModelChange)="updateNode({ branchNodeIds: $event })"
              appendTo="body" [fluid]="true" />
          </label>
        }

        @if (editable) {
          <div class="link-box">
            <strong>Создать переход (трубу)</strong>
            <p-select [options]="otherNodeOptions" optionLabel="label" optionValue="value"
              [(ngModel)]="linkTargetId" placeholder="Куда вести связь" appendTo="body" [fluid]="true" />
            <p-select [options]="triggerOptions" optionLabel="label" optionValue="value"
              [(ngModel)]="linkTrigger" appendTo="body" [fluid]="true" />
            <button pButton type="button" size="small" icon="pi pi-link" label="Связать узлы"
              [disabled]="!linkTargetId" (click)="emitLink(node.id)"></button>
          </div>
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
                title="Удалить переход" (click)="confirmDeleteEdge($event, edge)"></button>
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
          <p class="hint">Нажмите на любой блок или трубу-переход на графе, чтобы редактировать промпт, MCP, скилы, команды, условия или создать связи. Двойной клик по агенту открывает его микро-граф.</p>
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
      max-height: 620px;
      overflow-y: auto;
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
    .checkbox-field {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      font-weight: 700;
    }
    .cmd-list {
      display: grid;
      gap: 6px;
    }
    .cmd-row {
      display: grid;
      grid-template-columns: 76px minmax(0, 1fr) auto;
      gap: 4px;
      align-items: center;
    }
    .link-box {
      display: grid;
      gap: 6px;
      padding-top: 8px;
      border-top: 2px dashed #cbd5e1;
      font-size: 12px;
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
  private readonly confirm = inject(ConfirmationService);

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
  @Output() public readonly createEdge = new EventEmitter<{ fromNodeId: string; toNodeId: string; trigger: WorkflowEdgeTrigger }>();

  public linkTargetId = '';
  public linkTrigger: WorkflowEdgeTrigger = WorkflowEdgeTrigger.Pass;

  public readonly triggerOptions = WORKFLOW_EDGE_TRIGGERS.map(v => ({ label: v, value: v }));
  public readonly exhaustedOptions = WORKFLOW_EXHAUSTED_ACTIONS.map(v => ({
    label: v === 'stop' ? 'Остановить' : v === 'ask' ? 'Спросить человека' : 'Эскалация на узел (fallback)',
    value: v,
  }));
  public readonly conditionFieldOptions = WORKFLOW_CONDITION_FIELDS.map(v => ({ label: v, value: v }));
  public readonly conditionOpOptions = WORKFLOW_CONDITION_OPS.map(v => ({ label: v, value: v }));
  public readonly actionOptions = WORKFLOW_ACTION_KINDS.map(v => ({
    label: v === 'mcp_call' ? 'Функция: MCP-вызов'
      : v === 'shell_command' ? 'Функция: Shell-команда'
      : v === 'http_request' ? 'Функция: HTTP-запрос'
      : v === 'squash_merge' ? 'Системное: Squash Merge'
      : v === 'commit' ? 'Системное: Git Commit'
      : v === 'post_op' ? 'Системное: Post-Op'
      : v === 'doctor_diagnose' ? 'Системное: Pipeline Doctor'
      : 'Системное: Decompose DAG',
    value: v,
  }));
  public readonly httpMethodOptions = (['GET', 'POST', 'PUT', 'PATCH'] as const).map(v => ({ label: v, value: v }));
  public readonly mcpArgsPlaceholder = '{"name": "{{task.id}}.png"}';
  public readonly httpBodyPlaceholder = '{"task": "{{task.id}}", "branch": "{{run.branch}}"}';
  public readonly humanOptions = WORKFLOW_HUMAN_KINDS.map(v => ({ label: v, value: v }));

  public get selectedNode(): WorkflowNode | undefined {
    return this.graph.nodes.find(n => n.id === this.selectedNodeId);
  }

  public get selectedEdge(): WorkflowEdge | undefined {
    return this.graph.edges.find(e => e.id === this.selectedEdgeId);
  }

  public confirmDeleteNode(event: Event, node: WorkflowNode): void {
    this.confirm.confirm({
      target: event.currentTarget as EventTarget,
      message: `Удалить блок «${node.label}» и все связанные переходы?`,
      icon: 'pi pi-exclamation-triangle',
      acceptLabel: 'Удалить',
      rejectLabel: 'Отмена',
      acceptButtonProps: { severity: 'danger', size: 'small' },
      rejectButtonProps: { severity: 'secondary', outlined: true, size: 'small' },
      accept: () => this.deleteNode.emit(node.id),
    });
  }

  public confirmDeleteEdge(event: Event, edge: WorkflowEdge): void {
    this.confirm.confirm({
      target: event.currentTarget as EventTarget,
      message: `Удалить переход «${edge.label || edge.on}»?`,
      icon: 'pi pi-exclamation-triangle',
      acceptLabel: 'Удалить',
      rejectLabel: 'Отмена',
      acceptButtonProps: { severity: 'danger', size: 'small' },
      rejectButtonProps: { severity: 'secondary', outlined: true, size: 'small' },
      accept: () => this.deleteEdge.emit(edge.id),
    });
  }

  public get agentOptions() {
    return this.settings.agents.map(a => ({
      label: `${a.name || a.role} · ${a.model || 'без модели'}`,
      value: a.id,
    }));
  }

  public get mcpOptions() {
    return (this.settings.mcpServers ?? []).map(m => ({ label: m.name, value: m.name }));
  }

  public get skillOptions() {
    return (this.settings.skillBindings ?? []).map(s => ({ label: s.skillId, value: s.skillId }));
  }

  public get nodeOptions() {
    return this.graph.nodes.map(n => ({ label: `${n.label} (${n.id})`, value: n.id }));
  }

  public get otherNodeOptions() {
    return this.graph.nodes.filter(n => n.id !== this.selectedNodeId).map(n => ({ label: `${n.label} (${n.id})`, value: n.id }));
  }

  public updateActionConfig(patch: Record<string, unknown>): void {
    const node = this.selectedNode;
    if (!node || node.kind !== WorkflowNodeKind.Action) return;
    this.updateNode({ config: { ...(node.config ?? {}), ...patch } });
  }

  public updateActionArgs(raw: string): void {
    const args = raw.trim() ? raw.trim().split(/\s+/) : [];
    this.updateActionConfig({ args });
  }

  public updateNode(patch: Record<string, unknown>): void {
    if (!this.selectedNodeId) return;
    this.graphChange.emit({
      ...this.graph,
      nodes: this.graph.nodes.map(n => n.id === this.selectedNodeId ? ({ ...n, ...patch } as WorkflowNode) : n),
    });
  }

  public updateCsvField(field: 'mcpServers' | 'skillIds', raw: string): void {
    const list = raw.split(',').map(s => s.trim()).filter(Boolean);
    this.updateNode({ [field]: list.length ? list : undefined });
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

  public addCommand(): void {
    const node = this.selectedNode;
    if (!node || node.kind !== WorkflowNodeKind.Check) return;
    const current: CheckCommand[] = node.commands ? [...node.commands] : [];
    current.push({ command: 'npm', args: ['test'] });
    this.updateNode({ commands: current });
  }

  public updateCommand(index: number, command: string, argsRaw: string): void {
    const node = this.selectedNode;
    if (!node || node.kind !== WorkflowNodeKind.Check || !node.commands) return;
    const next = node.commands.map((c, i) =>
      i === index ? { command: command.trim(), args: argsRaw.trim() ? argsRaw.trim().split(/\s+/) : [] } : c,
    );
    this.updateNode({ commands: next });
  }

  public removeCommand(index: number): void {
    const node = this.selectedNode;
    if (!node || node.kind !== WorkflowNodeKind.Check || !node.commands) return;
    const next = node.commands.filter((_, i) => i !== index);
    this.updateNode({ commands: next.length ? next : undefined });
  }

  public emitLink(fromNodeId: string): void {
    if (!this.linkTargetId) return;
    this.createEdge.emit({ fromNodeId, toNodeId: this.linkTargetId, trigger: this.linkTrigger });
    this.linkTargetId = '';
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
