import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, realpathSync, lstatSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export interface Owner { key: string; nonce: string; pid: number; host: string; capacity: number; children: string; }
export interface RuntimeLease { release(): void; child(pid: number, running: boolean): void; }

/** Host-local coordination, separate from tracker data. Transactions fence stale-owner recovery. */
export class RuntimeCoordinator {
  private readonly db: DatabaseSync;
  public constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    if (lstatSync(path.dirname(file)).isSymbolicLink() || (existsSync(file) && lstatSync(file).isSymbolicLink())) throw new Error('Runtime coordinator path is redirected.');
    this.db = new DatabaseSync(path.join(realpathSync(path.dirname(file)), path.basename(file)));
    this.db.exec('PRAGMA busy_timeout=15000; CREATE TABLE IF NOT EXISTS owners (key TEXT PRIMARY KEY, nonce TEXT NOT NULL, pid INTEGER NOT NULL, host TEXT NOT NULL, capacity INTEGER NOT NULL, children TEXT NOT NULL)');
  }
  public close(): void { this.db.close(); }
  public held(prefix: string): boolean {
    return (this.db.prepare('SELECT key FROM owners').all() as unknown as { key: string }[]).some(row => row.key.startsWith(prefix));
  }
  public getOwner(key: string): Owner | undefined {
    return this.db.prepare('SELECT * FROM owners WHERE key=?').get(key) as unknown as Owner | undefined;
  }
  public listOwners(): Owner[] {
    return this.db.prepare('SELECT * FROM owners').all() as unknown as Owner[];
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
    const snapshot = this.db.prepare('SELECT * FROM owners').all() as unknown as Owner[];
    const stale = snapshot.filter(row => row.host === os.hostname() && !RuntimeCoordinator.alive(row.pid)
      && !(JSON.parse(row.children) as number[]).some(RuntimeCoordinator.alive));
    this.db.exec('BEGIN IMMEDIATE');
    const nonce = randomUUID();
    try {
      for (const row of stale) {
        this.db.prepare('DELETE FROM owners WHERE key=? AND nonce=?').run(row.key, row.nonce);
      }
      const existing = this.db.prepare('SELECT * FROM owners').all() as unknown as Owner[];
      const slots = existing.filter(row => row.capacity > 0);
      const limit = Math.min(capacity, ...slots.map(row => row.capacity));
      if (existing.some(row => row.key === key) || (capacity > 0 && slots.length >= limit)) {
        this.db.exec('COMMIT'); return undefined;
      }
      this.db.prepare('INSERT INTO owners VALUES (?,?,?,?,?,?)').run(key, nonce, process.pid, os.hostname(), capacity, '[]');
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    const children = new Set<number>();
    return {
      release: () => { this.db.prepare('DELETE FROM owners WHERE key=? AND nonce=?').run(key, nonce); },
      child: (pid, running) => {
        if (running) children.add(pid); else children.delete(pid);
        this.db.prepare('UPDATE owners SET children=? WHERE key=? AND nonce=?').run(JSON.stringify([...children]), key, nonce);
      },
    };
  }
  public async forceRelease(key: string): Promise<boolean> {
    const row = this.db.prepare('SELECT * FROM owners WHERE key=?').get(key) as unknown as Owner | undefined;
    if (!row) return false;
    if (row.host === os.hostname() && row.pid !== process.pid) {
      const pids = [row.pid, ...(JSON.parse(row.children || '[]') as number[])];
      for (const pid of pids) {
        if (!pid || pid <= 0) continue;
        try {
          if (process.platform === 'win32') {
            try {
              const { spawnSync } = await import('node:child_process');
              spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true });
            } catch {}
          }
          process.kill(pid, 'SIGKILL');
        } catch {
          try { process.kill(pid, 'SIGTERM'); } catch {}
        }
      }
      await delay(300);
      this.db.prepare('DELETE FROM owners WHERE key=?').run(key);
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
      this.db.prepare('DELETE FROM owners WHERE key=?').run(key);
      return true;
    }
    return false;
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
