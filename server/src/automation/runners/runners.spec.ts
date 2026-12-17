import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { NativeAgentRunner } from './native-runner.js';
import { openCodeOutcome } from './opencode-outcome.js';
import { ModelApiRunner } from './model-api-runner.js';
import { ProcessExecutor, type ProcessRequest } from './process-executor.js';
import { NativeExecutable } from './native-executable.js';
import { DEFAULT_AUTOMATION_SETTINGS, type AgentJob, type RunnerId } from '../../../../shared/automation/contracts.js';

test('OpenCode selects the last structured verdict among commentary and repeated answers', () => {
  const last = { verdict: 'blocked', summary: 'Unfinished {work}', screenshots: [] };
  const output = ['Reading files', '{"verdict":"pass","summary":"draft"}', 'More commentary',
    '```json', JSON.stringify(last, null, 2), '```', 'End of response'].join('\n');
  assert.deepEqual(JSON.parse(openCodeOutcome(output)), last);
  assert.equal(openCodeOutcome('No verdict'), 'No verdict');
});

test('native adapters preserve model, prompt and native result/error envelopes', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'sat-adapters-'));
  const dshHome = path.join(cwd, 'dsh-home');
  const dshProfile = path.join(dshHome, 'profiles', 'configured-headless');
  await mkdir(dshProfile, { recursive: true });
  await writeFile(path.join(dshProfile, 'package.json'), '{"name":"fixture-profile"}');
  const dshEntry = path.join(cwd, 'dsh-cli.js');
  await writeFile(dshEntry, 'process.exit(0);');
  const savedDsh = { path: process.env.SAT_DSH_PATH, home: process.env.DSH_HOME };
  process.env.SAT_DSH_PATH = dshEntry; process.env.DSH_HOME = dshHome;
  class FixtureExecutor extends ProcessExecutor {
    public request?: ProcessRequest;
    public output = '';
    public override async run(request: ProcessRequest): Promise<string> {
      if (request.args.includes('--dump-config')) {
        return ['- id: agent-default-model', '  config:', '    provider: fixture-provider', '    model: fixture-model',
          '- id: headless-runner'].join('\n');
      }
      if (request.args.includes('--help')) return 'Usage: dsh --profile headless [options] [task...]\n';
      if (request.command === 'codex' && request.args[0] === 'mcp') return JSON.stringify([{ name: 'simple-ai-tracker' },
        { name: 'blender', transport: { type: 'stdio', command: 'fixture-desktop-bridge' } }, { name: 'codegraph' },
        { name: 'http_fixture', transport: { type: 'streamable_http', url: 'https://example.invalid/mcp' } },
        { name: 'disabled_virtual', enabled: false }]);
      this.request = request; return this.output;
    }
  }
  const executor = new FixtureExecutor();
  try {
    const envelopes: [RunnerId, string][] = [
      ['codex', JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'codex-answer' } })],
      ['claude-code', JSON.stringify({ result: 'claude-answer', session_id: 's' })],
      ['opencode', JSON.stringify({ type: 'text', part: { text: 'opencode-answer' } })],
      ['antigravity', JSON.stringify({ status: 'SUCCESS', structured_output: { verdict: 'pass', summary: 'agy-answer' }, response: 'agy-answer' }, null, 2)],
      ['deepseek-harness', '{"verdict":"pass","summary":"headless-answer"}'],
    ];
    for (const [runner, output] of envelopes) {
      executor.output = output;
      const job: AgentJob = { runId: 'test', cwd, prompt: 'Инструкции задачи', signal: AbortSignal.timeout(5000),
        profile: { id: 'dev', role: 'developer', runner, connectionId: 'native', model: runner === 'deepseek-harness' ? 'fixture-model' : 'chosen-model', nativeProfile: 'configured-headless', instructions: '' },
        connection: { id: 'native', label: 'Native', kind: 'native', supportsImages: false }, settings: structuredClone(DEFAULT_AUTOMATION_SETTINGS) };
      const result = await new NativeAgentRunner(runner, executor, { async verify() {} }).run(job, () => undefined);
      assert.ok(result.text.includes('answer'));
      assert.ok(executor.request!.args.includes(runner === 'deepseek-harness' ? 'configured-headless' : 'chosen-model'));
      assert.equal(executor.request!.env?.SAT_WORKSPACE, undefined);
      assert.equal(executor.request!.env?.SAT_DB_PATH, undefined);
      if (runner === 'codex' || runner === 'claude-code') assert.equal(executor.request!.stdin, job.prompt);
      if (runner === 'codex') {
        const argv = executor.request!.args;
        const schemaPath = argv[argv.indexOf('--output-schema') + 1];
        assert.equal(schemaPath, path.join(cwd, '.sat', 'outcome-schema.json'));
        const schema = JSON.parse(await readFile(schemaPath, 'utf8'));
        assert.ok(schema.required.includes('commitMessage'));
        assert.equal(schema.properties.commitMessage.type, 'string');
        assert.equal(schema.additionalProperties, false);
        const args = executor.request!.args.join(' ');
        assert.ok(argv.includes('tool_output_token_limit=800'));
        assert.match(args, /enabled_tools=.*tracker_get_task/);
        assert.match(args, /default_tools_approval_mode="auto"/);
        assert.match(args, /mcp_servers.blender.enabled=false/);
        assert.ok(argv.includes('mcp_servers.blender.command="fixture-desktop-bridge"'));
        assert.ok(argv.includes('mcp_servers.http_fixture.url="https://example.invalid/mcp"'));
        assert.ok(argv.includes('mcp_servers.http_fixture.enabled=false'));
        assert.match(args, /mcp_servers.simple-ai-tracker.enabled=true/);
        assert.equal(argv.includes('mcp_servers.simple-ai-tracker.enabled=false'), false);
        assert.ok(argv.some(arg => arg.startsWith('mcp_servers.simple-ai-tracker.command=')));
        assert.ok(argv.some(arg => arg.startsWith('mcp_servers.simple-ai-tracker.args=')));
        assert.ok(argv.some(arg => arg.startsWith('mcp_servers.simple-ai-tracker.env=') && arg.includes('SAT_WORKSPACE')));
        assert.match(args, /mcp_servers.codegraph.enabled=false/);
        assert.equal(args.includes('mcp_servers.disabled_virtual'), false);
        assert.equal(args.includes('danger-full-access'), false);
        assert.equal(args.includes('bypass'), false);
      }
    }
    await mkdir(path.join(cwd, '.codegraph'));
    executor.output = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'indexed-answer' } });
    await new NativeAgentRunner('codex', executor).run({ cwd, prompt: 'Indexed repository', profile: { model: 'm' }, signal: AbortSignal.timeout(5000) } as AgentJob, () => undefined);
    assert.equal(executor.request!.args.includes('mcp_servers.codegraph.enabled=false'), false);
    assert.ok(executor.request!.args.includes(`mcp_servers.codegraph.args=${JSON.stringify(NativeExecutable.codegraphMcp(cwd).args)}`));
    assert.ok(executor.request!.args.includes('mcp_servers.codegraph.enabled_tools=["codegraph_explore"]'));
    assert.ok(executor.request!.args.includes('mcp_servers.blender.enabled=false'));
    await new NativeAgentRunner('codex', executor).run({ cwd, prompt: 'Project MCP', profile: { model: 'm' },
      projectMcp: [{ name: 'blender', command: 'project-bridge', args: ['--path', cwd], envVars: ['PROJECT_TOKEN'], tools: ['lookup'] }],
      signal: AbortSignal.timeout(5000) } as AgentJob, () => undefined);
    assert.ok(executor.request!.args.includes('mcp_servers.blender.command="project-bridge"'));
    assert.ok(executor.request!.args.includes('mcp_servers.blender.enabled_tools=["lookup"]'));
    assert.ok(executor.request!.args.includes('mcp_servers.blender.env_vars=["PROJECT_TOKEN"]'));
    assert.equal(executor.request!.args.includes('mcp_servers.blender.enabled=false'), false);
    const auditJob = { cwd, prompt: 'Audit metrics', profile: { model: 'm' },
      signal: AbortSignal.timeout(5000), settings: DEFAULT_AUTOMATION_SETTINGS } as AgentJob;
    await new NativeAgentRunner('codex', executor).run(auditJob, () => undefined, { audit: true });
    const auditArgs = executor.request!.args;
    assert.ok(auditArgs.includes('--skip-git-repo-check'));
    assert.equal(auditArgs[auditArgs.indexOf('--sandbox') + 1], 'read-only');
    assert.ok(auditArgs.includes('mcp_servers.simple-ai-tracker.enabled=false'));
    assert.ok(auditArgs.includes('mcp_servers.codegraph.enabled=false'));
    executor.output = '{"status":"SUCCESS","structured_output":{"verdict":"pass","summary":"audit"}}';
    await new NativeAgentRunner('antigravity', executor, {
      async verify() { assert.fail('An audit uses a temporary directory'); },
    }).run(auditJob, () => undefined, { audit: true });
    assert.ok(!executor.request!.args.includes('--dangerously-skip-permissions'));
    executor.output = '{"is_error":true,"result":"auth failed"}';
    await assert.rejects(new NativeAgentRunner('claude-code', executor).run({ cwd, prompt: 'Test error envelope', profile: { model: 'm' }, signal: AbortSignal.timeout(5000) } as AgentJob, () => undefined), /failed/);
  } finally {
    if (savedDsh.path === undefined) delete process.env.SAT_DSH_PATH; else process.env.SAT_DSH_PATH = savedDsh.path;
    if (savedDsh.home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = savedDsh.home;
    await rm(cwd, { recursive: true, force: true });
  }
});

