import { KyselyDatabase, sqliteQueries, type AsyncDatabase } from './async-database.js';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SqlDatabase, SqlDatabaseFactory, SqlDatabaseOptions } from './sql-database.js';

/**
 * Реализация SqlDatabase на встроенном в Node драйвере node:sqlite.
 * Без внешних зависимостей и нативной сборки — важно для переносимости проекта.
 */
export class NodeSqliteDatabase extends KyselyDatabase implements SqlDatabaseFactory {
  private readonly db: DatabaseSync;
  protected readonly pool: AsyncDatabase;
  readonly location = 'node:sqlite';

  public constructor(options: SqlDatabaseOptions) {
    super();
    if (options.file !== ':memory:') {
      fs.mkdirSync(path.dirname(options.file), { recursive: true });
    }
    this.db = new DatabaseSync(options.file, {
      readOnly: options.readOnly ?? false,
      enableForeignKeyConstraints: true,
    });
    if (!options.readOnly) {
      this.db.exec('PRAGMA busy_timeout = 15000');
      try {
        this.db.exec('PRAGMA journal_mode = WAL');
      } catch (error) {
        const sqliteError = error as { errcode?: number };
        if (sqliteError?.errcode === 4618) {
          throw new Error(
            `SQLite не смог открыть SHM-файл для "${options.file}" (SQLITE_IOERR_SHMOPEN / 4618). ` +
            'Обычно это происходит в Docker на Windows, когда файл БД удерживает локальный хостовый процесс ' +
            '(worker.mjs или mcp-launcher.mjs). Остановите локальные процессы (npm run worker:stop и локальные MCP) и перезапустите контейнер.',
            { cause: error },
          );
        }
        throw error;
      }
      this.db.exec('PRAGMA synchronous = NORMAL');
      this.db.exec('PRAGMA journal_size_limit = 67108864');
    }
    this.pool = sqliteQueries(this.db);
  }

  public open(options: SqlDatabaseOptions): SqlDatabase { return new NodeSqliteDatabase(options); }

  async backupTo(file: string) {
    fs.mkdirSync(path.dirname(file), {recursive:true});
    await this.prepare('VACUUM INTO ?').run([file]);
  }
  async getSchemaVersion() {
    return (await this.prepare('PRAGMA user_version').get<{user_version:number}>())?.user_version ?? 0;
  }
  async setSchemaVersion(version:number) {
    if (!Number.isSafeInteger(version) || version < 0) throw Error('Invalid schema version');
    await this.exec('PRAGMA user_version = ' + version);
  }
  override async close() {
    await super.close();
    if (this.db.isOpen) this.db.close();
  }
}
