import { Component, Input } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CheckboxModule } from 'primeng/checkbox';
import { ButtonModule } from 'primeng/button';
import { DialogModule } from 'primeng/dialog';
import { InputTextModule } from 'primeng/inputtext';
import { MultiSelectModule } from 'primeng/multiselect';
import { SelectModule } from 'primeng/select';
import type { AutomationSettings } from '../../../../../shared/automation/contracts';
import { MCP_WORKER_TOKEN_ENV, supportsProjectMcp, validMcp, type ProjectMcp } from '../../../../../shared/automation/project-mcp';
import { agentProfileName } from '../../../../../shared/automation/team-profiles';
import { MCP_PRESETS } from '../../../../../shared/automation/mcp-catalog';
import { McpRegistryComponent } from './mcp-registry.component';

@Component({ selector:'sat-project-mcp', standalone:true, imports:[FormsModule,CheckboxModule,ButtonModule,DialogModule,InputTextModule,MultiSelectModule,SelectModule,McpRegistryComponent],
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
          <span>{{ server.required === false ? 'Необязательный' : 'Обязательный' }}</span>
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
    <p-dialog header="Подключение MCP" [(visible)]="editing" [modal]="true" appendTo="body" (onHide)="secret = ''" [closable]="!checking" [closeOnEscape]="!checking" [style]="{width:'36rem',maxWidth:'95vw'}">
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
        <label>Имя MCP<input pInputText [(ngModel)]="name" placeholder="project-search" /></label>
        <label>Транспорт<p-select [(ngModel)]="transport" [options]="['stdio','HTTP']" ariaLabel="Транспорт MCP" appendTo="body" (onChange)="clearInventory()" /></label>
        @if (transport === 'stdio') {
          <label>Команда на воркере<input pInputText [(ngModel)]="command" (ngModelChange)="clearInventory()" placeholder="node" /></label>
          <label>Аргументы команды (массив JSON)<input pInputText [(ngModel)]="args" (ngModelChange)="clearInventory()" /></label>
          <label>Имена переменных окружения<input pInputText [(ngModel)]="envNames" (ngModelChange)="clearInventory()" placeholder="PROJECT_TOKEN" /></label>
        } @else {
          <label>URL сервера (Streamable HTTP)<input pInputText [(ngModel)]="url" (ngModelChange)="clearInventory()" placeholder="https://example.org/mcp" /></label>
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
        <p-button label="Получить инструменты с воркера" severity="secondary" [disabled]="!canDiscover || checking" [loading]="checking" (onClick)="discover()" />
        @if (!online) { <p>Воркер не подключён. Можно ввести имена инструментов вручную или добавить подключение и выбрать их позже.</p> }
        @else if (!canDiscover) { <p>Для запуска команды укажите папку проекта в разделе «Проект и проверки».</p> }
        @if (available.length) {
          <label>Разрешённые инструменты<p-multiSelect [options]="available" [ngModel]="selectedTools" (ngModelChange)="selectTools($event)" [filter]="true" appendTo="body" ariaLabel="Разрешённые инструменты MCP" /></label>
        } @else {
          <label>Разрешённые инструменты через запятую<input pInputText [(ngModel)]="tools" /></label>
        }
        @if (message) { <p role="status">{{message}}</p> }
        @if (!tools.trim() && !original?.roles?.length) { <small>Назначить сервер роли можно после выбора инструментов.</small> }
        <p-button [label]="!tools.trim() && !original ? 'Добавить без инструментов' : 'Применить подключение'" [disabled]="checking" (onClick)="apply()" />
      </fieldset>
    </p-dialog>`,
  styles:[`header,.row{display:flex;align-items:center;gap:.7rem;flex-wrap:wrap} header{justify-content:space-between} h4,p{margin:.4rem 0} section>p,.row span{color:var(--p-text-muted-color)} fieldset,label{display:grid;gap:.35rem} fieldset{border:0;padding:0;gap:.8rem;min-width:0} input:not([type=checkbox]){width:100%} .token-option{display:flex;align-items:center}`]
})
export class ProjectMcpComponent {
  readonly presets = MCP_PRESETS;
  source = '';
  registryOpen = false;
  @Input({required:true}) settings!: AutomationSettings;
  @Input() online = false;
  @Input({required:true}) probe!: (server:ProjectMcp, token?: string) => Promise<string[] | undefined>;
  editing = false;
  checking = false;
  original?: ProjectMcp;
  required = true;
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
  available: string[] = [];
  selectedTools: string[] = [];
  get canDiscover(): boolean { return this.online && (this.transport === 'HTTP' || !!this.settings.repositoryPath.trim()); }
  useRegistryServer(server: ProjectMcp): void {
    this.usePreset(server);
    if (this.canDiscover) void this.discover();
  }
  clearInventory(): void {
    this.available = [];
    this.message = '';
  }
  selectTools(names: string[]): void {
    this.selectedTools = names;
    this.tools = names.join(', ');
  }
  open(server?: ProjectMcp): void {
    this.original = server;
    this.usePreset(server);
    this.editing = true;
  }
  usePreset(server?: ProjectMcp, source = ''): void {
    this.source = source;
    this.registryOpen = false;
    this.required = server?.required !== false;
    this.probeResourceUri = server?.probeResourceUri ?? '';
    this.name = server?.name ?? ''; this.transport = server?.url ? 'HTTP' : 'stdio';
    this.url = server?.url ?? ''; this.tokenEnv = server?.url !== undefined ? server.bearerTokenEnvVar ?? '' : '';
    this.queryTokenParameter = server?.url !== undefined ? server.queryToken?.parameter ?? '' : '';
    this.queryTokenEnv = server?.url !== undefined ? server.queryToken?.envVar ?? '' : '';
    this.storeToken = [this.tokenEnv, this.queryTokenEnv].includes(MCP_WORKER_TOKEN_ENV);
    if (this.tokenEnv === MCP_WORKER_TOKEN_ENV) this.tokenEnv = '';
    if (this.queryTokenEnv === MCP_WORKER_TOKEN_ENV) this.queryTokenEnv = '';
    this.secret = '';
    this.command = server?.command ?? ''; this.args = JSON.stringify(server?.command !== undefined ? server.args : []);
    this.envNames = server?.command !== undefined ? server.envVars.join(', ') : '';
    this.selectTools(server?.tools ?? []);
    this.available = []; this.message = '';
  }
  toolNames(): string[] { return this.tools.split(/[\s,]+/).filter(Boolean); }
  private value(): ProjectMcp {
    const common = {name:this.name.trim(),roles:this.original?.roles ?? [],tools:this.toolNames(),
      ...(this.required ? {} : {required:false}),
      ...(this.probeResourceUri.trim() ? {probeResourceUri:this.probeResourceUri.trim()} : {})};
    if (!/^[A-Za-z][\w-]*$/.test(common.name)) throw new Error('Укажите имя MCP без пробелов, например penpot-design.');
    const queryToken = this.queryTokenParameter.trim()
      ? { parameter: this.queryTokenParameter.trim(), envVar: this.storeToken ? MCP_WORKER_TOKEN_ENV : this.queryTokenEnv.trim() }
      : undefined;
    const bearer = this.storeToken ? (queryToken ? '' : MCP_WORKER_TOKEN_ENV) : this.tokenEnv.trim();
    if (this.transport === 'HTTP') {
      if (URL.canParse(this.url.trim()) && new URL(this.url.trim()).search) {
        throw new Error('Введите URL без параметров. Для токена укажите параметр URL и имя переменной воркера в отдельных полях.');
      }
      const names = [queryToken?.envVar, bearer || undefined];
      if (names.some(name => name !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
        throw new Error('Укажите имя переменной воркера без знака равенства и значения токена.');
      }
    }
    let args: unknown = [];
    if (this.transport === 'stdio') {
      try { args = JSON.parse(this.args); } catch { throw new Error('Аргументы должны быть массивом строк JSON.'); }
    }
    const server = this.transport === 'HTTP'
      ? {...common,url:this.url.trim(),...(bearer ? {bearerTokenEnvVar:bearer} : {}), ...(queryToken ? {queryToken} : {})}
      : {...common,command:this.command.trim(),args,envVars:this.envNames.split(/[\s,]+/).filter(Boolean)};
    if (!validMcp(server)) throw new Error('Проверьте имя, адрес или команду, аргументы и имена переменных.');
    if (this.settings.mcpServers?.some(s => s !== this.original && s.name === server.name)) throw new Error('Это имя MCP уже используется.');
    return server;
  }
  async discover(): Promise<void> {
    this.message = ''; this.checking = true;
    try {
      const available = await this.probe({...this.value(),tools:[]}, this.storeToken && this.transport === 'HTTP' ? this.secret.trim() || undefined : undefined);
      if (available) this.secret = '';
      this.available = available ?? [];
      this.message = available?.length ? 'Выберите инструменты, которые будут доступны агенту.'
        : available ? 'Сервер вернул пустой список инструментов.' : 'Воркер не подтвердил подключение.';
      if (available) this.selectTools(this.toolNames().filter(name => available.includes(name)));
    } catch (e) { this.message = e instanceof Error ? e.message : String(e); }
    finally { this.checking = false; }
  }
  apply(): void {
    try {
      if (this.transport === 'HTTP' && this.storeToken && this.secret.trim()) {
        throw new Error('Сначала нажмите «Получить инструменты с воркера», чтобы проверить и сохранить токен.');
      }
      const server = this.value();
      if (!server.tools.length && server.roles?.length) throw new Error('Сервер назначен ролям. Выберите для них инструменты или снимите назначение в разделе «Команда агентов».');
      const current = this.settings.mcpServers ?? [];
      this.settings.mcpServers = this.original ? current.map(s => s === this.original ? server : s) : [...current,server];
      this.profileResults = {};
      this.editing = false;
    } catch (e) { this.message = e instanceof Error ? e.message : String(e); }
  }
  disconnect(name:string): void { this.settings.mcpServers = this.settings.mcpServers?.filter(s => s.name !== name); }
}
