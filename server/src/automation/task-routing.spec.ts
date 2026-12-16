import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { TaskRouting, type RoutingDecision } from '../../../shared/automation/task-routing.js';
import { checkFingerprint } from './check-evidence.js';
import { DEFAULT_AUTOMATION_SETTINGS, type AutomationSettings, type AgentRole } from '../../../shared/automation/contracts.js';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { AutomationSettingsValidator } from './settings.js';

function settings(): AutomationSettings {
  const roles: AgentRole[] = ['router','analyst','developer','tester','reviewer'];
  return {...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath:'/project',
    connections:[{id:'native',label:'Native',kind:'native',supportsImages:false}],
    agents:[...roles,'developer' as const].map((role,i) => ({id:i===5?'alternate':role,role,runner:'codex',connectionId:'native',model:i===5?'strong-model':'basic-model',instructions:''})),
    pipeline:roles,checks:[{command:'npm',args:['test']}],routingProfileIds:['alternate']};
}
function decision(): RoutingDecision { return {version:1,complexity:'normal',risk:'medium',uncertainty:'low',reason:'API and UI behavior',
  brief:{goal:'Persist the requested value',scope:'Only requested behavior',criteria:[{id:'AC-1',requirement:'Value survives reload',method:'integration'}]},
  assignments:[{stage:2,profileId:'alternate',reason:'Multiple components'}]}; }

test('router validates choices, preserves original settings and selects the effective profile', () => {
  const config=settings(); const before=structuredClone(config); const parsed=TaskRouting.parse(JSON.stringify(decision()),config,0);
  assert.equal(TaskRouting.profile(config,2,{decision:parsed,sourceDescription:'',createdAt:''}).model,'strong-model');
  assert.deepEqual(config,before);
  for(const assignment of [{stage:2,profileId:'reviewer',reason:'wrong role'}, {stage:0,profileId:'alternate',reason:'past stage'}, {stage:2,profileId:'unknown',reason:'unknown'}]) {
    assert.throws(()=>TaskRouting.parse(JSON.stringify({...decision(),assignments:[assignment]}),config,0),/unapproved/);
  }
  assert.throws(()=>TaskRouting.parse(JSON.stringify(decision()),{...config,routingProfileIds:[]},0),/unapproved/);
  const duplicate=decision(); duplicate.brief.criteria.push({...duplicate.brief.criteria[0]});
  assert.throws(()=>TaskRouting.parse(JSON.stringify(duplicate),config,0),/criteria/);
});
test('router settings reject skipped checks, missing reviewers and invalid allowlists', () => {
  const validator=new AutomationSettingsValidator(); const config=settings();
  assert.deepEqual(validator.validate(config).routingProfileIds,['alternate']);
  assert.throws(()=>validator.validate({...config,routingProfileIds:['missing']}),/профили/);
  assert.throws(()=>validator.validate({...config,pipeline:config.pipeline.filter(id=>id!=='reviewer')}),/ревьюер/);
  assert.throws(()=>validator.validate({...config,pipelineRoutes:[{from:'tester',passTo:null}]}),/пропуском/);
});
test('acceptance report cannot omit, duplicate or label automated criteria manual', () => {
  const brief=decision().brief;
  for(const results of [[],[{id:'AC-1',status:'manual',evidence:'not run'}],[{id:'AC-2',status:'passed',evidence:'green'}]])
    assert.throws(()=>TaskRouting.acceptance(JSON.stringify({results}),brief));
  assert.equal(TaskRouting.acceptance(JSON.stringify({results:[{id:'AC-1',status:'passed',evidence:'test persistence: value returned after reload'}]}),brief)[0].status,'passed');
});
test('router lifecycle persists decisions, actual usage model and acceptance metrics, rejects missing and stale reports', async () => {
  const app=await createContainer({config:{dbPath:':memory:'},logger:new SilentLogger()});
  try {
    const service=app.automationService; await service.configure(settings());
    const task=await app.taskService.createTask({title:'Routed task',description:'Persist a value'});await service.enqueue(task.id);
    const run=(await service.claim('test-worker'))!;const token=run.leaseToken!;const sha='a'.repeat(40);
    const finish=async (plan='',commit=sha)=>await service.completeStage(run.id,token,{verdict:'pass',summary:'Verified',plan},`sat/${run.id}`,commit);
    await service.beginStage(run.id,token);await finish(JSON.stringify(decision()));
    await service.beginStage(run.id,token);await finish('# Plan\n1. Persist value and add reload test.');
    await service.beginStage(run.id,token);
    assert.equal((await service.detail(run.id)).run.usageAttempts?.at(-1)?.model,'strong-model');await finish();
    await service.beginStage(run.id,token);await assert.rejects(async ()=>await finish(),/JSON|Unexpected/);
    assert.equal((await service.detail(run.id)).run.stage,3);
    await finish(JSON.stringify({results:[{id:'AC-1',status:'passed',evidence:'persistence.test: value survives reload'}]}));
    await service.beginStage(run.id,token);await assert.rejects(async ()=>await finish('','b'.repeat(40)),/Current commit/);
    const completed=await finish();assert.equal(completed.status,'review');
    assert.equal(completed.acceptance?.results.length,1);
    const events=(await service.detail(run.id)).events;
    assert.ok(events.some(e=>e.kind==='routing'));assert.ok(events.some(e=>e.kind==='acceptance'));
    assert.equal(completed.settings.maxAgentCalls,settings().maxAgentCalls);
    assert.equal((await app.taskService.getTaskCard(task.id)).status,'review');
  } finally {await app.close();}
});

