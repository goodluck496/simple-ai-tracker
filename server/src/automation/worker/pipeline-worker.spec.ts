import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createContainer } from '../../bootstrap/container.js';
import { SilentLogger } from '../../core/logger.js';
import { TrackerToolRegistry } from '../../mcp/tools.js';
import { PipelineWorker } from './pipeline-worker.js';
import { ProcessExecutor, type ProcessRequest } from '../runners/process-executor.js';
import { DEFAULT_AUTOMATION_SETTINGS, type AutomationSettings } from '../../../../shared/automation/contracts.js';
import { StageCheckpoint } from './stage-checkpoint.js';
import { WorktreePreparation } from './worktree-preparation.js';
import { AutomationTool } from '../../../../shared/automation/protocol.js';
import { WorkflowActionKind, WorkflowEdgeTrigger, WorkflowNodeKind } from '../../../../shared/automation/workflow-graph.js';

test('worker leaves an empty queue untouched and does not claim after stop', async () => {
  const calls: string[] = [];
  const worker = new PipelineWorker({ async call<T>(name: string): Promise<T> {
    calls.push(name);
    return null as T;
  } }, 'empty-worker');
  assert.equal(await worker.tick(), false);
  assert.deepEqual(calls, [AutomationTool.Claim]);
  worker.stop();
  assert.equal(await worker.tick(), false);
  assert.deepEqual(calls, [AutomationTool.Claim]);
});

test('worker releases a claim once when stopped while claiming without preparing an attempt', async () => {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const worker = new PipelineWorker({ async call<T>(name: string, args = {}): Promise<T> {
    calls.push({ name, args });
    if (name === AutomationTool.Claim) {
      worker.stop();
      return { id: 'stopped-run', leaseToken: 'stopped-lease' } as T;
    }
    return undefined as T;
  } }, 'stopped-worker');
  assert.equal(await worker.tick(), true);
  assert.equal(await worker.tick(), false);
  assert.deepEqual(calls.map(call => call.name), [AutomationTool.Claim, AutomationTool.Fail]);
  assert.equal(calls[1].args.id, 'stopped-run');
  assert.equal(calls[1].args.leaseToken, 'stopped-lease');
});

