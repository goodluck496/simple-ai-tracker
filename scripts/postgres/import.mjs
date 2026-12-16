import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { migrate, connectOptions } from './migrate.mjs';

const base = process.env.SAT_SNAPSHOT_DIR ?? 'data/pg-snapshots';
const {id,names} = JSON.parse(readFileSync(join(base,'latest.json'),'utf8'));
if (!/^[0-9a-f-]{36}$/.test(id) || !Array.isArray(names) || !names.includes('default')
    || new Set(names).size !== names.length || names.some(name=> !/^[a-z0-9][a-z0-9_-]{0,49}$/.test(name))) {
  throw new Error('Invalid snapshot manifest');
}
const client = new pg.Client(connectOptions);
await client.connect();
try {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  await client.query("SET LOCAL TIME ZONE 'UTC'");
  await client.query('SELECT pg_advisory_xact_lock(165,114)');
  for (const name of names) await migrate(client,join(base,id),name);
  await client.query('COMMIT');
  console.log('Committed and verified',id);
} catch (error) {
  await client.query('ROLLBACK');
  console.error('Import rolled back:',error.code ?? 'validation', error.message);
  process.exitCode = 1;
} finally { await client.end(); }
