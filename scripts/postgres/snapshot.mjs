// Run in the API container so all SQLite readers use the same kernel and WAL locks.
import { backup, DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

if (process.env.SAT_DB_DRIVER === 'postgres') throw Error('Use db:backup after PostgreSQL cutover');
const data = '/app/data';
const names = JSON.parse(readFileSync(join(data,'workspaces.json'), 'utf8')).workspaces.map(w => w.name);
if (!names.includes('default') || names.some(n => !/^[a-z0-9][a-z0-9_-]{0,49}$/.test(n) || n === 'tracker')
    || new Set(names).size !== names.length) throw new Error('Invalid registry');
const root = join(data,'pg-snapshots');
const id = randomUUID();
const target = join(root,id);
mkdirSync(target,{ recursive:true });
for (const name of names) {
  const file = (name === 'default' ? 'tracker' : name) + '.db';
  const db = new DatabaseSync(join(data,file), { readOnly:true });
  try {
    // Pin a snapshot across backup steps even if host_poll writes between pages.
    db.exec('BEGIN');
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    await backup(db, join(target, name + '.db'), { rate: 4096 });
    db.exec('COMMIT');
  } finally { db.close(); }
  // Read-only containers cannot create SQLite WAL sidecars next to snapshots.
  const copy = new DatabaseSync(join(target, name + '.db'));
  try {
    if (copy.prepare('PRAGMA journal_mode=DELETE').get().journal_mode !== 'delete') throw new Error('WAL snapshot');
  } finally { copy.close(); }
}
writeFileSync(join(root,id + '.json'), JSON.stringify({ id, names }));
renameSync(join(root,id + '.json'),join(root,'latest.json'));
console.log('Snapshot',id,names);
