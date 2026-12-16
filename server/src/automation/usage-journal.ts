import { executeAsync, statements, type Plan } from '../db/repository-plan.js';
import type { SqlDatabase } from '../db/sql-database.js';
import { McpUsageTracker } from './mcp-usage.js';

const cursor = 'usage_journal_v1';
const tool = /^(?:Antigravity|Model API) tool call_mcp_tool(?: \(([\w.-]{1,128})\/([\w.-]{1,180})\))?: (завершён\.|ошибка(?: — .*|\.))$/;
const codex = /^MCP ([\w.-]{1,100})\/([\w.-]{1,100}): (завершён\.|ошибка(?: \(.*\))?\.)$/;
const file = /^Antigravity tool read_file \((?:.*\/)?\.sat\/skills\/[\w-]+\/([\w-]{1,80})-v\d+\.md(?::\d+)?\): завершён\.$/;
const read = /^Model API tool read_skill \(([\w-]{1,80})\): завершён\.$/;

export function ensureAccessSchema(db: SqlDatabase): void {
  db.exec(`CREATE TABLE IF NOT EXISTS skill_access_events (
      event_id INTEGER NOT NULL, skill_id TEXT NOT NULL, kind TEXT NOT NULL,
      PRIMARY KEY(event_id, skill_id, kind))`);
}

type Entry = { id: number; run_id: string; task_id: string; at: string; kind: string; text: string };

/** The journal is durable even for interrupted stages. Index only terminal lines, once per workspace. */
export function indexUsageJournal(db: SqlDatabase): Promise<void> {
  ensureAccessSchema(db);
  new McpUsageTracker(db);
  return executeAsync(db, indexEntries(), true);
}

function *indexEntries(): Plan<void> {
  const previous = Number((yield* statements.prepare('SELECT value FROM tracker_meta WHERE key=?').get<{value:string}>([cursor]))?.value ?? 0);
  const end = (yield* statements.prepare('SELECT MAX(id) AS id FROM agent_run_events').get<{id:number|null}>())?.id;
  if (!end || end <= previous) return;
  const access = statements.prepare('INSERT INTO skill_access_events(event_id,skill_id,kind) VALUES(?,?,?) ON CONFLICT DO NOTHING');
  const stage = statements.prepare("SELECT text FROM agent_run_events WHERE run_id=? AND id<? AND kind='stage' ORDER BY id DESC LIMIT 1");
  const page = statements.prepare(`SELECT e.id,e.run_id,r.task_id,e.at,e.kind,e.text FROM agent_run_events e
    JOIN agent_runs r ON r.id=e.run_id WHERE e.id>? AND e.id<=? AND
    (e.kind='skills_offered' OR (e.kind='progress' AND
      (e.text LIKE '%MCP %/%:%' OR e.text LIKE '%call_mcp_tool%' OR e.text LIKE '%read_file%' OR e.text LIKE '%read_skill%')))
    ORDER BY e.id LIMIT 200`);
  let after = previous;
  while (after < end) {
    const rows = yield* page.all<Entry>([after, end]);
    if (!rows.length) break;
    for (const row of rows) {
      after = row.id;
      if (row.kind === 'skills_offered') {
        for (const id of row.text.split(',')) yield* access.run([row.id, id, 'offered']);
        continue;
      }
      for (const line of row.text.split(/\r?\n/)) {
        const skill = file.exec(line.replaceAll('\\', '/')) ?? read.exec(line);
        if (skill) yield* access.run([row.id, skill[1], 'read']);
        const match = tool.exec(line) ?? codex.exec(line);
        if (!match) continue;
        const role = (yield* stage.get<{text:string}>([row.run_id, row.id]))?.text.split(':')[0] || 'unknown';
        yield* statements.prepare(`INSERT INTO mcp_usage_events
          (server_name,tool_name,run_id,task_id,role,ok,duration_ms,called_at)
          VALUES(?,?,?,?,?,?,?,?)`).run([match[1] ?? 'Имя не записано', match[2] ?? '?',
            row.run_id, row.task_id, role, match[3] === 'завершён.' ? 1 : 0, 0, row.at]);
      }
    }
  }
  yield* statements.prepare('INSERT INTO tracker_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run([cursor, String(end)]);
}
