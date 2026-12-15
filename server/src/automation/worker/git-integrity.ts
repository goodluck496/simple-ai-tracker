import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ProcessExecutionError, ProcessExecutor } from '../runners/process-executor.js';
import { TaskEnvironment } from '../runners/task-environment.js';
import { TerminalAgentError } from '../runners/terminal-agent-error.js';
import { WorktreePermissions } from '../runners/worktree-permissions.js';
import { RunWorkspace } from './run-workspace.js';
import { RuntimeCoordinator } from './runtime-coordinator.js';

export type GitIntegrityCategory = 'hooks' | 'config' | 'baseRef' | 'readError' | 'unverified';

export class GitIntegrityError extends TerminalAgentError {
  public constructor(
    public readonly category: GitIntegrityCategory,
    public readonly stage: string,
    message: string,
  ) {
    super(message);
    this.name = 'GitIntegrityError';
  }
}

export interface FileSnapshot {
  kind: 'file' | 'symlink' | 'other' | 'missing';
  sha256?: string;
  linkTarget?: string;
}

export interface HookEntrySnapshot {
  name: string;
  kind: 'file' | 'symlink' | 'directory' | 'other';
  mode: number;
  sha256?: string;
  linkTarget?: string;
}

export interface HooksSnapshot {
  dirKind: 'directory' | 'symlink' | 'other' | 'missing';
  linkTarget?: string;
  entries: HookEntrySnapshot[];
}

export interface GitIntegritySnapshot {
  commonDir: string;
  baseBranch: string;
  config: FileSnapshot;
  hooks: HooksSnapshot;
  baseRef: {
    resolvedSha: string | null;
    loose: FileSnapshot;
  };
}

export interface GitIntegrityOptions {
  executor: ProcessExecutor;
  worktree: string;
  baseBranch: string;
  stage: string;
  markerKey?: string;
}

const VERIFY_TIMEOUT_MS = 15000;

function sha256Buffer(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

async function inspectFile(filePath: string): Promise<FileSnapshot> {
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink()) {
      return { kind: 'symlink', linkTarget: await fs.readlink(filePath) };
    }
    if (stat.isFile()) {
      const content = await fs.readFile(filePath);
      return { kind: 'file', sha256: sha256Buffer(content) };
    }
    return { kind: 'other' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    throw error;
  }
}

async function inspectHooks(hooksDir: string): Promise<HooksSnapshot> {
  try {
    const rootStat = await fs.lstat(hooksDir);
    if (rootStat.isSymbolicLink()) {
      return { dirKind: 'symlink', linkTarget: await fs.readlink(hooksDir), entries: [] };
    }
    if (!rootStat.isDirectory()) {
      return { dirKind: 'other', entries: [] };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { dirKind: 'missing', entries: [] };
    }
    throw error;
  }

  const entries: HookEntrySnapshot[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const dirents = await fs.readdir(dir, { withFileTypes: true });
    for (const dirent of dirents) {
      const relative = prefix ? `${prefix}/${dirent.name}` : dirent.name;
      const fullPath = path.join(dir, dirent.name);
      const stat = await fs.lstat(fullPath);
      const mode = stat.mode & 0o777;
      if (stat.isSymbolicLink()) {
        entries.push({ name: relative, kind: 'symlink', mode, linkTarget: await fs.readlink(fullPath) });
      } else if (stat.isDirectory()) {
        entries.push({ name: relative, kind: 'directory', mode });
        await walk(fullPath, relative);
      } else if (stat.isFile()) {
        const content = await fs.readFile(fullPath);
        entries.push({ name: relative, kind: 'file', mode, sha256: sha256Buffer(content) });
      } else {
        entries.push({ name: relative, kind: 'other', mode });
      }
    }
  };
  await walk(hooksDir, '');
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { dirKind: 'directory', entries };
}

