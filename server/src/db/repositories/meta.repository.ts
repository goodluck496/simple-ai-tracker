import { statements, type Plan } from '../repository-plan.js';
import type { MetaRepository } from '../../domain/ports.js';

export class MetaRepositoryPlan {

  public *get(key: string): Plan<string | null> {
    const row = yield* statements.prepare('SELECT value FROM tracker_meta WHERE key = ?').get<{ value: string }>([key]);
    return row?.value ?? null;
  }

  public *set(key: string, value: string): Plan<void> {
    yield* statements
      .prepare('INSERT INTO tracker_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run([key, value]);
  }

  public *all(): Plan<Record<string, string>> {
    const rows = yield* statements.prepare('SELECT key, value FROM tracker_meta ORDER BY key ASC').all<{
      key: string;
      value: string;
    }>();
    const result: Record<string, string> = {};
    for (const row of rows) result[row.key] = row.value;
    return result;
  }
}
