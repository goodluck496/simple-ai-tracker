import path from 'node:path';
import { ExecutionScope } from './execution-scope.js';

const PREPARED_ENV = Symbol('sat.preparedEnv');

const BASE_ALLOWLIST: ReadonlyMap<string, string> = new Map([
  ['PATH', 'PATH'],
  ['SYSTEMROOT', 'SystemRoot'],
  ['USERPROFILE', 'USERPROFILE'],
  ['HOME', 'HOME'],
  ['TEMP', 'TEMP'],
  ['TMP', 'TMP'],
  ['LANG', 'LANG'],
]);

const WINDOWS_LOOKUP_ALLOWLIST: ReadonlyMap<string, string> = new Map([
  ['COMSPEC', 'ComSpec'],
  ['PATHEXT', 'PATHEXT'],
  ['WINDIR', 'WINDIR'],
  ['SYSTEMDRIVE', 'SystemDrive'],
]);

const APP_DATA_ALLOWLIST: ReadonlyMap<string, string> = new Map([
  ['APPDATA', 'APPDATA'],
  ['LOCALAPPDATA', 'LOCALAPPDATA'],
]);

const HOST_RESERVED = new Set([
  'SAT_WORKSPACE', 'SAT_HOME', 'SAT_DB_PATH', 'SAT_BACKUP_ENABLED',
  'SAT_MCP_COMMAND', 'SAT_MCP_ARGS', 'SAT_CONTAINER',
  'DATABASE_URL', 'DATABASE_URI',
  'PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE',
  'MYSQL_HOST', 'MYSQL_USER', 'MYSQL_PASSWORD', 'MYSQL_DATABASE',
  'MONGODB_URI', 'MONGO_URL', 'REDIS_URL',
]);

const APP_DATA_COMMANDS = new Set([
  'npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'bun', 'node',
  'codex', 'claude', 'opencode', 'dsh', 'antigravity', 'agy', 'codegraph',
]);

/** Variables forwarded to Codex CLI only; the worker sets them for proxied networks. */
const PROXY_VARIABLES = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'] as const;

export interface TaskEnvironmentOptions {
  appData?: boolean;
  windowsLookup?: boolean;
  includeScopeRuntime?: boolean;
  runtime?: Readonly<Record<string, string | undefined>>;
  extras?: Readonly<Record<string, string | undefined>>;
}

function markPrepared(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  Object.defineProperty(env, PREPARED_ENV, { value: true, enumerable: false, configurable: false });
  return env;
}

function commandBasename(command: string): string {
  return path.basename(command).replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
}

function collectAllowed(source: NodeJS.ProcessEnv, allowlist: ReadonlyMap<string, string>, target: NodeJS.ProcessEnv): void {
  const pathValues: { exact: boolean; value: string }[] = [];
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    const canonical = allowlist.get(upper);
    if (!canonical) continue;
    if (canonical === 'PATH') {
      pathValues.push({ exact: key === 'PATH', value });
      continue;
    }
    if (target[canonical] === undefined || key === canonical) {
      target[canonical] = value;
    }
  }
  if (pathValues.length > 0) {
    const preferred = pathValues.find(entry => entry.exact && entry.value.length > 0)
      ?? pathValues.find(entry => entry.value.length > 0)
      ?? pathValues[0];
    target.PATH = preferred.value;
  }
}

function assignDefined(target: NodeJS.ProcessEnv, values?: Readonly<Record<string, string | undefined>>): void {
  if (!values) return;
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (key.toUpperCase() === 'PATH') {
      for (const existing of Object.keys(target)) {
        if (existing.toUpperCase() === 'PATH' && existing !== 'PATH') delete target[existing];
      }
      target.PATH = value;
    } else {
      target[key] = value;
    }
  }
}

/** Strict allowlist environment for task subprocesses; never inherits arbitrary host secrets. */
export class TaskEnvironment {
  public static isPrepared(env: NodeJS.ProcessEnv | undefined): boolean {
    return Boolean(env && (env as Record<symbol, unknown>)[PREPARED_ENV] === true);
  }

