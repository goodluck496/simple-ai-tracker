import type { SqlDatabase, SqlRunResult, SqlValue } from './sql-database.js';

interface Request {
  source: string;
  method: 'get' | 'all' | 'run';
  params?: readonly SqlValue[];
}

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

export function executeAsync<T>(db: SqlDatabase, plan: Plan<T>, write = false): Promise<T> {
  return db.transaction(async () => {
    let step = plan.next();
    while (!step.done) {
      const {source,method,params} = step.value;
      step = plan.next(await db.prepare(source)[method](params));
    }
    return step.value;
  }, !write);
}
