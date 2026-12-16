import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createContainer } from '../../bootstrap/container.js';
import { SilentLogger } from '../../core/logger.js';
import { TrackerToolRegistry } from '../../mcp/tools.js';
import { ProjectWorker } from './project-worker.js';
import { ProcessExecutor } from '../runners/process-executor.js';
import { ProjectAction, ProjectRequestStatus, PROJECT_LIMITS, type ProjectRequest } from '../../../../shared/automation/project.js';
import { ProjectRequests } from '../project-requests.js';
import { gitFixture } from './testing/git-fixture.js';

test('preview patch applies over the current base without moving HEAD and rolls back only its own changes', async () => {
  const fixture = await gitFixture();
  try {
    const source = await fixture.branch('sat-fixture', 'a.txt', ['1\n']);
    const project = path.join(fixture.repository, 'web');
    await mkdir(project);
    await writeFile(path.join(project, 'package.json'), '{}');
    await fixture.git(['add', '--', 'web/package.json']);
    await writeFile(path.join(fixture.repository, 'b.txt'), '2\n');
    await fixture.git(['commit', '-am', 'base moved']);
    const head = (await fixture.git(['rev-parse', 'HEAD'])).trim();
    const worker = new ProjectWorker({ async call() { throw new Error('Unexpected RPC'); } }, 'preview-fixture');
    const execute = (rollback: boolean) => worker.execute({ action: ProjectAction.PreviewPatch, path: fixture.repository,
      previewPatch: { runId: 'fixture', head: source.sourceSha, branch: 'master', rollback, deploymentProject: project,
        deployment: [{ command: process.execPath, args: ['-e',
          "const patched = require('node:fs').readFileSync('../a.txt','utf8').trim() === '1'; require('node:assert').equal(patched, " + !rollback + ")"] }],
      } });
    assert.equal((await execute(false)).deploymentError, undefined);
    assert.equal((await fixture.git(['rev-parse', 'HEAD'])).trim(), head);
    assert.match(await fixture.git(['diff', '--cached', '--name-only']), /^a\.txt\s*$/);
    await writeFile(path.join(fixture.repository, 'a.txt'), 'user edit\n');
    await assert.rejects(execute(true), /изменилась/);
    await fixture.git(['restore', '--worktree', '--', 'a.txt']);
    assert.equal((await execute(true)).deploymentError, undefined);
    assert.equal((await fixture.git(['status', '--porcelain'])).trim(), '');
    assert.equal((await fixture.git(['rev-parse', 'HEAD'])).trim(), head);
  } finally { await fixture.dispose(); }
});

test('host mailbox fences ownership and expires offline requests', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const registry = new TrackerToolRegistry(app);
    let now = Date.now();
    const mailbox = new ProjectRequests(app.repos.meta, app.db, () => now);
    const request = await mailbox.enqueue({ action: ProjectAction.Browse, path: '' });
    assert.equal((await mailbox.status()).online, false);
    const claimed = (await mailbox.poll('host-1'))!;
    assert.equal((await mailbox.status()).online, true);
    assert.equal((await mailbox.get(request.id)).token, undefined);
    await assert.rejects(async () => await mailbox.complete(request.id, 'wrong', { path: 'no' }), /другому worker/);
    assert.equal((await mailbox.poll('host-2')), null);
    await mailbox.complete(request.id, claimed.token!, { path: 'ok' });
    assert.equal((await mailbox.get(request.id)).status, ProjectRequestStatus.Completed);
    const offline = await mailbox.enqueue({ action: ProjectAction.Inspect, path: '/missing' });
    now += PROJECT_LIMITS.requestMs + 1;
    assert.equal((await mailbox.get(offline.id)).status, ProjectRequestStatus.Failed);
    assert.equal((await mailbox.poll('host-1')), null, 'Expired request cannot run later');
    assert.ok(registry.definitions().some((entry) => entry.name.endsWith('host_complete') && 'result' in (entry.inputSchema.properties ?? {})));
  } finally { await app.close(); }
});

