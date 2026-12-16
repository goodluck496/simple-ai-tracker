import { McpUsageTracker } from '../automation/mcp-usage.js';
import { SkillUsageTracker } from '../automation/skill-usage.js';
import { ensureAccessSchema } from '../automation/usage-journal.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { loadConfig, type TrackerConfig } from './config.js';
import type { Logger } from './logger.js';
import { PostgresDatabase } from '../db/postgres-database.js';
import { NodeSqliteDatabase } from '../db/node-sqlite-database.js';
import { MigrationRunner } from '../db/migration-runner.js';
import { createRepositories } from '../db/repositories/index.js';
import type { SqlDatabase } from '../db/sql-database.js';
import type { Repositories } from '../domain/ports.js';
import { TaskService, systemClock } from '../services/task-service.js';
import { ContextService } from '../services/context-service.js';
import { TagService } from '../services/tag-service.js';
import { InstructionsService } from '../services/instructions-service.js';
import { VerificationService } from '../services/verification-service.js';
import { BackupService } from '../services/backup-service.js';
import { ImageService } from '../services/image-service.js';
import { TrackerError } from './errors.js';
import type { ContainerOptions } from '../bootstrap/container.js';
import { AutomationService } from '../automation/automation-service.js';
import { SkillLibrary } from '../automation/skill-library.js';
import { ProjectTeamSettings } from '../automation/base-team.js';
import { AgentRunRepository } from '../automation/run-repository.js';
import { ImprovementService } from '../automation/improvement-service.js';
import { isWorkspaceBackground, type WorkspaceBackground } from '../../../shared/workspace-background.js';

/** Одно пространство: имя, файл БД, каталог бэкапов. */
export interface WorkspaceInfo {
  readonly name: string;
  readonly label: string;
  readonly background?: WorkspaceBackground;
  readonly createdAt: string;
  readonly dbPath: string;
  readonly backupDir: string;
}

/** Реестр пространств — хранится в data/workspaces.json. */
interface WorkspaceRegistry {
  workspaces: WorkspaceInfo[];
  current: string;
}

const REGISTRY_FILENAME = 'workspaces.json';
const WORKSPACE_NAME_RE = /^[a-z0-9][a-z0-9-_]{0,49}$/i;

/**
 * WorkspaceManager — переключает активную БД на лету,
 * не требуя рестарта сервера. Каждое пространство — отдельный файл SQLite.
 *
 * Архитектура: manager владеет "текущим контейнером" и может
 * пересобрать его при смене пространства, сохранив HTTP-сервер.
 */
export class WorkspaceManager {
  private registry: WorkspaceRegistry;
  private activeContainer!: ActiveContainer;
  private readonly scope = new AsyncLocalStorage<ActiveContainer>();
  private readonly containers = new Map<string, ActiveContainer>();
  private readonly dataDir: string;
  private readonly appRoot: string;
  private readonly baseConfig: TrackerConfig;
  private readonly logger: Logger;

  constructor(config: TrackerConfig, logger: Logger, private readonly options: ContainerOptions = {}) {
    this.dataDir = path.join(config.appRoot, 'data');
    this.appRoot = config.appRoot;
    this.baseConfig = config;
    this.logger = logger;

    // Ensure data directory exists
    if (config.dbPath !== ':memory:') fs.mkdirSync(this.dataDir, { recursive: true });

    if (config.dbPath !== ':memory:' && !this.postgres && fs.existsSync(path.join(this.dataDir, '.postgres'))
        && path.resolve(config.dbPath) === path.resolve(this.dataDir,'tracker.db')) {
      throw new Error('This data directory has moved to PostgreSQL. Start the Docker stack or use another SAT_HOME.');
    }
    this.registry = this.loadRegistry();
    this.registry.current = config.dbPath === ':memory:' ? 'default' : process.env.SAT_WORKSPACE ?? 'default';
    if (!this.registry.workspaces.some((workspace) => workspace.name === this.registry.current)) {
      throw new TrackerError('WORKSPACE_NOT_FOUND', 'Configured SAT_WORKSPACE does not exist.');
    }
  }

  public async initialize(): Promise<void> {
    this.activeContainer = (await this.buildContainer(this.registry.current));
    this.containers.set(this.registry.current, this.activeContainer);
  }

  /** Текущее активное пространство. */
  get currentName(): string {
    return this.registry.current;
  }

