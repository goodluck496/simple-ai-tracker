import { createHash } from 'node:crypto';
import type { Logger } from '../core/logger.js';
import type { SqlDatabase } from './sql-database.js';
import { LATEST_SCHEMA_VERSION, MIGRATIONS, type Migration } from './migrations/index.js';

export interface MigrationResult {
  readonly from: number;
  readonly to: number;
  readonly applied: readonly string[];
}

/** Применяет неприменённые миграции схемы. Идемпотентно. */
export class MigrationRunner {
  public constructor(
    private readonly db: SqlDatabase,
    private readonly logger?: Logger,
    private readonly migrations: readonly Migration[] = MIGRATIONS,
  ) {}

  public async run(): Promise<MigrationResult> {
    const from = await this.db.getSchemaVersion();
    const pending = [...this.migrations]
      .filter((migration) => migration.version > from)
      .sort((a, b) => a.version - b.version);

    const applied: string[] = [];
    for (const migration of pending) {
      const changed = await this.db.transaction(async () => {
        // Another API/MCP process may have migrated while this process waited for the write lock.
        if ((await this.db.getSchemaVersion()) >= migration.version) return false;
        if (this.db.location === 'postgres') {
          if (!migration.postgres) throw Error('Missing PostgreSQL migration ' + migration.version);
          await this.db.exec(migration.postgres);
        } else {
          await this.db.exec(migration.sql);
          if (migration.name === 'run-columns') {
            const update = this.db.prepare('UPDATE agent_runs SET lease_token_hash=? WHERE id=?');
            for (const row of (await this.db.prepare("SELECT id, payload ->> '$.leaseToken' AS token FROM agent_runs").all<{id:string;token:string|null}>())) {
              if (row.token) await update.run([createHash('sha256').update(row.token).digest('hex'),row.id]);
            }
          }
        }
        await this.db.setSchemaVersion(migration.version);
        return true;
      });
      if (!changed) continue;
      applied.push(`${String(migration.version).padStart(3, '0')}-${migration.name}`);
      this.logger?.info('Применена миграция схемы', { version: migration.version, name: migration.name });
    }

    const to = await this.db.getSchemaVersion();
    return { from, to, applied };
  }

  public get latestVersion(): number {
    return LATEST_SCHEMA_VERSION;
  }
}