test('manual build and deploy use the saved checkout and its package scripts', async () => {
  const fixture = await gitFixture();
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    await service.configure({ ...(await service.settings()), repositoryPath: fixture.repository });
    const mailbox = service.projects;
    const registry = new TrackerToolRegistry(app);
    const worker = new ProjectWorker({ async call<T>(name: string, args?: Record<string, unknown>): Promise<T> {
      const reply = await registry.call(name, args ?? {});
      const content = reply.content[0];
      assert.equal(content.type, 'text');
      return JSON.parse(content.text) as T;
    } }, 'script-host');

    await assert.rejects(async () => await service.requestProjectScript(fixture.repository, 'build'), /не подключён/);
    await worker.tick();
    await assert.rejects(async () => await service.requestProjectScript(fixture.repository + '-other', 'build'), /Сохраните путь/);
    await assert.rejects(async () => await service.requestProjectScript(fixture.repository, 'test'), /build или deploy/);
    const manifest = path.join(fixture.repository, 'package.json');
    await writeFile(manifest, JSON.stringify({ scripts: { build: 'node -p "41 + 1"' } }));

    const build = await service.requestProjectScript(fixture.repository, 'build');
    await assert.rejects(async () => await service.requestProjectScript(fixture.repository, 'build'), /ещё выполняется/);
    await worker.tick();
    assert.match((await mailbox.get(build.id)).result?.scriptOutput ?? '', /\b42\b/);

    const missing = await service.requestProjectScript(fixture.repository, 'deploy');
    await worker.tick();
    assert.equal((await mailbox.get(missing.id)).status, ProjectRequestStatus.Failed);
    assert.match((await mailbox.get(missing.id)).error ?? '', /отсутствует скрипт deploy/);

    await writeFile(manifest, JSON.stringify({ scripts: { deploy: 'node -p "6 * 7"' } }));
    const deploy = await service.requestProjectScript(fixture.repository, 'deploy');
    await worker.tick();
    assert.equal((await mailbox.get(deploy.id)).status, ProjectRequestStatus.Completed);
    assert.match((await mailbox.get(deploy.id)).result?.scriptOutput ?? '', /\b42\b/);
  } finally { await app.close(); await fixture.dispose(); }
});

test('selecting a package.json scopes scripts and branch research to that application', async () => {
  const fixture = await gitFixture();
  try {
    const worker = new ProjectWorker({ async call() { throw new Error('Unexpected RPC'); } }, 'package-fixture');
    const selected = path.join(fixture.repository, 'apps', 'web app');
    const manifest = path.join(selected, 'package.json');
    const sibling = path.join(fixture.repository, 'apps', 'api');
    await mkdir(selected, { recursive: true });
    await mkdir(sibling);
    await writeFile(manifest, JSON.stringify({ scripts: { build: 'node -p "require(\'./package.json\').name"' }, name: 'selected-web' }));
    await writeFile(path.join(sibling, 'package.json'), '{"scripts":{"deploy":"other-script"}}');
    await fixture.git(['add', '.']);
    await fixture.git(['commit', '-m', 'two apps without a root manifest']);
    assert.equal((await worker.execute({ action: ProjectAction.Browse, path: selected })).packageManifest, manifest);
    const inspected = await worker.execute({ action: ProjectAction.Inspect, path: manifest });
    assert.equal(inspected.path, selected);
    assert.deepEqual(inspected.scripts, ['build']);
    assert.equal(inspected.currentBranch, 'master');
    const created = await worker.execute({ action: ProjectAction.CreateBranch, path: selected, baseBranch: 'master', newBranch: 'web-work' });
    assert.equal(created.path, selected);
    assert.ok(created.branches?.includes('web-work'));
    const researched = await worker.execute({ action: ProjectAction.Research, path: selected, baseBranch: 'web-work' });
    assert.deepEqual(researched.passport?.commands, [{ source: 'package.json', names: ['build'] }]);
    assert.equal(researched.passport?.path, selected);
    const build = await worker.execute({ action: ProjectAction.RunScript, path: manifest, script: 'build' });
    assert.match(build.scriptOutput ?? '', /^selected-web\s*$/m);
    await assert.rejects(worker.execute({ action: ProjectAction.RunScript, path: selected, script: 'deploy' }), /отсутствует скрипт deploy/);
  } finally { await fixture.dispose(); }
});

