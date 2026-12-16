import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export interface Owner { key: string; nonce: string; pid: number; host: string; capacity: number; children: string; }
export interface RuntimeLease { release(): void; child(pid: number, running: boolean): void; }

const LOCK_TIMEOUT_MS = 15_000;
const STALE_LOCK_CHECK_MS = 500;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

/** Host-local coordination, separate from tracker data. Atomic lockfile fences stale-owner recovery. */
export class RuntimeCoordinator {
  private readonly file: string;
  private readonly lockFile: string;

  public constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    if (lstatSync(path.dirname(file)).isSymbolicLink() || (existsSync(file) && lstatSync(file).isSymbolicLink())) {
      throw new Error('Runtime coordinator path is redirected.');
    }
    this.file = path.join(realpathSync(path.dirname(file)), path.basename(file));
    this.lockFile = `${this.file}.lock`;
    if (existsSync(this.lockFile) && lstatSync(this.lockFile).isSymbolicLink()) {
      throw new Error('Runtime coordinator path is redirected.');
    }
  }

  public close(): void {
    // No persistent file handle to close.
  }

  public held(prefix: string): boolean {
    return this.listOwners().some(row => row.key.startsWith(prefix));
  }

  public getOwner(key: string): Owner | undefined {
    return this.listOwners().find(row => row.key === key);
  }

  public listOwners(): Owner[] {
    return this.withLock(() => this.readOwners());
  }

  public static isAlive(pid: number): boolean {
    return RuntimeCoordinator.alive(pid);
  }

  public async acquire(key: string, signal: AbortSignal, capacity = 0): Promise<RuntimeLease> {
    for (;;) {
      signal.throwIfAborted();
      const lease = this.tryAcquire(key, capacity);
      if (lease) return lease;
      await delay(100, undefined, { signal });
    }
  }

  public tryAcquire(key: string, capacity = 0): RuntimeLease | undefined {
    const snapshot = this.listOwners();
    const stale = snapshot.filter(row => row.host === os.hostname() && !RuntimeCoordinator.alive(row.pid)
      && !(JSON.parse(row.children) as number[]).some(RuntimeCoordinator.alive));
    const nonce = randomUUID();
    const acquired = this.withLock(() => {
      const current = this.readOwners();
      const staleSet = new Set(stale.map(row => `${row.key}\0${row.nonce}`));
      const existing = current.filter(row => !staleSet.has(`${row.key}\0${row.nonce}`));
      const slots = existing.filter(row => row.capacity > 0);
      const limit = Math.min(capacity, ...slots.map(row => row.capacity));
      if (existing.some(row => row.key === key) || (capacity > 0 && slots.length >= limit)) {
        if (existing.length !== current.length) this.writeOwners(existing);
        return false;
      }
      existing.push({ key, nonce, pid: process.pid, host: os.hostname(), capacity, children: '[]' });
      this.writeOwners(existing);
      return true;
    });
    if (!acquired) return undefined;

    const children = new Set<number>();
    return {
      release: () => {
        this.withLock(() => {
          const current = this.readOwners();
          const next = current.filter(row => !(row.key === key && row.nonce === nonce));
          if (next.length !== current.length) this.writeOwners(next);
        });
      },
      child: (pid, running) => {
        if (running) children.add(pid); else children.delete(pid);
        const serialized = JSON.stringify([...children]);
        this.withLock(() => {
          const current = this.readOwners();
          let changed = false;
          const next = current.map(row => {
            if (row.key === key && row.nonce === nonce) {
              changed = true;
              return { ...row, children: serialized };
            }
            return row;
          });
          if (changed) this.writeOwners(next);
        });
      },
    };
  }

  public async forceRelease(key: string): Promise<boolean> {
    const row = this.getOwner(key);
    if (!row) return false;
    if (row.host === os.hostname() && row.pid !== process.pid) {
      const pids = [row.pid, ...(JSON.parse(row.children || '[]') as number[])];
      for (const pid of pids) {
        if (!pid || pid <= 0) continue;
        try {
          if (process.platform === 'win32') {
            try {
              spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true });
            } catch {}
          }
          process.kill(pid, 'SIGKILL');
        } catch {
          try { process.kill(pid, 'SIGTERM'); } catch {}
        }
      }
      await delay(300);
      this.deleteOwnerByKey(key);
      return true;
    }
    return false;
  }

  public async gracefulStop(key: string, timeoutMs = 2500): Promise<boolean> {
    const row = this.getOwner(key);
    if (!row) return false;
    if (row.host === os.hostname() && row.pid !== process.pid) {
      if (RuntimeCoordinator.alive(row.pid)) {
        try {
          process.kill(row.pid, 'SIGTERM');
        } catch {}
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (!RuntimeCoordinator.alive(row.pid)) break;
          await delay(150);
        }
      }
      if (RuntimeCoordinator.alive(row.pid)) {
        return this.forceRelease(key);
      }
      this.deleteOwnerByKey(key);
      return true;
    }
    return false;
  }

  private deleteOwnerByKey(key: string): void {
    this.withLock(() => {
      const current = this.readOwners();
      const next = current.filter(row => row.key !== key);
      if (next.length !== current.length) this.writeOwners(next);
    });
  }

  private withLock<T>(fn: () => T): T {
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    let attempts = 0;
    for (;;) {
      try {
        const fd = openSync(this.lockFile, 'wx');
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() }), 'utf8');
        } finally {
          closeSync(fd);
        }
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES') throw error;
        if (this.tryRecoverStaleLock()) continue;
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for runtime coordination lock: ${this.lockFile}`);
        }
        attempts++;
        sleepSync(Math.min(50, 5 + attempts * 2));
      }
    }
    try {
      return fn();
    } finally {
      try { unlinkSync(this.lockFile); } catch {}
    }
  }

  private tryRecoverStaleLock(): boolean {
    try {
      const info = statSync(this.lockFile);
      const ageMs = Date.now() - info.mtimeMs;
      if (ageMs >= LOCK_TIMEOUT_MS) {
        unlinkSync(this.lockFile);
        return true;
      }
      if (ageMs >= STALE_LOCK_CHECK_MS) {
        const raw = readFileSync(this.lockFile, 'utf8').trim();
        if (raw) {
          const parsed = JSON.parse(raw) as { pid?: number; host?: string };
          if (parsed.host === os.hostname() && typeof parsed.pid === 'number' && !RuntimeCoordinator.alive(parsed.pid)) {
            unlinkSync(this.lockFile);
            return true;
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    }
    return false;
  }

  private readOwners(): Owner[] {
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8').trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed as Owner[] : [];
  }

  private writeOwners(owners: Owner[]): void {
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(owners), 'utf8');
    let lastError: unknown;
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        renameSync(tmp, this.file);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') {
          try { unlinkSync(tmp); } catch {}
          throw error;
        }
        lastError = error;
        sleepSync(10);
      }
    }
    try { unlinkSync(tmp); } catch {}
    throw lastError;
  }

  private static alive(pid: number): boolean {
    if (pid === process.pid) return true;
    try {
      process.kill(pid, 0);
    } catch (error) { return !['ESRCH', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? ''); }
    if (process.platform === 'win32') {
      try {
        const res = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, encoding: 'utf8' });
        if (res.status === 0 && !res.stdout.toLowerCase().includes('node.exe')) {
          return false;
        }
      } catch {}
    }
    if (process.platform === 'linux') {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        if (stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z')) return false;
      } catch {}
    }
    return true;
  }
}

export function getRuntimeHostsRoot(): string {
  const home = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'SimpleAiTracker') : path.join(os.homedir(), '.cache', 'simple-ai-tracker');
  return path.join(home, 'hosts');
}

export function getRuntimeHostDirectory(workspace = process.env.SAT_WORKSPACE ?? 'default', mcpCommand = process.env.SAT_MCP_COMMAND, mcpArgs = process.env.SAT_MCP_ARGS): string {
  const key = createHash('sha256').update(JSON.stringify([workspace, mcpCommand, mcpArgs])).digest('hex');
  return path.join(getRuntimeHostsRoot(), key);
}
