import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../../../../shared/automation/contracts.js';
import { ProjectAction } from '../../../../shared/automation/project.js';
import {
  MCP_WORKER_TOKEN_ENV,
  mcpSecretBinding,
  needsMcpBridge,
  type ProjectMcp,
} from '../../../../shared/automation/project-mcp.js';
import { createApiServer } from '../../api/http-server.js';
import { createContainer } from '../../bootstrap/container.js';
import { SilentLogger } from '../../core/logger.js';
import {
  MCP_SECRETS_BUNDLE_PREFIX,
  mcpSecretPublicKey,
  readMcpSecrets,
  readMcpToken,
} from '../mcp-worker-secrets.js';
import { PreflightChecker } from '../preflight.js';
import { ProjectWorker } from '../worker/project-worker.js';
import { openNativeProjectMcp } from './native-project-mcp.js';
import { ProjectMcpTools } from './project-mcp-tools.js';

async function encryptPayload(server: ProjectMcp, payload: string): Promise<string> {
  const rsa = await webcrypto.subtle.importKey(
    'spki',
    Buffer.from(mcpSecretPublicKey(), 'base64'),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['wrapKey'],
  );
  const aes = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const wrapped = await webcrypto.subtle.wrapKey('raw', aes, rsa, 'RSA-OAEP');
  const encrypted = await webcrypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: Buffer.from(mcpSecretBinding(server)) },
    aes,
    Buffer.from(payload, 'utf8'),
  );
  return [wrapped, iv.buffer, encrypted].map(bytes => Buffer.from(bytes).toString('base64')).join('.');
}

