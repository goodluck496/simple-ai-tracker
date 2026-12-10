import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProcessExecutor } from './process-executor.js';
import { TaskEnvironment } from './task-environment.js';
import { DSH_CATALOG_LIMITS, DshCatalog, type DshModelEntry, type DshProviderEntry } from '../../../../shared/automation/dsh-catalog.js';

/** Where the resolved `dsh` entry point came from; shown in run diagnostics. */
export const DshSource = { Environment: 'env', Path: 'path', Desktop: 'desktop', Checkout: 'checkout' } as const;
export type DshSource = typeof DshSource[keyof typeof DshSource];

/** Launchable CLI: an executable plus the argv prefix that reaches the real entry script. */
export interface DshLauncher { command: string; prefixArgs: string[]; entry: string; source: DshSource; }

export interface DshCapabilities { jsonEvents: boolean; permissionMode: boolean; addDir: boolean; approvalPolicy: boolean; }

/** Effective profile composition read from `--dump-config`; never from private DSH state files. */
export interface DshProfile {
  headless: boolean;
  provider?: string;
  model?: string;
  plugins: string[];
  /** Provider catalogue of the composed profile: what a role may actually select. */
  providers?: DshProviderEntry[];
}

export const DSH_LIMITS = {
  probeTimeoutMs: 60000,
  maxOutputChars: 1024 * 1024,
  profileNameLength: 64,
  entryName: '@deepseek-ai/dsh',
} as const;

const PROFILE_NAME = /^[A-Za-z0-9][\w.-]*$/;
const SCRIPT_ENTRY = /\.(?:mjs|cjs|js)$/i;
const EMPTY_CAPABILITIES: DshCapabilities = { jsonEvents: false, permissionMode: false, addDir: false, approvalPolicy: false };

/**
 * Locate the DeepSeek Harness CLI without touching PATH or user profiles.
 * Order: explicit SAT_DSH_PATH, `dsh` on PATH, the bundled desktop runtime, then an
 * explicitly named checkout. A `.js` entry always runs through the worker's own node.
 */
export class DshCli {
  private static readonly memo = new WeakMap<object, Map<string, Promise<unknown>>>();

  public static resolve(environment: NodeJS.ProcessEnv = process.env): DshLauncher {
    const explicit = environment.SAT_DSH_PATH?.trim();
    if (explicit) return DshCli.fromFile(path.resolve(explicit), DshSource.Environment, 'SAT_DSH_PATH');
    const onPath = DshCli.fromPath(environment);
    if (onPath) return onPath;
    for (const root of DshCli.runtimeRoots(environment)) {
      const entry = path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
      if (DshCli.isFile(entry)) return { command: process.execPath, prefixArgs: [entry], entry, source: DshSource.Desktop };
    }
    const checkout = environment.SAT_DSH_CHECKOUT?.trim();
    if (checkout) {
      const entry = path.join(path.resolve(checkout), 'apps', 'cli', 'lib', 'bin.js');
      if (DshCli.isFile(entry)) return { command: process.execPath, prefixArgs: [entry], entry, source: DshSource.Checkout };
      throw new Error(`SAT_DSH_CHECKOUT не указывает на собранный DeepSeek Harness: нет файла ${entry}.`);
    }
    throw new Error('DeepSeek Harness CLI не найден. Укажите SAT_DSH_PATH на исполняемый файл dsh или на '
      + 'apps/cli/lib/bin.js, установите dsh в PATH либо оставьте приложение DeepSeek Harness установленным. Проверены: '
      + ['PATH', ...DshCli.runtimeRoots(environment)].join(', ') + '.');
  }

  /** Profile names are single path segments under $DSH_HOME/profiles. */
  public static isProfileName(value: unknown): value is string {
    return typeof value === 'string' && value.length <= DSH_LIMITS.profileNameLength && PROFILE_NAME.test(value);
  }

  /** Directory of a profile under $DSH_HOME/profiles; the name is validated, never interpolated raw. */
  public static profileDirectory(profile: string, environment: NodeJS.ProcessEnv = process.env): string {
    const name = profile.trim();
    if (!DshCli.isProfileName(name)) {
      throw new Error(`Некорректное имя профиля DeepSeek Harness «${profile}»: допустимы латинские буквы, цифры, «.», «_», «-».`);
    }
    const home = environment.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
    return path.join(home, 'profiles', name);
  }

