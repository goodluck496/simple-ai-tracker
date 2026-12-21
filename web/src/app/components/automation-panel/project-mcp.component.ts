import { Component, Input } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CheckboxModule } from 'primeng/checkbox';
import { ButtonModule } from 'primeng/button';
import { DialogModule } from 'primeng/dialog';
import { InputTextModule } from 'primeng/inputtext';
import { MultiSelectModule } from 'primeng/multiselect';
import { SelectModule } from 'primeng/select';
import { TextareaModule } from 'primeng/textarea';
import type { AutomationSettings } from '../../../../../shared/automation/contracts';
import {
  MCP_MAX_HEADER_NAME_LENGTH,
  MCP_MAX_HEADER_VALUE_LENGTH,
  MCP_MAX_HEADERS,
  MCP_RESERVED_HEADERS,
  MCP_WORKER_TOKEN_ENV,
  mcpHeaderEnvNames,
  mcpTemplateEnvNames,
  supportsProjectMcp,
  validMcp,
  type McpHeader,
  type ProjectMcp,
} from '../../../../../shared/automation/project-mcp';
import { agentProfileName } from '../../../../../shared/automation/team-profiles';
import { MCP_PRESETS } from '../../../../../shared/automation/mcp-catalog';
import { McpRegistryComponent } from './mcp-registry.component';

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHAR_RE = /[\x00-\x08\x0A-\x1F\x7F]/;

function validHeaderTemplate(value: string): boolean {
  let index = 0;
  while (index < value.length) {
    const open = value.indexOf('{', index);
    const close = value.indexOf('}', index);
    if (close !== -1 && (open === -1 || close < open)) return false;
    if (open === -1) break;
    if (close === -1) return false;
    const nextOpen = value.indexOf('{', open + 1);
    if (nextOpen !== -1 && nextOpen < close) return false;
    const token = value.slice(open + 1, close);
    if (!token.startsWith('env:') || !ENV_NAME_RE.test(token.slice(4))) return false;
    index = close + 1;
  }
  return true;
}

