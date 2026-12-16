import assert from 'node:assert/strict';
import { createContainer } from '../../server/src/bootstrap/container.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../../shared/automation/contracts.js';
import { randomUUID } from 'node:crypto';

assert.equal(process.env.PGDATABASE, 'sat_verify');
assert.equal(process.env.SAT_DB_DRIVER, 'postgres');
const app=createContainer();
try {
  const service=app.automationService;
  service.queue(true);
  service.metrics();
  console.log('Metrics',service.skillMetrics().length,service.mcpMetrics().reduce((n,r)=>n+r.calls,0));
  const rollback=Error('rollback');
  try {
    app.db.transaction(()=>{
      const title='Пример '+randomUUID();
      const task=app.taskService.createTask({title});
      assert.ok(app.repos.search.search('Пример',['title'],500).includes(task.id));
      app.taskService.addComment({id:task.id,text:'Комментарий',author:'agent'});
      app.taskService.attachPlan({id:task.id,planContent:'1. Test',actor:'agent',statusMode:'none'});
      assert.ok(app.taskService.getTaskCard(task.id).comments.some(c=>c.text==='Комментарий'));
      const roles=['analyst','developer','tester','reviewer'];
      const draft={...structuredClone(DEFAULT_AUTOMATION_SETTINGS),repositoryPath:'/project',
        connections:[{id:'native',label:'Native',kind:'native',supportsImages:false}],
        agents:roles.map(role=>({id:role,role,runner:'codex',connectionId:'native',model:'selected-model',instructions:''})),
        pipeline:roles,checks:[{command:'npm',args:['test']}]};
      const queued=service.enqueue(task.id,draft,false);
      const run=service.claim('contract')!;
      assert.equal(run.id,queued.id);
      service.heartbeat(run.id,run.leaseToken!);
      service.beginStage(run.id,run.leaseToken!);
      service.progress(run.id,run.leaseToken!,'MCP test/check: завершён.');
      assert.ok(service.mcpMetrics().some(m=>m.toolName==='check'));
      service.completeStage(run.id,run.leaseToken!,{verdict:'pass',summary:'checked',plan:'1. Test'},'sat/'+run.id,'a'.repeat(40));
      throw rollback;
    });
  } catch(error){ if(error!==rollback) throw error; }
  console.log('Contract OK');
} finally {app.close();}