test('host worker browses folders, reads branches/scripts and creates branch without checkout or overwriting', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sat-host-project-'));
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const repo = path.join(root, 'project with spaces'); await mkdir(repo);
    const executor = new ProcessExecutor();
    const git = (args: string[]) => executor.run({ command: 'git', args, cwd: repo, signal: AbortSignal.timeout(30000) });
    await git(['init', '-b', 'main']); await git(['config', 'user.name', 'Fixture']); await git(['config', 'user.email', 'fixture@example.invalid']);
    await writeFile(path.join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', 'build:web': 'echo build' } }));
    await git(['add', '.']); await git(['commit', '-m', 'initial']);
    const registry = new TrackerToolRegistry(app);
    const worker = new ProjectWorker({ async call<T>(name: string, args = {}): Promise<T> {
      const response = await registry.call(name, args);
      const text = response.content.filter((entry) => entry.type === 'text').map((entry) => entry.type === 'text' ? entry.text : '').join('');
      if (response.isError) throw new Error(text); return JSON.parse(text) as T;
    } }, 'fixture-host');
    const pickerWorker = new ProjectWorker({ async call<T>(): Promise<T> { throw new Error('not called'); } }, 'picker-fixture', { async pick() { return repo; } });
    assert.equal((await pickerWorker.execute({ action: ProjectAction.PickFolder, path: '' })).path, repo);
    const cancelledWorker = new ProjectWorker({ async call<T>(): Promise<T> { throw new Error('not called'); } }, 'picker-fixture', { async pick() { return null; } });
    assert.deepEqual(await cancelledWorker.execute({ action: ProjectAction.PickFolder, path: 'keep-this' }), { path: 'keep-this', cancelled: true });
    const request = await app.automationService.projects.enqueue({ action: ProjectAction.Browse, path: root }); await worker.tick();
    assert.ok((await app.automationService.projects.get(request.id)).result!.directories!.some((entry) => entry.name === 'project with spaces'));
    const inspected = await worker.execute({ action: ProjectAction.Inspect, path: repo });
    assert.deepEqual(inspected.branches, ['main']); assert.deepEqual(inspected.scripts, ['test', 'build:web']);
    assert.deepEqual(inspected.scriptBodies, { test: 'node --test', 'build:web': 'echo build' });
    const create = await app.automationService.projects.enqueue({ action: ProjectAction.CreateBranch, path: repo, baseBranch: 'main', newBranch: 'feature/selected' });
    await worker.tick();
    const result = await app.automationService.projects.get(create.id);
    assert.equal(result.status, ProjectRequestStatus.Completed);
    assert.ok(result.result!.branches!.includes('feature/selected'));
    assert.equal((await git(['branch', '--show-current'])).trim(), 'main');
    await assert.rejects(worker.execute({ action: ProjectAction.CreateBranch, path: repo, baseBranch: 'main', newBranch: 'feature/selected' }));
    await assert.rejects(worker.execute({ action: ProjectAction.CreateBranch, path: repo, baseBranch: '--help', newBranch: 'bad' }));
    await assert.rejects(worker.execute({ action: ProjectAction.Inspect, path: root }));
    await mkdir(path.join(repo, 'skills', 'debug'), { recursive: true });
    await writeFile(path.join(repo, 'skills', 'debug', 'SKILL.md'), '# Debug');
    await writeFile(path.join(repo, 'AGENTS.md'), '# Project rules');
    await git(['add', '.']); await git(['commit', '-m', 'project knowledge']);
    const commit = (await git(['rev-parse', 'HEAD'])).trim();
    await git(['switch', 'feature/selected']);
    await writeFile(path.join(repo, 'package.json'), JSON.stringify({ scripts: { dirty: 'echo local' } }));
    const status = await git(['status', '--porcelain']);
    const research = await app.automationService.projects.enqueue({ action: ProjectAction.Research, path: repo, baseBranch: 'main' });
    await worker.tick();
    const passport = (await app.automationService.projects.get(research.id)).result?.passport;
    assert.equal(passport?.commit, commit);
    assert.deepEqual(passport.skills, ['skills/debug/SKILL.md']);
    assert.ok(passport.development.includes('AGENTS.md'));
    assert.deepEqual(passport.commands, [{ source: 'package.json', names: ['test', 'build:web'] }]);
    assert.deepEqual((await new ProjectRequests(app.repos.meta, app.db).passport()), passport);
    assert.equal(await git(['status', '--porcelain']), status);
    assert.equal((await git(['branch', '--show-current'])).trim(), 'feature/selected');
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});
