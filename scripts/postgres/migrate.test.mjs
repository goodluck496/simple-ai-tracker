import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { connectOptions, migrate, schemaFor } from './migrate.mjs';

test('new workspace, repeat, drift detection and rollback in PostgreSQL', async () => {
  const base = process.env.SAT_SNAPSHOT_DIR ?? 'data/pg-snapshots';
  const { id, names } = JSON.parse(readFileSync(join(base, 'latest.json'),'utf8'));
  const smallest = names.map(n => join(base, id, n + '.db')).sort((a,b) => statSync(a).size - statSync(b).size)[0];
  const name = 'test-' + randomUUID();
  const root = mkdtempSync(join(tmpdir(), 'sat-pg-'));
  const client = new pg.Client(connectOptions);
  try {
    copyFileSync(smallest,join(root, name + '.db'));
    await client.connect();
    const count = async () => (await client.query('SELECT 1 FROM pg_namespace WHERE nspname=$1',[schemaFor(name)])).rowCount;
    assert.equal(await count(),0);
    await client.query('BEGIN');
    try {
      await assert.rejects(migrate(client,root,'../default'),/Invalid workspace/);
      await migrate(client,root,name);
      await migrate(client,root,name);
      await client.query("INSERT INTO tracker_meta(key,value) VALUES ('test_drift','1')");
      await assert.rejects(migrate(client,root,name), /Count mismatch: tracker_meta/);
      assert.equal((await client.query("SELECT value FROM tracker_meta WHERE key='test_drift'")).rows[0].value,'1');
      await client.query("DELETE FROM tracker_meta WHERE key='test_drift'");
      await client.query("UPDATE tracker_meta SET value=value || 'x' WHERE key='id_prefix'");
      await assert.rejects(migrate(client,root,name), /Data mismatch: tracker_meta/);
    } finally { await client.query('ROLLBACK'); }
    assert.equal(await count(),0);
  } finally {
    await client.end();
    rmSync(root, {recursive:true,force:true});
  }
});