@Component({ selector:'sat-project-mcp', standalone:true, imports:[FormsModule,CheckboxModule,ButtonModule,DialogModule,InputTextModule,MultiSelectModule,SelectModule,TextareaModule,McpRegistryComponent],
  template:`
    <section aria-label="Подключения MCP">
      <header><h4>Подключения MCP</h4><p-button severity="secondary" size="small" label="Добавить MCP" (onClick)="open()" /></header>
      @if (settings.agents.length) {
        <label>Проверяемый профиль
          <p-select [(ngModel)]="profileId" [options]="profileOptions" optionLabel="label" optionValue="id"
            placeholder="Выбрать профиль" appendTo="body" (ngModelChange)="profileResults = {}" />
        </label>
      }
      @for (server of settings.mcpServers; track server.name) {
        <div class="row"><strong>{{server.name}}</strong><span>{{ server.url ? 'HTTP' : 'stdio' }} · {{server.tools.length ? server.tools.length + ' инстр.' : 'Инструменты не выбраны'}}</span>
          <span>{{ server.required === true ? 'Обязательный' : 'По необходимости' }}</span>
          @if (profileId) {
            <span role="status">{{ profileResults[profileId + ':' + server.name] || profileState(server) }}</span>
            <p-button label="Проверить" size="small" [text]="true"
              [disabled]="!online || !!probingProfile || profileState(server) !== 'Доступен для проверки'"
              (onClick)="checkProfileMcp(server)" />
          }
          <p-button icon="pi pi-pencil"  [text]="true" [ariaLabel]="'Изменить MCP ' + server.name" (onClick)="open(server)" />
          <p-button icon="pi pi-times" [text]="true" [ariaLabel]="'Отключить MCP ' + server.name" (onClick)="disconnect(server.name)" />
        </div>
      }
      <p>Назначьте подключения ролям в разделе «Команда агентов». Проверка получает список инструментов с воркера без вызова модели.</p>
    </section>
    <p-dialog header="Подключение MCP" [(visible)]="editing" [modal]="true" appendTo="body" (onHide)="clearSecrets()" [closable]="!checking" [closeOnEscape]="!checking" [style]="{width:'40rem',maxWidth:'95vw'}">
      <fieldset [disabled]="checking">
        @if (!original) {
          <div class="row">
            @for (preset of presets; track preset.server.name) {
              <p-button [label]="preset.label" severity="secondary" size="small" [disabled]="checking" (onClick)="usePreset(preset.server, preset.source)" />
            }
            <p-button label="Своя настройка" [text]="true" size="small" (onClick)="open()" />
          </div>
          @if (source) { <a [href]="source" target="_blank" rel="noopener noreferrer">Документация подключения</a> }
          <button type="button" pButton [text]="true" (click)="registryOpen=!registryOpen" [attr.aria-expanded]="registryOpen">Поиск по реестру MCP</button>
          @if (registryOpen) { <sat-mcp-registry (pick)="useRegistryServer($event)" /> }
        }
        <div class="mode-switch" role="group" aria-label="Режим редактирования MCP">
          <p-button label="Форма" size="small" [severity]="jsonMode ? 'secondary' : 'primary'" [outlined]="jsonMode" (onClick)="setJsonMode(false)" />
          <p-button label="JSON" size="small" [severity]="jsonMode ? 'primary' : 'secondary'" [outlined]="!jsonMode" (onClick)="setJsonMode(true)" />
        </div>
        @if (jsonMode) {
          <label>Конфигурация MCP (JSON)
            <textarea pTextarea class="json-editor" rows="12" [ngModel]="jsonText" (ngModelChange)="onJsonInput($event)"
              spellcheck="false" aria-label="Конфигурация MCP в формате JSON"></textarea>
          </label>
          <small>Редактируйте одну настройку ProjectMcp целиком. Для секретов используйте шаблоны {{ '{env:NAME}' }} — значения передаются только на воркер.</small>
          @if (jsonError) { <p class="error-text" role="alert">{{jsonError}}</p> }
        } @else {
          <label>Имя MCP<input pInputText [(ngModel)]="name" placeholder="project-search" /></label>
          <label>Транспорт<p-select [(ngModel)]="transport" [options]="['stdio','HTTP']" ariaLabel="Транспорт MCP" appendTo="body" (onChange)="clearInventory()" /></label>
          @if (transport === 'stdio') {
            <label>Команда на воркере<input pInputText [(ngModel)]="command" (ngModelChange)="clearInventory()" placeholder="node" /></label>
            <label>Аргументы команды (массив JSON)<input pInputText [(ngModel)]="args" (ngModelChange)="clearInventory()" /></label>
            <label>Имена переменных окружения<input pInputText [(ngModel)]="envNames" (ngModelChange)="clearInventory()" placeholder="PROJECT_TOKEN" /></label>
          } @else {
            <label>URL сервера (Streamable HTTP)<input pInputText [(ngModel)]="url" (ngModelChange)="clearInventory()" placeholder="https://example.org/mcp" /></label>
            <div class="headers-section">
              <div class="row headers-head">
                <strong>HTTP-заголовки</strong>
                <p-button label="Добавить заголовок" icon="pi pi-plus" severity="secondary" size="small" [disabled]="headers.length >= maxHeaders" (onClick)="addHeader()" />
              </div>
              <small>Укажите литеральные значения или шаблоны {{ '{env:NAME}' }}, например <code>Authorization: Bearer {{ '{env:SERVICE_TOKEN}' }}</code>. Для секретов используйте шаблоны {{ '{env:NAME}' }}.</small>
              @for (header of headers; track $index) {
                <div class="header-row">
                  <input pInputText [(ngModel)]="header.name" (ngModelChange)="clearInventory()" placeholder="Имя заголовка (например, X-API-Key)" [attr.aria-label]="'Имя заголовка ' + ($index + 1)" />
                  <input pInputText [(ngModel)]="header.value" (ngModelChange)="clearInventory()" placeholder="Значение или шаблон {env:NAME}" [attr.aria-label]="'Значение заголовка ' + ($index + 1)" />
                  <p-button icon="pi pi-trash" severity="secondary" [text]="true" [ariaLabel]="'Удалить заголовок ' + ($index + 1)" (onClick)="removeHeader($index)" />
                </div>
              }
              @if (headerEnvVars.length) {
                <div class="secrets-section">
                  <strong>Переменные шаблонов заголовков</strong>
                  @for (envName of headerEnvVars; track envName) {
                    <div class="secret-item">
                      <label class="token-option">
                        <p-checkbox [ngModel]="isStoredSecret(envName)" (ngModelChange)="toggleStoredSecret(envName, $event)" [binary]="true" />
                        Хранить {{envName}} на воркере
                      </label>
                      <label>Значение {{ '{env:' + envName + '}' }} на воркере
                        <input type="password" autocomplete="new-password" pInputText
                          [ngModel]="headerSecrets[envName] || ''" (ngModelChange)="setHeaderSecret(envName, $event)"
                          [placeholder]="isStoredSecret(envName) ? 'Оставьте пустым, чтобы сохранить текущее значение на воркере' : 'Введите значение, чтобы сохранить на воркере'" />
                      </label>
                    </div>
                  }
                  <small>Нажмите «Получить инструменты с воркера», чтобы проверить и сохранить введённые секреты на воркере. Значения не сохраняются в настройках трекера.</small>
                </div>
              }
            </div>
            <label>Параметр URL для токена<input pInputText [(ngModel)]="queryTokenParameter" (ngModelChange)="clearInventory()" placeholder="Например, userToken для Penpot" /></label>
            <label class="token-option"><input type="checkbox" [(ngModel)]="storeToken" (ngModelChange)="clearInventory()" /> Хранить токен на воркере</label>
            @if (storeToken) {
              <label>Токен MCP<input type="password" autocomplete="new-password" pInputText [(ngModel)]="secret" (ngModelChange)="clearInventory()" /></label>
              <small>Нажмите «Получить инструменты с воркера», чтобы проверить и сохранить токен. При переносе на другой ПК введите токен заново.</small>
            }
            @if (!storeToken && queryTokenParameter.trim()) {
              <label>Имя переменной воркера для параметра URL<input pInputText [(ngModel)]="queryTokenEnv" (ngModelChange)="clearInventory()" placeholder="Например, PENPOT_MCP_TOKEN" /></label>
            }
            @if (!storeToken) {
              <label>Переменная воркера с bearer-токеном<input pInputText [(ngModel)]="tokenEnv" (ngModelChange)="clearInventory()" placeholder="Необязательно" /></label>
            }
          }
          <label>URI ресурса для проверки чтения (необязательно)
            <input pInputText [(ngModel)]="probeResourceUri" (ngModelChange)="clearInventory()" placeholder="project://status" />
          </label>
          <label class="token-option"><p-checkbox [(ngModel)]="required"  [binary]="true" /> Остановить этап, если подключение недоступно</label>
        }
        <p-button label="Получить инструменты с воркера" severity="secondary" [disabled]="!canDiscover || checking" [loading]="checking" (onClick)="discover()" />
        @if (!online) { <p>Воркер не подключён. Можно ввести имена инструментов вручную или добавить подключение и выбрать их позже.</p> }
        @else if (!canDiscover) { <p>Для запуска команды укажите папку проекта в разделе «Проект и проверки».</p> }
        @if (available.length) {
          <label>Разрешённые инструменты<p-multiSelect [options]="available" [ngModel]="selectedTools" (ngModelChange)="selectTools($event)" [filter]="true" appendTo="body" ariaLabel="Разрешённые инструменты MCP" /></label>
        } @else if (!jsonMode) {
          <label>Разрешённые инструменты через запятую<input pInputText [(ngModel)]="tools" /></label>
        }
        @if (message) { <p role="status">{{message}}</p> }
        @if (!tools.trim() && !original?.roles?.length) { <small>Назначить сервер роли можно после выбора инструментов.</small> }
        <p-button [label]="!tools.trim() && !original ? 'Добавить без инструментов' : 'Применить подключение'" [disabled]="checking" (onClick)="apply()" />
      </fieldset>
    </p-dialog>`,
  styles:[`header,.row{display:flex;align-items:center;gap:.7rem;flex-wrap:wrap} header,.headers-head{justify-content:space-between} h4,p{margin:.4rem 0} section>p,.row span{color:var(--p-text-muted-color)} fieldset,label,.headers-section,.secrets-section,.secret-item{display:grid;gap:.35rem} fieldset{border:0;padding:0;gap:.8rem;min-width:0} input:not([type=checkbox]),textarea{width:100%} .token-option{display:flex;align-items:center;gap:.45rem} .mode-switch{display:flex;gap:.4rem} .header-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.4fr) auto;gap:.4rem;align-items:center} .headers-section,.secrets-section{padding:.6rem;border:1px solid var(--p-content-border-color);border-radius:var(--p-content-border-radius)} .json-editor{font-family:monospace;font-size:.85rem} .error-text{color:var(--p-red-500,#dc2626);margin:0}`]
})
export class ProjectMcpComponent {
  readonly presets = MCP_PRESETS;
  readonly maxHeaders = MCP_MAX_HEADERS;
  source = '';
  registryOpen = false;
  @Input({required:true}) settings!: AutomationSettings;
  @Input() online = false;
  @Input({required:true}) probe!: (server: ProjectMcp, secrets?: string | Record<string, string>) => Promise<string[] | undefined>;
  editing = false;
  checking = false;
  original?: ProjectMcp;
  required = false;
  probeResourceUri = '';
  profileId = '';
  profileResults: Record<string, string> = {};
  probingProfile = '';