  public static async version(launcher: DshLauncher, executor: Pick<ProcessExecutor, 'run'>,
    environment: NodeJS.ProcessEnv = process.env): Promise<string> {
    const output = await DshCli.probe(launcher, ['--version'], executor, environment);
    const version = /\bv?(\d+\.\d+\.\d+(?:-[\w.]+)?)\b/.exec(output);
    if (!version) throw new Error('Не удалось определить версию DeepSeek Harness CLI.');
    return version[1];
  }

  /** Flags the installed headless app understands; version-gated, never hardcoded per release. */
  public static async capabilities(launcher: DshLauncher, profile: string, executor: Pick<ProcessExecutor, 'run'>,
    environment: NodeJS.ProcessEnv = process.env): Promise<DshCapabilities> {
    return DshCli.memoized(launcher, 'cap', profile, executor, environment, async () => {
      let output: string;
      try { output = await DshCli.probe(launcher, ['--profile', profile, '--help'], executor, environment); }
      catch { return { ...EMPTY_CAPABILITIES }; }
      return {
        jsonEvents: /--json\b/.test(output),
        permissionMode: /--permission-mode\b/.test(output),
        addDir: /--add-dir\b/.test(output),
        approvalPolicy: /--approval-policy\b/.test(output),
      };
    });
  }

  /** Compose the profile via `--dump-config` to prove the headless bundle and read the effective model. */
  public static async inspect(launcher: DshLauncher, profile: string, executor: Pick<ProcessExecutor, 'run'>,
    environment: NodeJS.ProcessEnv = process.env, options: { patch?: string } = {}): Promise<DshProfile> {
    const patch = options.patch;
    return DshCli.memoized(launcher, patch ? `dump|${patch}|${DshCli.stamp(patch)}` : 'dump', profile, executor, environment, async () => {
      const directory = DshCli.profileDirectory(profile, environment);
      if (!DshCli.isFile(path.join(directory, 'package.json'))) {
        throw new Error(`Профиль DeepSeek Harness «${profile}» не найден в ${directory}. Создайте его командой: `
          + `npx tsx scripts/setup-dsh-profile.ts ${profile}`);
      }
      const dump = await DshCli.probe(launcher, ['--profile', profile, ...(patch ? ['--patch', patch] : []), '--dump-config'], executor, environment);
      const plugins = DshCli.pluginIds(dump);
      if (!plugins.includes('headless-runner')) {
        throw new Error(`Профиль DeepSeek Harness «${profile}» собран без headless-бандла. Добавьте `
          + '"@deepseek-ai/dsh-headless" в dsh.profile.bundles файла ' + path.join(directory, 'package.json') + '.');
      }
      return { headless: true, ...DshCli.defaultModel(dump), providers: DshCli.catalog(dump), plugins };
    });
  }

  /**
   * Provider catalogue of a composed profile: providers with their models, endpoints and key envs.
   * A role may only select what this list (or a built-in provider) contains.
   */
  public static catalog(dump: string): DshProviderEntry[] {
    const lines = dump.split(/\r?\n/);
    const start = lines.findIndex(line => /^\s{4}providers:\s*$/.test(line));
    if (start < 0) return [];
    const providers: DshProviderEntry[] = [];
    let current: DshProviderEntry | undefined;
    let inModels = false;
    let pendingModel: DshModelEntry | undefined;
    const flush = () => {
      if (current && current.models.length) providers.push(current);
      current = undefined; inModels = false; pendingModel = undefined;
    };
    for (const line of lines.slice(start + 1)) {
      if (/^\s{0,4}\S/.test(line) && !/^\s{4}providers:/.test(line)) break;
      const provider = /^\s{6}([A-Za-z0-9][\w.-]*):\s*$/.exec(line);
      if (provider) { flush(); current = { provider: provider[1], models: [] }; continue; }
      if (!current) continue;
      const flag = (name: string) => new RegExp(`^\\s{8}${name}:\\s*(.+?)\\s*$`).exec(line);
      const displayName = flag('displayName'); if (displayName) { current.displayName = DshCli.scalar(displayName[1]); continue; }
      const api = flag('api'); if (api) { current.api = DshCli.scalar(api[1]); continue; }
      const baseURL = flag('baseURL'); if (baseURL) { current.baseURL = DshCli.scalar(baseURL[1]); continue; }
      const apiKeyEnv = flag('apiKeyEnv'); if (apiKeyEnv) { current.apiKeyEnv = DshCli.scalar(apiKeyEnv[1]); continue; }
      if (/^\s{8}models:\s*$/.test(line)) { inModels = true; continue; }
      if (!inModels) continue;
      const model = /^\s{10}- id:\s*(.+?)\s*$/.exec(line);
      if (model) {
        pendingModel = { id: DshCli.scalar(model[1]) };
        if (current.models.length < DSH_CATALOG_LIMITS.maxModels) current.models.push(pendingModel);
        else pendingModel = undefined;
        continue;
      }
      const name = /^\s{12}name:\s*(.*)$/.exec(line);
      if (name && pendingModel && !/^[>|]/.test(name[1].trim())) {
        pendingModel.name = DshCli.scalar(name[1]).slice(0, DSH_CATALOG_LIMITS.nameLength);
      }
      if (providers.length >= DSH_CATALOG_LIMITS.maxProviders) break;
    }
    flush();
    return providers;
  }

