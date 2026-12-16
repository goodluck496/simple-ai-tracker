import { AsyncLocalStorage } from 'node:async_hooks';
import type { SqlDatabase, SqlStatement, SqlValue } from './sql-database.js';
import { Kysely, PostgresDialect, SqliteDialect, CompiledQuery } from 'kysely';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import pg from 'pg';

interface Usage { role: string; task_id: string; run_id: string }
export interface Tables {
  skill_usage_events: Usage & { skill_id: string; used_at: string };
  skill_access_events: { event_id: number; skill_id: string; kind: string };
  mcp_usage_events: Usage & { server_name: string; tool_name: string; ok: boolean | number; duration_ms: number; called_at: string };
  agent_runs: { id: string; task_id: string; status: string; started_at: string | null; updated_at: string };
  tracker_meta: { key: string; value: string };
}
export type AsyncDatabase = Kysely<Tables>;

export function postgresQueries(workspace: string): AsyncDatabase {
  const schema = 'sat_' + createHash('sha256').update(workspace).digest('hex').slice(0, 24);
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    password: process.env.PGPASSWORD_FILE ? readFileSync(process.env.PGPASSWORD_FILE, 'utf8').trim() : process.env.PGPASSWORD,
    max: 3, connectionTimeoutMillis: 10000, idleTimeoutMillis: 10000, allowExitOnIdle: true,
    types: {
      getTypeParser(oid, format) {
        if (format === 'binary') return pg.types.getTypeParser(oid, format);
        // Preserve the row contract of the synchronous port for the same SQL.
        if (oid === 20 || oid === 1700) return Number;
        if (oid === 16) return (v: string) => Number(v === 't');
        if (oid === 3802) return (v: string) => v;
        if (oid === 1184) return (v: string) => new Date(v).toISOString();
        return pg.types.getTypeParser(oid, format);
      },
    },
    statement_timeout: 30000, lock_timeout: 12000,
  });
  pool.on('error', error => console.error('PostgreSQL query pool', error.message));
  return new Kysely<Tables>({ dialect: new PostgresDialect({
    pool, onCreateConnection: async connection => {
      await connection.executeQuery(CompiledQuery.raw('SET search_path TO ' + schema + ', pg_catalog'));
    },
  }) });
}

export function sqliteQueries(db: DatabaseSync): AsyncDatabase {
  return new Kysely<Tables>({ dialect: new SqliteDialect({ database: {
    close() { /* NodeSqliteDatabase owns the handle. */ },
    prepare(query) {
      if (query.startsWith('/*script*/')) {
        return { reader: false, all: () => [], *iterate() {}, run: () => {
          db.exec(query);
          return {changes: 0, lastInsertRowid: 0};
        } };
      }
      const stmt = db.prepare(query === 'begin' ? 'BEGIN IMMEDIATE' : query);
      return {
        reader: stmt.columns().length > 0,
        all: args => stmt.all(...args as SQLInputValue[]),
        iterate: args => stmt.iterate(...args as SQLInputValue[]),
        run: args => {
          const result = stmt.run(...args as SQLInputValue[]);
          return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
        },
      };
    },
  } }) });
}

interface Scope { connection: AsyncDatabase; active: boolean; readOnly: boolean }

/** A transaction belongs to the current async chain, never to the workspace as a whole. */
export abstract class KyselyDatabase implements SqlDatabase {
  abstract readonly location: string;
  protected abstract readonly pool: AsyncDatabase;
  private readonly context = new AsyncLocalStorage<Scope>();

  get queries(): AsyncDatabase {
    const scope = this.context.getStore();
    return scope?.active ? scope.connection : this.pool;
  }

  protected translate(source: string) { return source; }
  protected async lock(_connection: AsyncDatabase): Promise<void> {}

  async transaction<T>(fn: () => T | Promise<T>, readOnly = false): Promise<T> {
    const parent = this.context.getStore();
    if (parent?.active) {
      if (parent.readOnly && !readOnly) throw Error('Cannot start a write inside a read transaction');
      return fn();
    }
    const builder = this.pool.transaction();
    const tx = readOnly && this.location === 'postgres' ? builder.setIsolationLevel('repeatable read') : builder;
    return tx.execute(async connection => {
      if (!readOnly) await this.lock(connection);
      const scope = {connection, active:true, readOnly};
      try { return await this.context.run(scope, fn); }
      finally { scope.active = false; }
    });
  }

  prepare(source: string): SqlStatement {
    const query = this.translate(source);
    const execute = (params: readonly SqlValue[] = []) =>
      this.queries.executeQuery<Record<string, unknown>>(CompiledQuery.raw(query, [...params]));
    return {
      get: async <T>(params?: readonly SqlValue[]) => (await execute(params)).rows[0] as T | undefined,
      all: async <T>(params?: readonly SqlValue[]) => (await execute(params)).rows as T[],
      run: async params => {
        const result = await execute(params);
        return { changes: Number(result.numAffectedRows ?? 0),
          lastInsertRowId: Number(result.insertId ?? result.rows?.[0]?.id ?? 0) };
      },
    };
  }

  async exec(source: string) {
    await this.queries.executeQuery(CompiledQuery.raw('/*script*/' + source));
  }

  abstract getSchemaVersion(): Promise<number>;
  abstract setSchemaVersion(version: number): Promise<void>;
  abstract backupTo(file: string): Promise<void>;
  async close() { await this.pool.destroy(); }
}
