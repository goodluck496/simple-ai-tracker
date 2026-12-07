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
