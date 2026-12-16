import pg from 'pg';
import { readFileSync } from 'node:fs';
import { connectOptions, schemaFor } from './migrate.mjs';

const name = process.argv[2];
if (!/^sat_(verify|live|restore)(_[0-9]+)?$/.test(name)) throw Error('Expected a dedicated target database');
const client = new pg.Client(connectOptions);
await client.connect();
try {
  if (!(await client.query("SELECT 1 FROM pg_roles WHERE rolname='sat_app'")).rowCount) {
    const secret = readFileSync('/run/secrets/pg_app_password','utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(secret)) throw Error('Invalid secret');
    await client.query('CREATE ROLE sat_app LOGIN PASSWORD '+pg.escapeLiteral(secret));
  }
  if (!(await client.query('SELECT 1 FROM pg_database WHERE datname=$1',[name])).rowCount) {
    await client.query('CREATE DATABASE '+pg.escapeIdentifier(name)+' OWNER sat_app');
    await client.query('REVOKE CONNECT ON DATABASE '+pg.escapeIdentifier(name)+' FROM PUBLIC');
  }
} finally {await client.end();}

if (process.argv.includes('--init')) {
  const db = new pg.Client({ ...connectOptions, database:name, user:'sat_app',
    password:readFileSync('/run/secrets/pg_app_password','utf8').trim() });
  await db.connect();
  try {
    const schema = schemaFor('default');
    if (!(await db.query('SELECT 1 FROM pg_namespace WHERE nspname=$1',[schema])).rowCount) {
      await db.query('BEGIN');
      await db.query('CREATE SCHEMA '+schema);
      await db.query('SET LOCAL search_path TO '+schema+',pg_catalog');
      await db.query(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
      await db.query('CREATE TABLE sat_import_info(workspace text PRIMARY KEY, ddl_sha256 text NOT NULL)');
      await db.query("INSERT INTO sat_import_info VALUES ('default','new')");
      await db.query('COMMIT');
    }
  } finally {await db.end();}
}
