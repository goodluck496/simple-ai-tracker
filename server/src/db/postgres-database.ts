import { postgresQueries, KyselyDatabase, type AsyncDatabase } from './async-database.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import pg from 'pg';

export function postgresSql(source: string): string {
  let i = 0;
  let sql = source.trim().replace(/\?/g, () => '$' + ++i)
    .replace(/AS runId/g, 'AS "runId"')
    .replace(/GROUP_CONCAT\(DISTINCT role\)/gi, "string_agg(DISTINCT role, ',')")
    .replace(/group_concat\(/gi, 'string_agg(')
    .replace("ORDER BY id ASC\n         )", "ORDER BY id ASC\n         ) AS ordered_comments")
    .replace(/\b(is_current|ok) = ([01])/g, (_, key, value) => key + ' = ' + (value === '1' ? 'true' : 'false'))
    .replace('VALUES ($1, $2, $3, $4, 1, $5, $6, $7, $8)', 'VALUES ($1, $2, $3, $4, true, $5, $6, $7, $8)')
    .replace(/\bLIKE\b/g,'ILIKE');
  if (/^INSERT OR IGNORE/i.test(sql)) sql = sql.replace('INSERT OR IGNORE','INSERT') + ' ON CONFLICT DO NOTHING';
  if (/^INSERT INTO (task_comments|task_questions|task_attachments|task_images|tags|task_links|task_events|agent_run_events)\b/i.test(sql)) sql += ' RETURNING id';
  return sql;
}

export class PostgresDatabase extends KyselyDatabase {
  readonly location = 'postgres';
  protected readonly pool: AsyncDatabase;
  private readonly schema: string;
  private readonly wake = new Set<() => void>();
  private listener?: pg.Client;
  private closed = false;

  private constructor(name: string) {
    super();
    this.schema = 'sat_' + createHash('sha256').update(name).digest('hex').slice(0,24);
    this.pool = postgresQueries(name);
  }

  static async open(name: string, create = false): Promise<PostgresDatabase> {
    const db = new PostgresDatabase(name);
    try {
      if (create) {
        const ddl = await readFile('scripts/postgres/schema.sql','utf8');
        await db.transaction(async () => {
          await db.exec('CREATE SCHEMA ' + db.schema);
          await db.exec(ddl);
          await db.exec('CREATE TABLE sat_import_info(workspace text PRIMARY KEY, ddl_sha256 text NOT NULL)');
          await db.prepare("INSERT INTO sat_import_info VALUES (?,'new')").run([name]);
        });
      }
      if (!await db.prepare('SELECT 1 FROM sat_import_info WHERE workspace=?').get([name])) throw Error('Workspace mismatch');
      await db.exec('CREATE TABLE IF NOT EXISTS sat_schema_versions(version INTEGER PRIMARY KEY)');
      return db;
    } catch (error) {
      await db.close();
      throw error;
    }
  }

  protected override translate(source: string) { return postgresSql(source); }
  protected override async lock(connection: AsyncDatabase) {
    await sql`select pg_advisory_xact_lock(hashtextextended(${this.schema},0))`.execute(connection);
  }

  private notify() { for (const done of this.wake) done(); }
  private async listen() {
    if (this.listener || this.closed) return;
    const client = new pg.Client({connectionString:process.env.DATABASE_URL, connectionTimeoutMillis:10000,
      password: process.env.PGPASSWORD_FILE ? (await readFile(process.env.PGPASSWORD_FILE,'utf8')).trim() : process.env.PGPASSWORD});
    if (this.listener || this.closed) return;
    this.listener = client;
    const disconnect = () => { if (this.listener === client) this.listener = undefined; };
    client.on('notification', () => this.notify());
    client.on('error', disconnect);
    client.on('end', disconnect);
    try {
      await client.connect();
      await client.query('LISTEN ' + this.schema);
      this.notify();
    } catch {
      disconnect();
      await client.end().catch(() => {});
    }
  }

  waitForQueue(): Promise<void> {
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); this.wake.delete(done); resolve(); };
      const timer = setTimeout(done, 4800);
      this.wake.add(done);
      void this.listen().catch(done);
    });
  }
  async getSchemaVersion() {
    return (await this.prepare('SELECT COALESCE(MAX(version),9) AS version FROM sat_schema_versions').get<{version:number}>())!.version;
  }
  async setSchemaVersion(version:number) {
    await this.prepare('INSERT INTO sat_schema_versions(version) VALUES (?)').run([version]);
  }
  async backupTo(file:string) {
    const env={...process.env};
    if (env.PGPASSWORD_FILE) env.PGPASSWORD=(await readFile(env.PGPASSWORD_FILE,'utf8')).trim();
    await promisify(execFile)('pg_dump',['-Fc','--no-owner','-f',file,...(env.DATABASE_URL ? ['-d',env.DATABASE_URL] : [])],{env});
  }
  override async close() {
    this.closed=true;
    this.notify();
    await this.listener?.end().catch(() => {});
    await super.close();
  }
}
