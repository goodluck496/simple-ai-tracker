import { createAsyncRepositories } from '../../server/src/db/repositories/index.js';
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
const app=createContainer({config:{appRoot}});
try {
  const name='contract-'+randomUUID();
  app.workspaceManager.create(name,name,'CT');
  app.workspaceManager.activate(name);
  const service=app.automationService;
  service.queue(true);
  service.metrics();
  assert.equal((await service.mcpMetrics()).filter(row=>row.calls).length,0);
  const query=app.db.queries;
  await assert.rejects(query.transaction().execute(async trx=>{
    await trx.insertInto('tracker_meta').values({key:'rollback',value:'yes'}).execute();
    throw Error('deliberate rollback');
  }),/deliberate rollback/);
  assert.equal(app.repos.meta.get('rollback'),null);
  const title='Пример '+randomUUID();
  const task=app.taskService.createTask({title});
  assert.ok(app.repos.search.search('Пример',['title'],500).includes(task.id));
  app.taskService.addComment({id:task.id,text:'Комментарий',author:'agent'});
  app.taskService.attachPlan({id:task.id,planContent:'1. Test',actor:'agent',statusMode:'none'});
  assert.ok(app.taskService.getTaskCard(task.id).comments.some(c=>c.text==='Комментарий'));
  const r=app.repos;
  const now=new Date().toISOString();
  const other=app.taskService.createTask({title:'Other'});
  assert.equal(r.tasks.findById(task.id)?.title,title);
  assert.equal(r.taskQueries.getSummary(task.id)?.title,title);
  assert.equal(r.attachments.currentPlan(task.id)?.taskId,task.id);
  assert.equal(r.comments.countByTask(task.id),2);
  const q=r.questions.add({taskId:task.id,text:'What?',phase:'testing',askedBy:'agent',createdAt:now});
  assert.equal(r.questions.answer(q.id,'yes','user',now)?.answer,'yes');
  r.images.add(task.id,'https://example.org/a.png',now);
  assert.equal(r.images.listByTask(task.id).length,1);
  r.links.add({taskId:task.id,linkedTaskId:other.id,relation:'related',createdAt:now});
  assert.equal(r.links.listIncoming(other.id).length,1);
  const tag=r.tags.upsert('contract','#334455','test',now);
  r.tags.attachToTask(task.id,tag.id);
  assert.equal(r.tags.listByTask(task.id)[0].name,'contract');
  assert.ok(r.events.listByTask(task.id).length);
  const asyncRepos = createAsyncRepositories(app.db);
  await asyncRepos.meta.set('async-write','yes');
  assert.equal(r.meta.get('async-write'),'yes');
  assert.deepEqual(await app.taskService.getTaskCardAsync(task.id),app.taskService.getTaskCard(task.id));
  assert.deepEqual(await app.taskService.listTasksAsync({query:'Пример'}),app.taskService.listTasks({query:'Пример'}));
  assert.equal((await asyncRepos.events.listByTask(task.id)).length,r.events.listByTask(task.id).length);
  assert.equal((await asyncRepos.tasks.findById(task.id))?.id,task.id);
  const roles=['analyst','developer','tester','reviewer'];
  const draft={...structuredClone(DEFAULT_AUTOMATION_SETTINGS),repositoryPath:'/project',
    connections:[{id:'native',label:'Native',kind:'native',supportsImages:false}],
    agents:roles.map(role=>({id:role,role,runner:'codex',connectionId:'native',model:'selected-model',instructions:''})),
    skillBindings:[{skillId:'regression-tests',roles:['analyst']}],pipeline:roles,checks:[{command:'npm',args:['test']}]};
  const queued=service.enqueue(task.id,draft,false);
  const run=service.claim('contract')!;
  assert.equal(run.id,queued.id);
  service.heartbeat(run.id,run.leaseToken!);
  service.beginStage(run.id,run.leaseToken!);
  assert.ok(service.stageSkills(run.id,run.leaseToken!).some(skill=>skill.id==='regression-tests'));
  service.progress(run.id,run.leaseToken!,'MCP test/check: завершён.');
  service.progress(run.id,run.leaseToken!,'Model API tool read_skill (regression-tests): завершён.');
  for (let i=0;i<2;i++) {
    const [mcp,skills]=await Promise.all([service.mcpMetrics(),service.skillMetrics()]);
    assert.equal(mcp.find(m=>m.toolName==='check')?.calls,1);
    assert.equal(skills.find(m=>m.skillId==='regression-tests')?.reads,1);
  }
  service.completeStage(run.id,run.leaseToken!,{verdict:'pass',summary:'checked',plan:'1. Test',usedSkills:['regression-tests']},'sat/'+run.id,'a'.repeat(40));
  const skill=(await service.skillMetrics()).find(s=>s.skillId==='regression-tests');
  assert.deepEqual([skill?.offered,skill?.reads,skill?.uses],[1,1,1]);
  assert.equal((await service.mcpMetrics()).find(m=>m.toolName==='check')?.calls,1);
  console.log('Contract OK', app.db.location);
} finally {
  app.close();
  rmSync(appRoot,{recursive:true,force:true});
}
