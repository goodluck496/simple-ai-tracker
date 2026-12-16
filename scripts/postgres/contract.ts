import assert from 'node:assert/strict';
import { createContainer } from '../../server/src/bootstrap/container.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../../shared/automation/contracts.js';
import { randomUUID } from 'node:crypto';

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
process.env.SAT_WORKSPACE='default';
const appRoot=mkdtempSync(join(tmpdir(),'sat-contract-'));
const app=(await createContainer({config:{appRoot}}));
try {
  const name='contract-'+randomUUID();
  (await app.workspaceManager.create(name,name,'CT'));
  (await app.workspaceManager.activate(name));
  const service=app.automationService;
  (await service.queue(true));
  (await service.metrics());
  assert.equal((await service.mcpMetrics()).filter(row=>row.calls).length,0);
  const query=app.db.queries;
  await assert.rejects(query.transaction().execute(async trx=>{
    await trx.insertInto('tracker_meta').values({key:'rollback',value:'yes'}).execute();
    throw Error('deliberate rollback');
  }),/deliberate rollback/);
  assert.equal((await app.repos.meta.get('rollback')),null);
  const title='Пример '+randomUUID();
  const task=(await app.taskService.createTask({title}));
  assert.ok((await app.repos.search.search('Пример',['title'],500)).includes(task.id));
  (await app.taskService.addComment({id:task.id,text:'Комментарий',author:'agent'}));
  (await app.taskService.attachPlan({id:task.id,planContent:'1. Test',actor:'agent',statusMode:'none'}));
  assert.ok((await app.taskService.getTaskCard(task.id)).comments.some(c=>c.text==='Комментарий'));
  const r=app.repos;
  const now=new Date().toISOString();
  const other=(await app.taskService.createTask({title:'Other'}));
  assert.equal((await r.tasks.findById(task.id))?.title,title);
  assert.equal((await r.taskQueries.getSummary(task.id))?.title,title);
  assert.equal((await r.attachments.currentPlan(task.id))?.taskId,task.id);
  assert.equal((await r.comments.countByTask(task.id)),2);
  const q=(await r.questions.add({taskId:task.id,text:'What?',phase:'testing',askedBy:'agent',createdAt:now}));
  assert.equal((await r.questions.answer(q.id,'yes','user',now))?.answer,'yes');
  (await r.images.add(task.id,'https://example.org/a.png',now));
  assert.equal((await r.images.listByTask(task.id)).length,1);
  (await r.links.add({taskId:task.id,linkedTaskId:other.id,relation:'related',createdAt:now}));
  assert.equal((await r.links.listIncoming(other.id)).length,1);
  const tag=(await r.tags.upsert('contract','#334455','test',now));
  (await r.tags.attachToTask(task.id,tag.id));
  assert.equal((await r.tags.listByTask(task.id))[0].name,'contract');
  assert.ok((await r.events.listByTask(task.id)).length);
  await assert.rejects(app.db.transaction(async () => {
    await r.meta.set('nested','uncommitted');
    await app.db.transaction(async () => {
      await r.meta.set('nested','inner');
    });
    throw Error('nested rollback');
  }), /nested rollback/);
  assert.equal((await r.meta.get('nested')),null);
  assert.equal((await app.taskService.listTasks({query:'Пример'}))[0].id,task.id);
  const roles=['analyst','developer','tester','reviewer'];
  const draft={...structuredClone(DEFAULT_AUTOMATION_SETTINGS),repositoryPath:'/project',
    connections:[{id:'native',label:'Native',kind:'native',supportsImages:false}],
    agents:roles.map(role=>({id:role,role,runner:'codex',connectionId:'native',model:'selected-model',instructions:''})),
    skillBindings:[{skillId:'regression-tests',roles:['analyst']}],pipeline:roles,checks:[{command:'npm',args:['test']}]};
  const queued=(await service.enqueue(task.id,draft,false));
  const run=(await service.claim('contract'))!;
  assert.equal(run.id,queued.id);
  (await service.heartbeat(run.id,run.leaseToken!));
  (await service.beginStage(run.id,run.leaseToken!));
  assert.ok((await service.stageSkills(run.id,run.leaseToken!)).some(skill=>skill.id==='regression-tests'));
  (await service.progress(run.id,run.leaseToken!,'MCP test/check: завершён.'));
  (await service.progress(run.id,run.leaseToken!,'Model API tool read_skill (regression-tests): завершён.'));
  for (let i=0;i<2;i++) {
    const [mcp,skills]=await Promise.all([service.mcpMetrics(),service.skillMetrics()]);
    assert.equal(mcp.find(m=>m.toolName==='check')?.calls,1);
    assert.equal(skills.find(m=>m.skillId==='regression-tests')?.reads,1);
  }
  (await service.completeStage(run.id,run.leaseToken!,{verdict:'pass',summary:'checked',plan:'1. Test',usedSkills:['regression-tests']},'sat/'+run.id,'a'.repeat(40)));
  const skill=(await service.skillMetrics()).find(s=>s.skillId==='regression-tests');
  assert.deepEqual([skill?.offered,skill?.reads,skill?.uses],[1,1,1]);
  assert.equal((await service.mcpMetrics()).find(m=>m.toolName==='check')?.calls,1);
  console.log('Contract OK', app.db.location);
} finally {
  (await app.close());
  rmSync(appRoot,{recursive:true,force:true});
}