  /** Unknown provider/model verdict with a hint that lists what the profile really offers. */
  public static catalogProblem(declared: { model?: string; nativeProvider?: string }, providers: readonly DshProviderEntry[]): string | undefined {
    const providerId = declared.nativeProvider?.trim();
    const modelId = declared.model?.trim();
    if (!providerId) return undefined;
    const entry = DshCatalog.find(providers, providerId);
    const available = DshCatalog.summarize(providers);
    if (!entry) {
      // deepseek-official is a built-in provider: it composes without appearing in the profile list.
      if (providerId.toLowerCase() === 'deepseek-official') return undefined;
      return `Провайдер dsh «${providerId}» отсутствует в профиле. Доступно: ${available}. `
        + 'Выберите провайдера из каталога или объявите свой через подключение трекера.';
    }
    if (!modelId) return undefined;
    if (entry.models.some(model => model.id.toLowerCase() === modelId.toLowerCase())) return undefined;
    const sample = entry.models.slice(0, 12).map(model => model.id).join(', ');
    return `Модель «${modelId}» не объявлена у провайдера «${entry.provider}». Доступно: ${sample}`
      + (entry.models.length > 12 ? ' и другие' : '') + '.';
  }

  /**
   * Overlay that pins the model inside the profile. The profile keeps its own composition;
   * `--patch` wins over bundle layers and over the global `$DSH_HOME/cordis.patch.yml`,
   * so the model named by the tracker is the model that actually runs.
   */
  public static modelOverlay(declared: { model?: string; nativeProvider?: string }): string | undefined {
    const model = declared.model?.trim();
    const provider = declared.nativeProvider?.trim();
    if (!model || !provider) return undefined;
    return `# Generated by Simple AI Tracker: pin the model named in the role card.\n`
      + `- id: agent-default-model\n  config:\n    provider: ${provider}\n    model: ${model}\n`;
  }

  /** True when the composed profile would run exactly the declared provider and model. */
  public static modelMatches(declared: { model?: string; nativeProvider?: string }, profile: Pick<DshProfile, 'provider' | 'model'>): boolean {
    const model = declared.model?.trim().toLowerCase() ?? '';
    const provider = declared.nativeProvider?.trim().toLowerCase();
    if (!model) return true;
    if ((profile.model ?? '').trim().toLowerCase() !== model) return false;
    return !provider || (profile.provider ?? '').trim().toLowerCase() === provider;
  }

  /** Human-readable reason when the profile runs another model than the role card declares. */
  public static modelMismatch(declared: { model?: string; nativeProvider?: string; nativeProfile?: string }, profile: Pick<DshProfile, 'provider' | 'model'>): string | undefined {
    if (DshCli.modelMatches(declared, profile)) return undefined;
    const declaredName = [declared.nativeProvider?.trim(), declared.model?.trim()].filter(Boolean).join('/');
    const effective = [profile.provider?.trim() || 'не задан', profile.model?.trim() || 'не задана'].join('/');
    return `Профиль DeepSeek Harness «${declared.nativeProfile ?? '?'}» выполняет модель ${effective}, `
      + `а роль объявляет ${declaredName || 'модель не указана'}. Укажите провайдера dsh в роли (поле «Провайдер dsh») `
      + `или приведите профиль в соответствие: $DSH_HOME/profiles/${declared.nativeProfile ?? '<профиль>'}/cordis.patch.yml.`;
  }

  /**
   * Probes cost one CLI start each, so a long-lived worker reuses them per executor.
   * The key carries the profile manifest stamps, so a reconfigured profile is re-read.
   */  private static memoized<T>(launcher: DshLauncher, kind: string, profile: string, executor: Pick<ProcessExecutor, 'run'>,
    environment: NodeJS.ProcessEnv, run: () => Promise<T>): Promise<T> {
    let entries = DshCli.memo.get(executor);
    if (!entries) { entries = new Map(); DshCli.memo.set(executor, entries); }
    let directory = '';
    try { directory = DshCli.profileDirectory(profile, environment); } catch { /* an invalid name fails inside run(). */ }
    const key = [kind, launcher.entry, launcher.command, profile,
      DshCli.stamp(path.join(directory, 'package.json')), DshCli.stamp(path.join(directory, 'cordis.patch.yml'))].join('|');
    const cached = entries.get(key);
    if (cached) return cached as Promise<T>;
    const pending = run();
    entries.set(key, pending);
    pending.catch(() => entries.delete(key));
    return pending;
  }

