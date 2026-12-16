import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import pg from 'pg';

const ddl = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const tables = [...ddl.matchAll(/^CREATE TABLE (\w+) /gm)].map(m => m[1]).filter(t => t !== 'task_search');
const optional = new Set(['skill_usage_events','mcp_usage_events','skill_access_events']);
const ignored = new Set(['sqlite_sequence','task_search','task_search_data','task_search_idx',
  'task_search_content','task_search_docsize','task_search_config']);
const quote = pg.escapeIdentifier;
const sha = value => createHash('sha256').update(value).digest('hex');

function normalize(value, type) {
  if (value === null) return null;
  if (type === 'jsonb') return JSON.parse(value);
  if (type === 'timestamp with time zone') return new Date(value).toISOString();
  if (type === 'boolean') {
    if (![0,1].includes(value)) throw new Error('Invalid boolean');
    return Boolean(value);
  }
  if (type === 'bigint') return String(value);
  return value;
}

function checkSource(db, name) {
  if (![9,10].includes(db.prepare('PRAGMA user_version').get().user_version)) throw new Error(name + ': expected SQLite v9 or v10');
  if (db.prepare('PRAGMA integrity_check(1)').get().integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
    throw new Error(name + ': SQLite integrity check failed');
  }
  const found = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
  for (const t of found) if (!ignored.has(t) && !tables.includes(t)) throw new Error('Unknown table: ' + t);
  for (const t of tables) if (!found.has(t) && !optional.has(t)) throw new Error('Missing table: ' + t);
  return found;
}

async function transfer(client, db, table, exists, fresh) {
  const { rows: columns } = await client.query(
    "SELECT column_name, data_type, is_identity FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 AND is_generated='NEVER' ORDER BY ordinal_position", [table]);
  const derived = ['started_at','lease_until','lease_token_hash','rowid'];
  const fields = columns.filter(c => !derived.includes(c.column_name));
  const keys = fields.map(c => c.column_name);
  const names = keys.map(quote).join(',');
  const source = exists ? db.prepare('PRAGMA table_info(' + quote(table) + ')').all()
    .filter(c => table !== 'agent_runs' || c.name !== 'lease_token_hash') : [];
  if (!keys.length || (exists && !isDeepStrictEqual(source.map(c => c.name).sort(), [...keys].sort()))) {
    throw new Error('Column mismatch: ' + table);
  }
  const sql = 'SELECT ' + names + ' FROM ' + quote(table);
  const data = exists ? db.prepare(sql + (table === 'agent_contexts' ? ' ORDER BY rowid' : '')).all() : [];
  const expected = data.map(row => fields.map(c => normalize(row[c.column_name], c.data_type)));
  if (fresh) {
    for (let start = 0; start < data.length; start += 200) {
      const values = [];
      const tuples = expected.slice(start,start+200).map((row, index) => '(' + row.map((v,i) => {
        const param = fields[i].data_type === 'jsonb' ? data[start + index][keys[i]] : v;
        return '$' + values.push(param);
      }).join(',') + ')');
      await client.query('INSERT INTO ' + quote(table) + ' (' + names + ') VALUES ' + tuples.join(','), values);
    }
  }
  // SQLite and PostgreSQL may serialize JSON keys in different orders. Compare by primary key.
  const pk = source.filter(c => c.pk).map(c => keys.indexOf(c.name));
  const key = row => JSON.stringify(pk.map(i => row[i]));
  const wanted = new Map(expected.map(row => [key(row), row]));
  const result = await client.query({ text: sql, rowMode: 'array' });
  if (result.rowCount !== data.length || wanted.size !== data.length) throw new Error('Count mismatch: ' + table);
  for (const row of result.rows) {
    const actual = row.map((v,i) => v instanceof Date ? v.toISOString() : v);
    if (!isDeepStrictEqual(actual,wanted.get(key(actual)))) throw new Error('Data mismatch: ' + table);
  }
  if (fields.some(c => c.is_identity === 'YES')) {
    const seq = exists ? db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(table)?.seq ?? 0 : 0;
    const maximum = data.reduce((n,row) => Math.max(n,row.id), seq);
    if (fresh && maximum) {
      await client.query("SELECT setval(pg_get_serial_sequence($1,'id'), $2, true)", [table, maximum]);
    }
    const state = (await client.query('SELECT last_value,is_called FROM ' + quote(table + '_id_seq'))).rows[0];
    if (Number(state.last_value) !== (maximum || 1) || state.is_called !== (maximum > 0)) throw new Error('Sequence mismatch: ' + table);
  }
  return data.length;
}

export async function migrate(client, root, name) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,49}$/.test(name)) throw new Error('Invalid workspace');
  const db = new DatabaseSync(join(root,name + '.db'), { readOnly:true });
  try {
    const found = checkSource(db,name);
    const schema = schemaFor(name);
    const fresh = !(await client.query('SELECT 1 FROM pg_namespace WHERE nspname=$1',[schema])).rowCount;
    if (fresh) await client.query('CREATE SCHEMA ' + quote(schema));
    await client.query('SET LOCAL search_path TO ' + quote(schema) + ', pg_catalog');
    if (fresh) {
      await client.query(ddl);
      await client.query('CREATE TABLE sat_import_info(workspace text PRIMARY KEY, ddl_sha256 text NOT NULL)');
      await client.query('INSERT INTO sat_import_info VALUES ($1,$2)', [name,sha(ddl)]);
    } else if (!(await client.query('SELECT 1 FROM sat_import_info WHERE workspace=$1 AND ddl_sha256=$2',[name,sha(ddl)])).rowCount) {
      throw new Error('Incompatible destination: ' + name);
    }
    const counts = {};
    for (const table of tables) counts[table] = await transfer(client,db,table,found.has(table),fresh);
    if (fresh) await client.query(`INSERT INTO task_search(task_id,title,description,comments,tags)
      SELECT t.id,t.title,t.description,
        COALESCE((SELECT string_agg(c.text,' ' ORDER BY c.id) FROM task_comments c WHERE c.task_id=t.id),''),
        COALESCE((SELECT string_agg(g.name,' ' ORDER BY g.id) FROM task_tags tt JOIN tags g ON g.id=tt.tag_id WHERE tt.task_id=t.id),'')
      FROM tasks t`);
    const search = await client.query('SELECT count(*) n FROM task_search');
    if (Number(search.rows[0].n) !== counts.tasks) throw new Error('Search mismatch: ' + name);
    console.log(name, fresh ? 'copied' : 'verified', 'tasks',counts.tasks,'runs',counts.agent_runs,
      'events',counts.agent_run_events,'MCP',counts.mcp_usage_events,'rows',Object.values(counts).reduce((a,b) => a+b,0));
  } finally { db.close(); }
}

export const schemaFor = name => 'sat_' + sha(name).slice(0,24);
export const connectOptions = {
  connectionString: process.env.DATABASE_URL,
  password: process.env.PGPASSWORD_FILE ? readFileSync(process.env.PGPASSWORD_FILE,'utf8').trim() : process.env.PGPASSWORD,
  connectionTimeoutMillis: 10000,
};
