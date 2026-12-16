import { sql } from 'kysely';
import type { AgentRole } from '../../../shared/automation/contracts.js';
import type { ProjectMcp } from '../../../shared/automation/project-mcp.js';
import type { SqlDatabase } from '../db/sql-database.js';

export interface McpUsageMetric {
  serverName: string;
  toolName: string;
  calls: number;
  errors: number;
  errorRate: number;
  avgDurationMs: number;
  uniqueRuns: number;
  roles: AgentRole[];
  lastCalledAt: string | null;
  discovered: boolean;
  unused: boolean;
}

export class McpUsageTracker {
  public constructor(private readonly db: SqlDatabase) {}

  public async ensureSchema(): Promise<void> {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        server_name TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        role TEXT NOT NULL,
        ok INTEGER NOT NULL DEFAULT 1,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        called_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_usage_server_tool ON mcp_usage_events(server_name, tool_name, called_at);
    `);
  }

  public async record(input: {
    serverName: string;
    toolName: string;
    runId: string;
    taskId: string;
    role: string;
    ok: boolean;
    durationMs?: number;
    calledAt?: string;
  }): Promise<void> {
    const serverName = input.serverName.trim();
    const toolName = input.toolName.trim();
    if (!serverName || !toolName) return;
    const calledAt = input.calledAt ?? new Date().toISOString();
    const durationMs = Math.max(0, Math.round(input.durationMs ?? 0));
    await this.db.prepare(
      `INSERT INTO mcp_usage_events (server_name, tool_name, run_id, task_id, role, ok, duration_ms, called_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run([serverName, toolName, input.runId, input.taskId, input.role, input.ok ? 1 : 0, durationMs, calledAt]);
  }

  public async metrics(configuredServers: ProjectMcp[] = []): Promise<McpUsageMetric[]> {
    // Native bridges prefix project servers. Normalize before grouping to preserve distinct-run counts.
    const names = new Set(configuredServers.map(server => server.name));
    const aliases = [...names].filter(name => !names.has('sat_' + name));
    const pg = this.db.location === 'postgres';
    const roles = pg ? sql<string>`string_agg(DISTINCT role, ',')` : sql<string>`group_concat(DISTINCT role)`;
    const server = aliases.length
      ? sql<string>`case server_name ${sql.join(aliases.map(name => sql`when ${'sat_' + name} then ${name}`), sql` `)} else server_name end`
      : sql<string>`server_name`;
    const rows = await this.db.queries.selectFrom('mcp_usage_events').select(({fn}) => [
      server.as('server_name'), 'tool_name', fn.countAll().as('calls'),
      sql<number>`count(*) filter (where not ok)`.as('errors'),
      sql<number>`avg(nullif(duration_ms, 0))`.as('avg_duration_ms'),
      fn.count('run_id').distinct().as('unique_runs'), roles.as('roles'), fn.max('called_at').as('last_called_at'),
    ]).groupBy([sql`1`, 'tool_name']).execute();

    const result: McpUsageMetric[] = [];
    const seenServers = new Set<string>();

    for (const row of rows) {
      seenServers.add(row.server_name.toLowerCase());
      const calls = Number(row.calls ?? 0);
      const errors = Number(row.errors ?? 0);
      result.push({
        serverName: row.server_name,
        toolName: row.tool_name,
        calls,
        errors,
        errorRate: calls > 0 ? Math.round((errors / calls) * 100) : 0,
        avgDurationMs: Math.round(row.avg_duration_ms ?? 0),
        uniqueRuns: Number(row.unique_runs ?? 0),
        roles: row.roles ? (row.roles.split(',').filter(Boolean) as AgentRole[]) : [],
        lastCalledAt: new Date(row.last_called_at).toISOString(),
        discovered: !names.has(row.server_name),
        unused: false,
      });
    }

    for (const server of configuredServers) {
      if (seenServers.has(server.name.toLowerCase())) continue;
      result.push({
        serverName: server.name,
        toolName: '*',
        calls: 0,
        errors: 0,
        errorRate: 0,
        avgDurationMs: 0,
        uniqueRuns: 0,
        roles: [],
        lastCalledAt: null,
        discovered: false,
        unused: true,
      });
    }

    return result.sort((a, b) => b.calls - a.calls || a.serverName.localeCompare(b.serverName));
  }
}
