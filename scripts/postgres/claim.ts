import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { createContainer } from '../../server/src/bootstrap/container.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../../shared/automation/contracts.js';

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
const pg = process.env.SAT_DB_DRIVER === 'postgres';
assert.ok(pg || process.env.SAT_DB_DRIVER === 'sqlite');
if (pg) {
  assert.equal(process.env.PGDATABASE, 'sat_verify');
  assert.ok(!process.env.DATABASE_URL);
}
delete process.env.SAT_DB_PATH;
const [root,worker] = process.argv.slice(2);
process.env.SAT_WORKSPACE = worker ? process.env.SAT_WORKSPACE : 'default';
const appRoot = root || mkdtempSync(join(tmpdir(),'sat-claim-'));
const app = (await createContainer({config:{appRoot}}));
try {
  if (worker === 'metrics') {
    const service = app.automationService;
    const [, rows] = await Promise.all([service.skillMetrics(), service.mcpMetrics()]);
    const metric = rows.find(row => row.serverName === 'contract' && row.toolName === 'read');
    assert.deepEqual([metric?.calls,metric?.uniqueRuns],[2,2]);
    console.log('verified');
  } else if (worker) {
    const service = app.automationService;
    const run = (await service.claim(worker));
    if (run) {
      (await service.heartbeat(run.id,run.leaseToken!));
      (await service.progress(run.id,run.leaseToken!,'MCP contract/read: завершён.'));
    }
    console.log(run?.id ?? 'empty');
  } else {
    const name='test-'+randomUUID();
    (await app.workspaceManager.create(name,name,'PG'));
    (await app.workspaceManager.activate(name));
    const service = app.automationService;
    const roles=['analyst','developer','tester','reviewer'];
    (await service.configure({...structuredClone(DEFAULT_AUTOMATION_SETTINGS),repositoryPath:'/project',
      connections:[{id:'native',label:'Native',kind:'native',supportsImages:false}],
      agents:roles.map(role=>({id:role,role,runner:'codex',connectionId:'native',model:'selected-model',instructions:''})),
      pipeline:roles,checks:[{command:'npm',args:['test']}]}));
    if (pg) await app.db.waitForQueue!();
    const wake=app.db.waitForQueue?.();
    const ids = [];
    for(const i of [1,2]) ids.push((await service.enqueue((await app.taskService.createTask({title:'test '+i})).id)).id);
    if (wake) await Promise.race([wake,new Promise((_,reject)=>setTimeout(()=>reject(Error('No notification')),2000).unref())]);
    const claims=await Promise.all(['a','b','c'].map(async lane=>
      (await promisify(execFile)(process.execPath,[...process.execArgv,process.argv[1],appRoot,lane],
        {env:{...process.env,SAT_WORKSPACE:name}})).stdout.trim()));
    assert.deepEqual(claims.sort(),[...ids,'empty'].sort());
    // Independent connections must not index the same completed tool twice.
    const reports = await Promise.all([1,2].map(async () =>
      (await promisify(execFile)(process.execPath,[...process.execArgv,process.argv[1],appRoot,'metrics'],
        {env:{...process.env,SAT_WORKSPACE:name}})).stdout.trim()));
    assert.deepEqual(reports, ['verified','verified']);
    console.log('Concurrent claims, heartbeat, progress and independent metrics readers OK');
  }
} finally {
  (await app.close());
  if (!root) rmSync(appRoot, { recursive:true, force:true });
}
