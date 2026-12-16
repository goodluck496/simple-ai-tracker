import { sql } from 'kysely';
import { ensureAccessSchema } from './usage-journal.js';
import type { AgentRole } from '../../../shared/automation/contracts.js';
import type { SkillSummary } from '../../../shared/automation/skills.js';
import type { SqlDatabase } from '../db/sql-database.js';

export interface SkillUsageMetric {
  skillId: string;
  name: string;
  description: string;
  offered: number;
  reads: number;
  uses: number;
  uniqueRuns: number;
  roles: AgentRole[];
  lastUsedAt: string | null;
  unused: boolean;
}

export class SkillUsageTracker {
  public constructor(private readonly db: SqlDatabase) {
    this.ensureSchema();
    ensureAccessSchema(this.db);
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS skill_usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        skill_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        role TEXT NOT NULL,
        used_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_skill_usage_skill_id ON skill_usage_events(skill_id, used_at);
    `);
  }

  public record(input: {
    skillIds: string[];
    runId: string;
    taskId: string;
    role: string;
    usedAt?: string;
  }): number {
    const unique = [...new Set(input.skillIds.map(s => s.trim()).filter(Boolean))];
    if (!unique.length) return 0;
    const usedAt = input.usedAt ?? new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT INTO skill_usage_events (skill_id, run_id, task_id, role, used_at) VALUES (?, ?, ?, ?, ?)`,
    );
    for (const skillId of unique) {
      stmt.run([skillId, input.runId, input.taskId, input.role, usedAt]);
    }
    return unique.length;
  }

  public async metrics(catalog: SkillSummary[]): Promise<SkillUsageMetric[]> {
    const pg = this.db.location === 'postgres';
    const roles = pg ? sql<string>`string_agg(DISTINCT role, ',')` : sql<string>`group_concat(DISTINCT role)`;
    const db = this.db.queries;
    const rows = await db.selectFrom('skill_usage_events').select(({fn}) => [
      'skill_id', fn.countAll().as('uses'), fn.count('run_id').distinct().as('unique_runs'),
      roles.as('roles'), fn.max('used_at').as('last_used_at'),
    ]).groupBy('skill_id').execute();
    const counts = await db.selectFrom('skill_access_events').select([
      'skill_id', sql<number>`count(*) filter (where kind='offered')`.as('offered'),
      sql<number>`count(*) filter (where kind='read')`.as('reads'),
    ]).groupBy('skill_id').execute();
    const access = new Map(counts.map(row => [row.skill_id, {offered: Number(row.offered), reads: Number(row.reads)}]));
    const byId = new Map(rows.map(r => [r.skill_id, r]));
    const result: SkillUsageMetric[] = [];
    const seen = new Set<string>();

    for (const skill of catalog) {
      seen.add(skill.id);
      const row = byId.get(skill.id);
      result.push({
        skillId: skill.id,
        name: skill.name,
        description: skill.description ?? '',
        offered: access.get(skill.id)?.offered ?? 0,
        reads: access.get(skill.id)?.reads ?? 0,
        uses: Number(row?.uses ?? 0),
        uniqueRuns: Number(row?.unique_runs ?? 0),
        roles: row?.roles ? (row.roles.split(',').filter(Boolean) as AgentRole[]) : [],
        lastUsedAt: row ? new Date(row.last_used_at).toISOString() : null,
        unused: !row || Number(row.uses) === 0,
      });
    }

    // Include any recorded skill IDs that may have been deleted from the catalog
    for (const row of rows) {
      if (seen.has(row.skill_id)) continue;
      result.push({
        skillId: row.skill_id,
        name: row.skill_id,
        description: '',
        offered: access.get(row.skill_id)?.offered ?? 0,
        reads: access.get(row.skill_id)?.reads ?? 0,
        uses: Number(row.uses),
        uniqueRuns: Number(row.unique_runs),
        roles: row.roles ? (row.roles.split(',').filter(Boolean) as AgentRole[]) : [],
        lastUsedAt: new Date(row.last_used_at).toISOString(),
        unused: false,
      });
    }

    return result.sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name));
  }
}