test('worker replays startup check evidence after lost acknowledgement without rerunning the command', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sc-'));
  const repo = path.join(root, 'r');
  await mkdir(repo);
  const executor = new ProcessExecutor();
  const git = (args: string[]) => executor.run({ command: 'git', args, cwd: repo, signal: AbortSignal.timeout(30000) });
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    await git(['init', '-b', 'main']);
    await git(['config', 'user.email', 'fixture@example.invalid']);
    await git(['config', 'user.name', 'Fixture']);
    await writeFile(path.join(repo, 'tracked.txt'), 'original');
    await git(['add', '.']);
    await git(['commit', '-m', 'fixture']);
    const counter = path.join(root, 'calls.txt');
    const actionCounter = path.join(root, 'action-calls.txt');
    const task = await app.taskService.createTask({ title: 'Startup check fixture' });
    await app.taskService.setStatus({ id: task.id, status: 'ready', actor: 'user' });
    const run = await app.automationService.enqueue(task.id, {
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: repo, baseBranch: 'main',
      checks: [], setup: [],
      connections: [{ id: 'fixture', label: 'Fixture', kind: 'native', supportsImages: false }],
      agents: [{ id: 'analyst', role: 'analyst', runner: 'custom', connectionId: 'fixture', model: 'fixture',
        instructions: '', command: process.execPath, args: ['-e', 'process.exit(99)'] }],
      pipeline: ['analyst'],
      workflowGraph: {
        version: 1, id: 'start-check', name: 'Start check', entryNodeId: 'action',
        nodes: [{ id: 'action', kind: WorkflowNodeKind.Action, action: WorkflowActionKind.ShellCommand, label: 'Startup action',
          config: { command: process.execPath, args: ['-e', "require('node:fs').appendFileSync(process.argv[1],'1')", actionCounter] } },
        { id: 'check', kind: WorkflowNodeKind.Check, label: 'Startup check', commands: [{
          command: process.execPath, args: ['-e', "require('node:fs').accessSync('tracked.txt'); require('node:fs').appendFileSync(process.argv[1],'1'); process.exit(9)", counter],
        }] }, { id: 'agent', kind: WorkflowNodeKind.Agent, label: 'Analyst', profileId: 'analyst', role: 'analyst', accessMode: 'read-only' }],
        edges: [{ id: 'action-pass', from: 'action', to: 'check', on: WorkflowEdgeTrigger.Pass },
          { id: 'pass', from: 'check', to: 'agent', on: WorkflowEdgeTrigger.Pass }],
      },
    }, false);
    const registry = new TrackerToolRegistry(app);
    let interrupt = true;
    const worker = new PipelineWorker({ async call<T>(name: string, args = {}): Promise<T> {
      if (interrupt && name === AutomationTool.CompleteWorkflowNode
        && (args as { result?: { receipt?: { nodeId: string } } }).result?.receipt?.nodeId === 'check') {
        interrupt = false;
        throw new Error('fixture transient submission failure');
      }
      const result = await registry.call(name, args);
      const text = result.content.filter(item => item.type === 'text').map(item => item.text).join('');
      if (result.isError) throw new Error(text);
      return JSON.parse(text) as T;
    } }, 'startup-fixture-worker', executor);
    assert.equal(await worker.tick(), true);
    assert.equal(interrupt, false, (await app.automationService.detail(run.id)).run.summary);
    assert.equal(await readFile(counter, 'utf8'), '1');
    assert.equal(await readFile(actionCounter, 'utf8'), '1');
    await app.automationService.resume(run.id);
    assert.equal(await worker.tick(), true);
    const stopped = (await app.automationService.detail(run.id)).run;
    assert.equal(stopped.status, 'failed', stopped.summary);
    assert.equal(stopped.usageAttempts?.length, 0);
    assert.equal(stopped.workflowState?.trace.find(entry => entry.nodeId === 'check')?.checkEvidence?.commands[0].exitCode, 9);
    assert.equal(await readFile(counter, 'utf8'), '1');
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});

test('worker runs isolated Git pipeline, executes real checks and integrates review fixes', () => verifyPipeline(''));
test('worker runs the pipeline and integration checks in the selected app of a multi-app repository', () => verifyPipeline(path.join('apps', 'first app')));