test('changed requirements resume through router in the same checkout, including an obsolete Doctor repair request', async () => {
  for (const repair of [false, true]) {
    const app=await createContainer({config:{dbPath:':memory:'},logger:new SilentLogger()});
    try {
      const service=app.automationService;await service.configure(settings());
      const task=await app.taskService.createTask({title:'Clarified while writing',description:'Original scope'});
      const queued=await service.enqueue(task.id);const run=(await service.claim('fixture'))!;const token=run.leaseToken!;
      const checkout={repositoryRoot:'/project',worktreePath:'/saved-worktree',baseSha:'b'.repeat(40),dependencyMode:'isolated'};
      await service.checkout(run.id,token,checkout);
      const finish=async (plan='')=>await service.completeStage(run.id,token,{verdict:'pass',summary:'Stage complete',plan},`sat/${run.id}`,'a'.repeat(40));
      await service.beginStage(run.id,token);await finish(JSON.stringify(decision()));
      await service.beginStage(run.id,token);await finish('# Original plan');
      await service.beginStage(run.id,token);
      await app.taskService.updateTask({id:task.id,description:'Original scope plus evidence requirement',actor:'user'});
      await assert.rejects(async ()=>await finish(),/Requirements changed after routing/);
      await service.fail(run.id,token,'Requirements changed after routing; restart the run.');
      const before=(await service.detail(run.id)).run;
      const fix=await service.diagnoseFix(run.id);
      assert.equal(fix.action,'retry_stage');assert.match(fix.title,/маршрутизацию/);
      const resumed=repair ? (await service.resume(run.id,undefined,undefined,true)) : await service.applyFix(run.id);
      assert.equal(resumed.id,queued.id);assert.equal(resumed.stage,0);assert.equal(resumed.revision,before.revision+1);
      assert.equal(resumed.routing,undefined);assert.equal(resumed.acceptance,undefined);assert.equal(resumed.doctorRepair,undefined);
      assert.deepEqual(resumed.checkout,before.checkout);assert.equal(resumed.branch,before.branch);assert.equal(resumed.commitSha,before.commitSha);
      assert.deepEqual(resumed.usageAttempts,before.usageAttempts);assert.deepEqual(resumed.settings,before.settings);
      const current=(await service.claim('fixture'))!;
      await service.beginStage(run.id,current.leaseToken!);
      const rerouted=await service.completeStage(run.id,current.leaseToken!,{verdict:'pass',summary:'Rerouted',plan:JSON.stringify(decision())},`sat/${run.id}`,'c'.repeat(40));
      assert.equal(rerouted.routing?.sourceDescription,'Original scope plus evidence requirement');
      assert.equal(rerouted.stage,1);
      await service.beginStage(run.id,current.leaseToken!);
      await service.completeStage(run.id,current.leaseToken!,{verdict:'pass',summary:'Replanned',plan:'# Updated plan including evidence'},`sat/${run.id}`,'c'.repeat(40));
      await service.beginStage(run.id,current.leaseToken!);
      assert.equal((await service.detail(run.id)).run.stage,2);
    } finally { await app.close(); }
  }
});