function sameSnapshot(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function markerPath(commonDir: string, markerKey: string): string {
  const digest = createHash('sha256').update(markerKey).digest('hex').slice(0, 24);
  return path.join(commonDir, 'sat-runtime', `integrity-pending-${digest}.json`);
}

async function gitOptional(executor: ProcessExecutor, args: string[], cwd: string, signal: AbortSignal): Promise<string | undefined> {
  try {
    return await executor.run({ command: 'git', args, cwd, env: TaskEnvironment.create(), signal });
  } catch (error) {
    if (error instanceof ProcessExecutionError && error.exitCode === 1) return undefined;
    throw error;
  }
}

/** Configures worktree-local push blocking and verifies shared .git integrity around untrusted steps. */
export class GitIntegrity {
  public static async configureWorktree(
    executor: ProcessExecutor,
    repository: string,
    common: string,
    worktree: string,
    signal: AbortSignal,
  ): Promise<void> {
    const coordinator = new RuntimeCoordinator(path.join(common, 'sat-runtime', 'coordination.sqlite'));
    const lease = await coordinator.acquire('git-worktree-config', signal);
    try {
      const enabled = (await gitOptional(executor, ['config', '--local', '--get', 'extensions.worktreeConfig'], repository, signal))?.trim().toLowerCase();
      if (enabled !== 'true') {
        const coreWorktree = (await gitOptional(executor, ['config', '--local', '--get-all', 'core.worktree'], repository, signal))?.trim();
        if (coreWorktree) {
          throw new Error('Нельзя безопасно включить extensions.worktreeConfig: в общем .git/config задан core.worktree.');
        }
        const coreBare = (await gitOptional(executor, ['config', '--local', '--get-all', 'core.bare'], repository, signal))?.trim().toLowerCase();
        if (coreBare === 'true') {
          throw new Error('Нельзя безопасно включить extensions.worktreeConfig: в общем .git/config задан core.bare=true.');
        }
        await executor.run({
          command: 'git', args: ['config', '--local', 'extensions.worktreeConfig', 'true'],
          cwd: repository, env: TaskEnvironment.create(), signal,
        });
      }
      await executor.run({
        command: 'git', args: ['config', '--worktree', '--replace-all', 'remote.origin.pushurl', 'DISABLED'],
        cwd: worktree, env: TaskEnvironment.create(), signal,
      });
      const effectiveConfig = (await gitOptional(executor, ['config', '--get-all', 'remote.origin.pushurl'], worktree, signal) ?? '')
        .split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      if (effectiveConfig.length !== 1 || effectiveConfig[0] !== 'DISABLED') {
        throw new Error(
          `Не удалось изолировать remote.origin.pushurl в worktree (получено: ${effectiveConfig.join(', ') || 'пусто'}). `
          + 'Убедитесь, что в основном .git/config или глобальной конфигурации не задан унаследованный remote.origin.pushurl.',
        );
      }
      const remotes = (await executor.run({
        command: 'git', args: ['remote'], cwd: worktree, env: TaskEnvironment.create(), signal,
      })).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      if (remotes.includes('origin')) {
        const pushUrls = (await executor.run({
          command: 'git', args: ['remote', 'get-url', '--push', '--all', 'origin'],
          cwd: worktree, env: TaskEnvironment.create(), signal,
        })).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        if (pushUrls.length !== 1 || pushUrls[0] !== 'DISABLED') {
          throw new Error(
            `Эффективный список push URL для origin в worktree не ограничен DISABLED (${pushUrls.join(', ')}). `
            + 'Запуск остановлен до вызова агента для сохранения настроек основного checkout.',
          );
        }
      }
    } finally {
      lease.release();
      coordinator.close();
    }
  }

  public static async validateBranchName(executor: ProcessExecutor, worktree: string, baseBranch: string, signal: AbortSignal): Promise<void> {
    if (!baseBranch || baseBranch.startsWith('-') || baseBranch.includes('..') || baseBranch.includes('\\') || /[\x00-\x1f\x7f]/.test(baseBranch)) {
      throw new Error(`Invalid base branch name: ${baseBranch}`);
    }
    await executor.run({
      command: 'git', args: ['check-ref-format', '--branch', baseBranch],
      cwd: worktree, env: TaskEnvironment.create(), signal,
    });
  }

  public static async capture(options: GitIntegrityOptions, signal: AbortSignal = AbortSignal.timeout(VERIFY_TIMEOUT_MS)): Promise<GitIntegritySnapshot> {
    try {
      await this.validateBranchName(options.executor, options.worktree, options.baseBranch, signal);
      const commonDir = await WorktreePermissions.resolveCommonDir(options.worktree, options.executor, signal);
      const config = await inspectFile(path.join(commonDir, 'config'));
      const hooks = await inspectHooks(path.join(commonDir, 'hooks'));
      const resolvedRaw = await gitOptional(
        options.executor, ['rev-parse', '--verify', '--quiet', `refs/heads/${options.baseBranch}`],
        options.worktree, signal,
      );
      const resolvedSha = resolvedRaw ? resolvedRaw.trim() : null;
      const loosePath = path.join(commonDir, 'refs', 'heads', ...options.baseBranch.split('/'));
      const loose = await inspectFile(loosePath);
      return {
        commonDir,
        baseBranch: options.baseBranch,
        config,
        hooks,
        baseRef: { resolvedSha, loose },
      };
    } catch (error) {
      if (error instanceof GitIntegrityError) throw error;
      throw new GitIntegrityError(
        'readError',
        options.stage,
        `Тревога безопасности Git [${options.stage}/readError]: не удалось снять слепок общего .git для ветки ${options.baseBranch}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  public static async verify(baseline: GitIntegritySnapshot, options: GitIntegrityOptions): Promise<void> {
    const current = await this.capture(options, AbortSignal.timeout(VERIFY_TIMEOUT_MS));
    if (current.commonDir !== baseline.commonDir) {
      throw new GitIntegrityError(
        'config',
        options.stage,
        `Тревога безопасности Git [${options.stage}/config]: изменился путь общего каталога .git (${baseline.commonDir} → ${current.commonDir}).`,
      );
    }
    if (!sameSnapshot(current.config, baseline.config)) {
      throw new GitIntegrityError(
        'config',
        options.stage,
        `Тревога безопасности Git [${options.stage}/config]: обнаружено изменение общего .git/config во время выполнения этапа.`,
      );
    }
    if (!sameSnapshot(current.hooks, baseline.hooks)) {
      throw new GitIntegrityError(
        'hooks',
        options.stage,
        `Тревога безопасности Git [${options.stage}/hooks]: обнаружено изменение .git/hooks во время выполнения этапа.`,
      );
    }
    if (current.baseRef.resolvedSha !== baseline.baseRef.resolvedSha || !sameSnapshot(current.baseRef.loose, baseline.baseRef.loose)) {
      throw new GitIntegrityError(
        'baseRef',
        options.stage,
        `Тревога безопасности Git [${options.stage}/baseRef]: обнаружено изменение refs/heads/${baseline.baseBranch} во время выполнения этапа.`,
      );
    }
  }

  public static async assertNoPendingMarker(
    commonDir: string,
    markerKey: string,
    stage: string,
    verifyOptions?: { executor: ProcessExecutor; worktree: string },
  ): Promise<void> {
    const file = markerPath(commonDir, markerKey);
    try {
      const raw = await fs.readFile(file, 'utf8');
      const parsed = JSON.parse(raw) as { stage?: string; baseBranch?: string; baseline?: GitIntegritySnapshot };
      if (verifyOptions && parsed.baseline && parsed.baseline.commonDir && parsed.baseline.baseBranch) {
        await this.verify(parsed.baseline, {
          executor: verifyOptions.executor,
          worktree: verifyOptions.worktree,
          baseBranch: parsed.baseline.baseBranch,
          stage,
        });
        await fs.rm(file, { force: true });
        return;
      }
      throw new GitIntegrityError(
        'unverified',
        stage,
        `Тревога безопасности Git [${stage}/unverified]: предыдущий охраняемый участок (${parsed.stage ?? 'unknown'}, ветка ${parsed.baseBranch ?? 'unknown'}) был прерван без завершения сверки целостности .git.`,
      );
    } catch (error) {
      if (error instanceof GitIntegrityError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new GitIntegrityError(
        'readError',
        stage,
        `Тревога безопасности Git [${stage}/readError]: не удалось проверить маркер незавершённого этапа: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  public static async guard<T>(options: GitIntegrityOptions, fn: () => Promise<T>): Promise<T> {
    const baseline = await this.capture(options, AbortSignal.timeout(VERIFY_TIMEOUT_MS));
    const pendingFile = options.markerKey ? markerPath(baseline.commonDir, options.markerKey) : undefined;
    if (pendingFile) {
      await RunWorkspace.atomic(pendingFile, {
        stage: options.stage,
        baseBranch: options.baseBranch,
        startedAt: new Date().toISOString(),
        baseline,
      });
    }
    let result!: T;
    let fnError: unknown;
    let hasFnError = false;
    try {
      result = await fn();
    } catch (error) {
      fnError = error;
      hasFnError = true;
    }
    // Always verify with an independent bounded signal even after error, cancellation, or timeout.
    await this.verify(baseline, options);
    if (pendingFile) {
      await fs.unlink(pendingFile).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
    }
    if (hasFnError) throw fnError;
    return result;
  }
}