  private static stamp(file: string): number {
    try { return fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0; } catch { return 0; }
  }

  /** One YAML scalar: strip quotes and resolve the folded `>-` marker. */
  private static scalar(value: string): string {
    const text = value.trim();
    if (text === '>-' || text === '>' || text === '|' || text === '|-') return '';
    const quoted = /^(['"])(.*)\1$/.exec(text);
    return (quoted ? quoted[2] : text).trim();
  }

  private static async probe(launcher: DshLauncher, args: string[], executor: Pick<ProcessExecutor, 'run'>,
    environment: NodeJS.ProcessEnv): Promise<string> {
    const extras: Record<string, string> = {};
    if (environment.DSH_HOME?.trim()) extras.DSH_HOME = environment.DSH_HOME.trim();
    return executor.run({
      command: launcher.command, args: [...launcher.prefixArgs, ...args], cwd: os.homedir(),
      env: TaskEnvironment.extend(TaskEnvironment.forCli(environment), extras),
      signal: AbortSignal.timeout(DSH_LIMITS.probeTimeoutMs), maxOutputChars: DSH_LIMITS.maxOutputChars,
    });
  }

  /** Plugin ids from the composed dump; `- id: <name>` rows only, so config values never match. */
  public static pluginIds(dump: string): string[] {
    return [...dump.matchAll(/^- id: (\S+)\s*$/gm)].map((match) => match[1]);
  }

  /** `agent-default-model` row of the composed dump: the model the profile really runs. */
  public static defaultModel(dump: string): { provider?: string; model?: string } {
    const values: Record<string, string> = {};
    let target = false; let config = false;
    for (const line of dump.split(/\r?\n/)) {
      if (!line.trim() || /^\s*#/.test(line)) continue;
      const start = /^-\s+id:\s+(\S+)\s*$/.exec(line);
      if (start) { target = start[1] === 'agent-default-model'; config = false; continue; }
      if (/^-\s/.test(line)) { target = false; config = false; continue; }
      if (!target) continue;
      if (/^\s+config:\s*$/.test(line)) { config = true; continue; }
      if (!config) continue;
      const pair = /^\s+([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
      if (pair && pair[2]) values[pair[1]] = pair[2].replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1');
    }
    return { ...(values.provider ? { provider: values.provider } : {}), ...(values.model ? { model: values.model } : {}) };
  }

  private static fromFile(file: string, source: DshSource, label: string): DshLauncher {
    if (!DshCli.isFile(file)) throw new Error(`${label} должен указывать на существующий файл DeepSeek Harness CLI: ${file}`);
    return SCRIPT_ENTRY.test(file)
      ? { command: process.execPath, prefixArgs: [file], entry: file, source }
      : { command: file, prefixArgs: [], entry: file, source };
  }

  private static fromPath(environment: NodeJS.ProcessEnv): DshLauncher | undefined {
    const names = process.platform === 'win32' ? ['dsh.exe', 'dsh.cmd', 'dsh.bat'] : ['dsh'];
    for (const directory of (environment.PATH ?? environment.Path ?? '').split(path.delimiter)) {
      if (!directory || !path.isAbsolute(directory)) continue;
      for (const name of names) {
        const candidate = path.join(directory, name);
        if (DshCli.isFile(candidate)) return { command: candidate, prefixArgs: [], entry: candidate, source: DshSource.Path };
      }
    }
    return undefined;
  }

  private static runtimeRoots(environment: NodeJS.ProcessEnv): string[] {
    const roots: string[] = [];
    const local = environment.LOCALAPPDATA?.trim();
    if (local) {
      roots.push(path.join(local, 'Programs', 'DeepSeek Harness', 'resources', 'app'));
      roots.push(path.join(local, 'Programs', 'deepseek-harness', 'resources', 'app'));
    }
    for (const base of [environment.PROGRAMFILES?.trim(), environment['PROGRAMFILES(X86)']?.trim()]) {
      if (base) roots.push(path.join(base, 'DeepSeek Harness', 'resources', 'app'));
    }
    return roots;
  }

  private static isFile(candidate: string): boolean {
    try { return fs.statSync(candidate, { throwIfNoEntry: false })?.isFile() === true; } catch { return false; }
  }
}
