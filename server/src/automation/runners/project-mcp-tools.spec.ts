import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ProjectWorker } from '../worker/project-worker.js';
import { ProjectAction, type ProjectInput } from '../../../../shared/automation/project.js';
import { ModelApiRunner } from './model-api-runner.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../../../../shared/automation/contracts.js';
import { ProjectMcpTools } from './project-mcp-tools.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { webcrypto } from 'node:crypto';
import { MCP_WORKER_TOKEN_ENV, mcpSecretBinding, type ProjectMcp } from '../../../../shared/automation/project-mcp.js';
import {
  MCP_SECRETS_BUNDLE_PREFIX,
  mcpSecretPublicKey,
  readMcpSecret,
  readMcpSecrets,
  readMcpToken,
  usesStoredMcpSecrets,
} from '../mcp-worker-secrets.js';
import { PreflightChecker } from '../preflight.js';
import { bindProjectMcp } from './mcp-transport.js';
import { openNativeProjectMcp } from './native-project-mcp.js';

test('project MCP calls only whitelisted tools, bounds text and closes the isolated session', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-project-mcp-'));
  const require = createRequire(import.meta.url);
  const bridge = path.join(cwd, 'fixture.cjs');
  const script = `const {Server}=require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/server/index.js'))});
const {StdioServerTransport}=require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/server/stdio.js'))});
const {ListToolsRequestSchema,CallToolRequestSchema}=require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/types.js'))});
const server=new Server({name:'fixture-browser',version:'1'},{capabilities:{tools:{}}});
server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[{name:'snapshot',inputSchema:{type:'object',properties:{}}}]}));
server.setRequestHandler(CallToolRequestSchema,async()=>({content:[{type:'text',text:'visible button '.repeat(1000)},{type:'image',mimeType:'image/png',data:'AAAA'}]}));
server.connect(new StdioServerTransport());`;
  await fs.writeFile(bridge, script, 'utf8');
  const tools = new ProjectMcpTools({ cwd, signal: AbortSignal.timeout(20000), projectMcp: [{ name: 'browser', command: process.execPath, args: [bridge], envVars: [], tools: ['snapshot'] }] });
  try {
    await assert.rejects(tools.call('browser', 'unapproved', {}), /not enabled/);
    const result = await tools.call('browser', 'snapshot', {}) as { content: string; limited: boolean; omittedNonText: boolean };
    assert.equal(result.content.length, 6000); assert.equal(result.limited, true); assert.equal(result.omittedNonText, false);
    assert.match(result.content, /visible button/);
    for (const vision of [true,false]) {
      let turn=0;
      const request: typeof fetch=async (_url,options)=>{
        const input=JSON.parse(String(options?.body));
        if(turn++===0) return Response.json({choices:[{message:{tool_calls:[0,1].map(i=>({id:'browser-'+i,function:{name:'call_project_tool',arguments:JSON.stringify({server:'browser',tool:'snapshot',arguments:{}})}}))}}]});
        const toolResults=input.messages.filter((m:{role:string})=>m.role==='tool');assert.equal(toolResults.length,2);
        assert.ok(!JSON.stringify(toolResults).includes('base64'));
        const images=input.messages.filter((m:{role:string,content:unknown})=>m.role==='user'&&Array.isArray(m.content));
        assert.equal(images.length,vision?1:0);
        if(vision) assert.equal(images[0].content.filter((part:{type:string})=>part.type==='image_url').length,2);
        else assert.match(JSON.stringify(input.messages),/cannot inspect images/);
        return Response.json({choices:[{message:{tool_calls:[{id:'finish',function:{name:'finish_task',arguments:JSON.stringify({verdict:'pass',summary:'fixture verified'})}}]}}]});
      };
      await new ModelApiRunner(undefined,request).run({runId:'image-fixture',cwd,prompt:'Inspect browser',signal:AbortSignal.timeout(20000),
        connection:{id:'api',kind:'ollama',baseUrl:'http://fixture',label:'Fixture',supportsImages:vision},
        profile:{id:'tester',role:'tester',runner:'model-api',model:'fixture',connectionId:'api',instructions:''},
        settings:structuredClone(DEFAULT_AUTOMATION_SETTINGS),projectMcp:[{name:'browser',command:process.execPath,args:[bridge],envVars:[],tools:['snapshot']}]},()=>{});
    }
  } finally { await tools.close(); await fs.rm(cwd, { recursive: true, force: true }); }
});


