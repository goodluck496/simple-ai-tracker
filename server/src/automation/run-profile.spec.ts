import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createContainer} from '../bootstrap/container.js';
import {SilentLogger} from '../core/logger.js';
import {DEFAULT_AUTOMATION_SETTINGS} from '../../../shared/automation/contracts.js';

test('future agents change during execution without restarting or overriding completed work and usage',async ()=>{
  const app=await createContainer({config:{dbPath:':memory:'},logger:new SilentLogger()});
  try {
    const service=app.automationService;
    const settings=await service.configure({...structuredClone(DEFAULT_AUTOMATION_SETTINGS),repositoryPath:'/fixture',
      connections:[{id:'n',label:'Native',kind:'native',supportsImages:false}],
      agents:(['developer','tester','reviewer'] as const).map(role=>({id:role,role,runner:'codex',connectionId:'n',model:'original',instructions:'Configured instructions'})),
      pipeline:['developer','tester','reviewer'],checks:[{command:'node',args:['--version']}],
      pipelineRoutes:[{from:'tester',passTo:'reviewer',retry:{to:'developer',limit:1,exhausted:'stop'}},{from:'reviewer',passTo:null}]});
    const task=await app.taskService.createTask({title:'Change profiles without losing progress'});
    await app.taskService.attachPlan({id:task.id,planContent:'# Approved plan',actor:'agent'});
    await service.enqueue(task.id);const run=(await service.claim('worker'))!;const token=run.leaseToken!;
    await service.checkout(run.id,token,{repositoryRoot:'/fixture',worktreePath:'/saved-worktree',baseSha:'b'.repeat(40),dependencyMode:'isolated'});
    await service.beginStage(run.id,token);const before=(await service.detail(run.id)).run;
    await assert.rejects(async ()=>await service.changeStageProfile(run.id,0,'developer','other'),/Сначала остановите/);
    await assert.rejects(async ()=>await service.changeStageProfile(run.id,1,'developer','other'),/той же роли/);
    const changed=await service.changeStageProfile(run.id,1,'tester','new-test-model','tester');
    assert.equal(changed.id,run.id);assert.equal(changed.status,'running');assert.equal(changed.stage,0);
    assert.equal(changed.leaseToken,before.leaseToken);await service.heartbeat(run.id,token);assert.deepEqual(changed.checkout,before.checkout);
    assert.deepEqual(changed.usageAttempts,before.usageAttempts);assert.equal(changed.revision,before.revision);
    assert.deepEqual((await service.settings()),JSON.parse(JSON.stringify(settings)));
    await assert.rejects(async ()=>await service.changeStageProfile(run.id,1,'tester','different','tester'),/уже изменился/);
    const completed=await service.completeStage(run.id,token,{verdict:'pass',summary:'Developer completed'},`sat/${run.id}`,'a'.repeat(40));
    const nextId=completed.settings.pipeline[1];
    assert.equal(completed.settings.agents.find(a=>a.id===nextId)?.model,'new-test-model');
    assert.equal(completed.settings.pipelineRoutes?.[0].from,nextId);
    await service.beginStage(run.id,token);
    assert.equal((await service.detail(run.id)).run.usageAttempts?.at(-1)?.model,'new-test-model');
    await assert.rejects(async ()=>await service.changeStageProfile(run.id,0,'developer','other'),/текущий или будущий/);
    await assert.rejects(async ()=>await service.changeStageProfile(run.id,1,'tester','other'),/Сначала остановите/);
    await service.fail(run.id,token,'Fixture stopped');const stopped=(await service.detail(run.id)).run;
    const replaced=await service.changeStageProfile(run.id,1,'tester','replacement-model');
    assert.equal(replaced.status,'failed');assert.equal(replaced.revision,stopped.revision+1);
    assert.deepEqual(replaced.checkout,stopped.checkout);assert.equal(replaced.commitSha,stopped.commitSha);
    assert.deepEqual(replaced.usageAttempts,stopped.usageAttempts);
    assert.equal((await service.resume(run.id)).id,run.id);
  } finally {await app.close();}
});