async function verifyPipeline(relative: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sp-'));
  const repo = path.join(root, 'a b');
  await mkdir(repo);
  const executor = new ProcessExecutor();
  const git = (args: string[]) => executor.run({ command: 'git', args, cwd: repo, signal: AbortSignal.timeout(30000) });
  const app = await createContainer({ config: { dbPath: ':memory:', imagesDir: path.join(root, 'images') }, logger: new SilentLogger() });
  try {
    await git(['init', '-b', 'main']);
    await git(['config', 'user.email', 'test@example.invalid']);
    await git(['config', 'user.name', 'Tracker fixture']);
    const project = path.join(repo, relative);
    if (relative) {
      await mkdir(project, { recursive: true });
      await mkdir(path.join(repo, 'apps', 'other'));
      await writeFile(path.join(repo, 'apps', 'other', 'package.json'), '{"name":"other"}');
      await writeFile(path.join(project, 'package.json'), '{"name":"selected"}');
    }
    await writeFile(path.join(project, 'answer.txt'), '0', 'utf8');
    await git(['add', '.']); await git(['commit', '-m', 'initial fixture']);
    const bridge = path.join(root, 'fixture-agent.cjs');
    await writeFile(bridge, `const fs=require('node:fs'); const role=process.argv[2]; let verdict='pass'; let plan;
if(role==='analyst') plan='# Plan\\nUpdate answer and verify it.';
if(role==='developer') { fs.writeFileSync('answer.txt',String(Number(fs.readFileSync('answer.txt','utf8'))+1)); const order=JSON.parse(fs.readFileSync('.sat/work-order.json','utf8')); fs.writeFileSync('.sat/work-progress.json',JSON.stringify({workOrderKey:order.workOrderKey,completedSteps:['S1'],summary:'answer updated'})); }
if(role==='tester'||role==='reviewer') { const order=JSON.parse(fs.readFileSync('.sat/work-order.json','utf8')); require('node:assert').equal(order.previousStage.role,role==='tester'?'developer':'tester'); require('node:assert').ok(order.changedFiles.includes('answer.txt')); if(role==='reviewer') require('node:assert').equal(order.previousStage.checks.length,1); }
if(role==='reviewer' && fs.readFileSync('answer.txt','utf8')!=='2') verdict='changes_requested';
const screenshots = [];
if(role==='tester') {
  fs.mkdirSync('.sat/screenshots',{recursive:true});
  fs.writeFileSync('.sat/screenshots/evidence.png',Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2QAAAAASUVORK5CYII=','base64'));
  screenshots.push('.sat/screenshots/evidence.png');
}
process.stdout.write(JSON.stringify({verdict,summary:role+': '+verdict,plan,screenshots,commitMessage:'[#SAT-1] - Изменено значение ответа, чтобы проверить ожидаемое поведение'}));`, 'utf8');
    const roles = ['analyst', 'developer', 'tester', 'reviewer'] as const;
    const settings: AutomationSettings = { ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: project, mergePolicy: 'local',
      setup: [{ command: process.execPath, args: ['-e', "require('node:fs').accessSync('answer.txt')"] }],
      connections: [{ id: 'fixture', label: 'Deterministic fixture', kind: 'native', supportsImages: false }],
      agents: roles.map((role) => ({ id: role, role, runner: 'custom', connectionId: 'fixture', model: 'fixture-only', instructions: '', command: process.execPath, args: [bridge, '{role}'] })),
      pipeline: [...roles], checks: [{ command: process.execPath, args: ['-e', "require('node:assert').ok(Number(require('node:fs').readFileSync('answer.txt','utf8'))>0)"] }] };
    await app.automationService.configure({ ...settings, maxAgentCalls: 10 });
    const task = await app.taskService.createTask({ title: 'Implement fixture answer' });
    const run = await app.automationService.enqueue(task.id);
    const registry = new TrackerToolRegistry(app);
    const worker = new PipelineWorker({ async call<T>(name: string, args = {}): Promise<T> {
      const result = await registry.call(name, args);
      const text = result.content.filter((item) => item.type === 'text').map((item) => item.type === 'text' ? item.text : '').join('');
      if (result.isError) throw new Error(text);
      return JSON.parse(text) as T;
    } }, 'fixture-worker', executor);
    assert.equal(await worker.tick(), true);
    const review = (await app.automationService.detail(run.id)).run;
    assert.equal(review.status, 'review', review.summary);
    await app.automationService.reviewTask(task.id, 'accept');
    assert.equal(await worker.tick(), true);
    const detail = await app.automationService.detail(run.id);
    assert.equal(detail.run.status, 'merged', detail.run.summary);
    assert.equal(detail.run.revision, 1);
    assert.equal(detail.run.usageAttempts!.length, 7, 'Every role invocation, including revisions, retains its own token attempt');
    assert.ok(detail.run.usageAttempts!.every((attempt) => attempt.finished && !attempt.usage), 'Custom CLI output without usage remains unknown');
    assert.equal((await app.taskService.getTaskCard(task.id)).status, 'done');
    const images = (await app.taskService.getTaskCard(task.id)).images;
    assert.equal(images.length, 1, 'Repeated tester evidence is attached only once');
    const imageName = new URL(images[0].url, 'http://tracker.test').pathname.split('/').pop()!;
    assert.ok(app.imageService.resolveFile(imageName));
    assert.equal(await readFile(path.join(project, 'answer.txt'), 'utf8'), '2');
    assert.equal(detail.run.checkout!.repositoryRoot, repo);
    assert.equal((await git(['diff', '--name-only', 'HEAD~1', 'HEAD'])).trim(), [...relative.split(path.sep).filter(Boolean), 'answer.txt'].join('/'));
    assert.equal((await git(['log', '--format=%s', '-1'])).trim(), '[#SAT-1] - Изменено значение ответа, чтобы проверить ожидаемое поведение');
    assert.equal((await git(['rev-list', '--count', 'HEAD'])).trim(), '2', 'One squash commit in target');
    assert.equal((await git(['rev-list', '--count', `sat/${run.id}`])).trim(), '3', 'Private source commits remain available');
    assert.equal((await git(['status', '--porcelain'])).trim(), '');
    const evidence = JSON.parse(await readFile(path.join(detail.run.checkout!.worktreePath, relative, '.sat', 'stage-handoff.json'), 'utf8'));
    assert.equal(evidence.evidence.role, 'reviewer'); assert.equal(evidence.evidence.checks.length, 1);
    assert.equal(await worker.tick(), false);
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
}

test('process executor terminates on cancellation and preserves Unicode argv', async () => {
  const executor = new ProcessExecutor();
  const value = 'Привет, мир & $()';
  const output = await executor.run({ command: process.execPath, args: ['-e', 'process.stdout.write(process.argv[1])', value], cwd: os.tmpdir(), signal: AbortSignal.timeout(5000) });
  assert.equal(output, value);
  await assert.rejects(executor.run({ command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], cwd: os.tmpdir(), signal: AbortSignal.timeout(100) }), /cancelled|timed out/);
});

