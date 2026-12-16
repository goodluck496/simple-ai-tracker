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
      const stmt = db.prepare(query);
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