test('MCP screenshot transport bounds images and explicitly marks unsupported artifacts', () => {
  const result = ProjectMcpTools.result({content:[{type:'image',mimeType:'image/png',data:'AAAA'},
    {type:'image',mimeType:'image/svg+xml',data:'AAAA'}, {type:'image',mimeType:'image/png',data:'A'.repeat(2800001)}]});
  assert.deepEqual(result.images,['data:image/png;base64,AAAA']); assert.equal(result.omittedNonText,true);
  assert.equal(ProjectMcpTools.result({content:Array.from({length:6},()=>({type:'image',mimeType:'image/png',data:'AAAA'}))}).images.length,4);
});

test('worker securely stores an HTTP MCP token and exposes only approved tools', async () => {
  const calls: string[] = [];
  const token = 'fixture+/&=';
  const envVar = 'SAT_TEST_MCP_QUERY_TOKEN';
  process.env[envVar] = token;
  const fixture = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.searchParams.get('access_key') !== token) {
      res.writeHead(401).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    calls.push(message.method);
    if (message.id === undefined) { res.writeHead(202).end(); return; }
    const results: Record<string, unknown> = {
      initialize: {protocolVersion: message.params?.protocolVersion, capabilities: {tools:{}}, serverInfo:{name:'fixture',version:'1'}},
      'tools/list': {tools:['lookup','other'].map(name => ({name,inputSchema:{type:'object'}}))},
      'tools/call': {content:[{type:'text',text:'fixture result'}]},
    };
    res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:message.id,result:results[message.method]}));
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const server = {name:'search',url:'http://127.0.0.1:' + (fixture.address() as AddressInfo).port + '/mcp', tools:['lookup'], queryToken:{parameter:'access_key', envVar}};
  const cwd = os.tmpdir();
  const tools = new ProjectMcpTools({cwd, signal:AbortSignal.timeout(20000),projectMcp:[server]});
  try {
    const worker = new ProjectWorker({async call() { throw new Error('Unexpected tracker call'); }}, 'fixture');
    const probe = await worker.execute({action:ProjectAction.ProbeMcp,path:cwd,mcp:{...server,tools:[]}});
    assert.deepEqual(probe.mcpTools, ['lookup','other']);
    assert.equal(calls.includes('tools/call'), false);
    await assert.rejects(tools.call(server.name, 'other', {}), /not enabled/);
    assert.match(JSON.stringify(await tools.call(server.name, 'lookup', {})), /fixture result/);
    assert.equal(calls.filter(name => name === 'tools/call').length, 1);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-mcp-secret-'));
    const oldHome = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = root;
    const stored = { ...server, queryToken: { ...server.queryToken, envVar: MCP_WORKER_TOKEN_ENV } };
    try {
      const rsa = await webcrypto.subtle.importKey('spki', Buffer.from(mcpSecretPublicKey(), 'base64'),
        { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['wrapKey']);
      const aes = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
      const iv = webcrypto.getRandomValues(new Uint8Array(12));
      const wrapped = await webcrypto.subtle.wrapKey('raw', aes, rsa, 'RSA-OAEP');
      const encrypted = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: Buffer.from(mcpSecretBinding(stored)) }, aes, Buffer.from(token));
      const envelope = [wrapped, iv.buffer, encrypted].map(bytes => Buffer.from(bytes).toString('base64')).join('.');
      const input: ProjectInput & { mcp: typeof stored } = { action: ProjectAction.ProbeMcp, path: cwd, mcp: {...stored, tools: []} };
      await assert.rejects(worker.execute({ ...input, mcp: {...input.mcp, name: 'different'}, mcpSecretEnvelope: envelope }), /расшифровать/);
      assert.deepEqual((await worker.execute({ ...input, mcpSecretEnvelope: envelope })).mcpTools, ['lookup','other']);
      assert.equal(readMcpToken(stored), token);
      assert.deepEqual((await worker.execute(input)).mcpTools, ['lookup','other']);
    } catch (error) {
      if (oldHome === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = oldHome;
      await fs.rm(root, { recursive: true, force: true });
      throw error;
    }
    const bridge = await openNativeProjectMcp({ cwd, signal: AbortSignal.timeout(20000), projectMcp: [stored] });
    const client = new Client({ name: 'cli-fixture', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(bridge.urls.search)));
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['lookup']);
      await assert.rejects(client.callTool({ name: 'other' }), /not enabled/);
      assert.match(JSON.stringify(await client.callTool({ name: 'lookup' })), /fixture result/);
      assert.equal(calls.filter(name => name === 'tools/call').length, 2);
    } finally {
      await client.close();
      await bridge.close();
      if (oldHome === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = oldHome;
      await fs.rm(root, { recursive: true, force: true });
    }
  } finally {
    delete process.env[envVar];
    await tools.close();
    fixture.closeAllConnections();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
  }
});