test('manual future profile choice during router execution wins over the router proposal',async ()=>{
  const app=await createContainer({config:{dbPath:':memory:'},logger:new SilentLogger()});
  try {
    const service=app.automationService;await service.configure(settings());
    const task=await app.taskService.createTask({title:'Manual model choice',description:'Fixed requirements'});
    await service.enqueue(task.id);const run=(await service.claim('fixture'))!;const token=run.leaseToken!;
    await service.beginStage(run.id,token);
    await service.changeStageProfile(run.id,2,'alternate','human-selected-model');
    const result=await service.completeStage(run.id,token,{verdict:'pass',summary:'Routed',plan:JSON.stringify(decision())},`sat/${run.id}`,'a'.repeat(40));
    assert.deepEqual(result.routing?.decision.assignments,[]);
    assert.equal(TaskRouting.profile(result.settings,2,result.routing).model,'human-selected-model');
  } finally {await app.close();}
});
test('requirements changed while router is running cannot be published as a current decision',async ()=>{
  const app=await createContainer({config:{dbPath:':memory:'},logger:new SilentLogger()});
  try {
    const service=app.automationService;await service.configure(settings());
    const task=await app.taskService.createTask({title:'Race with clarification',description:'Old scope'});
    await service.enqueue(task.id);const run=(await service.claim('fixture'))!;await service.beginStage(run.id,run.leaseToken!);
    await app.taskService.updateTask({id:task.id,description:'New scope',actor:'user'});
    await assert.rejects(async ()=>await service.completeStage(run.id,run.leaseToken!,{verdict:'pass',summary:'Old proposal',plan:JSON.stringify(decision())},`sat/${run.id}`,'a'.repeat(40)),/Requirements changed/);
  } finally {await app.close();}
});

for (const withTester of [true, false]) test(`acceptance with tester=${withTester} links checks and PNGs of the same attempt and SHA`, async () => {
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=', 'base64');
  const pngDataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;
  const digest = createHash('sha256').update(pngDataUrl).digest('hex');
  const browserDecision = () => ({
    ...decision(),
    brief: {
      goal: 'Verify browser UI',
      scope: 'One button',
      criteria: [
        { id: 'AC-1', requirement: 'Unit passes', method: 'unit' as const },
        { id: 'AC-2', requirement: 'UI renders', method: 'browser' as const },
      ],
    },
  });
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const cfg = settings();
    await service.configure(cfg);
    const legacy = await service.enqueue((await app.taskService.createTask({title: 'Previously queued'})).id);
    if (!withTester) cfg.pipeline = cfg.pipeline.filter(id => id !== 'tester');
    await service.configure(cfg);
    assert.ok((await service.detail(legacy.id)).run.settings.pipeline.includes('tester'));
    await service.dequeue(legacy.id);
    const task = await app.taskService.createTask({ title: 'Evidence check task', description: 'Verify criterion source' });
    await service.enqueue(task.id);
    const run = (await service.claim('test-worker'))!;
    const token = run.leaseToken!;
    const sha = 'c'.repeat(40);
    const fp = checkFingerprint(cfg.checks);
    const finish = async (plan = '', checkIds?: string[], criterionImages?: string[]) =>
      await service.completeStage(run.id, token, { verdict: 'pass', summary: 'ok', plan }, `sat/${run.id}`, sha, undefined, false, checkIds, criterionImages);

    // router -> analyst -> developer
    await service.beginStage(run.id, token); await finish(JSON.stringify(browserDecision()));
    await service.beginStage(run.id, token); await finish('# Plan\n1. Build and test.');
    if (withTester) { await service.beginStage(run.id, token); await finish(); }

    const acceptanceStage = withTester ? 3 : 2;
    await service.beginStage(run.id, token);
    const recordCheck = async (check: {
      id: string; sha: string; browserResults?: { criterionId: string; action: string; assertion: string; actual: string; screenshot: string; imageDigest: string }[];
    }) => {
      const base = {
        id: check.id, runId: run.id, attempt: 1, stage: acceptanceStage, phase: 'stage' as const,
        revision: 0, sha: check.sha, fingerprint: fp, position: 0, command: cfg.checks[0].command, args: cfg.checks[0].args,
        at: new Date().toISOString(),
      };
      await service.checkExecution(run.id, token, { ...base, outcome: { kind: 'unknown' } }, true);
      await service.checkExecution(run.id, token, { ...base, outcome: { kind: 'exit', code: 0 }, browserResults: check.browserResults }, false);
    };
    // Record check from wrong SHA: must NOT link to criterion
    await recordCheck({ id: '11111111-1111-4111-8111-111111111111', sha: 'd'.repeat(40) });
    // Record valid check for current SHA with browserResult matching pngBytes
    const validCheck = {
      id: '22222222-2222-4222-8222-222222222222', sha,
      browserResults: [{
        criterionId: 'AC-2', action: 'click Metrics tab', assertion: 'ratio visible', actual: '1/2 visible',
        screenshot: '.sat/screenshots/ui.png', imageDigest: digest,
      }],
    };
    await recordCheck(validCheck);

    // The optional legacy tester may supply text-only unit evidence. The writer must link a verified check.
    const afterReport = await finish(
      JSON.stringify({
        results: [
          { id: 'AC-1', status: 'passed', evidence: 'unit assertion', ...(withTester ? {} : { checkPosition: 0 }) },
          { id: 'AC-2', status: 'passed', evidence: 'clicked tab', checkPosition: 0 },
        ],
      }),
      [validCheck.id],
      [pngDataUrl],
    );
    const ac1 = afterReport.acceptance?.results.find(r => r.id === 'AC-1');
    const ac2 = afterReport.acceptance?.results.find(r => r.id === 'AC-2');
    assert.equal(ac1?.source?.checkId, withTester ? undefined : validCheck.id);
    assert.ok(ac2?.source, 'Browser criterion with matching check and PNG must link source');
    assert.equal(ac2?.source?.checkId, validCheck.id);
    assert.equal(ac2?.source?.sha, sha);
    assert.ok(ac2?.source?.browser?.imageUrl, 'Browser criterion source must include saved PNG URL');
    await service.beginStage(run.id, token); assert.equal((await finish()).status, 'review');
  } finally { await app.close(); }
});

