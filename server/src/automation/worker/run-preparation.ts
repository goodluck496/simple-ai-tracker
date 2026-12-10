import fs from 'node:fs/promises';
import path from 'node:path';
import type { AutomationSettings, CheckCommand } from '../../../../shared/automation/contracts.js';
import { ProcessExecutor } from '../runners/process-executor.js';
import { DependencyPool } from './dependency-pool.js';
import { WorktreePreparation } from './worktree-preparation.js';

export interface DependencyResult { mode: 'isolated' | 'linked'; key?: string; note?: string; }

/** Package managers whose `install`/`ci`/`i` subcommand only materialises dependencies. */
const INSTALL_COMMAND = /^(?:npm|pnpm|yarn|bun)$/i;
const INSTALL_SUBCOMMAND = /^(?:i|install|ci|add)$/i;

export class RunPreparation {
  private readonly pool: DependencyPool;
  public constructor(private readonly executor: ProcessExecutor, common: string, private readonly settings: AutomationSettings) {
    this.pool = new DependencyPool(common, executor);
  }
  public close(): void { this.pool.close(); }
  public detach(cwd: string): Promise<void> { return this.pool.detach(cwd); }
  public child(pid: number, active: boolean): void { this.pool.child(pid, active); }

  /**
   * True when every setup command only installs packages. Such commands duplicate work the shared
   * cache already did for an unchanged manifest, so they can be skipped; anything else (code
   * generation, migrations, builds) must keep running even when dependencies are ready.
   */
  public static installationOnly(commands: readonly CheckCommand[]): boolean {
    return commands.every(command => INSTALL_COMMAND.test(path.basename(command.command).replace(/\.(?:cmd|exe|ps1)$/i, ''))
      && INSTALL_SUBCOMMAND.test((command.args[0] ?? '').trim()));
  }

  public async prepare(cwd: string, signal: AbortSignal, progress: (text: string) => void): Promise<DependencyResult> {
    const marker = path.join(cwd, '.sat', 'isolated-dependencies');
    let forced = false; try { await fs.access(marker); forced = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const linked = await this.pool.state(cwd);
    if (linked && linked.signature !== await this.pool.signature(cwd)) {
      await this.pool.detach(cwd); forced = true; await fs.writeFile(marker, 'manifest changed\n', 'utf8');
    }
    // A setup list that only installs packages must not disable the shared cache: an unchanged
    // manifest means the dependencies are already there, and re-installing them costs minutes.
    const skipInstallSetup = this.settings.dependencyMode === 'linked' && RunPreparation.installationOnly(this.settings.setup);
    if (!forced && (skipInstallSetup || !this.settings.setup.length)) {
      if (skipInstallSetup && this.settings.setup.length) {
        progress('Зависимости не изменились: установка пропущена, используется общий кеш.\n');
      }
      const result = await this.pool.link(cwd, signal, progress);
      if (result.key) {
        const missing = await new WorktreePreparation(this.executor).inspect(cwd);
        if (missing.length) throw new Error(`Immutable cache is incomplete: ${missing.join(', ')}`);
        return { mode: 'linked', key: result.key };
      }
      await this.pool.detach(cwd);
      if (linked) await fs.writeFile(marker, 'installation settings changed\n', 'utf8');
      await new WorktreePreparation(this.executor).prepare(cwd, this.settings.setup, signal, progress);
      return { mode: 'isolated', note: result.reason };
    }
    await this.pool.detach(cwd);
    await new WorktreePreparation(this.executor).prepare(cwd, this.settings.setup, signal, progress);
    return { mode: 'isolated', note: forced ? 'Manifest changed; dependencies detached and installed privately.' : undefined };
  }
}
