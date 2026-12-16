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
  public constructor(private readonly db: SqlDatabase) {
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.db.exec(`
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

  public record(input: {
    serverName: string;
    toolName: string;
    runId: string;
    taskId: string;
    role: string;
    ok: boolean;
    durationMs?: number;
    calledAt?: string;
  }): void {
    const serverName = input.serverName.trim();
    const toolName = input.toolName.trim();
    if (!serverName || !toolName) return;
    const calledAt = input.calledAt ?? new Date().toISOString();
    const durationMs = Math.max(0, Math.round(input.durationMs ?? 0));
    this.db.prepare(
      `INSERT INTO mcp_usage_events (server_name, tool_name, run_id, task_id, role, ok, duration_ms, called_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run([serverName, toolName, input.runId, input.taskId, input.role, input.ok ? 1 : 0, durationMs, calledAt]);
  }

  public metrics(configuredServers: ProjectMcp[] = []): McpUsageMetric[] {
    // Native bridges prefix project servers. Normalize before grouping to preserve distinct-run counts.
    const names = new Set(configuredServers.map(server => server.name));
    const aliases = [...names].filter(name => !names.has('sat_' + name));
    const server = aliases.length
      ? 'CASE server_name ' + aliases.map(() => 'WHEN ? THEN ?').join(' ') + ' ELSE server_name END'
      : 'server_name';
    const rows = this.db.prepare(`
      SELECT ${server} AS server_name,
             tool_name,
             COUNT(*) as calls,
             SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) as errors,
             AVG(NULLIF(duration_ms, 0)) as avg_duration_ms,
             COUNT(DISTINCT run_id) as unique_runs,
             GROUP_CONCAT(DISTINCT role) as roles,
             MAX(called_at) as last_called_at
      FROM mcp_usage_events
      GROUP BY 1, tool_name
    `).all(aliases.flatMap(name => ['sat_' + name, name])) as {
      server_name: string;
      tool_name: string;
      calls: number;
      errors: number;
      avg_duration_ms: number | null;
      unique_runs: number;
      roles: string | null;
      last_called_at: string | null;
    }[];

    const result: McpUsageMetric[] = [];
    const seenServers = new Set<string>();

    for (const row of rows) {
      seenServers.add(row.server_name.toLowerCase());
      const calls = row.calls ?? 0;
      const errors = row.errors ?? 0;
      result.push({
        serverName: row.server_name,
        toolName: row.tool_name,
        calls,
        errors,
        errorRate: calls > 0 ? Math.round((errors / calls) * 100) : 0,
        avgDurationMs: Math.round(row.avg_duration_ms ?? 0),
        uniqueRuns: row.unique_runs ?? 0,
        roles: row.roles ? (row.roles.split(',').filter(Boolean) as AgentRole[]) : [],
        lastCalledAt: row.last_called_at,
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
