import { Component, ElementRef, EventEmitter, HostListener, Input, OnChanges, Output, SimpleChanges, ViewChild, inject } from '@angular/core';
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
  TEST_WRITABLE_AGENT_ROLES,
  WRITABLE_AGENT_ROLES,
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
    <aside class="inspector-panel" aria-label="РРЅСЃРїРµРєС‚РѕСЂ СЌР»РµРјРµРЅС‚Р° РіСЂР°С„Р°">
      @if (selectedNode; as node) {
        <div class="inspector-head">
          <strong>РЈР·РµР»: {{ node.label }}</strong>
          @if (editable && graph.entryNodeId !== node.id) {
            <button #deleteNodeBtn pButton type="button" size="small" severity="danger" [text]="true" icon="pi pi-trash"
              title="РЈРґР°Р»РёС‚СЊ СѓР·РµР» (Delete)" (click)="confirmDeleteNode($event, node)"></button>
          }
        </div>

        <label class="field">РќР°Р·РІР°РЅРёРµ
          <input pInputText type="text" [disabled]="!editable" [ngModel]="node.label"
            (ngModelChange)="updateNode({ label: $event })" />
        </label>

        <label class="field">РРЅСЃС‚СЂСѓРєС†РёРё / РїСЂРѕРјРїС‚ СѓР·Р»Р°
          <textarea pTextarea rows="4" [disabled]="!editable" [ngModel]="node.description ?? ''"
            placeholder="Р§С‚Рѕ РёРјРµРЅРЅРѕ РґРѕР»Р¶РµРЅ СЃРґРµР»Р°С‚СЊ СЌС‚РѕС‚ Р±Р»РѕРє, РїСЂР°РІРёР»Р°, РєСЂРёС‚РµСЂРёРё РёР»Рё РїСЂРѕРјРїС‚..."
            (ngModelChange)="updateNode({ description: $event })"></textarea>
        </label>

        @if (node.kind === 'agent') {
          <label class="field">РџСЂРѕС„РёР»СЊ Р°РіРµРЅС‚Р°
            <p-select [disabled]="!editable" [options]="agentOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.profileId" (ngModelChange)="onProfileChange($event)" appendTo="body" [fluid]="true" />
          </label>
          <label class="field">Р РµР¶РёРј РґРѕСЃС‚СѓРїР° Рє С„Р°Р№Р»Р°Рј (accessMode)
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
              <strong>Р—Р°РїРёСЃСЊ РєРѕРґР° СЂР°Р·СЂРµС€РµРЅР°:</strong> Р°РіРµРЅС‚ РјРѕР¶РµС‚ РјРµРЅСЏС‚СЊ С„Р°Р№Р»С‹ СЂРµРїРѕР·РёС‚РѕСЂРёСЏ Рё РґРµР»Р°С‚СЊ РєРѕРјРјРёС‚. РСЃРїРѕР»СЊР·СѓР№С‚Рµ С‚РѕР»СЊРєРѕ РґР»СЏ Р Р°Р·СЂР°Р±РѕС‚С‡РёРєР°.
            } @else if (node.accessMode === 'test-write') {
              <strong>РџРµСЃРѕС‡РЅРёС†Р° С‚РµСЃС‚РѕРІ (TEST_WRITABLE):</strong> Р”РёРІРµСЂСЃР°РЅС‚ РјРѕР¶РµС‚ РїРёСЃР°С‚СЊ С‚РѕР»СЊРєРѕ РІ <code>**/*.spec.ts</code>, <code>**/*.test.ts</code> Рё <code>e2e/**</code>. РџРѕРІС‹СЃРёС‚СЊ РїСЂР°РІР° РґРѕ <code>write</code> РЅРµР»СЊР·СЏ.
            } @else {
              <strong>Р–С‘СЃС‚РєРёР№ read-only:</strong> Р°РіРµРЅС‚ РјРѕР¶РµС‚ С‚РѕР»СЊРєРѕ С‡РёС‚Р°С‚СЊ РїСЂРѕРµРєС‚ Рё РІС‹РґР°РІР°С‚СЊ РјР°РєРµС‚/РїР»Р°РЅ/СЂРµРІСЊСЋ. Р›СЋР±Р°СЏ РїСЂР°РІРєР° С„Р°Р№Р»РѕРІ РІ git-worktree Р·Р°Р±Р»РѕРєРёСЂСѓРµС‚ СЌС‚Р°Рї.
            }
          </div>

          <label class="field">РџРѕР»СЏ РєР°СЂС‚РѕС‡РєРё Р·Р°РґР°С‡Рё (РЅР° С‡С‚Рѕ РѕРїРёСЂР°С‚СЊСЃСЏ)
            <p-multiselect [disabled]="!editable" [options]="contextInputOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.contextInputs ?? []"
              (ngModelChange)="updateNode({ contextInputs: $event?.length ? $event : undefined })"
              [maxSelectedLabels]="2" selectedItemsLabel="Р’С‹Р±СЂР°РЅРѕ РїРѕР»РµР№: {0}"
              placeholder="РџРѕ СѓРјРѕР»С‡Р°РЅРёСЋ (РІРµСЃСЊ РїР°РєРµС‚ Р·Р°РґР°С‡Рё)" appendTo="body" [fluid]="true">
              <ng-template #item let-opt>
                <div class="opt-rich">
                  <span class="opt-title">{{ opt.label }}</span>
                  <small class="opt-desc">{{ opt.description }}</small>
                </div>
              </ng-template>
            </p-multiselect>
          </label>

          @if (mcpOptions.length) {
            <label class="field">MCP-СЃРµСЂРІРµСЂС‹ СѓР·Р»Р°
              <p-multiselect [disabled]="!editable" [options]="mcpOptions" optionLabel="label" optionValue="value"
                [ngModel]="node.mcpServers ?? []" (ngModelChange)="updateNode({ mcpServers: $event })"
                [maxSelectedLabels]="2" selectedItemsLabel="Р’С‹Р±СЂР°РЅРѕ: {0}"
                placeholder="Р’СЃРµ РґРѕСЃС‚СѓРїРЅС‹Рµ MCP РїСЂРѕРµРєС‚Р°" appendTo="body" [fluid]="true" />
            </label>
          } @else {
            <label class="field">MCP-СЃРµСЂРІРµСЂС‹ (С‡РµСЂРµР· Р·Р°РїСЏС‚СѓСЋ)
              <input pInputText type="text" [disabled]="!editable"
                [ngModel]="(node.mcpServers ?? []).join(', ')"
                placeholder="simple-ai-tracker, codegraph"
                (ngModelChange)="updateCsvField('mcpServers', $event)" />
            </label>
          }

          @if (skillOptions.length) {
            <label class="field">РЎРєРёР»С‹ СѓР·Р»Р°
              <p-multiselect [disabled]="!editable" [options]="skillOptions" optionLabel="label" optionValue="value"
                [ngModel]="node.skillIds ?? []" (ngModelChange)="updateNode({ skillIds: $event })"
                [maxSelectedLabels]="2" selectedItemsLabel="Р’С‹Р±СЂР°РЅРѕ: {0}"
                placeholder="РЎРєРёР»С‹ РїРѕ СЂРѕР»Рё" appendTo="body" [fluid]="true" />
            </label>
          } @else {
            <label class="field">РЎРєРёР»С‹ (ID С‡РµСЂРµР· Р·Р°РїСЏС‚СѓСЋ)
              <input pInputText type="text" [disabled]="!editable"
                [ngModel]="(node.skillIds ?? []).join(', ')"
                placeholder="manage-repo-patch, tdd"
                (ngModelChange)="updateCsvField('skillIds', $event)" />
            </label>
          }

          <label class="field">РљРѕРЅС‚РµРєСЃС‚ РѕС‚РЅРѕСЃРёС‚РµР»СЊРЅРѕ РїСЂРµРґС‹РґСѓС‰РµРіРѕ Р°РіРµРЅС‚Р° (contextMode)
            <p-select [disabled]="!editable" [options]="contextModeOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.contextMode ?? 'fresh'"
              (ngModelChange)="updateNode({ contextMode: $event === 'fresh' ? undefined : $event })" appendTo="body" [fluid]="true" />
            <small class="field-hint">В«РџСЂРѕРґРѕР»Р¶РёС‚СЊВ» вЂ” С‚Р° Р¶Рµ СЂР°Р±РѕС‚Р° Рё С‚Рµ Р¶Рµ СЃРІРµС‚РѕС„РѕСЂС‹, Р±РµР· РїРѕРІС‚РѕСЂРЅРѕРіРѕ РёСЃСЃР»РµРґРѕРІР°РЅРёСЏ; В«СЃРІРµР¶РёР№В» вЂ” С‚РѕР»СЊРєРѕ СЃРІРѕРґРєР° РїСЂРµРґС‹РґСѓС‰РµРіРѕ СЌС‚Р°РїР°; В«СЃР»РµРїРѕР№В» вЂ” Р»РёС€СЊ Р·Р°РґР°С‡Р° Рё РєСЂРёС‚РµСЂРёРё РїСЂРёС‘РјРєРё.</small>
          </label>

          <label class="field">Р›РёРјРёС‚ РІС‹Р·РѕРІРѕРІ РёРЅСЃС‚СЂСѓРјРµРЅС‚РѕРІ (maxToolCalls)
            <p-inputnumber [disabled]="!editable" [min]="1" [max]="200" [step]="5" [useGrouping]="false"
              [ngModel]="node.maxToolCalls ?? null"
              (ngModelChange)="updateNode({ maxToolCalls: $event ?? undefined })" [fluid]="true" />
          </label>

          @if (allowDrillDown) {
            <button pButton type="button" size="small" severity="info" [outlined]="true"
              icon="pi pi-sitemap" label="РћС‚РєСЂС‹С‚СЊ РјРёРєСЂРѕ-РіСЂР°С„ Р°РіРµРЅС‚Р°" (click)="openSubGraph.emit(node.id)"></button>
          }
        }

        @if (node.kind === 'check') {
          <div class="field">
            <span>РљРѕРјР°РЅРґС‹ РїСЂРѕРІРµСЂРєРё / СЃРєСЂРёРїС‚С‹</span>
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
              <p class="hint">РСЃРїРѕР»СЊР·СѓСЋС‚СЃСЏ РІСЃРµ РѕР±С‰РёРµ РїСЂРѕРІРµСЂРєРё РїСЂРѕРµРєС‚Р° (checks).</p>
            }
            @if (editable) {
              <button pButton type="button" size="small" severity="secondary" [outlined]="true"
                icon="pi pi-plus" label="Р”РѕР±Р°РІРёС‚СЊ РєРѕРјР°РЅРґСѓ" (click)="addCommand()"></button>
            }
          </div>
          <label class="checkbox-field">
            <p-checkbox [binary]="true" [disabled]="!editable"
              [ngModel]="node.requireCleanTree !== false"
              (ngModelChange)="updateNode({ requireCleanTree: $event })" />
            <span>РўСЂРµР±РѕРІР°С‚СЊ С‡РёСЃС‚РѕРµ РґРµСЂРµРІРѕ Git</span>
          </label>
        }

        @if (node.kind === 'condition') {
          <label class="field">РџРѕР»Рµ СѓСЃР»РѕРІРёСЏ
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
              <div><strong>Р§С‚Рѕ РїСЂРѕРІРµСЂСЏРµС‚:</strong> {{ fieldMeta.description }}</div>
              <div><strong>РџСЂРёРјРµСЂС‹ Р·РЅР°С‡РµРЅРёР№:</strong> {{ fieldMeta.exampleValues }}</div>
            </div>
          }

          <label class="field">РћРїРµСЂР°С‚РѕСЂ СЃСЂР°РІРЅРµРЅРёСЏ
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
              <div><strong>РљР°Рє СЃСЂР°РІРЅРёРІР°РµС‚:</strong> {{ opMeta.description }}</div>
            </div>
          }

          @if (node.condition.op !== 'truthy' && node.condition.op !== 'falsy') {
            <label class="field">Р—РЅР°С‡РµРЅРёРµ РґР»СЏ СЃСЂР°РІРЅРµРЅРёСЏ
              <input pInputText type="text" [disabled]="!editable"
                [ngModel]="formatConditionValue(node.condition.value)"
                [placeholder]="conditionFieldMeta(node.condition.field)?.exampleValues ?? ''"
                (ngModelChange)="updateConditionValue($event)" />
            </label>
          }

          <div class="key-help-box accent">
            <strong>РљР°Рє РЅР°СЃС‚СЂРѕРёС‚СЊ РІРµС‚РєРё:</strong> РїСЂРѕС‚СЏРЅРёС‚Рµ РѕС‚ СЌС‚РѕРіРѕ Р±Р»РѕРєР° РґРІРµ С‚СЂСѓР±С‹ вЂ” РѕРґРЅСѓ СЃ С‚СЂРёРіРіРµСЂРѕРј <b>В«вњ“ Р”Р° (true)В»</b>, РІС‚РѕСЂСѓСЋ СЃ С‚СЂРёРіРіРµСЂРѕРј <b>В«вњ• РќРµС‚ (false)В»</b>.
          </div>
        }

        @if (node.kind === 'action') {
          <label class="field">РўРёРї РґРµР№СЃС‚РІРёСЏ / С„СѓРЅРєС†РёРё (0 С‚РѕРєРµРЅРѕРІ LLM)
            <p-select [disabled]="!editable" [options]="actionOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.action" (ngModelChange)="updateNode({ action: $event })" appendTo="body" [fluid]="true" />
          </label>

          @if (node.action === 'shell_command') {
            <label class="field">РљРѕРјР°РЅРґР° (command)
              <input pInputText type="text" [disabled]="!editable" [ngModel]="node.config?.command ?? ''"
                placeholder="npm" (ngModelChange)="updateActionConfig({ command: $event })" />
            </label>
            <label class="field">РђСЂРіСѓРјРµРЅС‚С‹ (С‡РµСЂРµР· РїСЂРѕР±РµР», РґРѕСЃС‚СѓРїРЅС‹ {{ '{{task.id}}' }}, {{ '{{run.branch}}' }})
              <input pInputText type="text" [disabled]="!editable" [ngModel]="(node.config?.args ?? []).join(' ')"
                placeholder="run build" (ngModelChange)="updateActionArgs($event)" />
            </label>
          }

          @if (node.action === 'mcp_call') {
            <label class="field">MCP-СЃРµСЂРІРµСЂ
              <input pInputText type="text" [disabled]="!editable" [ngModel]="node.config?.mcpServer ?? ''"
                placeholder="playwright РёР»Рё simple-ai-tracker" (ngModelChange)="updateActionConfig({ mcpServer: $event })" />
            </label>
            <label class="field">РРЅСЃС‚СЂСѓРјРµРЅС‚ MCP (tool)
              <input pInputText type="text" [disabled]="!editable" [ngModel]="node.config?.mcpTool ?? ''"
                placeholder="browser_take_screenshot" (ngModelChange)="updateActionConfig({ mcpTool: $event })" />
            </label>
            <label class="field">JSON-Р°СЂРіСѓРјРµРЅС‚С‹ (РїРѕРґРґРµСЂР¶РёРІР°СЋС‚ {{ '{{task.id}}' }}, {{ '{{run.branch}}' }})
              <textarea pTextarea rows="3" [disabled]="!editable" [ngModel]="node.config?.mcpArgsJson ?? ''"
                [placeholder]="mcpArgsPlaceholder" (ngModelChange)="updateActionConfig({ mcpArgsJson: $event })"></textarea>
            </label>
          }

          @if (node.action === 'http_request') {
            <label class="field">HTTP-РјРµС‚РѕРґ
              <p-select [disabled]="!editable" [options]="httpMethodOptions" optionLabel="label" optionValue="value"
                [ngModel]="node.config?.method ?? 'POST'" (ngModelChange)="updateActionConfig({ method: $event })" appendTo="body" [fluid]="true" />
            </label>
            <label class="field">URL (РїРѕРґРґРµСЂР¶РёРІР°РµС‚ {{ '{{task.id}}' }})
              <input pInputText type="text" [disabled]="!editable" [ngModel]="node.config?.url ?? ''"
                placeholder="https://hooks.example.com/notify" (ngModelChange)="updateActionConfig({ url: $event })" />
            </label>
            <label class="field">Env-РїРµСЂРµРјРµРЅРЅР°СЏ Bearer-С‚РѕРєРµРЅР° (Р±РµР· СЃР°РјРѕРіРѕ СЃРµРєСЂРµС‚Р°)
              <input pInputText type="text" [disabled]="!editable" [ngModel]="node.config?.authTokenEnvVar ?? ''"
                placeholder="WEBHOOK_TOKEN" (ngModelChange)="updateActionConfig({ authTokenEnvVar: $event.trim() || undefined })" />
            </label>
            <label class="field">РўРµР»Рѕ Р·Р°РїСЂРѕСЃР° (С€Р°Р±Р»РѕРЅ JSON)
              <textarea pTextarea rows="3" [disabled]="!editable" [ngModel]="node.config?.bodyTemplate ?? ''"
                [placeholder]="httpBodyPlaceholder"
                (ngModelChange)="updateActionConfig({ bodyTemplate: $event })"></textarea>
            </label>
          }

          @if (node.action === 'shell_command' || node.action === 'mcp_call' || node.action === 'http_request') {
            <label class="field">РЎРѕС…СЂР°РЅРёС‚СЊ РІС‹РІРѕРґ РІ РїРµСЂРµРјРµРЅРЅСѓСЋ (saveOutputAs)
              <input pInputText type="text" [disabled]="!editable" [ngModel]="node.config?.saveOutputAs ?? ''"
                placeholder="РЅР°РїСЂРёРјРµСЂ, healthResult" (ngModelChange)="updateActionConfig({ saveOutputAs: $event.trim() || undefined })" />
            </label>
            <label class="field">РўР°Р№РјР°СѓС‚, СЃРµРє (1вЂ“300)
              <p-inputnumber [disabled]="!editable" [min]="1" [max]="300" [step]="5" [useGrouping]="false"
                [ngModel]="node.config?.timeoutSec ?? 30" (ngModelChange)="updateActionConfig({ timeoutSec: $event ?? 30 })" [fluid]="true" />
            </label>
            <label class="checkbox-row">
              <p-checkbox [binary]="true" [disabled]="!editable" [ngModel]="node.config?.continueOnError === true"
                (ngModelChange)="updateActionConfig({ continueOnError: $event })" />
              <span>РџСЂРѕРґРѕР»Р¶Р°С‚СЊ РїРѕ РІРµС‚РєРµ Pass РїСЂРё РѕС€РёР±РєРµ (continueOnError)</span>
            </label>
          }
        }

        @if (node.kind === 'human') {
          <label class="field">РўРёРї СѓС‡Р°СЃС‚РёСЏ С‡РµР»РѕРІРµРєР°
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
          <label class="field">РџР°СЂР°Р»Р»РµР»СЊРЅС‹Рµ РІРµС‚РєРё
            <p-multiselect [disabled]="!editable" [options]="otherNodeOptions" optionLabel="label" optionValue="value"
              [ngModel]="node.branchNodeIds" (ngModelChange)="updateNode({ branchNodeIds: $event })"
              [maxSelectedLabels]="2" selectedItemsLabel="Р’С‹Р±СЂР°РЅРѕ РІРµС‚РѕРє: {0}"
              placeholder="Р’С‹Р±РµСЂРёС‚Рµ РјРёРЅРёРјСѓРј 2 РІРµС‚РєРё" appendTo="body" [fluid]="true" />
          </label>
          <div class="key-help-box" [class.accent]="node.branchNodeIds.length < 2">
            <div><strong>РљР°Рє СЂР°Р±РѕС‚Р°РµС‚ РџР°СЂР°Р»Р»РµР»СЊ:</strong> РІ РѕС‡РµСЂРµРґРё Р·Р°РїСѓСЃРєР°РµС‚ РІРµС‚РєРё РїРѕ РїРѕСЂСЏРґРєСѓ. РќР°РїСЂРёРјРµСЂ, СЃРЅР°С‡Р°Р»Р° Р РµРІСЊСЋРµСЂ, Р·Р°С‚РµРј Р’РёР·СѓР°Р»СЊРЅС‹Р№ РІР°Р»РёРґР°С‚РѕСЂ.</div>
            <div><strong>Р§С‚Рѕ РґР°Р»СЊС€Рµ:</strong> РІС‹Р±РµСЂРёС‚Рµ РјРёРЅРёРјСѓРј <b>2 СѓР·Р»Р°</b> РІС‹С€Рµ, Р° РІС‹С…РѕРґС‹ СЌС‚РёС… СѓР·Р»РѕРІ СЃРІРµРґРёС‚Рµ РІ РѕРґРёРЅ Р±Р»РѕРє <b>В«РЎР»РёСЏРЅРёРµ (Join)В»</b>.</div>
          </div>
        }

        @if (node.kind === 'join') {
          <label class="field">Р РµР¶РёРј РѕР¶РёРґР°РЅРёСЏ РІРµС‚РѕРє (mode)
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
            <div><strong>Р­С‚Рѕ РЅРµ РєРѕРЅРµС† РіСЂР°С„Р°!</strong> В«РЎР»РёСЏРЅРёРµ (Join)В» вЂ” С‚РѕС‡РєР° СЃР±РѕСЂР° РїРѕСЃР»Рµ В«РџР°СЂР°Р»Р»РµР»СЊВ»: Р¶РґС‘С‚ РѕРєРѕРЅС‡Р°РЅРёСЏ РїР°СЂР°Р»Р»РµР»СЊРЅС‹С… РІРµС‚РѕРє Рё РѕР±СЉРµРґРёРЅСЏРµС‚ РёС… РІ 1 Р»РёРЅРёСЋ.</div>
            <div><strong>РљР°Рє РїРѕРґРєР»СЋС‡РёС‚СЊ:</strong> Р·Р°РІРµРґРёС‚Рµ РІ РЅРµРіРѕ РІС‹С…РѕРґС‹ РїР°СЂР°Р»Р»РµР»СЊРЅС‹С… РІРµС‚РѕРє, Р° РѕС‚ РЅРµРіРѕ РїСЂРѕС‚СЏРЅРёС‚Рµ РѕРґРЅСѓ С‚СЂСѓР±Сѓ Рє СЃР»РµРґСѓСЋС‰РµРјСѓ С€Р°РіСѓ (РЅР°РїСЂРёРјРµСЂ, В«Р СѓС‡РЅР°СЏ РїСЂРёС‘РјРєР°В»).</div>
          </div>
        }

        @if (blockGuide(node.kind); as guide) {
          <details class="block-preview-card">
            <summary>РџСЂРµРІСЊСЋ: РєР°Рє СЂР°Р±РѕС‚Р°РµС‚ В«{{ guide.title }}В»</summary>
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
            <strong>РЎРѕР·РґР°С‚СЊ РїРµСЂРµС…РѕРґ (С‚СЂСѓР±Сѓ)</strong>
            <p-select [options]="otherNodeOptions" optionLabel="label" optionValue="value"
              [(ngModel)]="linkTargetId" placeholder="РљСѓРґР° РІРµСЃС‚Рё СЃРІСЏР·СЊ" appendTo="body" [fluid]="true" />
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
                <div><strong>РљРѕРіРґР° СЃСЂР°Р±РѕС‚Р°РµС‚:</strong> {{ tMeta.description }}</div>
              </div>
            }
            <button pButton type="button" size="small" icon="pi pi-link" label="РЎРІСЏР·Р°С‚СЊ СѓР·Р»С‹"
              [disabled]="!linkTargetId" (click)="emitLink(node.id)"></button>
          </div>
        }

        @if (editable && graph.entryNodeId !== node.id) {
          <button pButton type="button" size="small" severity="secondary" [outlined]="true"
            label="РЎРґРµР»Р°С‚СЊ СЃС‚Р°СЂС‚РѕРІС‹Рј СѓР·Р»РѕРј" (click)="setEntry.emit(node.id)"></button>
        }
      } @else {
        @if (selectedEdge; as edge) {
          <div class="inspector-head">
            <strong>РџРµСЂРµС…РѕРґ: {{ edge.label || edge.on }}</strong>
            @if (editable) {
              <button #deleteEdgeBtn pButton type="button" size="small" severity="danger" [text]="true" icon="pi pi-trash"
                title="РЈРґР°Р»РёС‚СЊ РїРµСЂРµС…РѕРґ (Delete)" (click)="confirmDeleteEdge($event, edge)"></button>
            }
          </div>

          <label class="field">РџРѕРґРїРёСЃСЊ С‚СЂСѓР±С‹
            <input pInputText type="text" [disabled]="!editable" [ngModel]="edge.label ?? ''"
              (ngModelChange)="updateEdge({ label: $event })" />
          </label>

          <label class="field">РўСЂРёРіРіРµСЂ РїРµСЂРµС…РѕРґР° (РєРѕРіРґР° РёРґС‘С‚ РїРѕ СЌС‚РѕР№ Р»РёРЅРёРё)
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
              <div><strong>РљРѕРіРґР° СЃСЂР°Р±Р°С‚С‹РІР°РµС‚:</strong> {{ tMeta.description }}</div>
              <div><strong>Р“РґРµ РёСЃРїРѕР»СЊР·РѕРІР°С‚СЊ:</strong> {{ tMeta.whenToUse }}</div>
            </div>
          }

          <label class="field">Р›РёРјРёС‚ РїСЂРѕС…РѕРґРѕРІ (maxTraversals)
            <p-inputnumber [disabled]="!editable" [min]="0" [max]="10" [step]="1" [useGrouping]="false"
              [ngModel]="edge.maxTraversals ?? null" (ngModelChange)="updateEdge({ maxTraversals: $event ?? undefined })" [fluid]="true" />
          </label>

          @if (edge.maxTraversals !== undefined) {
            <label class="field">РџСЂРё РёСЃС‡РµСЂРїР°РЅРёРё Р»РёРјРёС‚Р°
              <p-select [disabled]="!editable" [options]="exhaustedOptions" optionLabel="label" optionValue="value"
                [ngModel]="edge.onExhausted ?? 'stop'" (ngModelChange)="updateEdge({ onExhausted: $event })" appendTo="body" [fluid]="true" />
            </label>
            @if (edge.onExhausted === 'fallback_node') {
              <label class="field">РЈР·РµР» СЌСЃРєР°Р»Р°С†РёРё (fallback)
                <p-select [disabled]="!editable" [options]="nodeOptions" optionLabel="label" optionValue="value"
                  [ngModel]="edge.fallbackNodeId ?? ''" (ngModelChange)="updateEdge({ fallbackNodeId: $event })" appendTo="body" [fluid]="true" />
              </label>
            }
          }

          @if (editable) {
            <div class="key-help-box">
              <strong>РР·РіРёР±С‹ Р»РёРЅРёРё:</strong> РїРѕС‚СЏРЅРёС‚Рµ Р·Р° РїСѓРЅРєС‚РёСЂРЅС‹Рµ РєСЂСѓР¶РєРё РЅР° РІС‹РґРµР»РµРЅРЅРѕР№ С‚СЂСѓР±Рµ, С‡С‚РѕР±С‹ СѓРІРµСЃС‚Рё РµС‘ РѕС‚ РґСЂСѓРіРёС… Р±Р»РѕРєРѕРІ. РџРљРњ РїРѕ Р¶С‘Р»С‚РѕР№ С‚РѕС‡РєРµ СѓРґР°Р»СЏРµС‚ РёР·РіРёР±.
            </div>
            @if (edge.waypoints?.length) {
              <button pButton type="button" size="small" severity="secondary" [outlined]="true"
                icon="pi pi-refresh" label="Р’С‹РїСЂСЏРјРёС‚СЊ Р»РёРЅРёСЋ (СЃР±СЂРѕСЃРёС‚СЊ РёР·РіРёР±С‹)"
                (click)="updateEdge({ waypoints: undefined })"></button>
            }
          }
        } @else {
          <p class="hint">РќР°Р¶РјРёС‚Рµ РЅР° Р»СЋР±РѕР№ Р±Р»РѕРє РёР»Рё С‚СЂСѓР±Сѓ-РїРµСЂРµС…РѕРґ РЅР° РіСЂР°С„Рµ, С‡С‚РѕР±С‹ СЂРµРґР°РєС‚РёСЂРѕРІР°С‚СЊ РїСЂРѕРјРїС‚, MCP, СЃРєРёР»С‹, РєРѕРјР°РЅРґС‹, СѓСЃР»РѕРІРёСЏ РёР»Рё СЃРѕР·РґР°С‚СЊ СЃРІСЏР·Рё. Р”РІРѕР№РЅРѕР№ РєР»РёРє РїРѕ Р°РіРµРЅС‚Сѓ РѕС‚РєСЂС‹РІР°РµС‚ РµРіРѕ РјРёРєСЂРѕ-РіСЂР°С„.</p>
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
    label: v === 'stop' ? 'РћСЃС‚Р°РЅРѕРІРёС‚СЊ' : v === 'ask' ? 'РЎРїСЂРѕСЃРёС‚СЊ С‡РµР»РѕРІРµРєР°' : 'Р­СЃРєР°Р»Р°С†РёСЏ РЅР° СѓР·РµР» (fallback)',
    value: v,
  }));
  public readonly conditionFieldOptions: ConditionFieldMeta[] = WORKFLOW_CONDITION_FIELDS.map(v => CONDITION_FIELD_META[v]);
  public readonly conditionOpOptions: ConditionOpMeta[] = WORKFLOW_CONDITION_OPS.map(v => CONDITION_OP_META[v]);
  public readonly contextInputOptions: ContextInputMeta[] = WORKFLOW_CONTEXT_INPUTS.map(v => CONTEXT_INPUT_META[v]);
  public readonly actionOptions = WORKFLOW_ACTION_KINDS.map(v => ({
    label: v === 'mcp_call' ? 'Р¤СѓРЅРєС†РёСЏ: MCP-РІС‹Р·РѕРІ'
      : v === 'shell_command' ? 'Р¤СѓРЅРєС†РёСЏ: Shell-РєРѕРјР°РЅРґР°'
      : v === 'http_request' ? 'Р¤СѓРЅРєС†РёСЏ: HTTP-Р·Р°РїСЂРѕСЃ'
      : v === 'squash_merge' ? 'РЎРёСЃС‚РµРјРЅРѕРµ: Squash Merge'
      : v === 'commit' ? 'РЎРёСЃС‚РµРјРЅРѕРµ: Git Commit'
      : v === 'post_op' ? 'РЎРёСЃС‚РµРјРЅРѕРµ: Post-Op'
      : v === 'doctor_diagnose' ? 'РЎРёСЃС‚РµРјРЅРѕРµ: Pipeline Doctor'
      : 'РЎРёСЃС‚РµРјРЅРѕРµ: Decompose DAG',
    value: v,
  }));
  public readonly httpMethodOptions = (['GET', 'POST', 'PUT', 'PATCH'] as const).map(v => ({ label: v, value: v }));
  /** How a node reuses the previous agent's context; 'fresh' is the default and is not stored. */
  public readonly contextModeOptions = [
    { value: 'fresh' as const, label: 'Свежий контекст (сводка предыдущего этапа)' },
    { value: 'continue' as const, label: 'Продолжить ту же работу (те же светофоры)' },
    { value: 'blind' as const, label: 'Слепой контекст (только задача и критерии)' },
  ];
  public readonly accessModeOptions = [    {
      value: 'read-only' as const,
      label: 'РўРѕР»СЊРєРѕ С‡С‚РµРЅРёРµ (read-only)',
      description: 'Р–С‘СЃС‚РєРёР№ Р·Р°РїСЂРµС‚ РЅР° РїСЂР°РІРєСѓ С„Р°Р№Р»РѕРІ СЂРµРїРѕР·РёС‚РѕСЂРёСЏ. Р”Р»СЏ РђРЅР°Р»РёС‚РёРєР°, Р”РёР·Р°Р№РЅРµСЂР° (РјР°РєРµС‚С‹), Р РµРІСЊСЋРµСЂР° Рё Р РѕСѓС‚РµСЂР°.',
    },
    {
      value: 'test-write' as const,
      label: 'РўРѕР»СЊРєРѕ С‚РµСЃС‚С‹ (test-write)',
      description: 'РџРµСЃРѕС‡РЅРёС†Р° TEST_WRITABLE: Р·Р°РїРёСЃСЊ СЃС‚СЂРѕРіРѕ РІ **/*.spec.ts, **/*.test.ts Рё e2e/**. Р”Р»СЏ Р”РёРІРµСЂСЃР°РЅС‚Р°.',
    },
    {
      value: 'write' as const,
      label: 'Р—Р°РїРёСЃСЊ РєРѕРґР° (write)',
      description: 'Р Р°Р·СЂРµС€Р°РµС‚ СЂРµРґР°РєС‚РёСЂРѕРІР°С‚СЊ С„Р°Р№Р»С‹ РїСЂРѕРµРєС‚Р° РІ worktree Рё РєРѕРјРјРёС‚РёС‚СЊ РёР·РјРµРЅРµРЅРёСЏ. РўРѕР»СЊРєРѕ РґР»СЏ Р Р°Р·СЂР°Р±РѕС‚С‡РёРєР°.',
    },
  ];
  public readonly joinModeOptions = [
    {
      value: 'all' as const,
      label: 'Р–РґР°С‚СЊ РІСЃРµ РІРµС‚РєРё (all)',
      description: 'РЈСЃРїРµС… РїРѕСЃР»Рµ Р·Р°РІРµСЂС€РµРЅРёСЏ РІСЃРµС… РІРµС‚РѕРє, РµСЃР»Рё РєР°Р¶РґР°СЏ РїСЂРѕС€Р»Р°.',
    },
    {
      value: 'any' as const,
      label: 'Р”РѕСЃС‚Р°С‚РѕС‡РЅРѕ РїРµСЂРІРѕРіРѕ СѓСЃРїРµС…Р° (any)',
      description: 'РРґС‘С‚ РґР°Р»СЊС€Рµ СЃСЂР°Р·Сѓ, РєР°Рє С‚РѕР»СЊРєРѕ СѓСЃРїРµС€РЅРѕ Р·Р°РІРµСЂС€РёС‚СЃСЏ С…РѕС‚СЏ Р±С‹ РѕРґРЅР° РІС…РѕРґСЏС‰Р°СЏ РІРµС‚РєР°.',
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
      message: `РЈРґР°Р»РёС‚СЊ Р±Р»РѕРє В«${node.label}В» Рё РІСЃРµ СЃРІСЏР·Р°РЅРЅС‹Рµ РїРµСЂРµС…РѕРґС‹?`,
      icon: 'pi pi-exclamation-triangle',
      acceptLabel: 'РЈРґР°Р»РёС‚СЊ',
      rejectLabel: 'РћС‚РјРµРЅР°',
      acceptButtonProps: { severity: 'danger', size: 'small' },
      rejectButtonProps: { severity: 'secondary', outlined: true, size: 'small' },
      accept: () => this.deleteNode.emit(node.id),
    });
  }

  private openDeleteEdgeConfirm(target: EventTarget, edge: WorkflowEdge): void {
    this.confirm.confirm({
      target,
      message: `РЈРґР°Р»РёС‚СЊ РїРµСЂРµС…РѕРґ В«${edge.label || edge.on}В»?`,
      icon: 'pi pi-exclamation-triangle',
      acceptLabel: 'РЈРґР°Р»РёС‚СЊ',
      rejectLabel: 'РћС‚РјРµРЅР°',
      acceptButtonProps: { severity: 'danger', size: 'small' },
      rejectButtonProps: { severity: 'secondary', outlined: true, size: 'small' },
      accept: () => this.deleteEdge.emit(edge.id),
    });
  }

  public get agentOptions() {
    return this.settings.agents.map(a => ({
      label: `${a.name || a.role} В· ${a.model || 'Р±РµР· РјРѕРґРµР»Рё'}`,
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
    this.updateNode({ accessMode: nextMode });
  }

  public onProfileChange(profileId: string): void {
    const profile = this.settings.agents.find(a => a.id === profileId);
    if (!profile) return;
    this.updateNode({
      profileId: profile.id,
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