  get profileOptions() {
    return this.settings.agents.map(agent => ({
      id: agent.id,
      label: agentProfileName(agent, this.settings.agents) + ' · ' + agent.runner,
    }));
  }

  profileState(server: ProjectMcp): string {
    const agent = this.settings.agents.find(profile => profile.id === this.profileId);
    if (!agent || !server.roles?.includes(agent.role)) return 'Не назначен роли';
    if (!supportsProjectMcp(agent.runner)) return 'Несовместим с исполнителем';
    return 'Доступен для проверки';
  }

  async checkProfileMcp(server: ProjectMcp): Promise<void> {
    if (!this.online || this.probingProfile || this.profileState(server) !== 'Доступен для проверки') return;
    const key = this.profileId + ':' + server.name;
    this.probingProfile = server.name;
    try {
      this.profileResults[key] = await this.probe(server) ? 'Инструменты доступны' : 'Воркер не подтвердил подключение';
    } catch (error) {
      this.profileResults[key] = error instanceof Error ? error.message : 'Проверка подключения завершилась ошибкой.';
    } finally {
      this.probingProfile = '';
    }
  }
  name = ''; transport = 'stdio'; url = ''; tokenEnv = ''; command = ''; args = '[]'; envNames = ''; tools = ''; message = '';
  storeToken = false;
  secret = '';
  queryTokenParameter = '';
  queryTokenEnv = '';
  headers: McpHeader[] = [];
  storedSecrets: string[] = [];
  headerSecrets: Record<string, string> = {};
  jsonMode = false;
  jsonText = '';
  jsonError = '';
  available: string[] = [];
  selectedTools: string[] = [];

