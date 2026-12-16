import { CompiledQuery, sql } from 'kysely';
import type { AsyncDatabase } from './async-database.js';
import type { SqlDatabase, SqlRunResult, SqlValue } from './sql-database.js';
import { postgresSql } from './postgres-database.js';

interface Request {
  source: string;
  method: 'get' | 'all' | 'run';
  params?: readonly SqlValue[];
}

/** A repository describes a sequence of dependent statements once. The caller
 * drives it on an existing sync transaction or on a pooled Kysely connection. */
export type Plan<T> = Generator<Request, T, unknown>;

export const statements = {
  prepare(source: string) {
    return {
      *get<T>(params?: readonly SqlValue[]): Plan<T | undefined> {
        return (yield { source, method: 'get', params }) as T | undefined;
      },
      *all<T>(params?: readonly SqlValue[]): Plan<T[]> {
        return (yield { source, method: 'all', params }) as T[];
      },
      *run(params?: readonly SqlValue[]): Plan<SqlRunResult> {
        return (yield { source, method: 'run', params }) as SqlRunResult;
      },
    };
  },
};

export function executeSync<T>(db: SqlDatabase, plan: Plan<T>): T {
  let step = plan.next();
  while (!step.done) {
    const { source, method, params } = step.value;
    step = plan.next(db.prepare(source)[method](params));
  }
  return step.value;
}

async function executeOn<T>(connection: AsyncDatabase, plan: Plan<T>): Promise<T> {
  let step = plan.next();
  while (!step.done) {
    const { source, method, params } = step.value;
    const result = await connection.executeQuery(CompiledQuery.raw(postgresSql(source), [...params ?? []]));
    const rows = result.rows as Record<string,unknown>[];
    step = plan.next(method === 'run'
      ? { changes: Number(result.numAffectedRows ?? 0), lastInsertRowId: Number(rows[0]?.id ?? 0) }
      : method === 'get' ? rows[0] : rows);
  }
  return step.value;
}

export async function executeAsync<T>(db: SqlDatabase, plan: Plan<T>, write: boolean): Promise<T> {
  // With node:sqlite keep the entire operation in a single turn. No await can
  // interleave another request on the same handle inside BEGIN IMMEDIATE.
  if (db.location !== 'postgres') {
    return write ? db.transaction(() => executeSync(db, plan)) : executeSync(db, plan);
  }
  if (!write) return db.queries.transaction().setIsolationLevel('repeatable read').execute(trx => executeOn(trx, plan));
  return db.queries.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(hashtextextended(current_schema()::text,0))`.execute(trx);
    return executeOn(trx, plan);
  });
}