test('worker retries commit and tester acknowledgement without recalling agents or repeating successful checks', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sk-'));
  const repo = path.join(root, 'r'); await mkdir(repo);
  class FlakyExecutor extends ProcessExecutor {
    public failCommit = true;
    public override run(request: ProcessRequest): Promise<string> {
      if (this.failCommit && request.command === 'git' && request.args[0] === 'commit' && request.cwd.startsWith(path.join(root, '.sat-worktrees'))) {
        this.failCommit = false; return Promise.reject(new Error('fixture transient commit failure'));
      }
      return super.run(request);
    }
  }
  const executor = new FlakyExecutor();
  const signal = AbortSignal.timeout(180000);
  const git = (args: string[], cwd = repo) => executor.run({ command: 'git', args, cwd, signal });
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    await git(['init', '-b', 'main']); await git(['config', 'user.email', 'fixture@example.invalid']); await git(['config', 'user.name', 'Fixture']);
    await writeFile(path.join(repo, '.gitignore'), '.sat/\nnode_modules/\n');
    await writeFile(path.join(repo, 'answer.txt'), '0');
    await writeFile(path.join(repo, 'package.json'), JSON.stringify({ dependencies: { 'fixture-dependency': '1.0.0' } }));
    await git(['add', '.']); await git(['commit', '-m', 'fixture']);
    const bridge = path.join(root, 'agent.cjs'); const counts = path.join(root, 'calls.json'); const setupCount = path.join(root, 'setup-count.txt');
    const checkCount = path.join(root, 'checks.txt'); const setup = path.join(root, 'setup.cjs');
    await writeFile(setup, `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(setupCount)},'prepared');fs.mkdirSync('node_modules/fixture-dependency',{recursive:true});fs.writeFileSync('node_modules/fixture-dependency/package.json',JSON.stringify({main:'index.js'}));fs.writeFileSync('node_modules/fixture-dependency/index.js','module.exports=1');`);
    await writeFile(bridge, `const fs=require('node:fs');const role=process.argv[2],file=${JSON.stringify(counts)};const n=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{};n[role]=(n[role]||0)+1;fs.writeFileSync(file,JSON.stringify(n));if(role==='developer')fs.writeFileSync('answer.txt','1');console.log(JSON.stringify({verdict:'pass',summary:role+' fixture passed',commitMessage:'developer stage'}));`);
    const roles = ['developer', 'tester', 'reviewer'] as const;
    const settings: AutomationSettings = { ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: repo,
      connections: [{ id: 'fixture', label: 'fixture', kind: 'native', supportsImages: false }],
      agents: roles.map((role) => ({ id: role, role, runner: 'custom', connectionId: 'fixture', model: 'fixture', instructions: '', command: process.execPath, args: [bridge, '{role}'] })),
      pipeline: [...roles], setup: [{ command: process.execPath, args: [setup] }],
      checks: [{ command: process.execPath, args: ['-e', `require('node:fs').appendFileSync(${JSON.stringify(checkCount)},'checked\\n')`] }] };
    await app.automationService.configure(settings);
    const task = await app.taskService.createTask({ title: 'Resumable fixture' });
    const registry = new TrackerToolRegistry(app);
    assert.equal((await registry.call('tracker_attach_plan', { id: task.id, planContent: '# Fixture plan' })).isError, undefined);
    const run = await app.automationService.enqueue(task.id); let failAcknowledgement = true;
    const worker = new PipelineWorker({ async call<T>(name: string, args = {}): Promise<T> {
      if (name === 'tracker_automation_complete_stage' && (await app.automationService.detail(run.id)).run.stage === 1 && failAcknowledgement) {
        failAcknowledgement = false; throw new Error('fixture transient acknowledgement failure');
      }
      const result = await registry.call(name, args);
      const text = result.content.filter((item) => item.type === 'text').map((item) => item.type === 'text' ? item.text : '').join('');
      if (result.isError) throw new Error(text); return JSON.parse(text) as T;
    } }, 'fixture-worker', executor);
    await worker.tick();
    assert.equal((await app.automationService.detail(run.id)).run.status, 'failed');
    assert.match((await app.automationService.detail(run.id)).run.summary!, /transient commit/);
    const cwd = (await app.automationService.detail(run.id)).run.checkout!.worktreePath;
    assert.equal(await readFile(path.join(cwd, 'answer.txt'), 'utf8'), '1');
    assert.equal((await git(['rev-parse', 'HEAD'], cwd)).trim(), (await git(['rev-parse', 'HEAD'], repo)).trim());
    const savedPath = path.join(cwd, '.sat', 'stage-0-0.json');
    const completed = JSON.parse(await readFile(savedPath, 'utf8'));
    assert.match(completed.outcome.commitMessage, /^\[#SAT-1\] - /);
    await app.automationService.resume(run.id); await worker.tick();
    assert.equal((await app.automationService.detail(run.id)).run.status, 'failed');
    assert.equal((await app.automationService.detail(run.id)).run.stage, 1);
    await app.automationService.resume(run.id); await worker.tick();
    const detail = await app.automationService.detail(run.id);
    assert.equal(detail.run.status, 'review', detail.run.summary);
    assert.deepEqual(JSON.parse(await readFile(counts, 'utf8')), { developer: 1, tester: 1, reviewer: 1 });
    assert.equal(detail.run.usageAttempts!.length, 3);
    assert.equal(await readFile(checkCount, 'utf8'), 'checked\n');
    assert.equal(await readFile(setupCount, 'utf8'), 'prepared');
    assert.equal((await git(['ls-files', '--', '.sat'], cwd)).trim(), '');
    assert.equal((await git(['status', '--porcelain'], cwd)).trim(), '');
    const checkpoint = new StageCheckpoint(cwd, 99, 0, (args) => git(args, cwd));
    const record = { key: 'context-a', head: '', fingerprint: '', priorHead: '', priorStatus: '', outcome: { verdict: 'pass' as const, summary: 'fixture' } };
    await checkpoint.save(record);
    assert.equal((await checkpoint.load('context-a'))?.outcome.summary, 'fixture');
    assert.equal(await checkpoint.load('changed-context'), undefined);
    await writeFile(path.join(cwd, 'answer.txt'), 'user change');
    await assert.rejects(checkpoint.load('context-a'), /no longer matches/);
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});

test('preparation repairs an interrupted npm installation even with an existing setup marker', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sat-npm-'));
  const signal = AbortSignal.timeout(30000); let installs = 0; let failInstall = true;
  class NpmFixture extends ProcessExecutor {
    public override async run(request: ProcessRequest): Promise<string> {
      if (request.command !== 'npm') return super.run(request);
      assert.equal(request.args[0], 'ci'); installs++;
      if (failInstall) { failInstall = false; throw new Error('fixture setup unavailable'); }
      const dependency = path.join(root, 'node_modules', 'fixture-dependency'); await mkdir(dependency, { recursive: true });
      await writeFile(path.join(dependency, 'package.json'), JSON.stringify({ main: 'index.js' }));
      await writeFile(path.join(dependency, 'index.js'), 'module.exports=1'); return '';
    }
  }
  const executor = new NpmFixture();
  try {
    await executor.run({ command: 'git', args: ['init'], cwd: root, signal });
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ dependencies: { 'fixture-dependency': '1.0.0' } }));
    await writeFile(path.join(root, 'package-lock.json'), '{}');
    const preparation = new WorktreePreparation(executor);
    await assert.rejects(preparation.prepare(root, [], signal, () => {}), /fixture setup unavailable/);
    await assert.rejects(readFile(path.join(root, '.sat', 'setup-complete')), /ENOENT/);
    await preparation.prepare(root, [], signal, () => {}); assert.equal(installs, 2);
    await preparation.prepare(root, [], signal, () => {}); assert.equal(installs, 2);
    await rm(path.join(root, 'node_modules', 'fixture-dependency', 'index.js'));
    await preparation.prepare(root, [], signal, () => {}); assert.equal(installs, 3);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('SAT-95: a read-only stage prepares dependencies before the first graph check', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sg-'));
  const repo = path.join(root, 'r');
  await mkdir(repo);
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  const executor = new ProcessExecutor();
  const signal = AbortSignal.timeout(30000);
  const git = (args: string[]) => executor.run({ command: 'git', args, cwd: repo, signal });
  try {
    await git(['init', '-b', 'main']);
    await git(['config', 'user.name', 'Fixture']);
    await git(['config', 'user.email', 'fixture@example.invalid']);
    await writeFile(path.join(repo, 'README.md'), 'fixture');
    await git(['add', 'README.md']);
    await git(['commit', '-m', 'fixture']);
    const setup = { command: process.execPath, args: ['-e', "require('node:fs').writeFileSync('.sat/graph-prepared', 'ok')"] };
    const check = { command: process.execPath, args: ['-e', "require('node:fs').accessSync('.sat/graph-prepared')"] };
    const settings: AutomationSettings = {
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: repo, baseBranch: 'main',
      connections: [{ id: 'fixture', label: 'Fixture', kind: 'native', supportsImages: false }],
      agents: [{ id: 'analyst', role: 'analyst', runner: 'custom', connectionId: 'fixture', model: 'fixture', instructions: '',
        command: process.execPath, args: ['-e', 'console.log(JSON.stringify({verdict:"pass",summary:"Analysis",plan:"# Plan"}))'] }],
      pipeline: ['analyst'], setup: [setup], checks: [],
      workflowGraph: {
        version: 1, id: 'graph-preparation', name: 'Graph preparation', entryNodeId: 'analyst',
        nodes: [
          { id: 'analyst', kind: 'agent', label: 'Analyst', profileId: 'analyst', role: 'analyst', accessMode: 'read-only' },
          { id: 'check', kind: 'check', label: 'Check setup', commands: [check] },
          { id: 'review', kind: 'human', label: 'Review', humanKind: 'review' },
        ],
        edges: [
          { id: 'to-check', from: 'analyst', to: 'check', on: 'pass' },
          { id: 'to-review', from: 'check', to: 'review', on: 'pass' },
        ],
      },
    };
    const task = await app.taskService.createTask({ title: 'Prepare a graph check' });
    const run = await app.automationService.enqueue(task.id, settings, false);
    const registry = new TrackerToolRegistry(app);
    const worker = new PipelineWorker({ async call<T>(name: string, args = {}): Promise<T> {
      const response = await registry.call(name, args);
      const raw = response.content.filter(item => item.type === 'text').map(item => item.text).join('');
      if (response.isError) throw new Error(raw);
      return JSON.parse(raw) as T;
    } }, 'graph-preparation-worker', executor);
    assert.equal(await worker.tick(), true);
    const final = (await app.automationService.detail(run.id)).run;
    assert.equal(final.status, 'review', final.summary);
    assert.equal(final.workflowState?.activeNodeId, 'review');
    assert.equal(await readFile(path.join(final.checkout!.worktreePath, '.sat/graph-prepared'), 'utf8'), 'ok');
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('worker terminally stops run without commit or next stage when agent tampers with shared .git/hooks', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sat-integrity-stop-'));
  const repo = path.join(root, 'repo');
  await mkdir(repo);
  const executor = new ProcessExecutor();
  const git = (args: string[]) => executor.run({ command: 'git', args, cwd: repo, signal: AbortSignal.timeout(30000) });
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    await git(['init', '-b', 'main']);
    await git(['config', 'user.email', 'fixture@example.invalid']);
    await git(['config', 'user.name', 'Fixture']);
    await writeFile(path.join(repo, 'app.txt'), 'v1\n');
    await git(['add', '.']);
    await git(['commit', '-m', 'init']);
    const common = path.resolve(repo, (await git(['rev-parse', '--git-common-dir'])).trim());
    const baseBefore = (await git(['rev-parse', 'refs/heads/main'])).trim();
    const reviewerMarker = path.join(root, 'reviewer-called.txt');
    const hookFile = path.join(common, 'hooks', 'pre-commit');

    const task = await app.taskService.createTask({ title: 'Tamper hooks test' });
    await app.taskService.attachPlan({ id: task.id, planContent: '# Plan\n1. Step', summary: 'plan' });
    await app.taskService.setStatus({ id: task.id, status: 'ready', actor: 'user' });
    const run = await app.automationService.enqueue(task.id, {
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      repositoryPath: repo,
      baseBranch: 'main',
      checks: [{ command: process.execPath, args: ['-e', ''] }],
      setup: [],
      connections: [{ id: 'fixture', label: 'Fixture', kind: 'native', supportsImages: false }],
      agents: [
        {
          id: 'developer', role: 'developer', runner: 'custom', connectionId: 'fixture', model: 'fixture',
          instructions: '', command: process.execPath,
          args: ['-e', `const fs=require('node:fs'); fs.writeFileSync('app.txt','tampered'); fs.writeFileSync(${JSON.stringify(hookFile)},'#!/bin/sh\\nexit 0\\n'); process.stdout.write(JSON.stringify({verdict:'pass',summary:'done',commitMessage:'[#${task.id}] - правка для теста'}));`],
        },
        {
          id: 'reviewer', role: 'reviewer', runner: 'custom', connectionId: 'fixture', model: 'fixture',
          instructions: '', command: process.execPath,
          args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(reviewerMarker)},'called'); process.stdout.write(JSON.stringify({verdict:'pass',summary:'ok'}));`],
        },
      ],
      pipeline: ['developer', 'reviewer'],
    }, false);

    const registry = new TrackerToolRegistry(app);
    const worker = new PipelineWorker({ async call<T>(name: string, args = {}): Promise<T> {
      const response = await registry.call(name, args);
      const raw = response.content.filter(item => item.type === 'text').map(item => item.text).join('');
      if (response.isError) throw new Error(raw);
      return JSON.parse(raw) as T;
    } }, 'integrity-worker', executor);

    assert.equal(await worker.tick(), true);
    const final = (await app.automationService.detail(run.id)).run;
    assert.equal(final.status, 'failed', final.summary);
    assert.match(final.summary, /Тревога безопасности Git.*hooks/);
    assert.equal(final.stage, 0);
    assert.equal((await git(['rev-parse', 'refs/heads/main'])).trim(), baseBefore);
    await assert.rejects(readFile(reviewerMarker, 'utf8'), { code: 'ENOENT' });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('worker pipeline passes isolated runtime env and real npm check without host secrets in linked worktree', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sat-l0-e2e-'));
  const repo = path.join(root, 'repo');
  await mkdir(repo);
  const hostSecretKey = 'SAT_L0_E2E_HOST_SECRET';
  process.env[hostSecretKey] = 'must-not-appear';
  const executor = new ProcessExecutor();
  const git = (args: string[]) => executor.run({ command: 'git', args, cwd: repo, signal: AbortSignal.timeout(30000) });
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    await git(['init', '-b', 'main']);
    await git(['config', 'user.email', 'fixture@example.invalid']);
    await git(['config', 'user.name', 'Fixture']);
    const npmReport = path.join(root, 'npm-env.json');
    await writeFile(path.join(repo, 'verify.cjs'), `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(npmReport)}, JSON.stringify({
  hasPort: Boolean(process.env.PORT),
  hasTmp: Boolean(process.env.TMP),
  hasCache: Boolean(process.env.npm_config_cache),
  hasHostSecret: Boolean(process.env[${JSON.stringify(hostSecretKey)}]),
}));\n`);
    await writeFile(path.join(repo, 'package.json'), JSON.stringify({
      name: 'l0-fixture', version: '1.0.0', private: true,
      scripts: { verify: 'node verify.cjs' },
    }, null, 2));
    await git(['add', '.']);
    await git(['commit', '-m', 'init']);

    const skill = await app.automationService.skillLibrary.save({
      name: 'L0 Check Skill',
      description: 'Use during L0 verification',
      sourceUrl: 'https://example.com/skills/l0/SKILL.md',
      content: 'Check manually:\n```sh\nnpm run verify\n```\n',
    });
    const task = await app.taskService.createTask({ title: 'L0 end-to-end fixture' });
    await app.taskService.attachPlan({ id: task.id, planContent: '# Plan\n1. Update file', summary: 'plan' });
    await app.taskService.setStatus({ id: task.id, status: 'ready', actor: 'user' });
    const run = await app.automationService.enqueue(task.id, {
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      repositoryPath: repo,
      baseBranch: 'main',
      checks: [{ command: 'npm', args: ['run', 'verify'] }],
      setup: [],
      skillBindings: [{ skillId: skill.id, roles: ['developer'] }],
      connections: [{ id: 'fixture', label: 'Fixture', kind: 'native', supportsImages: false }],
      agents: [{
        id: 'developer', role: 'developer', runner: 'custom', connectionId: 'fixture', model: 'fixture',
        instructions: '', command: process.execPath,
        args: ['-e', `const fs=require('node:fs'); fs.writeFileSync('done.txt','ok'); process.stdout.write(JSON.stringify({verdict:'pass',summary:'ok',commitMessage:'[#${task.id}] - добавлен файл для проверки L0'}));`],
      }],
      pipeline: ['developer'],
      mergePolicy: 'local',
    }, false);

    const registry = new TrackerToolRegistry(app);
    const worker = new PipelineWorker({ async call<T>(name: string, args = {}): Promise<T> {
      const response = await registry.call(name, args);
      const raw = response.content.filter(item => item.type === 'text').map(item => item.text).join('');
      if (response.isError) throw new Error(raw);
      return JSON.parse(raw) as T;
    } }, 'l0-e2e-worker', executor);

    assert.equal(await worker.tick(), true);
    const final = (await app.automationService.detail(run.id)).run;
    assert.equal(final.status, 'review', final.summary);
    const observed = JSON.parse(await readFile(npmReport, 'utf8'));
    assert.deepEqual(observed, { hasPort: true, hasTmp: true, hasCache: true, hasHostSecret: false });
    assert.equal(await readFile(path.join(final.checkout!.worktreePath, 'done.txt'), 'utf8'), 'ok');
  } finally {
    delete process.env[hostSecretKey];
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
