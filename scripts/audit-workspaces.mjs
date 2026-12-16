#!/usr/bin/env node
/**
 * Unified health audit across all Simple AI Tracker workspaces (SQLite DBs in ./data).
 * Checks deprecated agy.exe models, low maxStageToolCalls, risky postOperations,
 * missing MCP executables, and recent failed/interrupted runs.
 *
 * Usage:
 *   npm run audit:workspaces
 *   node scripts/audit-workspaces.mjs --json
 *   node scripts/audit-workspaces.mjs --dir ./data
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DEPRECATED_AGY_MODELS = {
  'gemini-3.8-flash-low': 'gemini-4-hydrogen-low',
  'gemini-3.8-flash-medium': 'gemini-4-hydrogen-medium',
  'gemini-3.8-flash-high': 'gemini-4-hydrogen-high',
  'gemini-4-argon-low': 'gemini-4-carbon-low',
  'gemini-4-argon-medium': 'gemini-4-carbon-medium',
  'gemini-4-argon-high': 'gemini-4-carbon-high',
};

const args = process.argv.slice(2);
const jsonMode = args.includes('--json');
const warnOnly = args.includes('--warn-only');
if (process.env.SAT_SKIP_WORKSPACE_AUDIT === '1') {
  console.log('⏭️  Аудит проектов пропущен (SAT_SKIP_WORKSPACE_AUDIT=1).');
  process.exit(0);
}
const dirIdx = args.indexOf('--dir');
const dataDir = path.resolve(dirIdx >= 0 && args[dirIdx + 1] ? args[dirIdx + 1] : (process.env.SAT_DATA_DIR || 'data'));

function commandExists(command) {
  const trimmed = String(command || '').trim();
  if (!trimmed) return false;
  if (path.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) return fs.existsSync(trimmed);
  const dirs = (process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  for (const dir of dirs) {
    if (fs.existsSync(path.join(dir, trimmed))) return true;
    for (const ext of exts) {
      if (ext && (fs.existsSync(path.join(dir, trimmed + ext.toLowerCase())) || fs.existsSync(path.join(dir, trimmed + ext.toUpperCase())))) {
        return true;
      }
    }
  }
  return false;
}

async function auditDbFile(filePath, pgClient) {
  const workspace = path.basename(filePath, path.extname(filePath));
  const issues = [];
  let settings = null;
  let recentFailed = 0;
  let totalRuns = 0;

  if (pgClient) {
    const {schemaFor} = await import('./postgres/migrate.mjs');
    const schema = schemaFor(workspace);
    const row = (await pgClient.query("SELECT value FROM "+schema+".tracker_meta WHERE key='automation_settings_v1'")).rows[0];
    if (row) settings = JSON.parse(row.value);
    for (const run of (await pgClient.query('SELECT status, count(*) AS c FROM '+schema+'.agent_runs GROUP BY status')).rows) {
      totalRuns += Number(run.c);
      if (['failed','interrupted'].includes(run.status)) recentFailed += Number(run.c);
    }
  } else {
  let db;
  try {
    db = new DatabaseSync(filePath, { readOnly: true });
    db.prepare('SELECT 1').get();
  } catch {
    try { db?.close(); } catch { /* ignore */ }
    db = new DatabaseSync(filePath);
    db.exec('PRAGMA query_only = ON');
  }
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    if (tables.includes('tracker_meta')) {
      const row = db.prepare("SELECT value FROM tracker_meta WHERE key IN ('automation_settings_v1', 'automation_settings') LIMIT 1").get();
      if (row?.value) settings = JSON.parse(row.value);
    }
    if (tables.includes('agent_runs')) {
      const counts = db.prepare("SELECT status, COUNT(*) as c FROM agent_runs GROUP BY status").all();
      for (const row of counts) {
        totalRuns += Number(row.c || 0);
        if (row.status === 'failed' || row.status === 'interrupted') recentFailed += Number(row.c || 0);
      }
    }
  } finally {
    db.close();
  }
  }

  if (!settings) {
    return { workspace, ok: true, configured: false, totalRuns, recentFailed, issues };
  }

  const allAgents = [
    ...(settings.agents || []),
    ...(settings.doctorAgent ? [settings.doctorAgent] : []),
  ];
  for (const agent of allAgents) {
    if (agent.runner !== 'antigravity') continue;
    const model = String(agent.model || '').trim();
    if (!model) {
      issues.push({ severity: 'warning', code: 'MODEL_EMPTY', message: `${agent.role}: не указана модель antigravity` });
    } else if (DEPRECATED_AGY_MODELS[model]) {
      issues.push({
        severity: 'error',
        code: 'MODEL_DEPRECATED',
        message: `${agent.role}: устаревшая модель «${model}» → «${DEPRECATED_AGY_MODELS[model]}»`,
      });
    }
  }

  if (typeof settings.maxStageToolCalls === 'number' && settings.maxStageToolCalls < 40) {
    issues.push({
      severity: 'warning',
      code: 'LOW_TOOL_LIMIT',
      message: `Низкий maxStageToolCalls=${settings.maxStageToolCalls} (рекомендуется 80–120)`,
    });
  }

  for (const op of settings.postOperations || []) {
    const full = `${op.command} ${(op.args || []).join(' ')}`.trim();
    if (/docker:run|docker\s+compose\s+up/i.test(full)) {
      issues.push({
        severity: 'warning',
        code: 'RISKY_POST_OP',
        message: `Рискованная postOperation «${full}» может перезапустить контейнер трекера`,
      });
    }
  }

  for (const mcp of settings.mcpServers || []) {
    if (mcp.command && !args.includes('--skip-host-executables') && !commandExists(mcp.command)) {
      issues.push({
        severity: 'error',
        code: 'MCP_COMMAND_MISSING',
        message: `MCP «${mcp.name}»: команда «${mcp.command}» не найдена в PATH`,
      });
    }
  }

  return {
    workspace,
    ok: !issues.some(i => i.severity === 'error'),
    configured: true,
    repositoryPath: settings.repositoryPath || '',
    maxStageToolCalls: settings.maxStageToolCalls ?? 60,
    totalRuns,
    recentFailed,
    issues,
  };
}

