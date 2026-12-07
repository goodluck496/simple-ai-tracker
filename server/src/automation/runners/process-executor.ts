import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crossSpawn from 'cross-spawn';
import { ExecutionScope } from './execution-scope.js';
import { TaskEnvironment } from './task-environment.js';
import { CompactProgress } from '../../../../shared/automation/compact-progress.js';
import { runFailure } from '../../../../shared/automation/run-failure.js';

function isGitCommand(command: string): boolean {
  return /^git(?:\.exe)?$/i.test(path.basename(command));
}

function ensureEmptyHooksDirectory(): string {
  const dir = path.join(os.tmpdir(), 'simple-ai-tracker-runtime', 'empty-hooks');
  fs.mkdirSync(dir, { recursive: true });
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Git hooksPath guard directory is not a regular directory: ${dir}`);
  }
  const realDir = fs.realpathSync(dir);
  if (fs.readdirSync(realDir).length > 0) {
    throw new Error(`Git hooksPath guard directory is not empty: ${realDir}`);
  }
  return realDir;
}

export interface ProcessRequest {
  command: string; args: string[]; cwd: string; signal: AbortSignal;
  stdin?: string; env?: NodeJS.ProcessEnv; onProgress?: (text: string) => void;
  /** Maximum retained stdout characters; large structured catalogs need more than log tails. */
  maxOutputChars?: number;
  truncateStrategy?: 'head' | 'tail';
  compactProgress?: boolean;
  progressIntervalMs?: number;
  outputIdleTimeoutMs?: number;
  outputIdleWarningMs?: number;
  onStdout?: (text: string) => void;
  onStderr?: (text: string) => void;
}
const MAX_OUTPUT = 256 * 1024;
export const PROCESS_PROGRESS_MS = 15000;

/** Keep subprocess evidence available to agent tools without putting it in progress logs. */
export class ProcessExecutionError extends Error {
  public constructor(message: string, public readonly exitCode: number | null,
    public readonly stdout: string, public readonly stderr: string) { super(message); }
}

export class ProcessLaunchError extends Error {
  public constructor(cause: Error) { super(cause.message, { cause }); }
}

/** Executes argv without a shell, including npm shims on Windows. */
export class ProcessExecutor {
  public run(request: ProcessRequest): Promise<string> {
    request.signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const scope = ExecutionScope.current;
      const environment = request.env
        ? (TaskEnvironment.isPrepared(request.env) ? request.env : TaskEnvironment.forCommand(request.command, request.env))
        : TaskEnvironment.forCommand(request.command);
      const gitCommand = isGitCommand(request.command);
      let args = request.args;
      if (gitCommand) {
        try {
          const emptyHooksDir = ensureEmptyHooksDirectory();
          args = ['-c', `core.hooksPath=${emptyHooksDir}`, ...request.args];
        } catch (error) {
          reject(error);
          return;
        }
      }
      const child = crossSpawn(request.command, args, {
        cwd: request.cwd, env: gitCommand ? TaskEnvironment.git(environment) : environment, shell: false,
        windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
      });
      let observerError: unknown;
      let stdout = ''; let stderr = '';
      const startedAt = Date.now(); let lastOutputAt = startedAt;
      const label = CompactProgress.command(request.command, request.args);
      const elapsed = (at: number) => `${Math.floor((Date.now() - at) / 1000)} с`;
      if (request.compactProgress) request.onProgress?.(`Выполняется: ${label}.\n`);
      const progressTimer = request.compactProgress && request.onProgress ? setInterval(() => {
        const diagnostic = CompactProgress.liveOutput(stderr || stdout);
        request.onProgress?.(`Выполняется: ${label} · прошло ${elapsed(startedAt)} · без вывода ${elapsed(lastOutputAt)}. Процент команды неизвестен.\n${diagnostic ? diagnostic + '\n' : ''}`);
      }, request.progressIntervalMs ?? PROCESS_PROGRESS_MS) : undefined;
      const abort = () => {
        if (!child.pid) return;
        if (process.platform === 'win32') {
          const killer = crossSpawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          killer.on('error', () => child.kill());
        } else {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
        }
      };
      let warningTimer: ReturnType<typeof setTimeout> | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let outputTimedOut = false;
      const armIdleTimer = () => {
        clearTimeout(warningTimer);
        clearTimeout(idleTimer);
        if (request.outputIdleWarningMs && !outputTimedOut && request.onProgress) {
          warningTimer = setTimeout(() => {
            const diagnostic = CompactProgress.liveOutput(stderr || stdout);
            const deadline = request.outputIdleTimeoutMs
              ? ` При ${request.outputIdleTimeoutMs / 1000} с тишины воркер завершит процесс.` : '';
            request.onProgress?.(`Предупреждение: ${label} · процесс запущен, stdout/stderr молчат ${elapsed(lastOutputAt)}. Состояние запроса к модели неизвестно.${deadline}\n${diagnostic ? diagnostic + '\n' : ''}`);
          }, request.outputIdleWarningMs);
        }
        if (request.outputIdleTimeoutMs && !outputTimedOut) {
          idleTimer = setTimeout(() => { outputTimedOut = true; abort(); }, request.outputIdleTimeoutMs);
        }
      };
      armIdleTimer();
      request.signal.addEventListener('abort', abort, { once: true });
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (value: string) => {
        lastOutputAt = Date.now();
        armIdleTimer();
        request.onStdout?.(value);
        if (request.truncateStrategy === 'head') {
          const limit = request.maxOutputChars ?? MAX_OUTPUT;
          if (stdout.length < limit) {
            stdout = (stdout + value).slice(0, limit);
          }
        } else {
          stdout = (stdout + value).slice(-(request.maxOutputChars ?? MAX_OUTPUT));
        }
        if (!request.compactProgress) request.onProgress?.(value);
      });
      child.stderr?.on('data', (value: string) => {
        lastOutputAt = Date.now();
        armIdleTimer();
        request.onStderr?.(value);
        stderr = (stderr + value).slice(-MAX_OUTPUT);
        if (!request.compactProgress) request.onProgress?.(value);
      });
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(request.stdin ?? '');
      child.once('error', (error) => { clearTimeout(warningTimer); clearTimeout(idleTimer); clearInterval(progressTimer); request.signal.removeEventListener('abort', abort); reject(new ProcessLaunchError(error)); });
      child.once('close', (code) => {
        clearTimeout(warningTimer);
        clearTimeout(idleTimer);
        clearInterval(progressTimer);
        try { if (child.pid) scope?.child?.(child.pid, false); } catch (error) { observerError ??= error; }
        request.signal.removeEventListener('abort', abort);
        if (observerError) { reject(observerError); return; }
        if (request.signal.aborted) { reject(new Error('Execution cancelled or timed out.')); return; }
        if (outputTimedOut) {
          reject(new ProcessExecutionError(`${label}: нет вывода ${request.outputIdleTimeoutMs! / 1000} с.`, code, stdout, stderr));
          return;
        }
        const network = code !== 0 ? runFailure(stderr + '\n' + stdout) : undefined;
        const diagnostic = request.compactProgress
          ? network?.code ? `${network.title} (${network.code}).` : CompactProgress.diagnostics(stderr || stdout)
          : (stderr || stdout).slice(-6000);
        if (request.compactProgress) request.onProgress?.(`Команда: ${CompactProgress.command(request.command, request.args)} → exit ${code}.\n${code !== 0 ? diagnostic + '\n' : CompactProgress.success(stdout).map(line => line + '\n').join('')}`);
        if (code !== 0) { reject(new ProcessExecutionError(`${request.command} failed (${code}): ${diagnostic}`, code, stdout, stderr)); return; }
        resolve(stdout);
      });
      try { if (child.pid) scope?.child?.(child.pid, true); } catch (error) { observerError = error; abort(); }
    });
  }
}