async function encryptMcpPayload(server: ProjectMcp, payload: string): Promise<string> {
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

test('HTTP MCP delivers multiple templated headers with host env and named worker secrets, and preflight validates them', async () => {
  const calls: string[] = [];
  const tokenEnv = 'SAT_TEST_HEADER_SERVICE_TOKEN';
  const apiKeyEnv = 'SAT_TEST_HEADER_API_KEY';
  const tokenValue = 'svc-token-alpha-123';
  const apiKeyValue = 'api-key-beta-456';
  const fixture = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    if (
      req.headers.authorization !== `Bearer ${tokenValue}`
      || req.headers['x-api-key'] !== apiKeyValue
      || req.headers['x-client'] !== 'sat-fixture'
    ) {
      res.writeHead(401).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    calls.push(message.method);
    if (message.id === undefined) { res.writeHead(202).end(); return; }
    const results: Record<string, unknown> = {
      initialize: { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'multi-header', version: '1' } },
      'tools/list': { tools: ['admin', 'query'].map(name => ({ name, inputSchema: { type: 'object' } })) },
      'tools/call': { content: [{ type: 'text', text: 'multi-header-ok' }] },
    };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: results[message.method] }));
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));

  const url = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/mcp`;
  const envServer: ProjectMcp = {
    name: 'multiheader',
    url,
    tools: ['query'],
    headers: [
      { name: 'Authorization', value: `Bearer {env:${tokenEnv}}` },
      { name: 'X-API-Key', value: `{env:${apiKeyEnv}}` },
      { name: 'X-Client', value: 'sat-fixture' },
    ],
  };
  const storedServer: ProjectMcp = {
    ...envServer,
    storedSecrets: [tokenEnv, apiKeyEnv],
  };
  const cwd = os.tmpdir();
  const worker = new ProjectWorker({ async call() { throw new Error('Unexpected tracker call'); } }, 'fixture');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-mcp-bundle-'));
  const oldHome = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;

  try {
    // 1. Missing header env vars fail bindProjectMcp and are flagged by preflight without leaking values
    assert.throws(() => bindProjectMcp(envServer, cwd), new RegExp(tokenEnv));
    const missingReport = await PreflightChecker.check({
      mcpServers: [envServer],
      probeHttp: false,
      env: {},
    });
    assert.equal(missingReport.issues.filter(i => i.code === 'MCP_ENV_MISSING').length, 2);
    assert.ok(missingReport.issues.some(i => i.message.includes(tokenEnv)));
    assert.ok(missingReport.issues.some(i => i.message.includes(apiKeyEnv)));
    assert.ok(!JSON.stringify(missingReport).includes(tokenValue));
    assert.ok(!JSON.stringify(missingReport).includes(apiKeyValue));

    // 2. Host environment variables deliver all headers during discovery and tool call
    process.env[tokenEnv] = tokenValue;
    process.env[apiKeyEnv] = apiKeyValue;
    const envProbe = await worker.execute({ action: ProjectAction.ProbeMcp, path: cwd, mcp: { ...envServer, tools: [] } });
    assert.deepEqual(envProbe.mcpTools, ['admin', 'query']);
    const envTools = new ProjectMcpTools({ cwd, signal: AbortSignal.timeout(20000), projectMcp: [envServer] });
    try {
      assert.match(JSON.stringify(await envTools.call('multiheader', 'query', {})), /multi-header-ok/);
    } finally {
      await envTools.close();
    }
    delete process.env[tokenEnv];
    delete process.env[apiKeyEnv];

    // 3. Named worker-stored secrets bundle (SATSECRETS1:+JSON)
    assert.equal(usesStoredMcpSecrets(storedServer), true);
    assert.equal(usesStoredMcpSecrets(envServer), false);

    // Rejects undeclared secret names without saving
    const undeclaredEnvelope = await encryptMcpPayload(
      storedServer,
      MCP_SECRETS_BUNDLE_PREFIX + JSON.stringify({ [tokenEnv]: tokenValue, UNDECLARED_VAR: 'nope' }),
    );
    await assert.rejects(
      worker.execute({ action: ProjectAction.ProbeMcp, path: cwd, mcp: { ...storedServer, tools: [] }, mcpSecretEnvelope: undeclaredEnvelope }),
      /UNDECLARED_VAR/,
    );
    assert.deepEqual(readMcpSecrets(storedServer), {});

    // Rejects CR/LF in bundle values without saving
    const crlfEnvelope = await encryptMcpPayload(
      storedServer,
      MCP_SECRETS_BUNDLE_PREFIX + JSON.stringify({ [tokenEnv]: 'bad\r\nvalue', [apiKeyEnv]: apiKeyValue }),
    );
    await assert.rejects(
      worker.execute({ action: ProjectAction.ProbeMcp, path: cwd, mcp: { ...storedServer, tools: [] }, mcpSecretEnvelope: crlfEnvelope }),
      /расшифровать/,
    );
    assert.deepEqual(readMcpSecrets(storedServer), {});

    // Preflight flags missing stored secrets before save
    const preSaveReport = await PreflightChecker.check({
      mcpServers: [storedServer],
      probeHttp: false,
      env: {},
    });
    assert.equal(preSaveReport.issues.filter(i => i.code === 'MCP_ENV_MISSING').length, 2);

    // Valid bundle verifies in ExecutionScope, saves to disk, and works for discovery, tool calls, bridge, and preflight
    const validEnvelope = await encryptMcpPayload(
      storedServer,
      MCP_SECRETS_BUNDLE_PREFIX + JSON.stringify({ [tokenEnv]: tokenValue, [apiKeyEnv]: apiKeyValue }),
    );
    const storedProbe = await worker.execute({
      action: ProjectAction.ProbeMcp,
      path: cwd,
      mcp: { ...storedServer, tools: [] },
      mcpSecretEnvelope: validEnvelope,
    });
    assert.deepEqual(storedProbe.mcpTools, ['admin', 'query']);
    assert.deepEqual(readMcpSecrets(storedServer), { [tokenEnv]: tokenValue, [apiKeyEnv]: apiKeyValue });
    assert.equal(readMcpSecret(storedServer, tokenEnv), tokenValue);
    assert.equal(readMcpSecret(storedServer, apiKeyEnv), apiKeyValue);

    const postSaveReport = await PreflightChecker.check({
      mcpServers: [storedServer],
      probeHttp: false,
      env: {},
    });
    assert.equal(postSaveReport.issues.filter(i => i.code === 'MCP_ENV_MISSING').length, 0);

    // Discovery without envelope reads saved named secrets from disk
    const repeatProbe = await worker.execute({ action: ProjectAction.ProbeMcp, path: cwd, mcp: { ...storedServer, tools: [] } });
    assert.deepEqual(repeatProbe.mcpTools, ['admin', 'query']);

    // Direct tool call + native bridge both deliver all headers from saved named secrets
    const storedTools = new ProjectMcpTools({ cwd, signal: AbortSignal.timeout(20000), projectMcp: [storedServer] });
    try {
      assert.match(JSON.stringify(await storedTools.call('multiheader', 'query', {})), /multi-header-ok/);
    } finally {
      await storedTools.close();
    }
    const bridge = await openNativeProjectMcp({ cwd, signal: AbortSignal.timeout(20000), projectMcp: [storedServer] });
    const client = new Client({ name: 'multi-header-cli', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(bridge.urls.multiheader)));
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['query']);
      assert.match(JSON.stringify(await client.callTool({ name: 'query' })), /multi-header-ok/);
    } finally {
      await client.close();
      await bridge.close();
    }
    assert.equal(calls.filter(name => name === 'tools/call').length, 3);
  } finally {
    delete process.env[tokenEnv];
    delete process.env[apiKeyEnv];
    if (oldHome === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = oldHome;
    await fs.rm(root, { recursive: true, force: true });
    fixture.closeAllConnections();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
  }
});