test('E2E: multi-header HTTP MCP with named worker secrets, bridge tool call, no secret leakage, and legacy/stdio compatibility', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-176-e2e-'));
  const secretRoot = path.join(root, 'localappdata');
  await fs.mkdir(secretRoot, { recursive: true });
  const oldLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = secretRoot;

  const svcTokenVal = 'sat176-service-token-secret-901';
  const apiKeyVal = 'sat176-api-key-secret-902';
  const legacyBearerVal = 'sat176-legacy-bearer-903';
  const legacyQueryVal = 'sat176-legacy-query-904';
  const legacyBearerEnv = 'SAT176_LEGACY_BEARER_TOKEN';
  const stdioEnv = 'SAT176_STDIO_TOKEN';
  process.env[legacyBearerEnv] = legacyBearerVal;
  process.env[stdioEnv] = 'sat176-stdio-secret-905';

  // 1. Mock HTTP MCP server supporting multi-header, legacy bearer, and legacy query endpoints
  const recorded: Array<{ path: string; method: string; auth?: string; apiKey?: string; tenant?: string; query?: string | null }> = [];
  const mockMcp = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
    const apiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined;
    const tenant = typeof req.headers['x-tenant'] === 'string' ? req.headers['x-tenant'] : undefined;

    if (url.pathname === '/multi') {
      if (auth !== `Bearer ${svcTokenVal}` || apiKey !== apiKeyVal || tenant !== 'acme-prod') {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
    } else if (url.pathname === '/legacy-bearer') {
      if (auth !== `Bearer ${legacyBearerVal}`) {
        res.writeHead(401).end();
        return;
      }
    } else if (url.pathname === '/legacy-query') {
      if (url.searchParams.get('api_key') !== legacyQueryVal) {
        res.writeHead(401).end();
        return;
      }
    } else {
      res.writeHead(404).end();
      return;
    }

    let body = '';
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body) as { id?: unknown; method: string; params?: { protocolVersion?: string; name?: string } };
    recorded.push({ path: url.pathname, method: msg.method, auth, apiKey, tenant, query: url.searchParams.get('api_key') });
    if (msg.id === undefined) { res.writeHead(202).end(); return; }

    const toolName = url.pathname === '/multi' ? 'echo_headers' : url.pathname === '/legacy-bearer' ? 'legacy_read' : 'query_lookup';
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: msg.params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'sat176-mock', version: '1.0.0' },
      },
      'tools/list': {
        tools: [
          { name: toolName, inputSchema: { type: 'object', properties: {} } },
          { name: 'blocked_tool', inputSchema: { type: 'object', properties: {} } },
        ],
      },
      'tools/call': {
        content: [{ type: 'text', text: `called:${url.pathname}:${msg.params?.name ?? ''}` }],
      },
    };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: results[msg.method] }));
  });
  await new Promise<void>(resolve => mockMcp.listen(0, '127.0.0.1', resolve));
  const mockPort = (mockMcp.address() as AddressInfo).port;

  // 2. Local stdio MCP fixture
  const require = createRequire(import.meta.url);
  const stdioFixture = path.join(root, 'stdio-mcp.cjs');
  await fs.writeFile(stdioFixture, `
const { Server } = require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/server/index.js'))});
const { StdioServerTransport } = require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/server/stdio.js'))});
const { ListToolsRequestSchema, CallToolRequestSchema } = require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/types.js'))});
const server = new Server({ name: 'sat176-stdio', version: '1' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: 'stdio_ping', inputSchema: { type: 'object', properties: {} } }],
}));
server.setRequestHandler(CallToolRequestSchema, async () => ({
  content: [{ type: 'text', text: process.env.${stdioEnv} ? 'stdio-ok' : 'stdio-missing-env' }],
}));
server.connect(new StdioServerTransport());
`, 'utf8');

  const multiServer: ProjectMcp = {
    name: 'multi_auth',
    url: `http://127.0.0.1:${mockPort}/multi`,
    tools: ['echo_headers'],
    roles: [],
    headers: [
      { name: 'Authorization', value: 'Bearer {env:SERVICE_TOKEN}' },
      { name: 'X-API-Key', value: '{env:SERVICE_API_KEY}' },
      { name: 'X-Tenant', value: 'acme-prod' },
    ],
    storedSecrets: ['SERVICE_TOKEN', 'SERVICE_API_KEY'],
  };
  const legacyBearerServer: ProjectMcp = {
    name: 'legacy_bearer',
    url: `http://127.0.0.1:${mockPort}/legacy-bearer`,
    tools: ['legacy_read'],
    roles: [],
    bearerTokenEnvVar: legacyBearerEnv,
  };
  const legacyQueryServer: ProjectMcp = {
    name: 'legacy_query',
    url: `http://127.0.0.1:${mockPort}/legacy-query`,
    tools: ['query_lookup'],
    roles: [],
    queryToken: { parameter: 'api_key', envVar: MCP_WORKER_TOKEN_ENV },
  };
  const stdioServer: ProjectMcp = {
    name: 'local_stdio',
    command: process.execPath,
    args: [stdioFixture],
    envVars: [stdioEnv],
    tools: ['stdio_ping'],
    roles: [],
  };

  // 3. Tracker API container + HTTP server to verify settings persistence & zero secret leakage
  const app = await createContainer({
    config: { appRoot: root, dbPath: path.join(root, 'tracker.db') },
    logger: new SilentLogger(),
  });
  const apiServer = createApiServer(app);
  await new Promise<void>(resolve => apiServer.listen(0, '127.0.0.1', resolve));
  const apiBase = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

  const worker = new ProjectWorker({ async call() { throw new Error('Unexpected tracker call'); } }, 'sat176-worker');

  try {
    // Save settings via REST API: valid multi-header + legacy + stdio servers
    const settingsPayload = {
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      repositoryPath: root,
      mcpServers: [multiServer, legacyBearerServer, legacyQueryServer, stdioServer],
    };
    const saveRes = await fetch(`${apiBase}/api/automation/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(settingsPayload),
    });
    const savedBody = await saveRes.text();
    assert.equal(saveRes.status, 200, savedBody);
    assert.equal(savedBody.includes(svcTokenVal), false);
    assert.equal(savedBody.includes(apiKeyVal), false);
    assert.equal(savedBody.includes(legacyQueryVal), false);

    // Invalid header settings rejected by API
    const badRes = await fetch(`${apiBase}/api/automation/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...settingsPayload,
        mcpServers: [{
          name: 'bad_hdr',
          url: `http://127.0.0.1:${mockPort}/multi`,
          tools: [],
          roles: [],
          headers: [
            { name: 'X-Key', value: 'ok' },
            { name: 'x-key', value: 'dup' },
          ],
        }],
      }),
    });
    assert.equal(badRes.status, 400);

    // 4. Discovery & named secret persistence on worker
    const bundleEnvelope = await encryptPayload(
      multiServer,
      MCP_SECRETS_BUNDLE_PREFIX + JSON.stringify({ SERVICE_TOKEN: svcTokenVal, SERVICE_API_KEY: apiKeyVal }),
    );
    assert.equal(bundleEnvelope.includes(svcTokenVal), false);
    assert.equal(bundleEnvelope.includes(apiKeyVal), false);

    const probeResult = await worker.execute({
      action: ProjectAction.ProbeMcp,
      path: root,
      mcp: { ...multiServer, tools: [] },
      mcpSecretEnvelope: bundleEnvelope,
    });
    assert.deepEqual(probeResult.mcpTools, ['blocked_tool', 'echo_headers']);
    assert.deepEqual(readMcpSecrets(multiServer), { SERVICE_TOKEN: svcTokenVal, SERVICE_API_KEY: apiKeyVal });

    // Legacy query token single-secret persistence still works
    const queryEnvelope = await encryptPayload(legacyQueryServer, legacyQueryVal);
    const queryProbe = await worker.execute({
      action: ProjectAction.ProbeMcp,
      path: root,
      mcp: { ...legacyQueryServer, tools: [] },
      mcpSecretEnvelope: queryEnvelope,
    });
    assert.deepEqual(queryProbe.mcpTools, ['blocked_tool', 'query_lookup']);
    assert.equal(readMcpToken(legacyQueryServer), legacyQueryVal);

    // Legacy bearer & stdio discovery
    const bearerProbe = await worker.execute({ action: ProjectAction.ProbeMcp, path: root, mcp: { ...legacyBearerServer, tools: [] } });
    assert.deepEqual(bearerProbe.mcpTools, ['blocked_tool', 'legacy_read']);
    const stdioProbe = await worker.execute({ action: ProjectAction.ProbeMcp, path: root, mcp: { ...stdioServer, tools: [] } });
    assert.deepEqual(stdioProbe.mcpTools, ['stdio_ping']);

    // 5. Preflight passes for all 4 servers; missing secret fails without leaking existing secrets
    const okPreflight = await PreflightChecker.check({
      mcpServers: [multiServer, legacyBearerServer, legacyQueryServer, stdioServer],
      probeHttp: false,
      env: process.env,
    });
    assert.equal(okPreflight.issues.filter(i => i.code === 'MCP_ENV_MISSING').length, 0);

    const partialMissing: ProjectMcp = {
      ...multiServer,
      name: 'missing_one',
      headers: [
        { name: 'Authorization', value: 'Bearer {env:SERVICE_TOKEN}' },
        { name: 'X-API-Key', value: '{env:MISSING_SECOND_SECRET}' },
      ],
      storedSecrets: ['SERVICE_TOKEN'],
    };
    const failPreflight = await PreflightChecker.check({
      mcpServers: [partialMissing],
      probeHttp: false,
      env: { SERVICE_TOKEN: svcTokenVal },
    });
    assert.ok(failPreflight.issues.some(i => i.code === 'MCP_ENV_MISSING' && i.message.includes('MISSING_SECOND_SECRET')));
    assert.equal(JSON.stringify(failPreflight).includes(svcTokenVal), false);

    // 6. Bridge tool calls for multi-header & legacy-query, plus direct ProjectMcpTools for legacy-bearer & stdio
    assert.equal(needsMcpBridge(multiServer), true);
    assert.equal(needsMcpBridge(legacyQueryServer), true);
    assert.equal(needsMcpBridge(legacyBearerServer), false);
    assert.equal(needsMcpBridge(stdioServer), false);

    const bridge = await openNativeProjectMcp({
      cwd: root,
      signal: AbortSignal.timeout(20000),
      projectMcp: [multiServer, legacyQueryServer],
    });
    const clientMulti = new Client({ name: 'e2e-multi', version: '1' });
    const clientQuery = new Client({ name: 'e2e-query', version: '1' });
    try {
      await clientMulti.connect(new StreamableHTTPClientTransport(new URL(bridge.urls.multi_auth)));
      assert.deepEqual((await clientMulti.listTools()).tools.map(t => t.name), ['echo_headers']);
      const callMulti = await clientMulti.callTool({ name: 'echo_headers' });
      assert.match(JSON.stringify(callMulti), /called:\/multi:echo_headers/);
      await assert.rejects(clientMulti.callTool({ name: 'blocked_tool' }), /not enabled/);

      await clientQuery.connect(new StreamableHTTPClientTransport(new URL(bridge.urls.legacy_query)));
      const callQuery = await clientQuery.callTool({ name: 'query_lookup' });
      assert.match(JSON.stringify(callQuery), /called:\/legacy-query:query_lookup/);
    } finally {
      await clientMulti.close();
      await clientQuery.close();
      await bridge.close();
    }

    const directTools = new ProjectMcpTools({
      cwd: root,
      signal: AbortSignal.timeout(20000),
      projectMcp: [legacyBearerServer, stdioServer],
    });
    try {
      assert.match(JSON.stringify(await directTools.call('legacy_bearer', 'legacy_read', {})), /called:\/legacy-bearer:legacy_read/);
      assert.match(JSON.stringify(await directTools.call('local_stdio', 'stdio_ping', {})), /stdio-ok/);
    } finally {
      await directTools.close();
    }

    // Confirm mock MCP actually received both resolved headers on discovery and tool call
    const multiCalls = recorded.filter(r => r.path === '/multi');
    assert.ok(multiCalls.some(r => r.method === 'tools/list'));
    assert.ok(multiCalls.some(r => r.method === 'tools/call'));
    for (const c of multiCalls) {
      assert.equal(c.auth, `Bearer ${svcTokenVal}`);
      assert.equal(c.apiKey, apiKeyVal);
      assert.equal(c.tenant, 'acme-prod');
    }

    // Confirm stored tracker settings contain zero plaintext secrets
    const persistedJson = JSON.stringify(await app.automationService.settings());
    for (const secret of [svcTokenVal, apiKeyVal, legacyBearerVal, legacyQueryVal]) {
      assert.equal(persistedJson.includes(secret), false, 'Persisted settings must never contain secret values');
    }
  } finally {
    delete process.env[legacyBearerEnv];
    delete process.env[stdioEnv];
    if (oldLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = oldLocalAppData;
    apiServer.closeAllConnections();
    await new Promise<void>(resolve => apiServer.close(() => resolve()));
    mockMcp.closeAllConnections();
    await new Promise<void>(resolve => mockMcp.close(() => resolve()));
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
