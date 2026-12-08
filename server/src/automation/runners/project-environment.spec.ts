import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ProjectEnvironment } from './project-environment.js';
import { AgentRunnerRegistry } from './registry.js';
import type { AgentJob } from '../../../../shared/automation/contracts.js';

test('project policy loads selected skills once, records hashes and rejects missing/oversized/escaping files before runner', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-policy-'));
  const cwd = path.join(root, 'worktree'); await fs.mkdir(path.join(cwd, 'docs'), { recursive: true });
  const job = { cwd, prompt: 'TASK', profile: { role: 'developer', runner: 'codex' }, signal: AbortSignal.timeout(60000) } as AgentJob;
  const profile = async (value: unknown) => fs.writeFile(path.join(cwd, 'docs/agent-environment.json'), JSON.stringify(value));
  try {
    await fs.writeFile(path.join(cwd, 'AGENTS.md'), 'Обязательные правила');
    await fs.writeFile(path.join(cwd, 'docs/dev.md'), 'Developer skill');
    await profile({ version: 1, instructions: [{ path: 'AGENTS.md' }], skills: [{ path: 'docs/dev.md', roles: ['developer'] }, { path: 'missing.md', roles: ['tester'] }] });
    const logs: string[] = [];
    const result = await new ProjectEnvironment().prepare(job, line => logs.push(line));
    assert.equal(result.prompt.split('Обязательные правила').length, 2);
    assert.match(result.prompt, /Developer skill/);
    assert.equal(logs.join('').includes('Обязательные правила'), false);
    const receipt = JSON.parse(await fs.readFile(path.join(cwd, '.sat/environment-developer.json'), 'utf8'));
    assert.equal(receipt.files.length, 2); assert.match(receipt.files[0].sha256, /^[a-f0-9]{64}$/);
    const nested = path.join(cwd, 'apps', 'web');
    await fs.mkdir(nested, { recursive: true });
    await fs.writeFile(path.join(nested, 'AGENTS.md'), 'Локальные правила');
    const scoped = await new ProjectEnvironment().prepare({ ...job, cwd: nested, worktreeRoot: cwd }, () => {});
    assert.match(scoped.prompt, /Обязательные правила[\s\S]+Локальные правила/);
    await profile({ version: 1, instructions: [{ path: 'missing.md' }] });
    await assert.rejects(new AgentRunnerRegistry().get('codex').run(job, () => {}), /ENOENT/);
    await profile({ version: 1, instructions: [{ path: '../outside.md' }] });
    await assert.rejects(new ProjectEnvironment().prepare(job, () => {}), /relative/);
    await fs.mkdir(path.join(root, 'outside'));
    await fs.writeFile(path.join(root, 'outside/file.md'), 'outside');
    await fs.symlink(path.join(root, 'outside'), path.join(cwd, 'linked'), 'junction');
    await profile({ version: 1, instructions: [{ path: 'linked/file.md' }] });
    await assert.rejects(new ProjectEnvironment().prepare(job, () => {}), /escapes/);
    await fs.writeFile(path.join(cwd, 'docs/dev.md'), 'x'.repeat(48001));
    await profile({ version: 1, skills: [{ path: 'docs/dev.md' }] });
    await assert.rejects(new ProjectEnvironment().prepare(job, () => {}), /Nothing was truncated/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('project MCP probes real stdio handshake and paginated tools; rejects unsupported runners and missing tools without model calls', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-mcp-policy-'));
  await fs.mkdir(path.join(cwd, 'docs'));
  const job = { cwd, prompt: 'TASK', profile: { role: 'developer', runner: 'codex' }, signal: AbortSignal.timeout(60000) } as AgentJob;
  const server = { name: 'project-data', command: process.execPath, args: ['{worktreeRoot}/fixture.cjs'], envVars: [], tools: ['lookup'] };
  const profile = async () => fs.writeFile(path.join(cwd, 'docs/agent-environment.json'), JSON.stringify({ version: 1, mcp: [server] }));
  try {
    await fs.writeFile(path.join(cwd, 'fixture.cjs'), `require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const r=JSON.parse(line); if(r.id===undefined)return;
      let result;
      if(r.method==='initialize') result={protocolVersion:r.params.protocolVersion,capabilities:{tools:{},resources:{}},serverInfo:{name:'fixture',version:'1'}};
      else if(r.method==='tools/list') result=r.params?.cursor ? {tools:[{name:'lookup',inputSchema:{type:'object'}}]} : {tools:[],nextCursor:'second'};
      else if(r.method==='resources/read' && r.params.uri==='project://status') result={contents:[{uri:r.params.uri,text:'private resource receipt'}]};
      else throw Error('Preflight must never call application tools');
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\\n');
    });`);
    await profile();
    const lines: string[] = [];
    const result = await new ProjectEnvironment().prepare(job, text => lines.push(text));
    const resolved = result.projectMcp![0];
    assert.ok(resolved.command);
    assert.equal(path.resolve(resolved.args[0]), path.join(cwd, 'fixture.cjs'));
    assert.match(lines.join(''), /initialize\/listTools OK/);
    for (const runner of ['antigravity', 'opencode', 'deepseek-harness', 'model-api'] as const) {
      const prepared = await new ProjectEnvironment().prepare({
        ...job, profile: { ...job.profile, runner },
        librarySkills: [{ id: 'browser-check', name: 'Browser check', description: 'For UI checks', version: 1, content: 'Check the opened page.' }],
      }, () => {});
      assert.equal(prepared.projectMcp?.length, 1);
      assert.match(prepared.prompt, /Browser check/);
      if (runner !== 'model-api') {
        assert.match(prepared.prompt, /\.sat\/skills\/developer\/browser-check-v1.md/);
        assert.equal(await fs.readFile(path.join(cwd, '.sat/skills/developer/browser-check-v1.md'), 'utf8'), 'Check the opened page.');
      }
    }
    await assert.rejects(new ProjectEnvironment().prepare({ ...job, profile: { ...job.profile, runner: 'claude-code' } }, () => {}), /does not support managed project MCP/);
    await fs.writeFile(path.join(cwd, 'docs/agent-environment.json'), JSON.stringify({ version: 1, mcp: [{ ...server, probeResourceUri: 'project://status' }] }));
    assert.equal((await new ProjectEnvironment().prepare(job, text => lines.push(text))).projectMcp?.length, 1);
    assert.doesNotMatch(lines.join(''), /private resource receipt/);
    server.tools = ['missing']; await profile();
    await assert.rejects(new ProjectEnvironment().prepare(job, () => {}), /preflight failed: project-data/);
    await fs.writeFile(path.join(cwd, 'docs/agent-environment.json'), JSON.stringify({ version: 1, mcp: [{ ...server, required: false }] }));
    const optional = await new ProjectEnvironment().prepare(job, text => lines.push(text));
    assert.deepEqual(optional.projectMcp, []);
    assert.match(lines.join(''), /Необязательный MCP project-data пропущен/);
    server.command = 'nonexistent-sat-fixture-executable'; await profile();
    await assert.rejects(new ProjectEnvironment().prepare(job, () => {}), /preflight failed/);
  } finally { await fs.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('S7: worker prefers AGENT_INSTRUCTIONS.worker.md per directory with fallback, role-filtered manifest override, and valid UTF-8 byte size', async () => {
  const repoWorkerInstructions = await fs.readFile(path.resolve(import.meta.dirname, '../../../../AGENT_INSTRUCTIONS.worker.md'), 'utf8');
  const workerBytes = Buffer.byteLength(repoWorkerInstructions, 'utf8');
  assert.ok(workerBytes >= 3072 && workerBytes <= 5120, `AGENT_INSTRUCTIONS.worker.md must be 3072..5120 UTF-8 bytes, got ${workerBytes}`);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-worker-profile-'));
  const worktree = path.join(root, 'wt');
  const nested = path.join(worktree, 'apps', 'web');
  await fs.mkdir(path.join(worktree, 'docs'), { recursive: true });
  await fs.mkdir(path.join(nested, 'docs'), { recursive: true });
  try {
    // 1. Both sibling files in root -> worker profile wins, included once, receipt matches worker file
    await fs.writeFile(path.join(worktree, 'AGENT_INSTRUCTIONS.md'), 'FULL_ROOT_INSTRUCTIONS');
    await fs.writeFile(path.join(worktree, 'AGENT_INSTRUCTIONS.worker.md'), 'COMPACT_ROOT_INSTRUCTIONS');
    const devJob = { cwd: worktree, worktreeRoot: worktree, prompt: 'TASK', profile: { role: 'developer', runner: 'codex' }, signal: AbortSignal.timeout(60000) } as AgentJob;
    const compactRes = await new ProjectEnvironment().prepare(devJob, () => {});
    assert.equal(compactRes.prompt.split('COMPACT_ROOT_INSTRUCTIONS').length, 2);
    assert.equal(compactRes.prompt.includes('FULL_ROOT_INSTRUCTIONS'), false);
    const compactReceipt = JSON.parse(await fs.readFile(path.join(worktree, '.sat/environment-developer.json'), 'utf8'));
    assert.equal(compactReceipt.files.length, 1);
    assert.equal(compactReceipt.files[0].path, 'AGENT_INSTRUCTIONS.worker.md');
    assert.equal(compactReceipt.files[0].chars, 'COMPACT_ROOT_INSTRUCTIONS'.length);

    // 2. Nested app has only full AGENT_INSTRUCTIONS.md -> root uses compact, nested falls back to full
    await fs.writeFile(path.join(nested, 'AGENT_INSTRUCTIONS.md'), 'FULL_NESTED_INSTRUCTIONS');
    const nestedRes = await new ProjectEnvironment().prepare({ ...devJob, cwd: nested, worktreeRoot: worktree }, () => {});
    assert.equal(nestedRes.prompt.split('COMPACT_ROOT_INSTRUCTIONS').length, 2);
    assert.equal(nestedRes.prompt.split('FULL_NESTED_INSTRUCTIONS').length, 2);
    assert.equal(nestedRes.prompt.includes('FULL_ROOT_INSTRUCTIONS'), false);
    const nestedReceipt = JSON.parse(await fs.readFile(path.join(nested, '.sat/environment-developer.json'), 'utf8'));
    assert.deepEqual(nestedReceipt.files.map((f: { path: string }) => f.path), ['../../AGENT_INSTRUCTIONS.worker.md', 'AGENT_INSTRUCTIONS.md']);

    // 3. Explicit full path in manifest with role filter: matching role gets full (once, displacing compact), other role still gets compact
    await fs.writeFile(
      path.join(worktree, 'docs/agent-environment.json'),
      JSON.stringify({ version: 1, instructions: [
        { path: 'AGENT_INSTRUCTIONS.md', roles: ['analyst'] },
        { path: './AGENT_INSTRUCTIONS.md', roles: ['analyst'] },
      ] }),
    );
    const analystRes = await new ProjectEnvironment().prepare({ ...devJob, profile: { role: 'analyst', runner: 'codex' } as AgentJob['profile'] }, () => {});
    assert.equal(analystRes.prompt.split('FULL_ROOT_INSTRUCTIONS').length, 2);
    assert.equal(analystRes.prompt.includes('COMPACT_ROOT_INSTRUCTIONS'), false);
    const analystReceipt = JSON.parse(await fs.readFile(path.join(worktree, '.sat/environment-analyst.json'), 'utf8'));
    assert.deepEqual(analystReceipt.files.map((f: { path: string }) => f.path), ['AGENT_INSTRUCTIONS.md']);

    const devAfterManifest = await new ProjectEnvironment().prepare(devJob, () => {});
    assert.equal(devAfterManifest.prompt.split('COMPACT_ROOT_INSTRUCTIONS').length, 2);
    assert.equal(devAfterManifest.prompt.includes('FULL_ROOT_INSTRUCTIONS'), false);

    // 4. Only full file exists -> fallback to full
    await fs.rm(path.join(worktree, 'AGENT_INSTRUCTIONS.worker.md'));
    await fs.rm(path.join(worktree, 'docs/agent-environment.json'));
    const fallbackRes = await new ProjectEnvironment().prepare(devJob, () => {});
    assert.equal(fallbackRes.prompt.split('FULL_ROOT_INSTRUCTIONS').length, 2);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
