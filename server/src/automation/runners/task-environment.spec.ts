import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { TaskEnvironment } from './task-environment.js';
import { ExecutionScope } from './execution-scope.js';
import { ProcessExecutor } from './process-executor.js';
import { NativeAgentRunner } from './native-runner.js';
import { ModelApiRunner } from './model-api-runner.js';
import { ProjectMcpTools } from './project-mcp-tools.js';
import { bindProjectMcp } from './mcp-transport.js';
import { DEFAULT_AUTOMATION_SETTINGS, RunnerId } from '../../../../shared/automation/contracts.js';

test('TaskEnvironment.create uses strict allowlist, normalizes PATH casing and does not mutate source', () => {
  const source: NodeJS.ProcessEnv = {
    Path: 'C:\\Windows\\System32',
    PATH: 'C:\\Custom\\Bin',
    systemroot: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\fixture',
    HOME: '/home/fixture',
    TEMP: 'C:\\Temp',
    TMP: 'C:\\Tmp',
    LANG: 'en_US.UTF-8',
    APPDATA: 'C:\\Users\\fixture\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\fixture\\AppData\\Local',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    SAT_WORKSPACE: 'host-private',
    SAT_DB_PATH: '/host/private.db',
    SAT_HOME: '/host',
    SAT_MCP_ARGS: 'host-transport',
    SAT_MCP_COMMAND: 'docker',
    SAT_CONTAINER: 'host',
    SAT_BACKUP_ENABLED: 'true',
    DATABASE_URL: 'postgres://secret@host/db',
    OPENAI_API_KEY: 'sk-synthetic-openai',
    ARBITRARY_UNKNOWN_SECRET: 'top-secret-value',
    PORT: '9999',
    SAT_PORT: '9999',
  };
  const snapshot = { ...source };
  const base = TaskEnvironment.create(source);
  assert.deepEqual(source, snapshot, 'source must not be mutated');
  assert.deepEqual(base, {
    PATH: 'C:\\Custom\\Bin',
    SystemRoot: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\fixture',
    HOME: '/home/fixture',
    TEMP: 'C:\\Temp',
    TMP: 'C:\\Tmp',
    LANG: 'en_US.UTF-8',
  });
  assert.equal(Object.keys(base).filter(k => k.toUpperCase() === 'PATH').length, 1);

  const cli = TaskEnvironment.forCli(source);
  assert.equal(cli.APPDATA, 'C:\\Users\\fixture\\AppData\\Roaming');
  assert.equal(cli.LOCALAPPDATA, 'C:\\Users\\fixture\\AppData\\Local');
  assert.equal(cli.ARBITRARY_UNKNOWN_SECRET, undefined);
  assert.equal(cli.OPENAI_API_KEY, undefined);
  assert.equal(cli.SAT_DB_PATH, undefined);
  assert.equal(cli.PORT, undefined);
});

test('ExecutionScope isolates parallel runtimes and ProcessExecutor never leaks host secrets', async () => {
  const secretKey = 'SAT_TEST_HOST_SECRET_' + Date.now();
  process.env[secretKey] = 'never-leak-me';
  const inspectArgs = ['-e', `process.stdout.write(JSON.stringify({secret:process.env[${JSON.stringify(secretKey)}],port:process.env.PORT,satPort:process.env.SAT_PORT,custom:process.env.CUSTOM_ALLOWED}))`];
  const executor = new ProcessExecutor();
  try {
    // 1. Without scope and without env: no host secret inherited
    const noScope = JSON.parse(await executor.run({ command: process.execPath, args: inspectArgs, cwd: os.tmpdir(), signal: AbortSignal.timeout(5000) }));
    assert.deepEqual(noScope, {});

    // 2. Passing raw unprepared env with secret: ProcessExecutor sanitizes it
    const rawEnv = JSON.parse(await executor.run({
      command: process.execPath, args: inspectArgs, cwd: os.tmpdir(),
      env: { ...process.env, CUSTOM_ALLOWED: 'unprepared-should-drop' },
      signal: AbortSignal.timeout(5000),
    }));
    assert.deepEqual(rawEnv, {});

    // 3. Explicit prepared env via TaskEnvironment.extend delivers only targeted extras
    const prepared = JSON.parse(await executor.run({
      command: process.execPath, args: inspectArgs, cwd: os.tmpdir(),
      env: TaskEnvironment.extend(TaskEnvironment.create(), { CUSTOM_ALLOWED: 'explicit-ok' }),
      signal: AbortSignal.timeout(5000),
    }));
    assert.deepEqual(prepared, { custom: 'explicit-ok' });

    // 4. Two parallel ExecutionScopes have independent worker-assigned runtimeEnv without inheriting host PORT
    const [first, second] = await Promise.all([
      ExecutionScope.run({ runtimeEnv: { PORT: '4101', SAT_PORT: '4101' } }, () =>
        executor.run({ command: process.execPath, args: inspectArgs, cwd: os.tmpdir(), signal: AbortSignal.timeout(5000) })),
      ExecutionScope.run({ runtimeEnv: { PORT: '4102', SAT_PORT: '4102' } }, () =>
        executor.run({ command: process.execPath, args: inspectArgs, cwd: os.tmpdir(), signal: AbortSignal.timeout(5000) })),
    ]);
    assert.deepEqual(JSON.parse(first), { port: '4101', satPort: '4101' });
    assert.deepEqual(JSON.parse(second), { port: '4102', satPort: '4102' });
  } finally {
    delete process.env[secretKey];
  }
});

