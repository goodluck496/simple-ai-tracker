import { Component, DestroyRef, ElementRef, EventEmitter, HostListener, Input, OnChanges, OnInit, Output, SimpleChanges, ViewChild, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AgentContextComponent } from './agent-context.component';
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
import type { SkillSummary } from '../../../../../shared/automation/skills';
import {
  TEST_WRITABLE_AGENT_ROLES,
  WRITABLE_AGENT_ROLES,
  type AgentRun,
  type AgentRole,
  type AutomationSettings,
  type CheckCommand,
} from '../../../../../shared/automation/contracts';
import {
  WORKFLOW_ACTION_KINDS,
  WORKFLOW_CONDITION_FIELDS,
  WORKFLOW_CONDITION_OPS,
  WORKFLOW_CONTEXT_INPUTS,
  WORKFLOW_EDGE_TRIGGERS,
  WORKFLOW_EXHAUSTED_ACTIONS,
  WORKFLOW_HUMAN_KINDS,
  WorkflowEdgeTrigger,
  WorkflowNodeKind,
  type WorkflowEdge,
  type WorkflowGraph,
  type WorkflowNode,
} from '../../../../../shared/automation/workflow-graph';
import {
  BLOCK_USAGE_GUIDES,
  CONDITION_FIELD_META,
  CONDITION_OP_META,
  CONTEXT_INPUT_META,
  EDGE_TRIGGER_META,
  HUMAN_KIND_META,
  getEdgeTriggerMeta,
  isAutoEdgeLabel,
  smartDefaultTriggerForNode,
  type BlockUsageGuide,
  type ConditionFieldMeta,
  type ConditionOpMeta,
  type ContextInputMeta,
  type EdgeTriggerMeta,
  type HumanKindMeta,
} from './workflow-labels';

/**
 * Rich PrimeNG inspector for editing nodes (prompts/instructions, MCP servers,
 * skills, tool limits, check commands, conditions, quick edge linking) and edges.
 * Zero dependency on @foblex/flow.
 */