  public static create(source?: NodeJS.ProcessEnv, options: TaskEnvironmentOptions = {}): NodeJS.ProcessEnv {
    const scope = ExecutionScope.current;
    const effectiveSource = source ?? scope?.env ?? process.env;
    const allowlist = new Map(BASE_ALLOWLIST);
    if (options.windowsLookup) {
      for (const [upper, canonical] of WINDOWS_LOOKUP_ALLOWLIST) allowlist.set(upper, canonical);
    }
    if (options.appData) {
      for (const [upper, canonical] of APP_DATA_ALLOWLIST) allowlist.set(upper, canonical);
    }
    const result: NodeJS.ProcessEnv = {};
    collectAllowed(effectiveSource, allowlist, result);
    if (source === undefined && options.includeScopeRuntime !== false && scope?.runtimeEnv) {
      assignDefined(result, scope.runtimeEnv);
    }
    assignDefined(result, options.runtime);
    assignDefined(result, options.extras);
    return markPrepared(result);
  }

  public static forCli(source?: NodeJS.ProcessEnv, options: TaskEnvironmentOptions = {}): NodeJS.ProcessEnv {
    return this.create(source, { appData: true, windowsLookup: process.platform === 'win32', ...options });
  }

  public static forNpm(source?: NodeJS.ProcessEnv, options: TaskEnvironmentOptions = {}): NodeJS.ProcessEnv {
    return this.create(source, { appData: true, windowsLookup: process.platform === 'win32', ...options });
  }

  public static forCommand(command: string, source?: NodeJS.ProcessEnv, options: TaskEnvironmentOptions = {}): NodeJS.ProcessEnv {
    const base = commandBasename(command);
    const appData = options.appData ?? APP_DATA_COMMANDS.has(base);
    const windowsLookup = options.windowsLookup ?? process.platform === 'win32';
    return this.create(source, { ...options, appData, windowsLookup });
  }

  public static extend(base: NodeJS.ProcessEnv, additions?: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
    const result: NodeJS.ProcessEnv = this.isPrepared(base) ? { ...base } : this.create(base);
    assignDefined(result, additions);
    return markPrepared(result);
  }

  public static isHostReserved(name: string): boolean {
    return HOST_RESERVED.has(name.toUpperCase());
  }

  /**
   * Proxy variables of the worker, normalized to uppercase. The task allowlist drops them, so a
   * Codex CLI that reaches the network only through a proxy (a shell alias such as `subcodex`
   * never reaches a shell-less spawn) gets them as explicit extras.
   */
  public static proxy(environment: NodeJS.ProcessEnv = process.env): Record<string, string> {
    const result: Record<string, string> = {};
    for (const key of PROXY_VARIABLES) {
      const value = environment[key] ?? environment[key.toLowerCase()];
      if (value !== undefined) result[key] = value;
    }
    return result;
  }

  public static readCredential(name: string, source?: NodeJS.ProcessEnv): string | undefined {
    if (!name || this.isHostReserved(name)) return undefined;
    if (source === undefined) {
      const scoped = ExecutionScope.current?.mcpCredentials?.[name];
      if (scoped !== undefined) return scoped;
    }
    const lookup = source ?? process.env;
    if (lookup[name] !== undefined) return lookup[name];
    if (process.platform === 'win32') {
      const upper = name.toUpperCase();
      for (const [key, value] of Object.entries(lookup)) {
        if (key.toUpperCase() === upper && value !== undefined) return value;
      }
    }
    return undefined;
  }

  public static git(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const result: NodeJS.ProcessEnv = { ...source };
    for (const key of Object.keys(result)) {
      if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|CONFIG_COUNT|CONFIG_PARAMETERS|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/i.test(key)) {
        delete result[key];
      }
    }
    return this.isPrepared(source) ? markPrepared(result) : result;
  }
}