  /** Текущий контейнер (службы + БД). */
  get active(): ActiveContainer {
    return this.scope.getStore() ?? this.activeContainer;
  }

  /** Pin an asynchronous request to one workspace for its entire lifetime. */
  public async within<T>(name: string, action: () => T): Promise<T> {
    this.get(name);
    let container = this.containers.get(name);
    if (!container) {
      container = (await this.buildContainer(name));
      this.containers.set(name, container);
    }
    const prefix = await container.repos.meta.get('id_prefix');
    if (prefix) Object.assign(container.config, {idPrefix: prefix});
    return this.scope.run(container, action);
  }

  /** Список всех пространств. */
  list(): WorkspaceInfo[] {
    this.refreshRegistry();
    return [...this.registry.workspaces];
  }

  /** Получить информацию о конкретном пространстве. */
  get(name: string): WorkspaceInfo {
    this.refreshRegistry();
    const ws = this.registry.workspaces.find((w) => w.name === name);
    if (!ws) throw new TrackerError('WORKSPACE_NOT_FOUND', `Пространство "${name}" не найдено.`);
    return ws;
  }

  /** Создать новое пространство (БД создаётся при первом обращении). */
  async create(name: string, label?: string, idPrefix = this.baseConfig.idPrefix): Promise<WorkspaceInfo> {
    this.refreshRegistry();
    const prefix = this.validatePrefix(idPrefix);
    if (typeof name !== 'string' || (label !== undefined && typeof label !== 'string')) {
      throw new TrackerError('VALIDATION_FAILED', 'Workspace name and label must be strings.');
    }
    const normalizedName = this.normalizeName(name);
    if (this.registry.workspaces.some((w) => w.name === normalizedName)) {
      throw new TrackerError('WORKSPACE_EXISTS', `Пространство "${normalizedName}" уже существует.`);
    }

    const ws: WorkspaceInfo = {
      name: normalizedName,
      label: label?.trim() || normalizedName,
      createdAt: new Date().toISOString(),
      dbPath: path.join(this.dataDir, `${normalizedName}.db`),
      backupDir: path.join(this.dataDir, normalizedName, 'backups'),
    };

    if (fs.existsSync(ws.dbPath)) {
      throw new TrackerError('CONFLICT', 'Workspace files already exist; choose another name.');
    }

    // Create the DB file immediately (runs migrations)
    await this.openWorkspaceDb(ws, prefix);
    this.registry.workspaces.push(ws);
    this.saveRegistry();

    this.logger.info('Пространство создано', { name: normalizedName, db: ws.dbPath });
    return ws;
  }

  /** Rename the display label without changing task/worker/storage identity. */
  public async renameLabel(name: string, label: string, idPrefix?: string, background?: WorkspaceBackground | null): Promise<WorkspaceInfo> {
    const current = this.get(name);
    const prefix = idPrefix === undefined ? undefined : this.validatePrefix(idPrefix);
    if (typeof label !== 'string' || !label.trim() || label.trim().length > 100 || /[\u0000-\u001f\u007f]/.test(label)) {
      throw new TrackerError('VALIDATION_FAILED', 'Название пространства: от 1 до 100 символов без управляющих символов.');
    }
    if (background !== undefined && background !== null && !isWorkspaceBackground(background)) {
      throw new TrackerError('VALIDATION_FAILED', 'Выберите фон из списка.');
    }
    const renamed = { ...current, label: label.trim(), ...(background !== undefined ? { background: background ?? undefined } : {}) };
    this.registry.workspaces = this.registry.workspaces.map(ws => ws.name === name ? renamed : ws);
    this.saveRegistry();
    if (prefix !== undefined) await this.within(name, async () => {
      await this.active.repos.meta.set('id_prefix', prefix);
      Object.assign(this.active.config, {idPrefix: prefix});
    });
    return renamed;
  }

  public async prefix(name: string): Promise<string> { return await this.within(name, () => this.active.config.idPrefix); }

