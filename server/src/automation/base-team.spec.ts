import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { DEFAULT_AUTOMATION_SETTINGS, type AutomationSettings } from '../../../shared/automation/contracts.js';
import { applyTeam } from '../../../shared/automation/base-team.js';

test('shared team inheritance, field overrides, resets and legacy settings survive across projects and restarts', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sat-base-team-'));
  const config = {appRoot:root, dbPath:path.join(root,'data','tracker.db')};
  let app = await createContainer({config,logger:new SilentLogger()});
  const team: AutomationSettings = {...DEFAULT_AUTOMATION_SETTINGS, repositoryPath:'/source', baseBranch:'source-branch',
    checks:[{command:'npm',args:['test']}], maxAgentCalls:7,
    connections:[{id:'native',label:'Native',kind:'native',supportsImages:false}],
    agents:[{id:'dev',role:'developer',runner:'codex',model:'first',connectionId:'native',instructions:'Shared text'}],
    pipeline:['dev'], skillBindings:[{skillId:'regression-tests',roles:['developer']}],
    mcpServers:[{name:'docs',url:'https://example.org/mcp',roles:['developer'],tools:['lookup']}]};
  try {
    await app.workspaceManager.create('linked');
    await app.workspaceManager.create('legacy');
    await app.workspaceManager.within('legacy', async () => await app.automationService.configure({...team, repositoryPath:'/legacy'}));
    const published = await app.automationService.publishTeam(team, 0);
    assert.equal(published.revision, 1);
    assert.ok(!JSON.stringify(published).includes('/source'));
    await assert.rejects(async () => await app.automationService.publishTeam(team, 0), /изменилась/);
    let runId = '';
    await app.workspaceManager.within('linked', async () => {
      const service = app.automationService;
      const {base,settings} = await service.projectTeam.read();
      assert.equal(base.mode, 'inherited');
      assert.equal(settings.baseBranch, 'main');
      assert.equal(settings.maxAgentCalls, DEFAULT_AUTOMATION_SETTINGS.maxAgentCalls);
      assert.deepEqual(settings.checks, []);
      assert.deepEqual(settings.mcpServers, team.mcpServers);
      assert.deepEqual(settings.skillBindings, team.skillBindings);
      settings.agents[0].instructions = 'Local text';
      settings.repositoryPath = '/linked';
      settings.checks = team.checks;
      await service.configure(settings, 1);
      runId = (await service.enqueue((await app.taskService.createTask({title:'Frozen team'})).id)).id;
    });
    const next = structuredClone(team);
    next.agents[0].model = 'second';
    next.agents[0].instructions = 'New shared text';
    next.skillBindings!.push({skillId:'browser-acceptance',roles:['visual-validator']});
    next.mcpServers![0].tools.push('list');
    await app.automationService.publishTeam(next, 1);
    await app.close();
    app = (await createContainer({config,logger:new SilentLogger()}));
    await app.workspaceManager.within('legacy', async () => {
      const {settings,base} = await app.automationService.projectTeam.read();
      assert.equal(base.mode, 'independent');
      assert.equal(settings.agents[0].model,'first');
      await app.automationService.configure(applyTeam(settings,base.team!),base.revision,true);
      assert.equal((await app.automationService.projectTeam.read()).base.mode,'inherited');
      assert.equal((await app.automationService.settings()).repositoryPath,'/legacy');
    });
    await app.workspaceManager.within('linked', async () => {
      const service = app.automationService;
      const {base,settings} = await service.projectTeam.read();
      assert.equal(base.mode,'custom');
      assert.equal(settings.agents[0].instructions,'Local text');
      assert.equal(settings.agents[0].model,'second');
      assert.deepEqual(settings.mcpServers,next.mcpServers);
      assert.deepEqual(settings.skillBindings,next.skillBindings);
      await assert.rejects(async () => await service.configure(settings,1), /изменилась/);
      const run = (await service.list()).find(run => run.id === runId)!;
      assert.equal(run.settings.agents[0].model,'first');
      assert.deepEqual(run.settings.mcpServers,team.mcpServers);
      await service.configure(applyTeam(settings, base.team!), 2, true);
      assert.equal((await service.projectTeam.read()).base.mode,'inherited');
      assert.equal((await service.settings()).agents[0].instructions,'New shared text');
      assert.equal((await service.settings()).repositoryPath,'/linked');
      assert.deepEqual((await service.settings()).checks, team.checks);
      // A local profile depends on a model connection later removed upstream.
      const local = await service.settings();
      local.agents.push({...local.agents[0],id:'custom'});
      await service.configure(local,2);
    });
    next.connections[0].id = 'replacement';
    next.agents[0].connectionId = 'replacement';
    await app.automationService.publishTeam(next,2);
    await app.workspaceManager.within('linked', async () => {
      const {base, settings} = await app.automationService.projectTeam.read();
      assert.equal(base.mode,'conflict');
      assert.equal(settings.connections[0].id,'native');
      await app.automationService.configure(applyTeam(settings, base.team!),3,true);
      assert.equal((await app.automationService.projectTeam.read()).base.mode,'inherited');
    });
  } finally {
    await app.close();
    await rm(root, {recursive:true,force:true});
  }
});
