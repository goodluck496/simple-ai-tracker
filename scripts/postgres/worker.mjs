import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { schemaFor, connectOptions } from './migrate.mjs';

const {port,name,create} = workerData;
const schema = schemaFor(name);
const pool = new pg.Pool({...connectOptions, max:1, idleTimeoutMillis:30000,
  options:'-c search_path='+schema+',pg_catalog -c timezone=UTC -c statement_timeout=30000 -c lock_timeout=12000'});
pool.on('error', error => console.error('PostgreSQL pool',error.code));
let tx;
let listener;
async function listen() {
  if (listener) return;
  const client = new pg.Client(connectOptions);
  listener = client;
  client.on('notification', () => parentPort.postMessage('queued'));
  client.on('error', () => { if (listener === client) listener = undefined; });
  try {
    await client.connect();
    await client.query('LISTEN ' + schema);
    parentPort.postMessage('queued'); // Recheck the interval before LISTEN took effect.
  } catch {
    listener = undefined;
    await client.end().catch(() => {});
  }
}
parentPort.on('message', () => void listen());
const types = new Map([[20,Number],[1700,Number],[16,v=>Number(v==='t')],[3802,v=>v],[1184,v=>new Date(v).toISOString()]]);
const parsers = {getTypeParser:(oid,format)=>types.get(oid) ?? pg.types.getTypeParser(oid,format)};
async function execute({sql,params}) {
  if (sql==='open') {
    if(create) {
      const db=await pool.connect();
      try {
        await db.query('BEGIN');
        await db.query('CREATE SCHEMA '+schema);
        await db.query(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
        await db.query('CREATE TABLE sat_import_info(workspace text PRIMARY KEY, ddl_sha256 text NOT NULL)');
        await db.query("INSERT INTO sat_import_info VALUES ($1,'new')",[name]);
        await db.query('COMMIT');
      } catch(e){ await db.query('ROLLBACK'); throw e; } finally {db.release();}
    }
    if(!(await pool.query('SELECT 1 FROM sat_import_info WHERE workspace=$1',[name])).rowCount) throw Error('Workspace mismatch');
    await pool.query('CREATE TABLE IF NOT EXISTS sat_schema_versions(version INTEGER PRIMARY KEY)');
    return {};
  }
  if(sql==='BEGIN'){
    tx=await pool.connect();
    try {
      await tx.query('BEGIN');
      // Preserve atomic read-modify-write sequences in legacy repositories across MCP processes.
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[schema]);
    } catch(e){tx.release(true); tx=null; throw e;}
    return {};
  }
  if(sql==='COMMIT'||sql==='ROLLBACK'){
    if(!tx) return {};
    try { const res=await tx.query(sql); if(res.command!==sql) throw Error('Transaction rolled back'); }
    finally {tx.release();tx=null;}
    return {};
  }
  const res=await (tx??pool).query({text:sql,values:params,types:parsers});
  return {rows:res.rows,changes:res.rowCount,lastInsertRowId:res.rows?.[0]?.id??0};
}
port.on('message',async request=>{
  const signal=new Int32Array(request.signal);
  try {port.postMessage({value:await execute(request)});}
  catch(e){port.postMessage({error:e.message,code:e.code});}
  finally {Atomics.store(signal,0,1);Atomics.notify(signal,0);}
});