test('a routed writer retries the current stage when a claimed pass has no check evidence', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const cfg = settings();
    await service.configure({ ...cfg, pipeline: cfg.pipeline.filter(id => id !== 'tester') });
    const task = await app.taskService.createTask({ title: 'Missing evidence', description: 'Persist a value' });
    await service.enqueue(task.id);
    const run = (await service.claim('fixture'))!;
    const finish = async (plan: string) => {
      await service.beginStage(run.id, run.leaseToken!);
      return await service.completeStage(run.id, run.leaseToken!, { verdict: 'pass', summary: 'ok', plan }, `sat/${run.id}`, 'a'.repeat(40));
    };
    await finish(JSON.stringify(decision()));
    await finish('1. Add the persistence test.');
    const result = await finish(JSON.stringify({ results: [{ id: 'AC-1', status: 'passed', checkPosition: 0, evidence: 'claimed green' }] }));
    assert.equal(result.stage, 2);
    assert.equal(result.revision, 1);
    assert.equal(result.acceptance?.results[0].status, 'failed');
    assert.match(result.summary, /AC-1.*worker check evidence/);
  } finally { await app.close(); }
});

test('router validates estimatedFileCount and unlocks required decomposition for complex tasks after routing', async () => {
  const config = settings();
  const parsed = TaskRouting.parse(JSON.stringify({ ...decision(), estimatedFileCount: 6 }), config, 0);
  assert.equal(parsed.estimatedFileCount, 6);
  const legacyParsed = TaskRouting.parse(JSON.stringify(decision()), config, 0);
  assert.equal(legacyParsed.estimatedFileCount, undefined);
  assert.throws(() => TaskRouting.parse(JSON.stringify({ ...decision(), estimatedFileCount: -1 }), config, 0), /Invalid router decision/);
  assert.throws(() => TaskRouting.parse(JSON.stringify({ ...decision(), estimatedFileCount: 2.5 }), config, 0), /Invalid router decision/);

  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    await service.configure(config);
    const task = await app.taskService.createTask({ title: 'Complex routed task', type: 'task', description: 'Touches 6+ modules' });
    const queued = await service.enqueue(task.id);
    assert.equal(queued.decompositionAllowed, false, 'Before routing, normal task has decompositionAllowed=false');
    const run = (await service.claim('router-worker'))!;
    const token = run.leaseToken!;
    await service.beginStage(run.id, token);
    const afterRouter = await service.completeStage(run.id, token, {
      verdict: 'pass',
      summary: 'Routed as complex',
      plan: JSON.stringify({ ...decision(), complexity: 'complex', estimatedFileCount: 6 }),
    }, `sat/${run.id}`, 'a'.repeat(40));
    assert.equal(afterRouter.decompositionAllowed, true, 'Router complex decision must unlock decomposition');
    assert.equal(afterRouter.routing?.decision.estimatedFileCount, 6);

    // Empty decomposition on required complex task must throw recoverable validation error
    await service.beginStage(run.id, token);
    await assert.rejects(async () => await service.completeStage(run.id, token, {
      verdict: 'pass',
      summary: 'No split',
      plan: '# Single plan',
      decomposition: [],
    }, `sat/${run.id}`, 'a'.repeat(40)), /декомпозиции/);

    // Questions verdict still works normally without decomposition
    const asked = await service.completeStage(run.id, token, {
      verdict: 'questions',
      summary: 'Need clarification',
      questions: ['Clarify scope?'],
    }, `sat/${run.id}`, 'a'.repeat(40));
    assert.equal(asked.status, 'waiting');
  } finally { await app.close(); }
});
