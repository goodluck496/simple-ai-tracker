import { postgresQueries, type AsyncDatabase } from './async-database.js';
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { SqlDatabase, SqlStatement, SqlValue } from './sql-database.js';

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

export class PostgresDatabase implements SqlDatabase {
  readonly location = 'postgres';
  private readonly channel = new MessageChannel();
  private readonly worker: Worker;
  private readonly wake = new Set<() => void>();
  private depth = 0;
  waitForQueue(): Promise<void> {
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); this.wake.delete(done); resolve(); };
      const timer = setTimeout(done, 4800);
      this.wake.add(done);
      this.worker.postMessage('listen');
    });
  }
  private closed = false;
  private queryDb?: AsyncDatabase;
  get queries(): AsyncDatabase {
    if (this.closed) throw Error('Database closed');
    return this.queryDb ??= postgresQueries(this.name);
  }

  constructor(private readonly name: string, create = false) {
    const port = this.channel.port2;
    this.worker = new Worker(resolve('scripts/postgres/worker.mjs'), {
      workerData: { name, create, port }, transferList: [port], execArgv: [],
    });
    this.worker.on('error', err => console.error('PostgreSQL worker',err.message));
    this.worker.on('message', () => { for (const done of this.wake) done(); });
    this.worker.unref();
    try {this.call('open');} catch(e){this.close();throw e;}
  }

  private call(sql: string, params: readonly SqlValue[] = []) {
    if (this.closed) throw Error('Database closed');
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const port = this.channel.port1;
    port.postMessage({sql,params,signal:signal.buffer});
    if (Atomics.wait(signal,0,0,45000)==='timed-out') { this.close(); throw Error('PostgreSQL timeout'); }
    const response = receiveMessageOnPort(port)?.message;
    if (!response?.value) throw Object.assign(Error(response?.error ?? 'PostgreSQL disconnected'),{code:response?.code});
    return response.value;
  }

  prepare(source:string): SqlStatement {
    const sql = postgresSql(source);
    return {run: p => this.call(sql,p), get: p => this.call(sql,p).rows[0], all: p => this.call(sql,p).rows};
  }

  exec(sql:string):void {
    if (/^\s*CREATE TABLE IF NOT EXISTS (skill_access_events|skill_usage_events|mcp_usage_events)\b/.test(sql)) return;
    this.call(sql);
  }

  transaction<T>(fn:()=>T):T {
    if (this.depth) return fn();
    this.call('BEGIN');
    this.depth++;
    try { const result=fn(); this.call('COMMIT'); return result; }
    catch(e){ if(!this.closed) this.call('ROLLBACK'); throw e; }
    finally {this.depth--;}
  }
  getSchemaVersion(){
    return this.prepare('SELECT COALESCE(MAX(version),9) AS version FROM sat_schema_versions').get<{version:number}>()!.version;
  }
  setSchemaVersion(version:number) {
    this.prepare('INSERT INTO sat_schema_versions(version) VALUES (?)').run([version]);
  }
  backupTo(file:string) {
    const env={...process.env};
    if(env.PGPASSWORD_FILE) env.PGPASSWORD=readFileSync(env.PGPASSWORD_FILE,'utf8').trim();
    execFileSync('pg_dump',['-Fc','--no-owner','-f',file,...(env.DATABASE_URL ? ['-d',env.DATABASE_URL] : [])],{env});
  }
  close(){ this.closed=true;void this.queryDb?.destroy();this.channel.port1.close();void this.worker.terminate(); }
}