if (!fs.existsSync(dataDir)) {
  if (jsonMode) {
    console.log(JSON.stringify({ dataDir, checkedAt: new Date().toISOString(), ok: true, workspaces: [] }, null, 2));
  } else {
    console.log(`⚪ Директория баз данных ещё не создана (${dataDir}) — аудит пропущен.`);
  }
  process.exit(0);
}

const dbFiles = fs.readdirSync(dataDir)
  .filter(f => f.endsWith('.db') || f.endsWith('.sqlite'))
  .map(f => path.join(dataDir, f))
  .sort();

const reports = [];
if (process.env.SAT_DB_DRIVER === 'postgres') {
  const {connectOptions} = await import('./postgres/migrate.mjs');
  const {default:pg} = await import('pg');
  const client = new pg.Client(connectOptions);
  await client.connect();
  try {
    const registry = JSON.parse(fs.readFileSync(path.join(dataDir,'workspaces.json'),'utf8'));
    for (const ws of registry.workspaces) reports.push(await auditDbFile(ws.name+'.db', client));
  } finally { await client.end(); }
} else {
  for (const file of dbFiles) reports.push(await auditDbFile(file));
}
const hasErrors = reports.some(r => !r.ok);

if (jsonMode) {
  console.log(JSON.stringify({ dataDir, checkedAt: new Date().toISOString(), ok: !hasErrors, workspaces: reports }, null, 2));
} else {
  console.log(`\n🔍 Аудит проектов Simple AI Tracker (${dataDir}) — проверено: ${reports.length}\n`);
  for (const r of reports) {
    const badge = !r.configured ? '⚪ не настроен' : r.ok ? (r.issues.length ? '🟡 предупреждения' : '🟢 OK') : '🔴 ошибки';
    console.log(`${badge}  ${r.workspace}  (toolCalls=${r.maxStageToolCalls ?? '-'}, runs=${r.totalRuns}, failed/int=${r.recentFailed})`);
    for (const issue of r.issues) {
      console.log(`    ${issue.severity === 'error' ? '❌' : '⚠️'} [${issue.code}] ${issue.message}`);
    }
  }
  if (hasErrors) {
    console.log('\n⛔ Запуск остановлен из-за ошибок конфигурации проектов. Исправьте их или задайте SAT_SKIP_WORKSPACE_AUDIT=1 для принудительного запуска.\n');
  } else {
    console.log('');
  }
}

process.exit(hasErrors && !warnOnly ? 1 : 0);