test('Codex CLI inherits worker proxy settings despite the task env allowlist', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'sat-codex-proxy-'));
  class FixtureExecutor extends ProcessExecutor {
    public request?: ProcessRequest;
    public requests: ProcessRequest[] = [];
    public override async run(request: ProcessRequest): Promise<string> {
      this.requests.push(request);
      if (request.command === 'codex' && request.args[0] === 'mcp') return '[]';
      this.request = request; return '';
    }
  }
  const executor = new FixtureExecutor();
  const saved = { https: process.env.HTTPS_PROXY, httpsLower: process.env.https_proxy, http: process.env.HTTP_PROXY, no: process.env.NO_PROXY };
  const job = { cwd, prompt: 'Прокси-задача', profile: { model: 'm' }, signal: AbortSignal.timeout(5000) } as AgentJob;
  // `process.env` is case-insensitive on Windows, so HTTPS_PROXY and https_proxy are one variable
  // there and the lowercase fallback is observable only on POSIX workers.
  const caseSensitiveEnv = process.platform !== 'win32';
  try {
    process.env.HTTPS_PROXY = 'http://proxy.example:8080';
    delete process.env.HTTP_PROXY; delete process.env.NO_PROXY;
    await new NativeAgentRunner('codex', executor).run(job, () => undefined);
    assert.equal(executor.request!.env?.HTTPS_PROXY, 'http://proxy.example:8080');
    // The MCP inventory also talks to the CLI, so it must reach it through the same proxy.
    assert.equal(executor.requests[0].args[0], 'mcp');
    assert.equal(executor.requests[0].env?.HTTPS_PROXY, 'http://proxy.example:8080');
    if (caseSensitiveEnv) {
      assert.equal(executor.request!.env?.https_proxy, undefined);
      delete process.env.HTTPS_PROXY;
      process.env.https_proxy = 'http://lowercase.example:3128';
      await new NativeAgentRunner('codex', executor).run(job, () => undefined);
      assert.equal(executor.request!.env?.HTTPS_PROXY, 'http://lowercase.example:3128');
      assert.equal(executor.request!.env?.https_proxy, undefined);
      delete process.env.https_proxy;
      process.env.HTTPS_PROXY = 'http://proxy.example:8080';
    }

    await new NativeAgentRunner('claude-code', executor).run({ ...job, prompt: 'No proxy here' }, () => undefined);
    assert.equal(executor.request!.env?.HTTPS_PROXY, undefined);
  } finally {
    if (saved.https === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = saved.https;
    if (caseSensitiveEnv) {
      if (saved.httpsLower === undefined) delete process.env.https_proxy; else process.env.https_proxy = saved.httpsLower;
    }
    if (saved.http === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = saved.http;
    if (saved.no === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = saved.no;
    await rm(cwd, { recursive: true, force: true });
  }
});

test('DeepSeek Harness launches the resolved CLI with launcher flags before the task text', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'sat-dsh-runner-'));
  const dshHome = path.join(cwd, 'dsh-home');
  await mkdir(path.join(dshHome, 'profiles', 'sat-agent'), { recursive: true });
  await writeFile(path.join(dshHome, 'profiles', 'sat-agent', 'package.json'), '{"name":"fixture-profile"}');
  const entry = path.join(cwd, 'dsh-cli.js');
  await writeFile(entry, 'process.exit(0);');
  const saved = { path: process.env.SAT_DSH_PATH, home: process.env.DSH_HOME };
  process.env.SAT_DSH_PATH = entry; process.env.DSH_HOME = dshHome;
  const DUMP = ['- id: agent-default-model', '  config:', '    provider: fixture-provider', '    model: fixture-model',
    '- id: headless-runner'].join('\n');
  const MODERN_HELP = ['Options:', '  --json', '  --permission-mode <preset>', '  --approval-policy <policy>', '  --add-dir <path>'].join('\n');
  class Fixture extends ProcessExecutor {
    public lastRun?: ProcessRequest;
    public helpText = 'Usage: dsh --profile headless [options] [task...]\n';
    public override async run(request: ProcessRequest): Promise<string> {
      if (request.args.includes('--dump-config')) return DUMP;
      if (request.args.includes('--help')) return this.helpText;
      this.lastRun = request;
      return '{"verdict":"pass","summary":"headless-answer"}';
    }
  }
  const job = (role: AgentJob['profile']['role']): AgentJob => ({ runId: 'test', cwd, prompt: 'Task instructions',
    signal: AbortSignal.timeout(10000), projectMcp: [{ name: 'blender', command: 'never-start', args: [], envVars: [], tools: ['lookup'] }],
    profile: { id: 'dev', role, runner: 'deepseek-harness', connectionId: 'native', model: 'fixture-model',
      nativeProfile: 'sat-agent', instructions: '' },
    connection: { id: 'native', label: 'Native', kind: 'native', supportsImages: false },
    settings: structuredClone(DEFAULT_AUTOMATION_SETTINGS) });
  try {
    const executor = new Fixture();
    const progress: string[] = [];
    const result = await new NativeAgentRunner('deepseek-harness', executor).run(job('developer'), text => progress.push(text));
    assert.equal(result.text, '{"verdict":"pass","summary":"headless-answer"}');
    const args = executor.lastRun!.args;
    assert.equal(executor.lastRun!.command, process.execPath);
    assert.deepEqual(args.slice(0, 4), [entry, '--profile', 'sat-agent', '--patch']);
    assert.equal(args.at(-1), 'Read .sat/instructions.md and execute that task. Return only the requested JSON outcome.');
    assert.equal(executor.lastRun!.env?.DSH_HOME, dshHome);
    assert.ok(progress.join('').includes('fixture-provider/fixture-model'));

    // A restarted worker re-probes capabilities; the cached ones belong to the old process.
    const modernExecutor = new Fixture();
    modernExecutor.helpText = MODERN_HELP;
    await new NativeAgentRunner('deepseek-harness', modernExecutor).run(job('developer'), () => undefined);
    const modern = modernExecutor.lastRun!.args;
    assert.equal(modern[modern.indexOf('--permission-mode') + 1], 'workspace-write');
    assert.equal(modern[modern.indexOf('--approval-policy') + 1], 'never');
    assert.ok(modern.includes('--add-dir'));
    await new NativeAgentRunner('deepseek-harness', modernExecutor).run(job('reviewer'), () => undefined);
    const review = modernExecutor.lastRun!.args;
    assert.equal(review[review.indexOf('--permission-mode') + 1], 'read-only');

    process.env.SAT_DSH_PATH = path.join(cwd, 'missing.js');
    await assert.rejects(new NativeAgentRunner('deepseek-harness', executor).run(job('developer'), () => undefined),
      /SAT_DSH_PATH/);
  } finally {
    if (saved.path === undefined) delete process.env.SAT_DSH_PATH; else process.env.SAT_DSH_PATH = saved.path;
    if (saved.home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = saved.home;
    await rm(cwd, { recursive: true, force: true });
  }
});