  get headerEnvVars(): string[] {
    const names: string[] = [];
    const seen = new Set<string>();
    for (const header of this.headers) {
      for (const envName of mcpTemplateEnvNames(header.value)) {
        if (envName !== MCP_WORKER_TOKEN_ENV && !seen.has(envName)) {
          seen.add(envName);
          names.push(envName);
        }
      }
    }
    return names;
  }

  get canDiscover(): boolean {
    if (!this.online) return false;
    if (this.jsonMode) {
      try {
        const parsed = JSON.parse(this.jsonText) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && 'url' in parsed && parsed.url !== undefined) return true;
      } catch {
        return true;
      }
      return !!this.settings.repositoryPath.trim();
    }
    return this.transport === 'HTTP' || !!this.settings.repositoryPath.trim();
  }

  addHeader(): void {
    if (this.headers.length >= MCP_MAX_HEADERS) return;
    this.headers = [...this.headers, { name: '', value: '' }];
    this.clearInventory();
  }

  removeHeader(index: number): void {
    this.headers = this.headers.filter((_, i) => i !== index);
    this.clearInventory();
  }

  isStoredSecret(envName: string): boolean {
    return this.storedSecrets.includes(envName);
  }

  toggleStoredSecret(envName: string, checked: boolean): void {
    if (checked) {
      if (!this.storedSecrets.includes(envName)) {
        this.storedSecrets = [...this.storedSecrets, envName];
      }
    } else {
      this.storedSecrets = this.storedSecrets.filter(item => item !== envName);
      delete this.headerSecrets[envName];
    }
    this.clearInventory();
  }

  setHeaderSecret(envName: string, value: string): void {
    this.headerSecrets = { ...this.headerSecrets, [envName]: value };
    if (value.trim() && !this.storedSecrets.includes(envName)) {
      this.storedSecrets = [...this.storedSecrets, envName];
    }
    this.clearInventory();
  }

  clearSecrets(): void {
    this.secret = '';
    this.headerSecrets = {};
  }

  useRegistryServer(server: ProjectMcp): void {
    this.usePreset(server);
    const requiredVars = mcpHeaderEnvNames(server);
    if (requiredVars.length) {
      this.message = `Настройте значения переменных на воркере (${requiredVars.join(', ')}) и нажмите «Получить инструменты с воркера».`;
      return;
    }
    if (this.canDiscover) void this.discover();
  }

  clearInventory(): void {
    this.available = [];
    this.message = '';
  }

  selectTools(names: string[]): void {
    this.selectedTools = names;
    this.tools = names.join(', ');
    if (this.jsonMode) {
      try {
        const parsed = JSON.parse(this.jsonText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          (parsed as Record<string, unknown>).tools = names;
          this.jsonText = JSON.stringify(parsed, null, 2);
        }
      } catch { /* keep user's invalid JSON intact */ }
    }
  }

  open(server?: ProjectMcp): void {
    this.original = server;
    this.usePreset(server);
    this.editing = true;
  }

  usePreset(server?: ProjectMcp, source = ''): void {
    this.source = source;
    this.registryOpen = false;
    this.jsonMode = false;
    this.jsonText = '';
    this.jsonError = '';
    this.clearSecrets();
    this.loadFormFromServer(server, false);
    this.available = [];
    this.message = '';
  }

  private loadFormFromServer(server?: ProjectMcp, preserveSecrets = true): void {
    this.required = server?.required === true;
    this.probeResourceUri = server?.probeResourceUri ?? '';
    this.name = server?.name ?? '';
    this.transport = server?.url !== undefined ? 'HTTP' : 'stdio';
    this.url = server?.url ?? '';
    this.tokenEnv = server?.url !== undefined ? server.bearerTokenEnvVar ?? '' : '';
    this.queryTokenParameter = server?.url !== undefined ? server.queryToken?.parameter ?? '' : '';
    this.queryTokenEnv = server?.url !== undefined ? server.queryToken?.envVar ?? '' : '';
    this.storeToken = [this.tokenEnv, this.queryTokenEnv].includes(MCP_WORKER_TOKEN_ENV);
    if (this.tokenEnv === MCP_WORKER_TOKEN_ENV) this.tokenEnv = '';
    if (this.queryTokenEnv === MCP_WORKER_TOKEN_ENV) this.queryTokenEnv = '';
    this.headers = server?.url !== undefined ? (server.headers ?? []).map(h => ({ name: h.name, value: h.value })) : [];
    this.storedSecrets = server?.url !== undefined ? [...(server.storedSecrets ?? [])] : [];
    if (!preserveSecrets) {
      this.clearSecrets();
    } else {
      if (!this.storeToken) this.secret = '';
      const activeEnv = new Set(this.headerEnvVars);
      const nextSecrets: Record<string, string> = {};
      for (const [k, v] of Object.entries(this.headerSecrets)) {
        if (activeEnv.has(k)) nextSecrets[k] = v;
      }
      this.headerSecrets = nextSecrets;
    }
    this.command = server?.command ?? '';
    this.args = JSON.stringify(server?.command !== undefined ? server.args : []);
    this.envNames = server?.command !== undefined ? server.envVars.join(', ') : '';
    this.selectedTools = [...(server?.tools ?? [])];
    this.tools = this.selectedTools.join(', ');
  }

  private buildDraftFromForm(): Record<string, unknown> {
    const common: Record<string, unknown> = {
      name: this.name.trim(),
      roles: this.original?.roles ?? [],
      tools: this.toolNames(),
      required: this.required,
      ...(this.probeResourceUri.trim() ? { probeResourceUri: this.probeResourceUri.trim() } : {}),
    };
    if (this.transport === 'HTTP') {
      const queryToken = this.queryTokenParameter.trim()
        ? { parameter: this.queryTokenParameter.trim(), envVar: this.storeToken ? MCP_WORKER_TOKEN_ENV : this.queryTokenEnv.trim() }
        : undefined;
      const bearer = this.storeToken ? (queryToken ? '' : MCP_WORKER_TOKEN_ENV) : this.tokenEnv.trim();
      const nonEmptyHeaders = this.headers
        .filter(h => h.name.trim() || h.value.trim())
        .map(h => ({ name: h.name.trim(), value: h.value }));
      const activeEnvVars = new Set(this.headerEnvVars);
      const stored = this.storedSecrets.filter(envName => activeEnvVars.has(envName));
      return {
        ...common,
        url: this.url.trim(),
        ...(bearer ? { bearerTokenEnvVar: bearer } : {}),
        ...(queryToken ? { queryToken } : {}),
        ...(nonEmptyHeaders.length ? { headers: nonEmptyHeaders } : {}),
        ...(stored.length ? { storedSecrets: stored } : {}),
      };
    }
    let args: unknown = [];
    try { args = JSON.parse(this.args); } catch { args = []; }
    return {
      ...common,
      command: this.command.trim(),
      args,
      envVars: this.envNames.split(/[\s,]+/).filter(Boolean),
    };
  }

  setJsonMode(enable: boolean): void {
    if (enable === this.jsonMode) return;
    if (enable) {
      this.jsonText = JSON.stringify(this.buildDraftFromForm(), null, 2);
      this.jsonError = '';
      this.jsonMode = true;
      this.message = '';
      return;
    }
    try {
      const parsed = this.parseJsonServer();
      this.loadFormFromServer(parsed, true);
      this.jsonError = '';
      this.jsonMode = false;
      this.message = '';
    } catch (error) {
      this.jsonError = error instanceof Error ? error.message : String(error);
    }
  }

  onJsonInput(text: string): void {
    this.jsonText = text;
    this.jsonError = '';
    this.clearInventory();
  }

  toolNames(): string[] { return this.tools.split(/[\s,]+/).filter(Boolean); }

  private parseJsonServer(): ProjectMcp {
    let parsed: unknown;
    try {
      parsed = JSON.parse(this.jsonText);
    } catch {
      throw new Error('Некорректный JSON: проверьте синтаксис.');
    }
    return this.validateServer(parsed);
  }

  private validateServer(candidate: unknown): ProjectMcp {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new Error('Конфигурация MCP должна быть JSON-объектом.');
    }
    const v = candidate as Record<string, unknown>;
    if (typeof v.name !== 'string' || !/^[A-Za-z][\w-]*$/.test(v.name) || ['codegraph', 'simple-ai-tracker'].includes(v.name)) {
      throw new Error('Укажите имя MCP без пробелов, например penpot-design.');
    }
    if (v.url !== undefined) {
      if (typeof v.url !== 'string' || !URL.canParse(v.url)) {
        throw new Error('Укажите корректный URL сервера (https:// или http://localhost).');
      }
      const parsedUrl = new URL(v.url);
      if (parsedUrl.search) {
        throw new Error('Введите URL без параметров. Для токена укажите параметр URL и имя переменной воркера в отдельных полях.');
      }
      const queryToken = v.queryToken as Record<string, unknown> | undefined;
      const envChecks = [queryToken?.envVar, v.bearerTokenEnvVar];
      if (envChecks.some(env => env !== undefined && (typeof env !== 'string' || !ENV_NAME_RE.test(env)))) {
        throw new Error('Укажите имя переменной воркера без знака равенства и значения токена.');
      }
      if (v.headers !== undefined) {
        if (!Array.isArray(v.headers)) throw new Error('Поле headers должно быть массивом объектов { name, value }.');
        if (v.headers.length > MCP_MAX_HEADERS) throw new Error(`Допускается не более ${MCP_MAX_HEADERS} HTTP-заголовков.`);
        const seen = new Set<string>();
        for (const item of v.headers) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new Error('Каждый HTTP-заголовок должен быть объектом с полями name и value.');
          }
          const rec = item as Record<string, unknown>;
          const keys = Object.keys(rec);
          if (keys.length !== 2 || !('name' in rec) || !('value' in rec)) {
            throw new Error('Заголовок должен содержать только поля name и value.');
          }
          const headerName = rec.name;
          const headerValue = rec.value;
          if (typeof headerName !== 'string' || !headerName.length || headerName.length > MCP_MAX_HEADER_NAME_LENGTH || !HEADER_NAME_RE.test(headerName)) {
            throw new Error('Некорректное имя HTTP-заголовка.');
          }
          const lower = headerName.toLowerCase();
          if (MCP_RESERVED_HEADERS.has(lower)) {
            throw new Error(`Заголовок ${headerName} зарезервирован и не может быть задан вручную.`);
          }
          if (seen.has(lower)) {
            throw new Error(`Дублирующийся HTTP-заголовок: ${headerName}.`);
          }
          if (v.bearerTokenEnvVar !== undefined && lower === 'authorization') {
            throw new Error('Заголовок Authorization конфликтует с полем bearer-токена. Используйте только один способ.');
          }
          seen.add(lower);
          if (typeof headerValue !== 'string' || !headerValue.trim()) {
            throw new Error(`Укажите значение для HTTP-заголовка ${headerName}.`);
          }
          if (headerValue.length > MCP_MAX_HEADER_VALUE_LENGTH) {
            throw new Error(`Значение HTTP-заголовка ${headerName} превышает допустимую длину.`);
          }
          if (CONTROL_CHAR_RE.test(headerValue)) {
            throw new Error(`Заголовок ${headerName} содержит недопустимые управляющие символы или перенос строки.`);
          }
          if (!validHeaderTemplate(headerValue)) {
            throw new Error(`Некорректный шаблон переменной в заголовке ${headerName}. Используйте формат {env:NAME}.`);
          }
        }
      }
      if (v.storedSecrets !== undefined) {
        if (!Array.isArray(v.storedSecrets) || v.storedSecrets.some(s => typeof s !== 'string' || !ENV_NAME_RE.test(s))) {
          throw new Error('Поле storedSecrets должно содержать корректные имена переменных окружения.');
        }
      }
    }
    if (!validMcp(candidate)) {
      throw new Error('Проверьте имя, адрес или команду, аргументы, заголовки и имена переменных.');
    }
    if (this.settings.mcpServers?.some(s => s !== this.original && s.name === candidate.name)) {
      throw new Error('Это имя MCP уже используется.');
    }
    return candidate;
  }

  private value(): ProjectMcp {
    if (this.jsonMode) {
      try {
        const parsed = this.parseJsonServer();
        this.jsonError = '';
        return parsed;
      } catch (error) {
        this.jsonError = error instanceof Error ? error.message : String(error);
        throw error;
      }
    }
    if (this.transport === 'stdio') {
      try { JSON.parse(this.args); } catch { throw new Error('Аргументы должны быть массивом строк JSON.'); }
    }
    return this.validateServer(this.buildDraftFromForm());
  }

  private collectProbeSecrets(server: ProjectMcp): string | Record<string, string> | undefined {
    if (server.url === undefined) return undefined;
    const named: Record<string, string> = {};
    for (const envName of server.storedSecrets ?? []) {
      const value = this.headerSecrets[envName]?.trim();
      if (value) named[envName] = value;
    }
    const legacyToken = !this.jsonMode && this.storeToken ? this.secret.trim() : '';
    if (Object.keys(named).length > 0) {
      if (legacyToken) named[MCP_WORKER_TOKEN_ENV] = legacyToken;
      return named;
    }
    return legacyToken || undefined;
  }

  async discover(): Promise<void> {
    this.message = ''; this.checking = true;
    try {
      const server = this.value();
      const secrets = this.collectProbeSecrets(server);
      const available = await this.probe({ ...server, tools: [] }, secrets);
      if (available) this.clearSecrets();
      this.available = available ?? [];
      this.message = available?.length ? 'Выберите инструменты, которые будут доступны агенту.'
        : available ? 'Сервер вернул пустой список инструментов.' : 'Воркер не подтвердил подключение.';
      if (available) {
        const currentTools = this.jsonMode ? server.tools : this.toolNames();
        this.selectTools(currentTools.filter(name => available.includes(name)));
      }
    } catch (e) { this.message = e instanceof Error ? e.message : String(e); }
    finally { this.checking = false; }
  }

  apply(): void {
    try {
      if (!this.jsonMode && this.transport === 'HTTP') {
        if (this.storeToken && this.secret.trim()) {
          throw new Error('Сначала нажмите «Получить инструменты с воркера», чтобы проверить и сохранить токен.');
        }
        if (this.headerEnvVars.some(env => this.isStoredSecret(env) && !!this.headerSecrets[env]?.trim())) {
          throw new Error('Сначала нажмите «Получить инструменты с воркера», чтобы проверить и сохранить секреты.');
        }
      }
      const server = this.value();
      if (!server.tools.length && server.roles?.length) throw new Error('Сервер назначен ролям. Выберите для них инструменты или снимите назначение в разделе «Команда агентов».');
      const current = this.settings.mcpServers ?? [];
      this.settings.mcpServers = this.original ? current.map(s => s === this.original ? server : s) : [...current,server];
      this.profileResults = {};
      this.clearSecrets();
      this.editing = false;
    } catch (e) { this.message = e instanceof Error ? e.message : String(e); }
  }
  disconnect(name:string): void { this.settings.mcpServers = this.settings.mcpServers?.filter(s => s.name !== name); }
}
