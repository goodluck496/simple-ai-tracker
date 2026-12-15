import type { AgentRole } from '../../../shared/automation/contracts.js';
import type { SkillSummary } from '../../../shared/automation/skills.js';
import type { SqlDatabase } from '../db/sql-database.js';

export interface SkillUsageMetric {
  skillId: string;
  name: string;
  description: string;
  uses: number;
  uniqueRuns: number;
  roles: AgentRole[];
  lastUsedAt: string | null;
  unused: boolean;
}

export class SkillUsageTracker {
  public constructor(private readonly db: SqlDatabase) {
    this.ensureSchema();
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

  public metrics(catalog: SkillSummary[]): SkillUsageMetric[] {
    const rows = this.db.prepare(`
      SELECT skill_id,
             COUNT(*) as uses,
             COUNT(DISTINCT run_id) as unique_runs,
             GROUP_CONCAT(DISTINCT role) as roles,
             MAX(used_at) as last_used_at
      FROM skill_usage_events
      GROUP BY skill_id
    `).all() as {
      skill_id: string;
      uses: number;
      unique_runs: number;
      roles: string | null;
      last_used_at: string | null;
    }[];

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
        uses: row?.uses ?? 0,
        uniqueRuns: row?.unique_runs ?? 0,
        roles: row?.roles ? (row.roles.split(',').filter(Boolean) as AgentRole[]) : [],
        lastUsedAt: row?.last_used_at ?? null,
        unused: !row || row.uses === 0,
      });
    }

    // Include any recorded skill IDs that may have been deleted from the catalog
    for (const row of rows) {
      if (seen.has(row.skill_id)) continue;
      result.push({
        skillId: row.skill_id,
        name: row.skill_id,
        description: '',
        uses: row.uses,
        uniqueRuns: row.unique_runs,
        roles: row.roles ? (row.roles.split(',').filter(Boolean) as AgentRole[]) : [],
        lastUsedAt: row.last_used_at,
        unused: false,
      });
    }

    return result.sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name));
  }
}