test('native operation threshold warns once without interrupting useful work or external cancellation', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'sat-tool-limit-'));
  class Fixture extends ProcessExecutor {
    public override async run(request: ProcessRequest): Promise<string> {
      if (request.args[0] === 'mcp') return '[]';
      for (const [id, type] of [['one', 'item.started'], ['one', 'item.completed'], ['two', 'item.started'], ['three', 'item.completed']]) {
        request.onStdout?.(JSON.stringify({ type, item: { id, type: 'command_execution' } }) + '\n');
      }
      request.signal.throwIfAborted();
      return JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'completed after threshold' } });
    }
  }
  try {
    const progress: string[] = [];
    const runner = new NativeAgentRunner('codex', new Fixture());
    const job = { cwd, prompt: 'A bounded stage', maxToolCalls: 1,
      profile: { model: 'fixture' }, signal: AbortSignal.timeout(5000) } as AgentJob;
    const result = await runner.run(job, text => progress.push(text));
    assert.equal(result.text, 'completed after threshold');
    assert.equal(progress.filter(text => text.includes('Предупреждение:')).length, 1);
    await assert.rejects(runner.run({ ...job, signal: AbortSignal.abort(new Error('user cancelled')) }, () => undefined), /user cancelled/);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('Ollama-compatible loop exposes bounded tools and returns the final verdict', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'sat-model-'));
  let turn = 0;
  try {
    await writeFile(path.join(cwd, 'source.txt'), 'existing content', 'utf8');
    const request: typeof fetch = async (url, options) => {
      assert.equal(url, 'http://localhost:11434/v1/chat/completions');
      const payload = JSON.parse(String(options?.body));
      assert.equal(payload.model, 'local-model');
      if (turn++ === 0) return Response.json({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'read', function: { name: 'read_file', arguments: '{"path":"source.txt"}' } }] } }] });
      assert.ok(JSON.stringify(payload.messages).includes('existing content'));
      return Response.json({ choices: [{ message: { role: 'assistant', content: '{"verdict":"pass","summary":"inspected source"}' } }] });
    };
    const result = await new ModelApiRunner(new ProcessExecutor(), request).run({ runId: 'test', cwd, prompt: 'Review the file.', signal: AbortSignal.timeout(5000),
      profile: { id: 'review', role: 'reviewer', runner: 'model-api', connectionId: 'local', model: 'local-model', instructions: '' },
      connection: { id: 'local', label: 'Ollama', kind: 'ollama', baseUrl: 'http://localhost:11434', supportsImages: false }, settings: structuredClone(DEFAULT_AUTOMATION_SETTINGS) }, () => undefined);
    assert.equal(JSON.parse(result.text).verdict, 'pass');
    assert.equal(turn, 2);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('CLI sessions are captured, resumed by exact id and checked for silent replacement', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'sat-sessions-'));
  try {
    for (const runner of ['codex', 'claude-code', 'opencode'] as const) {
      const id = runner === 'opencode' ? 'ses_01Example' : 'a1234567-1234-4123-9123-123456789abc';
      let expected = id;
      let args: string[] = [];
      class Fixture extends ProcessExecutor {
        public override async run(request: ProcessRequest) {
          if (request.args[0] === 'mcp') return '[]';
          args = [...request.args];
          const records = runner === 'codex'
            ? [{ type: 'thread.started', thread_id: expected }, { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }]
            : runner === 'claude-code' ? [{ type: 'result', session_id: expected, result: 'ok' }]
            : [{ type: 'text', sessionID: expected, part: { text: 'ok' } }];
          const raw = records.map(record => JSON.stringify(record)).join('\n');
          request.onStdout?.(raw + '\n');
          return raw;
        }
      }
      const agent = new NativeAgentRunner(runner, new Fixture());
      const seen: string[] = [];
      const job: AgentJob = { runId: 'test', cwd, prompt: 'Current task', signal: AbortSignal.timeout(5000),
        profile: { id: 'dev', role: 'developer', runner, connectionId: 'native', model: 'model', instructions: '' },
        connection: { id: 'native', label: 'Native', kind: 'native', supportsImages: false },
        settings: structuredClone(DEFAULT_AUTOMATION_SETTINGS), onSession: value => seen.push(value) };
      const first = await agent.run({ ...job, readOnly: true }, () => {});
      assert.equal(first.sessionId, id);
      assert.deepEqual(seen, [id]);
      await agent.run({ ...job, sessionId: id }, () => {});
      const flag = runner === 'codex' ? 'resume' : runner === 'claude-code' ? '--resume' : '--session';
      assert.ok(args.includes(flag));
      assert.equal(args[args.indexOf(flag) + 1], id);
      if (runner === 'codex') assert.equal(args[args.indexOf('--sandbox') + 1], 'workspace-write');
      expected = 'different';
      await assert.rejects(agent.run({ ...job, sessionId: id }, () => {}), /другую сессию/);
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test('Model API restores previous turns ahead of the current instructions', async () => {
  const request: typeof fetch = async (_, init) => {
    const { messages } = JSON.parse(String(init?.body));
    assert.equal(messages[1].role, 'user');
    assert.equal(messages[2].role, 'assistant');
    assert.equal(JSON.parse(messages[2].content).summary, 'Earlier finding');
    assert.equal(messages[3].content, 'Current instructions');
    return Response.json({ choices: [{ message: { role: 'assistant', content: '{"verdict":"pass","summary":"ok"}' } }] });
  };
  await new ModelApiRunner(new ProcessExecutor(), request).run({ runId: 'test', cwd: os.tmpdir(), prompt: 'Current instructions',
    signal: AbortSignal.timeout(5000), priorTurns: [{ node: 'Planner', verdict: 'pass', summary: 'Earlier finding' }],
    profile: { id: 'dev', role: 'developer', runner: 'model-api', connectionId: 'local', model: 'fixture', instructions: '' },
    connection: { id: 'local', label: 'Ollama', kind: 'ollama', baseUrl: 'http://fixture', supportsImages: false },
    settings: structuredClone(DEFAULT_AUTOMATION_SETTINGS) }, () => {});
});