@Component({
  selector: 'sat-workflow-inspector',
  standalone: true,
  imports: [
    AgentContextComponent,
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
            <button #deleteNodeBtn pButton type="button" size="small" severity="danger" [text]="true" icon="pi pi-trash"
              title="Удалить узел (Delete)" (click)="confirmDeleteNode($event, node)"></button>
          }
        </div>

        @if (node.kind === 'agent' && run) {
          <div class="context-tabs">
            <button type="button" [attr.aria-pressed]="!showContext" (click)="showContext = false">Узел</button>
            <button type="button" [attr.aria-pressed]="showContext" (click)="showContext = true">Контекст агента</button>
          </div>
        }
        @if (run?.mcpSelection; as selection) {
          @if (node.id === selection.sourceNodeId) {
            <p>MCP · @switch (selection.modelResult) {
              @case ('provided') { Выбор сохранён }
              @case ('empty') { Дополнительные инструменты не нужны }
              @case ('missing') { Агент не вернул выбор }
            }</p>
          }
          @for (stage of selection.stages; track stage.stage) {
            @if (stage.nodeId === node.id) {
              <p>{{ stage.reason }}</p>
              <ul aria-label="Выбранные MCP">
                @for (server of stage.servers; track server.name) {
                  <li><strong>{{ server.name }}</strong> · {{ server.reason }}</li>
                }
              </ul>
            }
          }
        }
        @if (showContext && node.kind === 'agent' && run) {
          <sat-agent-context [run]="run" [nodeId]="node.id" />
        } @else {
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
          <label class="field">Режим доступа к файлам (accessMode)
            <p-select [disabled]="!editable" [options]="accessModeOptionsForRole(node.role)" optionLabel="label" optionValue="value"
              [ngModel]="node.accessMode" (ngModelChange)="onAccessModeChange(node.role, $event)" appendTo="body" [fluid]="true">
              <ng-template #item let-opt>
                <div class="opt-rich">
                  <span class="opt-title">{{ opt.label }}</span>
                  <small class="opt-desc">{{ opt.description }}</small>
                </div>
              </ng-template>
            </p-select>
          </label>
          <div class="key-help-box" [attr.data-tone]="node.accessMode === 'write' ? 'retry' : node.accessMode === 'test-write' ? 'questions' : 'true'">
            @if (node.accessMode === 'write') {
              <strong>Запись кода разрешена:</strong> агент может менять файлы репозитория и делать коммит. Используйте только для Разработчика.
            } @else if (node.accessMode === 'test-write') {
              <strong>Песочница тестов (TEST_WRITABLE):</strong> Диверсант может писать только в <code>**/*.spec.ts</code>, <code>**/*.test.ts</code> и <code>e2e/**</code>. Повысить права до <code>write</code> нельзя.
            } @else {
              <strong>Жёсткий read-only:</strong> агент может только читать проект и выдавать макет/план/ревью. Любая правка файлов в git-worktree заблокирует этап.
            }
          </div>

          <label class="field">Поля карточки задачи (на что опираться)
            <p-multiselect [disabled]="!editable" [options]="contextInputOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.contextInputs ?? []"
              (ngModelChange)="updateNode({ contextInputs: $event?.length ? $event : undefined })"
              [maxSelectedLabels]="2" selectedItemsLabel="Выбрано полей: {0}"
              placeholder="По умолчанию (весь пакет задачи)" appendTo="body" [fluid]="true">
              <ng-template #item let-opt>
                <div class="opt-rich">
                  <span class="opt-title">{{ opt.label }}</span>
                  <small class="opt-desc">{{ opt.description }}</small>
                </div>
              </ng-template>
            </p-multiselect>
          </label>

          @if (mcpOptions.length) {
            <label class="field">MCP-серверы узла
              <p-multiselect [disabled]="!editable" [options]="mcpOptions" optionLabel="label" optionValue="value"
                [ngModel]="node.mcpServers ?? []" (ngModelChange)="updateNode({ mcpServers: $event })"
                [maxSelectedLabels]="2" selectedItemsLabel="Выбрано: {0}"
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

          @if (node.role === 'analyst' || node.role === 'router') {
            <div class="key-help-box">
              <label><input type="checkbox" [disabled]="!editable" [ngModel]="!!node.requireCodeMap"
                (ngModelChange)="updateNode({ requireCodeMap: $event || undefined })" />
                <strong>Обязательная карта кода</strong>
              </label>
              Разработчик ждёт проверки ссылок на исходники. При наличии индекса воркер сверяет точки изменения с CodeGraph. Доступны только выбранные навыки из разрешённых для разработчика.
            </div>
          }
          @if (skillOptions.length) {
            <label class="field">Скилы узла
              <p-multiselect [disabled]="!editable" [options]="skillOptions" optionLabel="label" optionValue="value"
                [ngModel]="node.skillIds ?? []" (ngModelChange)="updateNode({ skillIds: $event })"
                [maxSelectedLabels]="2" selectedItemsLabel="Выбрано: {0}"
                placeholder="Скилы по роли" appendTo="body" [fluid]="true">
                <ng-template #item let-opt>
                  <div class="skill-opt">
                    <span class="skill-opt-name">{{ opt.label }}</span>
                    @if (opt.description) {
                      <small class="skill-opt-desc">{{ opt.description }}</small>
                    }
                  </div>
                </ng-template>
              </p-multiselect>
            </label>
          } @else {
            <label class="field">Скилы (ID через запятую)
              <input pInputText type="text" [disabled]="!editable"
                [ngModel]="(node.skillIds ?? []).join(', ')"
                placeholder="manage-repo-patch, tdd"
                (ngModelChange)="updateCsvField('skillIds', $event)" />
            </label>
          }

          @if (node.role === 'developer' && node.accessMode === 'read-only') {
            <div class="key-help-box" data-tone="questions">
              <strong>Допуск к реализации</strong>
              <label class="field">Проходы плана, включая черновик (2–6)
                <input type="number" min="2" max="6" step="1" [disabled]="!editable"
                  [ngModel]="node.planRounds ?? 2" (ngModelChange)="updateNode({ planRounds: $event })" />
              </label>
              <label class="field">Минимум шагов (2–12)
                <input type="number" min="2" max="12" step="1" [disabled]="!editable"
                  [ngModel]="node.minPlanSteps ?? 2" (ngModelChange)="updateNode({ minPlanSteps: $event })" />
              </label>
              <label class="field">Минимум одобрений разных узлов ревью (0–6)
                <input type="number" min="0" max="6" step="1" [disabled]="!editable"
                  [ngModel]="node.minPlanReviews ?? 0" (ngModelChange)="updateNode({ minPlanReviews: $event })" />
              </label>
              Каждый шаг требует «Проверка: …». После самопроверки план проходит ревью по связям «Успех».
              Возврат сбрасывает все проходы. Без одобрения актуального плана запись заблокирована.
            </div>
          }
          <label class="field">Контекст относительно предыдущего агента (contextMode)
            <p-select [disabled]="!editable" [options]="contextModeOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.contextMode ?? 'fresh'"
              (ngModelChange)="updateNode({ contextMode: $event === 'fresh' ? undefined : $event })" appendTo="body" [fluid]="true" />
            <small class="field-hint">«Продолжить» — та же работа и те же светофоры, без повторного исследования; «свежий» — только сводка предыдущего этапа; «слепой» — лишь задача и критерии приёмки.</small>
          </label>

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
              [ngModel]="node.condition.field" (ngModelChange)="updateCondition({ field: $event })" appendTo="body" [fluid]="true">
              <ng-template #item let-opt>
                <div class="opt-rich">
                  <span class="opt-title">{{ opt.label }}</span>
                  <small class="opt-desc">{{ opt.description }}</small>
                </div>
              </ng-template>
            </p-select>
          </label>
          @if (conditionFieldMeta(node.condition.field); as fieldMeta) {
            <div class="key-help-box">
              <div><strong>Что проверяет:</strong> {{ fieldMeta.description }}</div>
              <div><strong>Примеры значений:</strong> {{ fieldMeta.exampleValues }}</div>
            </div>
          }

          <label class="field">Оператор сравнения
            <p-select [disabled]="!editable" [options]="conditionOpOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.condition.op" (ngModelChange)="updateCondition({ op: $event })" appendTo="body" [fluid]="true">
              <ng-template #item let-opt>
                <div class="opt-rich">
                  <span class="opt-title">{{ opt.label }}</span>
                  <small class="opt-desc">{{ opt.description }}</small>
                </div>
              </ng-template>
            </p-select>
          </label>
          @if (conditionOpMeta(node.condition.op); as opMeta) {
            <div class="key-help-box">
              <div><strong>Как сравнивает:</strong> {{ opMeta.description }}</div>
            </div>
          }

          @if (node.condition.op !== 'truthy' && node.condition.op !== 'falsy') {
            <label class="field">Значение для сравнения
              <input pInputText type="text" [disabled]="!editable"
                [ngModel]="formatConditionValue(node.condition.value)"
                [placeholder]="conditionFieldMeta(node.condition.field)?.exampleValues ?? ''"
                (ngModelChange)="updateConditionValue($event)" />
            </label>
          }

          <div class="key-help-box accent">
            <strong>Как настроить ветки:</strong> протяните от этого блока две трубы — одну с триггером <b>«✓ Да (true)»</b>, вторую с триггером <b>«✕ Нет (false)»</b>.
          </div>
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
              [ngModel]="node.humanKind" (ngModelChange)="updateNode({ humanKind: $event })" appendTo="body" [fluid]="true">
              <ng-template #item let-opt>
                <div class="opt-rich">
                  <span class="opt-title">{{ opt.label }}</span>
                  <small class="opt-desc">{{ opt.description }}</small>
                </div>
              </ng-template>
            </p-select>
          </label>
          @if (humanKindMeta(node.humanKind); as hMeta) {
            <div class="key-help-box">{{ hMeta.description }}</div>
          }
        }

        @if (node.kind === 'parallel') {
          <label class="field">Параллельные ветки
            <p-multiselect [disabled]="!editable" [options]="otherNodeOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.branchNodeIds" (ngModelChange)="updateNode({ branchNodeIds: $event })"
              [maxSelectedLabels]="2" selectedItemsLabel="Выбрано веток: {0}"
              placeholder="Выберите минимум 2 ветки" appendTo="body" [fluid]="true" />
          </label>
          <div class="key-help-box" [class.accent]="node.branchNodeIds.length < 2">
            <div><strong>Как работает Параллель:</strong> в очереди запускает ветки по порядку. Например, сначала Ревьюер, затем Визуальный валидатор.</div>
            <div><strong>Что дальше:</strong> выберите минимум <b>2 узла</b> выше, а выходы этих узлов сведите в один блок <b>«Слияние (Join)»</b>.</div>
          </div>
        }

        @if (node.kind === 'join') {
          <label class="field">Режим ожидания веток (mode)
            <p-select [disabled]="!editable" [options]="joinModeOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.mode" (ngModelChange)="updateNode({ mode: $event })" appendTo="body" [fluid]="true">
              <ng-template #item let-opt>
                <div class="opt-rich">
                  <span class="opt-title">{{ opt.label }}</span>
                  <small class="opt-desc">{{ opt.description }}</small>
                </div>
              </ng-template>
            </p-select>
          </label>
          <div class="key-help-box">
            <div><strong>Это не конец графа!</strong> «Слияние (Join)» — точка сбора после «Параллель»: ждёт окончания параллельных веток и объединяет их в 1 линию.</div>
            <div><strong>Как подключить:</strong> заведите в него выходы параллельных веток, а от него протяните одну трубу к следующему шагу (например, «Ручная приёмка»).</div>
          </div>
        }

        @if (blockGuide(node.kind); as guide) {
          <details class="block-preview-card">
            <summary>Превью: как работает «{{ guide.title }}»</summary>
            <p class="preview-summary">{{ guide.summary }}</p>
            <pre class="preview-diagram">{{ guide.diagram.join('\n') }}</pre>
            <ol class="preview-steps">
              @for (step of guide.steps; track $index) {
                <li>{{ step }}</li>
              }
            </ol>
          </details>
        }

        @if (editable) {
          <div class="link-box">
            <strong>Создать переход (трубу)</strong>
            <p-select [options]="otherNodeOptions" optionLabel="label" optionValue="value"
              [(ngModel)]="linkTargetId" placeholder="Куда вести связь" appendTo="body" [fluid]="true" />
            <p-select [options]="triggerOptions" optionLabel="label" optionValue="value"
              [(ngModel)]="linkTrigger" appendTo="body" [fluid]="true">
              <ng-template #item let-opt>
                <div class="opt-rich">
                  <span class="opt-title"><span class="opt-pill" [attr.data-tone]="opt.tone">{{ opt.icon }}</span> {{ opt.label }}</span>
                  <small class="opt-desc">{{ opt.description }}</small>
                </div>
              </ng-template>
            </p-select>
            @if (edgeTriggerMeta(linkTrigger); as tMeta) {
              <div class="key-help-box">
                <div><strong>Когда сработает:</strong> {{ tMeta.description }}</div>
              </div>
            }
            <button pButton type="button" size="small" icon="pi pi-link" label="Связать узлы"
              [disabled]="!linkTargetId" (click)="emitLink(node.id)"></button>
          </div>
        }

        @if (editable && graph.entryNodeId !== node.id) {
          <button pButton type="button" size="small" severity="secondary" [outlined]="true"
            label="Сделать стартовым узлом" (click)="setEntry.emit(node.id)"></button>
        }
        }
      } @else {
        @if (selectedEdge; as edge) {
          <div class="inspector-head">
            <strong>Переход: {{ edge.label || edge.on }}</strong>
            @if (editable) {
              <button #deleteEdgeBtn pButton type="button" size="small" severity="danger" [text]="true" icon="pi pi-trash"
                title="Удалить переход (Delete)" (click)="confirmDeleteEdge($event, edge)"></button>
            }
          </div>

          <label class="field">Подпись трубы
            <input pInputText type="text" [disabled]="!editable" [ngModel]="edge.label ?? ''"
              (ngModelChange)="updateEdge({ label: $event })" />
          </label>

          <label class="field">Триггер перехода (когда идёт по этой линии)
            <p-select [disabled]="!editable" [options]="triggerOptions" optionLabel="label" optionValue="value"
              [ngModel]="edge.on" (ngModelChange)="onEdgeTriggerChange(edge, $event)" appendTo="body" [fluid]="true">
              <ng-template #item let-opt>
                <div class="opt-rich">
                  <span class="opt-title"><span class="opt-pill" [attr.data-tone]="opt.tone">{{ opt.icon }}</span> {{ opt.label }}</span>
                  <small class="opt-desc">{{ opt.description }}</small>
                </div>
              </ng-template>
            </p-select>
          </label>
          @if (edgeTriggerMeta(edge.on); as tMeta) {
            <div class="key-help-box" [attr.data-tone]="tMeta.tone">
              <div><strong>Когда срабатывает:</strong> {{ tMeta.description }}</div>
              <div><strong>Где использовать:</strong> {{ tMeta.whenToUse }}</div>
            </div>
          }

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

          @if (editable) {
            <div class="key-help-box">
              <strong>Изгибы линии:</strong> потяните за пунктирные кружки на выделенной трубе, чтобы увести её от других блоков. ПКМ по жёлтой точке удаляет изгиб.
            </div>
            @if (edge.waypoints?.length) {
              <button pButton type="button" size="small" severity="secondary" [outlined]="true"
                icon="pi pi-refresh" label="Выпрямить линию (сбросить изгибы)"
                (click)="updateEdge({ waypoints: undefined })"></button>
            }
          }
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
      grid-template-columns: minmax(0, 1fr);
      gap: 10px;
      align-content: start;
      color: #1e293b;
      max-height: 620px;
      overflow-y: auto;
      overflow-x: hidden;
      min-width: 0;
      width: 100%;
      box-sizing: border-box;
    }
    .context-tabs { display:flex; gap:4px; background:#e2e8f0; padding:4px; border-radius:10px }
    .context-tabs button { flex:1 0 auto; border:0; padding:7px; cursor:pointer; border-radius:7px; font-weight:600; color:#334155; background:transparent }
    .context-tabs button[aria-pressed=true] { color:white; background:#1e293b }
    .inspector-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      min-width: 0;
    }
    .inspector-head strong {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .field {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 4px;
      font-size: 12px;
      font-weight: 700;
      min-width: 0;
      width: 100%;
    }
    .inspector-panel ::ng-deep p-select,
    .inspector-panel ::ng-deep p-multiselect,
    .inspector-panel ::ng-deep p-inputnumber,
    .inspector-panel ::ng-deep .p-select,
    .inspector-panel ::ng-deep .p-multiselect,
    .inspector-panel ::ng-deep .p-inputtext,
    .inspector-panel ::ng-deep .p-textarea {
      width: 100%;
      max-width: 100%;
      min-width: 0;
      box-sizing: border-box;
    }
    .inspector-panel ::ng-deep .p-select-label,
    .inspector-panel ::ng-deep .p-multiselect-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 100%;
      min-width: 0;
    }
    .inspector-panel ::ng-deep .p-multiselect-label-container {
      min-width: 0;
      overflow: hidden;
    }
    .block-preview-card {
      border: 1.5px solid #cbd5e1;
      border-radius: 10px;
      background: #f8fafc;
      padding: 7px 10px;
      font-size: 11.5px;
      color: #334155;
      min-width: 0;
    }
    .block-preview-card summary {
      cursor: pointer;
      font-weight: 800;
      color: #1e293b;
      user-select: none;
    }
    .preview-summary {
      margin: 6px 0;
      line-height: 1.4;
    }
    .preview-diagram {
      margin: 6px 0;
      padding: 6px 8px;
      border-radius: 8px;
      background: #0f172a;
      color: #e2e8f0;
      font-size: 10px;
      line-height: 1.4;
      overflow-x: auto;
    }
    .preview-steps {
      margin: 6px 0 0;
      padding-left: 16px;
      display: grid;
      gap: 3px;
      line-height: 1.35;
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
      grid-template-columns: minmax(0, 1fr);
      gap: 6px;
      padding-top: 8px;
      border-top: 2px dashed #cbd5e1;
      font-size: 12px;
      min-width: 0;
    }
    .hint {
      margin: 0;
      font-size: 12px;
      color: #475569;
      line-height: 1.4;
    }
    .key-help-box {
      display: grid;
      gap: 4px;
      padding: 8px 10px;
      border-radius: 10px;
      border: 1.5px solid #cbd5e1;
      background: #f8fafc;
      color: #334155;
      font-size: 11.5px;
      line-height: 1.4;
    }
    .key-help-box.accent {
      border-color: #eab308;
      background: #fefce8;
      color: #713f12;
    }
    .key-help-box[data-tone='true'] {
      border-color: #10b981;
      background: #ecfdf5;
      color: #065f46;
    }
    .key-help-box[data-tone='false'] {
      border-color: #f43f5e;
      background: #fff1f2;
      color: #9f1239;
    }
    .key-help-box[data-tone='retry'] {
      border-color: #f97316;
      background: #fff7ed;
      color: #9a3412;
    }
    .key-help-box[data-tone='questions'] {
      border-color: #eab308;
      background: #fefce8;
      color: #854d0e;
    }
    .key-help-box[data-tone='danger'] {
      border-color: #ef4444;
      background: #fef2f2;
      color: #991b1b;
    }
    .opt-rich {
      display: flex;
      flex-direction: column;
      gap: 2px;
      max-width: 300px;
      white-space: normal;
      line-height: 1.3;
    }
    .opt-title {
      font-weight: 700;
      font-size: 12.5px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .opt-desc {
      font-size: 11px;
      opacity: 0.78;
    }
    .skill-opt {
      display: flex;
      flex-direction: column;
      gap: 2px;
      max-width: 320px;
      white-space: normal;
    }
    .skill-opt-name {
      font-weight: 600;
      font-size: 13px;
    }
    .skill-opt-desc {
      font-size: 11px;
      opacity: 0.75;
      line-height: 1.3;
    }
    .opt-pill {
      display: inline-grid;
      place-items: center;
      width: 18px;
      height: 18px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 900;
      background: #e2e8f0;
      color: #0f172a;
      flex-shrink: 0;
    }
    .opt-pill[data-tone='true'] { background: #10b981; color: #fff; }
    .opt-pill[data-tone='false'] { background: #f43f5e; color: #fff; }
    .opt-pill[data-tone='retry'] { background: #f97316; color: #fff; }
    .opt-pill[data-tone='questions'] { background: #eab308; color: #1e293b; }
    .opt-pill[data-tone='danger'] { background: #ef4444; color: #fff; }
    .opt-pill[data-tone='pass'] { background: #334155; color: #fff; }
    .opt-pill[data-tone='default'] { background: #6366f1; color: #fff; }
  `],
})
export class WorkflowInspectorComponent implements OnChanges {
  private readonly confirm = inject(ConfirmationService);

  @ViewChild('deleteNodeBtn') private deleteNodeBtn?: ElementRef<HTMLButtonElement>;
  @ViewChild('deleteEdgeBtn') private deleteEdgeBtn?: ElementRef<HTMLButtonElement>;

  @Input({ required: true }) public graph!: WorkflowGraph;
  @Input({ required: true }) public settings!: AutomationSettings;
  @Input() public run?: AgentRun;
  public showContext = false;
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

  public readonly triggerOptions: EdgeTriggerMeta[] = WORKFLOW_EDGE_TRIGGERS.map(v => EDGE_TRIGGER_META[v]);
  public readonly exhaustedOptions = WORKFLOW_EXHAUSTED_ACTIONS.map(v => ({
    label: v === 'stop' ? 'Остановить' : v === 'ask' ? 'Спросить человека' : 'Эскалация на узел (fallback)',
    value: v,
  }));
  public readonly conditionFieldOptions: ConditionFieldMeta[] = WORKFLOW_CONDITION_FIELDS.map(v => CONDITION_FIELD_META[v]);
  public readonly conditionOpOptions: ConditionOpMeta[] = WORKFLOW_CONDITION_OPS.map(v => CONDITION_OP_META[v]);
  public readonly contextInputOptions: ContextInputMeta[] = WORKFLOW_CONTEXT_INPUTS.map(v => CONTEXT_INPUT_META[v]);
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
  /** How a node reuses the previous agent's context; `fresh` is the default and is not stored. */
  public readonly contextModeOptions = [
    { value: 'fresh' as const, label: 'Свежий контекст (сводка предыдущего этапа)' },
    { value: 'continue' as const, label: 'Продолжить ту же работу (те же светофоры)' },
    { value: 'blind' as const, label: 'Слепой контекст (только задача и критерии)' },
  ];
  public readonly accessModeOptions = [
    {
      value: 'read-only' as const,
      label: 'Только чтение (read-only)',
      description: 'Жёсткий запрет на правку файлов репозитория. Для Аналитика, Дизайнера (макеты), Ревьюера и Роутера.',
    },
    {
      value: 'test-write' as const,
      label: 'Только тесты (test-write)',
      description: 'Песочница TEST_WRITABLE: запись строго в **/*.spec.ts, **/*.test.ts и e2e/**. Для Диверсанта.',
    },
    {
      value: 'write' as const,
      label: 'Запись кода (write)',
      description: 'Разрешает редактировать файлы проекта в worktree и коммитить изменения. Только для Разработчика.',
    },
  ];
  public readonly joinModeOptions = [
    {
      value: 'all' as const,
      label: 'Ждать все ветки (all)',
      description: 'Успех после завершения всех веток, если каждая прошла.',
    },
    {
      value: 'any' as const,
      label: 'Достаточно первого успеха (any)',
      description: 'Идёт дальше сразу, как только успешно завершится хотя бы одна входящая ветка.',
    },
  ];
  public readonly mcpArgsPlaceholder = '{"name": "{{task.id}}.png"}';
  public readonly httpBodyPlaceholder = '{"task": "{{task.id}}", "branch": "{{run.branch}}"}';
  public readonly humanOptions: HumanKindMeta[] = WORKFLOW_HUMAN_KINDS.map(v => HUMAN_KIND_META[v]);

  public ngOnChanges(changes: SimpleChanges): void {
    if (changes['selectedNodeId'] || changes['graph']) {
      this.linkTrigger = smartDefaultTriggerForNode(this.selectedNode, this.graph?.edges ?? []);
    }
  }

  public edgeTriggerMeta(trigger: WorkflowEdgeTrigger): EdgeTriggerMeta {
    return getEdgeTriggerMeta(trigger);
  }

  public conditionFieldMeta(field: keyof typeof CONDITION_FIELD_META): ConditionFieldMeta | undefined {
    return CONDITION_FIELD_META[field];
  }

  public conditionOpMeta(op: keyof typeof CONDITION_OP_META): ConditionOpMeta | undefined {
    return CONDITION_OP_META[op];
  }

  public humanKindMeta(kind: keyof typeof HUMAN_KIND_META): HumanKindMeta | undefined {
    return HUMAN_KIND_META[kind];
  }

  public blockGuide(kind: WorkflowNodeKind): BlockUsageGuide | undefined {
    return BLOCK_USAGE_GUIDES[kind];
  }

  public onEdgeTriggerChange(edge: WorkflowEdge, nextTrigger: WorkflowEdgeTrigger): void {
    const patch: Partial<WorkflowEdge> = { on: nextTrigger };
    if (isAutoEdgeLabel(edge.label)) {
      patch.label = getEdgeTriggerMeta(nextTrigger).defaultPipeLabel;
    }
    this.updateEdge(patch);
  }

  public get selectedNode(): WorkflowNode | undefined {
    return this.graph.nodes.find(n => n.id === this.selectedNodeId);
  }

  public get selectedEdge(): WorkflowEdge | undefined {
    return this.graph.edges.find(e => e.id === this.selectedEdgeId);
  }

  public confirmDeleteNode(event: Event, node: WorkflowNode): void {
    this.openDeleteNodeConfirm(event.currentTarget as EventTarget, node);
  }

  public confirmDeleteEdge(event: Event, edge: WorkflowEdge): void {
    this.openDeleteEdgeConfirm(event.currentTarget as EventTarget, edge);
  }

  public promptDeleteSelectedNode(): void {
    const node = this.selectedNode;
    if (this.editable && node && this.graph.entryNodeId !== node.id && this.deleteNodeBtn?.nativeElement) {
      this.openDeleteNodeConfirm(this.deleteNodeBtn.nativeElement, node);
    }
  }

  public promptDeleteSelectedEdge(): void {
    const edge = this.selectedEdge;
    if (this.editable && edge && this.deleteEdgeBtn?.nativeElement) {
      this.openDeleteEdgeConfirm(this.deleteEdgeBtn.nativeElement, edge);
    }
  }

  @HostListener('document:keydown', ['$event'])
  public onKeyDown(event: KeyboardEvent): void {
    if (!this.editable || event.key !== 'Delete' || event.repeat || event.ctrlKey || event.altKey || event.metaKey) {
      return;
    }
    const active = document.activeElement as HTMLElement | null;
    if (active) {
      const tag = active.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable) {
        return;
      }
    }
    if (document.querySelector('.p-confirmpopup, .p-dialog-mask')) {
      return;
    }

    const node = this.selectedNode;
    if (node && this.graph.entryNodeId !== node.id && this.deleteNodeBtn?.nativeElement) {
      event.preventDefault();
      this.openDeleteNodeConfirm(this.deleteNodeBtn.nativeElement, node);
      return;
    }

    const edge = this.selectedEdge;
    if (edge && this.deleteEdgeBtn?.nativeElement) {
      event.preventDefault();
      this.openDeleteEdgeConfirm(this.deleteEdgeBtn.nativeElement, edge);
    }
  }

  private openDeleteNodeConfirm(target: EventTarget, node: WorkflowNode): void {
    this.confirm.confirm({
      target,
      message: `Удалить блок «${node.label}» и все связанные переходы?`,
      icon: 'pi pi-exclamation-triangle',
      acceptLabel: 'Удалить',
      rejectLabel: 'Отмена',
      acceptButtonProps: { severity: 'danger', size: 'small' },
      rejectButtonProps: { severity: 'secondary', outlined: true, size: 'small' },
      accept: () => this.deleteNode.emit(node.id),
    });
  }

  private openDeleteEdgeConfirm(target: EventTarget, edge: WorkflowEdge): void {
    this.confirm.confirm({
      target,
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

  private readonly http = inject(HttpClient);
  private readonly destroyRef = inject(DestroyRef);
  private skillCatalog = new Map<string, SkillSummary>();

  public ngOnInit(): void {
    this.http.get<SkillSummary[]>('/api/automation/skills')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (skills) => {
          this.skillCatalog = new Map(skills.map(s => [s.id, s]));
        },
        error: () => { /* fallback to skillId */ },
      });
  }

  public get skillOptions() {
    return (this.settings.skillBindings ?? []).map(s => {
      const meta = this.skillCatalog.get(s.skillId);
      return {
        label: meta?.name || s.skillId,
        description: meta?.description || '',
        value: s.skillId,
      };
    });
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

  public accessModeOptionsForRole(role: AgentRole) {
    if (WRITABLE_AGENT_ROLES.includes(role)) return this.accessModeOptions;
    if (TEST_WRITABLE_AGENT_ROLES.includes(role)) {
      return this.accessModeOptions.filter(opt => opt.value !== 'write');
    }
    return this.accessModeOptions.filter(opt => opt.value === 'read-only');
  }

  public onAccessModeChange(role: AgentRole, nextMode: 'read-only' | 'test-write' | 'write'): void {
    const allowed = this.accessModeOptionsForRole(role);
    if (!allowed.some(opt => opt.value === nextMode)) return;
    this.updateNode({ accessMode: nextMode, minPlanReviews: undefined, planRounds: undefined, minPlanSteps: undefined });
  }

  public onProfileChange(profileId: string): void {
    const profile = this.settings.agents.find(a => a.id === profileId);
    if (!profile) return;
    this.updateNode({
      profileId: profile.id, requireCodeMap: undefined, minPlanReviews: undefined, planRounds: undefined, minPlanSteps: undefined,
      role: profile.role,
      accessMode: WRITABLE_AGENT_ROLES.includes(profile.role)
        ? 'write'
        : TEST_WRITABLE_AGENT_ROLES.includes(profile.role)
          ? 'test-write'
          : 'read-only',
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