  private validatePrefix(value: string): string {
    if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,19}$/.test(value.trim())) {
      throw new TrackerError('VALIDATION_FAILED', 'Префикс: 1–20 латинских букв, цифр или _, начиная с буквы.');
    }
    return value.trim().toUpperCase();
  }

  /** Переключить активное пространство. */
  async activate(name: string): Promise<WorkspaceInfo> {
    const ws = this.get(name);
    if (name === this.registry.current) return ws;

    this.logger.info('Переключение пространства', { from: this.registry.current, to: name });

    const next = this.containers.get(name) ?? (await this.buildContainer(name));
    this.containers.set(name, next);
    this.registry.current = name;
    this.saveRegistry();
    this.activeContainer = next;

    return ws;
  }

  /** Удалить пространство (нельзя удалить текущее или default). */
  remove(name: string): void {
    if (name === 'default') {
      throw new TrackerError('WORKSPACE_PROTECTED', 'Пространство "default" нельзя удалить.');
    }
    if (name === this.registry.current) {
      throw new TrackerError('WORKSPACE_ACTIVE', 'Невозможно удалить активное пространство. Сначала переключитесь на другое.');
    }
    this.get(name); // throws if not found
    if (this.containers.has(name)) {
      throw new TrackerError('CONFLICT', 'Workspace is open. Restart the service before removing it.');
    }

    this.registry.workspaces = this.registry.workspaces.filter((w) => w.name !== name);
    this.saveRegistry();

    this.logger.info('Пространство удалено', { name });
  }

  /** Пересобрать текущий контейнер (например, после смену workspace извне). */
  async rebuild(): Promise<void> {
    await this.activeContainer.close();
    this.activeContainer = (await this.buildContainer(this.registry.current));
    this.containers.set(this.registry.current, this.activeContainer);
  }

  async close(): Promise<void> {
    for (const container of this.containers.values()) await container.close();
    this.containers.clear();
  }

  // ──────────────────────────────────────────────

  private normalizeName(name: string): string {
    const trimmed = name.trim().toLowerCase().replace(/\s+/g, '-');
    if (!WORKSPACE_NAME_RE.test(trimmed)) {
      throw new TrackerError('VALIDATION_FAILED', 'Имя пространства: 1-50 символов, латиница, цифры, дефис, подчёркивание. Не может начинаться со спецсимвола.');
    }
    return trimmed;
  }

  private get postgres() {
    return process.env.SAT_DB_DRIVER === 'postgres' && this.baseConfig.dbPath !== ':memory:';
  }

  private dbPathFor(workspaceName: string): string {
    // "default" → data/tracker.db (legacy compatibility)
    if (workspaceName === 'default') {
      return this.baseConfig.dbPath;
    }
    return path.join(this.dataDir, `${workspaceName}.db`);
  }

  private backupDirFor(workspaceName: string): string {
    if (workspaceName === 'default') {
      return this.baseConfig.backupDir;
    }
    return path.join(this.dataDir, workspaceName, 'backups');
  }

  /** Open the workspace DB (creates file + runs migrations if needed). */
  private async openWorkspaceDb(ws: WorkspaceInfo, prefix: string): Promise<void> {
    const db = this.postgres ? await PostgresDatabase.open(ws.name, true) : new NodeSqliteDatabase({ file: ws.dbPath });
    try {
      await new MigrationRunner(db, this.logger).run();
      await createRepositories(db).meta.set('id_prefix', prefix);
    } finally { await db.close(); }
  }

  /** Build all services against a specific workspace's DB. */
  private async buildContainer(workspaceName: string): Promise<ActiveContainer> {
    const dbPath = this.dbPathFor(workspaceName);
    const backupDir = this.backupDirFor(workspaceName);

    const config: TrackerConfig = {
      ...this.baseConfig,
      dbPath,
      backupDir,
      imagesDir: workspaceName === 'default' ? this.baseConfig.imagesDir : path.join(this.dataDir, workspaceName, 'images'),
    };

    const db = workspaceName === 'default' && this.options.db
      ? this.options.db : this.postgres ? await PostgresDatabase.open(workspaceName) : new NodeSqliteDatabase({ file: config.dbPath });
    if (!this.options.skipMigrations) await new MigrationRunner(db, this.logger).run();

    const repos = createRepositories(db);
    if (!this.options.skipMigrations && !this.postgres) {
      await new McpUsageTracker(db).ensureSchema();
      await new SkillUsageTracker(db).ensureSchema();
      await ensureAccessSchema(db);
    }

    // Preserve ID prefix per workspace
    await db.transaction(async () => {
      if (!(await repos.meta.get('id_prefix'))) {
        // Legacy databases may already contain project IDs but no prefix metadata.
        const first = (await repos.taskQueries.listSummaries({ limit: 1 }))[0];
        const existing = first?.id.match(/^(.+)-\d+$/)?.[1];
        await repos.meta.set('id_prefix', existing ?? this.baseConfig.idPrefix);
      }
    });
    // Other API/MCP/worker processes may change this setting while we stay open.
    const finalConfig: TrackerConfig = { ...config, idPrefix: (await repos.meta.get('id_prefix')) ?? config.idPrefix };
    if (!(await repos.meta.get('created_at'))) {
      await repos.meta.set('created_at', systemClock.now());
    }

    const clock = this.options.clock ?? systemClock;
    const taskService = new TaskService({ db, config: finalConfig, repos, clock, logger: this.logger, searchIndexing: this.options.searchIndexing });
    const contextService = new ContextService(taskService);
    const tagService = new TagService(repos, clock);
    const instructionsService = new InstructionsService(this.appRoot, this.logger);
    const verificationService = new VerificationService(finalConfig, repos, taskService);
    const backupService = new BackupService(finalConfig, db, clock, this.logger);
    const imageService = new ImageService(finalConfig, this.logger);
    const runs = new AgentRunRepository(db);
    const common = workspaceName === 'default' ? { db, repos } : (await this.within('default', () => this.active));
    const shared = () => common;
    const library = new SkillLibrary(shared);
    const projectTeam = new ProjectTeamSettings(repos.meta, shared);
    const improvements = new ImprovementService(runs, taskService, workspaceName, async () => (await projectTeam.read()).settings.improvementFeatureId);
    const automationService = new AutomationService(runs, repos, taskService, clock, workspaceName, imageService, improvements, library, projectTeam);
    taskService.onQuestionsAnswered = async (taskId) => await automationService.handleQuestionsAnswered(taskId);
    taskService.onTaskChanged = async (taskId, reason) => await automationService.handleTaskChanged(taskId, reason);

    return {
      config: finalConfig,
      db,
      repos,
      taskService,
      contextService,
      tagService,
      instructionsService,
      verificationService,
      backupService,
      imageService,
      automationService,
      close: async () => await db.close(),
    };
  }

  private registryPath(): string {
    return path.join(this.dataDir, REGISTRY_FILENAME);
  }

  private refreshRegistry(): void {
    if (this.baseConfig.dbPath === ':memory:') return;
    const current = this.registry.current;
    this.registry = this.loadRegistry();
    this.registry.current = current;
  }

  private loadRegistry(): WorkspaceRegistry {
    const filePath = this.registryPath();
    if (this.baseConfig.dbPath !== ':memory:' && fs.existsSync(filePath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as WorkspaceRegistry;
        if (raw.workspaces?.length && raw.current) return raw;
      } catch {
        throw new TrackerError('INTERNAL', 'Cannot read workspace registry; refusing to replace existing project configuration.');
      }
      throw new TrackerError('INTERNAL', 'Invalid workspace registry; refusing to replace existing project configuration.');
    }

    // Bootstrap: create "default" workspace
    const defaultWs: WorkspaceInfo = {
      name: 'default',
      label: 'Default',
      createdAt: new Date().toISOString(),
      dbPath: this.baseConfig.dbPath,
      backupDir: this.baseConfig.backupDir,
    };

    const registry: WorkspaceRegistry = { workspaces: [defaultWs], current: 'default' };
    this.saveRegistry(registry);
    return registry;
  }

  private saveRegistry(registry?: WorkspaceRegistry): void {
    if (this.baseConfig.dbPath === ':memory:') return;
    const data = registry ?? this.registry;
    fs.mkdirSync(this.dataDir, { recursive: true });
    const temporary = `${this.registryPath()}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(data, null, 2), 'utf8');
      fs.renameSync(temporary, this.registryPath());
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
}

/** Активный контейнер пространств: все сервисы + БД, собранные на лету. */
export interface ActiveContainer {
  readonly automationService: AutomationService;
  readonly config: TrackerConfig;
  readonly db: SqlDatabase;
  readonly repos: Repositories;
  readonly taskService: TaskService;
  readonly contextService: ContextService;
  readonly tagService: TagService;
  readonly instructionsService: InstructionsService;
  readonly verificationService: VerificationService;
  readonly backupService: BackupService;
  readonly imageService: ImageService;
  close(): Promise<void>;
}
