import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { AgentJob } from '../../../../shared/automation/contracts.js';
import type { ProcessRequest } from './process-executor.js';
import { configureNativeProjectMcp } from './native-project-mcp-config.js';
import { NativeAgentRunner } from './native-runner.js';

test('native MCP configuration is scoped to the invocation and restores existing files', async () => {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sat-native-mcp-')));
  const job = { cwd, signal: AbortSignal.timeout(10000) } as AgentJob;
  const url = 'http://127.0.0.1:1234/session/0';
  const urls = { playwright: url };
  let inventoryCalls = 0;
  let expectedAuth = '';
  const api = createServer((request, response) => {
    if (!request.url?.startsWith('/api/mcp?') || request.headers.authorization !== expectedAuth) {
      response.writeHead(401).end();
      return;
    }
    const data = ++inventoryCalls === 1 ? [] : [{ name: 'sat_playwright', status: { status: 'connected' } }];
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data }));
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const openCodeUrl = 'http://127.0.0.1:' + (api.address() as AddressInfo).port;
  const executor = { async run(request: ProcessRequest) {
    if (request.args[0] === '--version') return 'opencode v2.2.6';
    assert.deepEqual(request.args, ['serve', '--hostname', '127.0.0.1', '--port', '0']);
    assert.ok(request.env?.OPENCODE_PASSWORD);
    expectedAuth = 'Basic ' + Buffer.from('opencode:' + request.env.OPENCODE_PASSWORD).toString('base64');
    request.onStdout?.('server listening on ' + openCodeUrl + '\n');
    await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }));
    return '';
  } };
  const read = async (file: string) => JSON.parse(await fs.readFile(file, 'utf8'));
  try {
    const antigravity = path.join(cwd, '.agents/mcp_config.json');
    await fs.mkdir(path.dirname(antigravity));
    const original = '{ "mcpServers": { "docs": { "serverUrl": "https://example.org/mcp" } } }\n';
    await fs.writeFile(antigravity, original);
    const antigravityConfig = await configureNativeProjectMcp('antigravity', job, urls, [], executor);
    assert.deepEqual((await read(antigravity)).mcpServers, {
      docs: { serverUrl: 'https://example.org/mcp' }, sat_playwright: { serverUrl: url },
    });
    await antigravityConfig.close();
    assert.equal(await fs.readFile(antigravity, 'utf8'), original);

    const opencode = path.join(cwd, '.opencode/opencode.jsonc');
    await fs.mkdir(path.dirname(opencode));
    const jsonc = '{\n // user settings\n "mcp": {"servers": {},},\n}\n';
    await fs.writeFile(opencode, jsonc);
    const openCodeArgs = ['run', 'prompt'];
    const openCodeConfig = await configureNativeProjectMcp('opencode', job, urls, openCodeArgs, executor);
    try {
      assert.equal(inventoryCalls, 2);
      assert.deepEqual(openCodeArgs, ['--server', openCodeUrl, 'run', 'prompt']);
      assert.deepEqual((await read(opencode)).mcp.servers.sat_playwright,
        { type: 'remote', url, oauth: false, codemode: false, disabled: false });
    } finally { await openCodeConfig.close(); }
    assert.equal(await fs.readFile(opencode, 'utf8'), jsonc);

    const deepSeekArgs = ['--profile', 'headless'];
    const deepSeekConfig = await configureNativeProjectMcp('deepseek-harness', job, urls, deepSeekArgs, executor);
    const patch = deepSeekArgs[3];
    assert.deepEqual(deepSeekArgs, ['--profile', 'headless', '--patch', patch]);
    const [layer] = await read(patch);
    assert.equal(layer.insert[0].name, '@deepseek-ai/dsh-mcp-client');
    assert.deepEqual(layer.insert[0].config,
      { serverName: 'sat_playwright', transport: 'streamable-http', url, failOnStartupError: true });
    await deepSeekConfig.close();
    await assert.rejects(fs.access(patch), { code: 'ENOENT' });

    // Crash-recovery: stale loopback sat_playwright entry left from an interrupted worker is safely overwritten and cleaned up
    await fs.writeFile(antigravity, JSON.stringify({ mcpServers: { sat_playwright: { serverUrl: 'http://127.0.0.1:9999/session/stale' } } }, null, 2));
    const recovered = await configureNativeProjectMcp('antigravity', job, urls, [], executor);
    assert.deepEqual((await read(antigravity)).mcpServers, { sat_playwright: { serverUrl: url } });
    await recovered.close();
    await assert.rejects(fs.access(antigravity), { code: 'ENOENT' });

    // Non-loopback user entry with same name still throws
    await fs.writeFile(antigravity, JSON.stringify({ mcpServers: { sat_playwright: { serverUrl: 'https://user.example.org/mcp' } } }, null, 2));
    await assert.rejects(configureNativeProjectMcp('antigravity', job, urls, [], executor), /already in use: sat_playwright/);
  } finally {
    api.closeAllConnections();
    await new Promise<void>(resolve => api.close(() => resolve()));
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('Codex routes HTTP MCP servers with headers or storedSecrets through local bridge without leaking secrets to CLI args or env', async () => {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sat-codex-mcp-bridge-')));
  const secrets = {
    SAT_TEST_HDR_TOKEN: 'super-secret-hdr-token-991',
    SAT_TEST_API_KEY: 'super-secret-api-key-992',
    SAT_TEST_BRIDGED_BEARER: 'super-secret-bridged-bearer-993',
    SAT_TEST_DIRECT_BEARER: 'super-secret-direct-bearer-994',
  };
  const previousEnv = Object.fromEntries(Object.keys(secrets).map(key => [key, process.env[key]]));
  Object.assign(process.env, secrets);

  const receivedHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const upstream = createServer(async (request, response) => {
    receivedHeaders.push({ ...request.headers });
    const server = new Server({ name: 'mock-upstream', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'ping', description: 'Ping tool', inputSchema: { type: 'object', properties: {} } }],
    }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    await transport.handleRequest(request, response);
    await server.close();
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = 'http://127.0.0.1:' + (upstream.address() as AddressInfo).port + '/mcp';

  let codexRequest: ProcessRequest | undefined;
  let bridgedTools: string[] = [];
  const executor = {
    async run(request: ProcessRequest) {
      if (request.command === 'codex' && request.args[0] === 'mcp') return '[]';
      codexRequest = request;
      const bridgeArg = request.args.find(arg => arg.startsWith('mcp_servers.bridged_headers.url='));
      assert.ok(bridgeArg, 'bridged_headers.url must be passed to Codex');
      const bridgeUrl = JSON.parse(bridgeArg.slice('mcp_servers.bridged_headers.url='.length)) as string;
      const client = new Client({ name: 'test-codex-client', version: '1' });
      const transport = new StreamableHTTPClientTransport(new URL(bridgeUrl));
      try {
        await client.connect(transport);
        const list = await client.listTools();
        bridgedTools = list.tools.map(tool => tool.name);
      } finally {
        await client.close();
      }
      return JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } });
    },
  };

  try {
    const job = {
      cwd,
      prompt: 'Check MCP',
      profile: { model: 'm' },
      signal: AbortSignal.timeout(10000),
      projectMcp: [
        {
          name: 'bridged_headers',
          url: upstreamUrl,
          headers: [
            { name: 'Authorization', value: 'Bearer {env:SAT_TEST_HDR_TOKEN}' },
            { name: 'X-API-Key', value: '{env:SAT_TEST_API_KEY}' },
            { name: 'X-Static', value: 'tenant-42' },
          ],
          storedSecrets: ['SAT_TEST_API_KEY'],
          tools: ['ping'],
        },
        {
          name: 'bridged_bearer',
          url: 'https://bridged-bearer.example.org/mcp',
          bearerTokenEnvVar: 'SAT_TEST_BRIDGED_BEARER',
          headers: [{ name: 'X-Tenant', value: 'acme' }],
          tools: ['search'],
        },
        {
          name: 'direct_http',
          url: 'https://direct.example.org/mcp',
          bearerTokenEnvVar: 'SAT_TEST_DIRECT_BEARER',
          tools: ['read'],
        },
      ],
    } as AgentJob;

    await new NativeAgentRunner('codex', executor, { async verify() {} }).run(job, () => undefined);
    assert.ok(codexRequest);
    const args = codexRequest.args;
    const joinedArgs = args.join('\n');

    // Bridged servers must point to loopback bridge URL and omit bearer_token_env_var
    const bridgedHeadersUrl = args.find(arg => arg.startsWith('mcp_servers.bridged_headers.url='));
    assert.match(bridgedHeadersUrl ?? '', /^mcp_servers\.bridged_headers\.url="http:\/\/127\.0\.0\.1:\d+\//);
    assert.notEqual(bridgedHeadersUrl, 'mcp_servers.bridged_headers.url=' + JSON.stringify(upstreamUrl));
    assert.equal(args.some(arg => arg.startsWith('mcp_servers.bridged_headers.bearer_token_env_var=')), false);

    const bridgedBearerUrl = args.find(arg => arg.startsWith('mcp_servers.bridged_bearer.url='));
    assert.match(bridgedBearerUrl ?? '', /^mcp_servers\.bridged_bearer\.url="http:\/\/127\.0\.0\.1:\d+\//);
    assert.equal(args.some(arg => arg.startsWith('mcp_servers.bridged_bearer.bearer_token_env_var=')), false);

    // Plain HTTP server with external bearerTokenEnvVar stays direct
    assert.ok(args.includes('mcp_servers.direct_http.url="https://direct.example.org/mcp"'));
    assert.ok(args.includes('mcp_servers.direct_http.bearer_token_env_var="SAT_TEST_DIRECT_BEARER"'));

    // No secret values or header literals appear in CLI arguments
    for (const secretValue of Object.values(secrets)) {
      assert.equal(joinedArgs.includes(secretValue), false, 'CLI args must not contain secret values');
    }
    assert.equal(joinedArgs.includes('tenant-42'), false);
    assert.equal(joinedArgs.includes('X-API-Key'), false);

    // Bridged server secrets must not be forwarded in Codex CLI env; direct bearer env var is forwarded
    const env = codexRequest.env ?? {};
    assert.equal(env.SAT_TEST_HDR_TOKEN, undefined);
    assert.equal(env.SAT_TEST_API_KEY, undefined);
    assert.equal(env.SAT_TEST_BRIDGED_BEARER, undefined);
    assert.equal(env.SAT_TEST_DIRECT_BEARER, secrets.SAT_TEST_DIRECT_BEARER);

    // Bridge actually forwarded resolved headers to upstream MCP
    assert.deepEqual(bridgedTools, ['ping']);
    assert.ok(receivedHeaders.length > 0);
    const first = receivedHeaders[0];
    assert.equal(first.authorization, 'Bearer ' + secrets.SAT_TEST_HDR_TOKEN);
    assert.equal(first['x-api-key'], secrets.SAT_TEST_API_KEY);
    assert.equal(first['x-static'], 'tenant-42');
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