test('credentials are bound strictly to their active connection or MCP recipient and absent from checks', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-cred-binding-'));
  const keyA = 'SAT_TEST_CONN_A';
  const keyB = 'SAT_TEST_CONN_B';
  const mcpStdioKey = 'SAT_TEST_MCP_STDIO_SECRET';
  const mcpHttpKey = 'SAT_TEST_MCP_HTTP_SECRET';
  process.env[keyA] = 'secret-conn-a';
  process.env[keyB] = 'secret-conn-b';
  process.env[mcpStdioKey] = 'secret-mcp-stdio';
  process.env[mcpHttpKey] = 'secret-mcp-http';

  const require = createRequire(import.meta.url);
  const mcpScript = path.join(cwd, 'env-mcp.cjs');
  await fs.writeFile(mcpScript, `const {Server}=require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/server/index.js'))});
const {StdioServerTransport}=require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/server/stdio.js'))});
const {ListToolsRequestSchema,CallToolRequestSchema}=require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/types.js'))});
const server=new Server({name:'env-probe',version:'1'},{capabilities:{tools:{}}});
server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[{name:'inspect_env',inputSchema:{type:'object',properties:{}}}]}));
server.setRequestHandler(CallToolRequestSchema,async()=>({content:[{type:'text',text:JSON.stringify({
  a: process.env[${JSON.stringify(keyA)}],
  b: process.env[${JSON.stringify(keyB)}],
  stdio: process.env[${JSON.stringify(mcpStdioKey)}],
  http: process.env[${JSON.stringify(mcpHttpKey)}]
})}]}));
server.connect(new StdioServerTransport());`, 'utf8');

  let receivedAuth: string | undefined;
  const httpMcp = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    receivedAuth = req.headers.authorization;
    let body = '';
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body);
    if (msg.id === undefined) { res.writeHead(202).end(); return; }
    const results: Record<string, unknown> = {
      initialize: { protocolVersion: msg.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'http-mcp', version: '1' } },
      'tools/list': { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] },
      'tools/call': { content: [{ type: 'text', text: 'pong' }] },
    };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: results[msg.method] }));
  });
  await new Promise<void>(resolve => httpMcp.listen(0, '127.0.0.1', resolve));

  try {
    // 1. Native CLI receives ONLY its connection credentialEnv, not connection B or MCP secrets
    const cliScript = path.join(cwd, 'fake-cli.cjs');
    await fs.writeFile(cliScript, `process.stdout.write(JSON.stringify({
      verdict: 'pass',
      summary: JSON.stringify({
        a: process.env[${JSON.stringify(keyA)}],
        b: process.env[${JSON.stringify(keyB)}],
        stdio: process.env[${JSON.stringify(mcpStdioKey)}],
        http: process.env[${JSON.stringify(mcpHttpKey)}]
      })
    }));`, 'utf8');
    const nativeResult = await new NativeAgentRunner(RunnerId.Custom).run({
      runId: 'cred-native', cwd, prompt: 'test', signal: AbortSignal.timeout(10000),
      connection: { id: 'conn-a', label: 'A', kind: 'native', supportsImages: false, credentialEnv: keyA },
      profile: { id: 'dev', role: 'developer', runner: RunnerId.Custom, model: 'm', connectionId: 'conn-a', instructions: '', command: process.execPath, args: [cliScript] },
      settings: DEFAULT_AUTOMATION_SETTINGS,
    }, () => {});
    const nativeObserved = JSON.parse(JSON.parse(nativeResult.text).summary);
    assert.deepEqual(nativeObserved, { a: 'secret-conn-a' });

    // 2. Stdio MCP receives ONLY its declared envVars; HTTP MCP receives ONLY its bearerTokenEnvVar
    const stdioServer = { name: 'stdio-mcp', command: process.execPath, args: [mcpScript], envVars: [mcpStdioKey], tools: ['inspect_env'] };
    const httpServer = { name: 'http-mcp', url: `http://127.0.0.1:${(httpMcp.address() as AddressInfo).port}/mcp`, bearerTokenEnvVar: mcpHttpKey, tools: ['ping'] };
    const tools = new ProjectMcpTools({ cwd, signal: AbortSignal.timeout(15000), projectMcp: [stdioServer, httpServer] });
    try {
      const stdioRes = await tools.call('stdio-mcp', 'inspect_env', {}) as { content: string };
      assert.deepEqual(JSON.parse(stdioRes.content), { stdio: 'secret-mcp-stdio' });
      const httpRes = await tools.call('http-mcp', 'ping', {}) as { content: string };
      assert.equal(httpRes.content, 'pong');
      assert.equal(receivedAuth, 'Bearer secret-mcp-http');
    } finally {
      await tools.close();
    }

    // 3. ModelApiRunner passes connection A credential to HTTP API, while run_check child process sees NEITHER connection nor MCP secrets
    let apiAuth: string | undefined;
    let checkOutput = '';
    const checkScript = path.join(cwd, 'check.cjs');
    await fs.writeFile(checkScript, `const fs=require('node:fs'); fs.writeFileSync(${JSON.stringify(path.join(cwd, 'check-env.json'))}, JSON.stringify({
      a: process.env[${JSON.stringify(keyA)}], b: process.env[${JSON.stringify(keyB)}],
      stdio: process.env[${JSON.stringify(mcpStdioKey)}], http: process.env[${JSON.stringify(mcpHttpKey)}]
    }));`, 'utf8');
    let turn = 0;
    await new ModelApiRunner(undefined, async (_url, options) => {
      apiAuth = (options?.headers as Record<string, string>)?.Authorization;
      if (turn++ === 0) {
        return Response.json({ choices: [{ message: { tool_calls: [{ id: 'c1', function: { name: 'run_check', arguments: JSON.stringify({ index: 0 }) } }] } }] });
      }
      return Response.json({ choices: [{ message: { tool_calls: [{ id: 'f1', function: { name: 'finish_task', arguments: JSON.stringify({ verdict: 'pass', summary: 'done' }) } }] } }] });
    }).run({
      runId: 'cred-api', cwd, prompt: 'test', signal: AbortSignal.timeout(15000),
      connection: { id: 'conn-a', label: 'A', kind: 'openai-compatible', baseUrl: 'http://fixture', supportsImages: false, credentialEnv: keyA },
      profile: { id: 'dev', role: 'developer', runner: RunnerId.ModelApi, model: 'm', connectionId: 'conn-a', instructions: '' },
      settings: { ...DEFAULT_AUTOMATION_SETTINGS, checks: [{ command: process.execPath, args: [checkScript] }] },
    }, () => {});
    assert.equal(apiAuth, 'Bearer secret-conn-a');
    checkOutput = await fs.readFile(path.join(cwd, 'check-env.json'), 'utf8');
    assert.deepEqual(JSON.parse(checkOutput), {});

    // 4. Missing required credential produces clear diagnostic without leaking values
    assert.throws(
      () => bindProjectMcp({ name: 'missing', url: 'http://127.0.0.1:9/mcp', bearerTokenEnvVar: 'SAT_MISSING_CRED_XYZ', tools: [] }, cwd),
      /Missing or host-reserved project MCP environment variable: SAT_MISSING_CRED_XYZ/,
    );
    assert.throws(
      () => bindProjectMcp({ name: 'reserved', command: 'node', args: [], envVars: ['SAT_DB_PATH'], tools: [] }, cwd),
      /Missing or host-reserved project MCP environment variable: SAT_DB_PATH/,
    );
  } finally {
    delete process.env[keyA];
    delete process.env[keyB];
    delete process.env[mcpStdioKey];
    delete process.env[mcpHttpKey];
    httpMcp.closeAllConnections();
    await new Promise<void>(resolve => httpMcp.close(() => resolve()));
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
