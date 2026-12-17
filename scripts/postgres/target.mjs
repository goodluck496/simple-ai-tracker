// Проверка целевой БД перед импортом: какие схемы уже есть, откуда они и есть ли в них строки.
// Только чтение, если не передан --drop-empty (тогда удаляются пустые заглушки от provision --init).
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { connectOptions } from './migrate.mjs';

const name = process.argv[2];
if (!/^sat_(verify|live|restore)(_[0-9]+)?$/.test(name)) throw Error('Expected a dedicated target database');
const dropEmpty = process.argv.includes('--drop-empty');
const ddl = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const tables = [...ddl.matchAll(/^CREATE TABLE (\w+) /gm)].map(m => m[1]).filter(t => t !== 'task_search');
const quote = pg.escapeIdentifier;

const admin = new pg.Client(connectOptions);
await admin.connect();
const exists = (await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [name])).rowCount > 0;
await admin.end();

const report = { database: name, exists, schemas: [], dropped: [] };
if (exists) {
  const db = new pg.Client({ ...connectOptions, database: name });
  await db.connect();
  try {
    const schemas = (await db.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'sat\\_%' ORDER BY nspname"))
      .rows.map(row => row.nspname);
    for (const schema of schemas) {
      const entry = await inspect(db, schema);
      report.schemas.push(entry);
      // Пустая заглушка от provision --init: схема помечена как новая и не содержит строк.
      // Удаляем только её и только по явному требованию, чтобы импорт собрал схему заново.
      if (dropEmpty && entry.placeholder) {
        await db.query('DROP SCHEMA ' + quote(schema) + ' CASCADE');
        report.dropped.push(schema);
      }
    }
  } finally { await db.end(); }
}
console.log('TARGET ' + JSON.stringify(report));

async function inspect(db, schema) {
  const entry = { schema, workspaces: [], imported: false, placeholder: false, rows: 0 };
  try {
    const info = (await db.query('SELECT workspace, ddl_sha256 FROM ' + quote(schema) + '.sat_import_info')).rows;
    entry.workspaces = info.map(row => row.workspace);
    entry.imported = info.length > 0 && info.every(row => row.ddl_sha256 !== 'new');
    entry.placeholder = info.length > 0 && info.every(row => row.ddl_sha256 === 'new');
  } catch { /* не наша схема либо таблицы импорта ещё нет */ }
  for (const table of tables) {
    try { entry.rows += Number((await db.query('SELECT count(*) n FROM ' + quote(schema) + '.' + quote(table))).rows[0].n); }
    catch { /* таблицы ещё нет */ }
  }
  entry.placeholder = entry.placeholder && entry.rows === 0;
  return entry;
}
