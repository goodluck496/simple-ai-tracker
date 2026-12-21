import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createApiServer } from '../server/src/api/http-server.js';
import { mcpSecretPublicKey, readMcpSecrets } from '../server/src/automation/mcp-worker-secrets.js';
import { ProjectWorker } from '../server/src/automation/worker/project-worker.js';
import { createContainer } from '../server/src/bootstrap/container.js';
import { SilentLogger } from '../server/src/core/logger.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../shared/automation/contracts.js';
import { MCP_WORKER_TOKEN_ENV } from '../shared/automation/project-mcp.js';

const source = path.resolve(import.meta.dirname, '..');
const shots = path.join(source, '.sat', 'screenshots');
mkdirSync(shots, { recursive: true });

const root = mkdtempSync(path.join(os.tmpdir(), 'sat-mcp-headers-ui-'));
const secretRoot = path.join(root, 'localappdata');
mkdirSync(secretRoot, { recursive: true });
const oldLocalAppData = process.env.LOCALAPPDATA;
process.env.LOCALAPPDATA = secretRoot;

const svcTokenVal = 'ui-secret-token-alpha-771';
const apiKeyVal = 'ui-secret-apikey-beta-772';
const receivedAuth: Array<{ auth?: string; apiKey?: string; tenant?: string; method: string }> = [];

const mockMcp = createServer(async (req, res) => {
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
  const apiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined;
  const tenant = typeof req.headers['x-tenant'] === 'string' ? req.headers['x-tenant'] : undefined;
  if (auth !== `Bearer ${svcTokenVal}` || apiKey !== apiKeyVal || tenant !== 'acme-ui') {
    res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }
  let body = '';
  for await (const chunk of req) body += chunk;
  const msg = JSON.parse(body) as { id?: unknown; method: string; params?: { protocolVersion?: string } };
  receivedAuth.push({ auth, apiKey, tenant, method: msg.method });
  if (msg.id === undefined) { res.writeHead(202).end(); return; }
  const results: Record<string, unknown> = {
    initialize: {
      protocolVersion: msg.params?.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'ui-mock-mcp', version: '1.0' },
    },
    'tools/list': {
      tools: [
        { name: 'search_docs', inputSchema: { type: 'object', properties: {} } },
        { name: 'create_note', inputSchema: { type: 'object', properties: {} } },
      ],
    },
  };
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: results[msg.method] }));
});

const app = await createContainer({
  config: {
    appRoot: root,
    dbPath: path.join(root, 'fixture.db'),
    webDistDir: path.join(source, 'dist', 'web', 'browser'),
  },
  logger: new SilentLogger(),
});

await new Promise<void>(resolve => mockMcp.listen(0, '127.0.0.1', resolve));
const mockUrl = `http://127.0.0.1:${(mockMcp.address() as AddressInfo).port}/mcp`;

// Pre-seed existing legacy HTTP + stdio MCP connections to verify regression safety
await app.automationService.configure({
  ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
  repositoryPath: root,
  mergePolicy: 'local',
  connections: [
    { id: 'native', label: 'Codex CLI', kind: 'native', nativeRunner: 'codex', supportsImages: false },
  ],
  agents: (['router', 'analyst', 'developer', 'reviewer'] as const).map(role => ({
    id: role, role, runner: 'codex' as const, connectionId: 'native', model: 'gpt-5', instructions: '',
  })),
  pipeline: ['analyst', 'developer', 'reviewer'],
  checks: [{ command: 'node', args: ['--version'] }],
  mcpServers: [
    {
      name: 'legacy-bearer',
      url: 'https://legacy-bearer.example.com/mcp',
      bearerTokenEnvVar: 'LEGACY_TOKEN',
      tools: ['read_item'],
      roles: ['developer'],
    },
    {
      name: 'legacy-query',
      url: 'https://legacy-query.example.com/mcp',
      queryToken: { parameter: 'token', envVar: MCP_WORKER_TOKEN_ENV },
      tools: ['lookup'],
      roles: [],
    },
    {
      name: 'local-stdio',
      command: 'node',
      args: ['fixture-mcp.js'],
      envVars: ['LOCAL_ENV'],
      tools: ['ping'],
      roles: [],
    },
  ],
});

// Start in-process ProjectWorker poller so UI sees online worker + public key and executes ProbeMcp
const worker = new ProjectWorker({ async call() { throw new Error('Unexpected tracker call'); } }, 'ui-e2e-worker');
const pubKey = mcpSecretPublicKey();
await app.automationService.projects.poll('ui-e2e-worker', process.platform, undefined, pubKey);
let stopped = false;
const pollTimer = setInterval(async () => {
  if (stopped) return;
  try {
    const req = await app.automationService.projects.poll('ui-e2e-worker', process.platform, undefined, pubKey);
    if (!req || !req.token) return;
    try {
      const result = await worker.execute({
        action: req.action,
        path: req.path,
        mcp: req.mcp,
        mcpSecretEnvelope: req.mcpSecretEnvelope,
      });
      await app.automationService.projects.complete(req.id, req.token, result);
    } catch (err) {
      await app.automationService.projects.complete(req.id, req.token, undefined, err instanceof Error ? err.message : String(err));
    }
  } catch {
    // ignore transient poll errors during shutdown
  }
}, 150);

const server = createApiServer(app);
const browser = await chromium.launch({ headless: true });

try {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const page = await browser.newPage({ viewport: { width: 1366, height: 920 } });
  page.setDefaultTimeout(20000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });

  // Track network request bodies to ensure plaintext secrets are never sent
  const apiBodies: string[] = [];
  page.on('request', req => {
    if (req.url().includes('/api/automation/')) {
      const post = req.postData();
      if (post) apiBodies.push(post);
    }
  });

  await page.goto(base);
  const sidebarToggle = page.locator('sat-sidebar .sidebar-toggle-btn');
  await sidebarToggle.waitFor();
  if (await sidebarToggle.getAttribute('aria-label') === 'Развернуть') await sidebarToggle.click();
  await page.locator('sat-sidebar button').filter({ hasText: 'Команда агентов' }).click();
  const panel = page.locator('sat-automation-panel');
  await panel.locator('.panel-layout').waitFor();
  await panel.locator('.panel-sidebar .nav-item').filter({ hasText: 'Навыки и MCP' }).click();

  const mcpSection = panel.locator('sat-project-mcp');
  await mcpSection.waitFor();

  // Regression check: existing legacy & stdio servers render properly
  await mcpSection.getByText('legacy-bearer', { exact: true }).waitFor();
  await mcpSection.getByText('legacy-query', { exact: true }).waitFor();
  await mcpSection.getByText('local-stdio', { exact: true }).waitFor();

  // 1. Open dialog to add new HTTP MCP server with multiple headers
  await mcpSection.getByRole('button', { name: 'Добавить MCP' }).click();
  const dialog = page.getByRole('dialog', { name: 'Подключение MCP' });
  await dialog.waitFor();

  await dialog.getByPlaceholder('project-search').fill('multi-header-api');
  await dialog.getByRole('combobox', { name: 'Транспорт MCP' }).click();
  await page.getByRole('option', { name: 'HTTP', exact: true }).click();
  await dialog.getByPlaceholder('https://example.org/mcp').fill(mockUrl);

  // 2. Add 4 headers, then remove 1 to verify add/remove header rows
  const addHeaderBtn = dialog.getByRole('button', { name: 'Добавить заголовок' });
  await addHeaderBtn.click();
  await addHeaderBtn.click();
  await addHeaderBtn.click();
  await addHeaderBtn.click();

  await dialog.getByLabel('Имя заголовка 1', { exact: true }).fill('Authorization');
  await dialog.getByLabel('Значение заголовка 1', { exact: true }).fill('Bearer {env:SERVICE_TOKEN}');
  await dialog.getByLabel('Имя заголовка 2', { exact: true }).fill('X-API-Key');
  await dialog.getByLabel('Значение заголовка 2', { exact: true }).fill('{env:SERVICE_API_KEY}');
  await dialog.getByLabel('Имя заголовка 3', { exact: true }).fill('X-Temporary');
  await dialog.getByLabel('Значение заголовка 3', { exact: true }).fill('remove-me');
  await dialog.getByLabel('Имя заголовка 4', { exact: true }).fill('X-Tenant');
  await dialog.getByLabel('Значение заголовка 4', { exact: true }).fill('acme-ui');

  await dialog.getByRole('button', { name: 'Удалить заголовок 3' }).click();
  await dialog.locator('.header-row').nth(3).waitFor({ state: 'detached' });
  assert.equal(await dialog.locator('.header-row').count(), 3);
  assert.equal(await dialog.getByLabel('Имя заголовка 3', { exact: true }).inputValue(), 'X-Tenant');

  // 3. Enter named worker secrets for both template variables
  await dialog.getByLabel('Значение {env:SERVICE_TOKEN} на воркере').fill(svcTokenVal);
  await dialog.getByLabel('Значение {env:SERVICE_API_KEY} на воркере').fill(apiKeyVal);

  // 4. Switch Form -> JSON -> Form and verify zero data loss
  await dialog.getByRole('button', { name: 'JSON', exact: true }).click();
  const jsonArea = dialog.getByLabel('Конфигурация MCP в формате JSON');
  await jsonArea.waitFor();
  const jsonText = await jsonArea.inputValue();
  const parsed = JSON.parse(jsonText) as Record<string, unknown>;
  assert.equal(parsed.name, 'multi-header-api');
  assert.equal(parsed.url, mockUrl);
  assert.deepEqual(parsed.headers, [
    { name: 'Authorization', value: 'Bearer {env:SERVICE_TOKEN}' },
    { name: 'X-API-Key', value: '{env:SERVICE_API_KEY}' },
    { name: 'X-Tenant', value: 'acme-ui' },
  ]);
  assert.deepEqual(parsed.storedSecrets, ['SERVICE_TOKEN', 'SERVICE_API_KEY']);
  assert.equal(jsonText.includes(svcTokenVal), false, 'JSON editor must not contain plaintext secrets');
  assert.equal(jsonText.includes(apiKeyVal), false, 'JSON editor must not contain plaintext secrets');

  await dialog.screenshot({ path: path.join(shots, 'mcp-headers-json.png') });

  // 5. Test invalid input validation in JSON mode (case-insensitive duplicate header)
  const invalidConfig = {
    ...parsed,
    headers: [
      { name: 'X-API-Key', value: '{env:SERVICE_API_KEY}' },
      { name: 'x-api-key', value: 'duplicate' },
    ],
  };
  await jsonArea.fill(JSON.stringify(invalidConfig, null, 2));
  await dialog.getByRole('button', { name: 'Форма', exact: true }).click();
  const alert = dialog.locator('[role="alert"]');
  await alert.waitFor();
  const alertText = (await alert.textContent()) ?? '';
  assert.match(alertText, /дублир/i);
  assert.equal(alertText.includes(svcTokenVal), false);
  assert.equal(alertText.includes(apiKeyVal), false);
  await dialog.screenshot({ path: path.join(shots, 'mcp-headers-validation.png') });

  // Restore valid JSON and switch back to Form mode
  await jsonArea.fill(jsonText);
  await alert.waitFor({ state: 'hidden' });
  await dialog.getByRole('button', { name: 'Форма', exact: true }).click();
  await dialog.locator('.header-row').first().waitFor();
  assert.equal(await dialog.locator('.header-row').count(), 3);
  assert.equal(await dialog.getByLabel('Имя заголовка 1', { exact: true }).inputValue(), 'Authorization');
  assert.equal(await dialog.getByLabel('Значение заголовка 2', { exact: true }).inputValue(), '{env:SERVICE_API_KEY}');

  // 6. Click "Получить инструменты с воркера" against live mock MCP
  await dialog.getByRole('button', { name: 'Получить инструменты с воркера' }).click();
  await dialog.locator('[role="status"]').filter({ hasText: /Выберите инструменты, которые будут доступны агенту./ }).waitFor();

  // Select discovered tools in MultiSelect
  const toolsSelect = dialog.locator('p-multiselect');
  await toolsSelect.waitFor();
  await toolsSelect.click();
  await page.getByRole('option', { name: 'search_docs', exact: true }).click();
  await page.getByRole('option', { name: 'create_note', exact: true }).click();
  await dialog.locator('.p-dialog-header').click();
  await dialog.screenshot({ path: path.join(shots, 'mcp-headers-form.png') });

  // Apply and save project settings
  await dialog.getByRole('button', { name: /Применить подключение|Добавить без инструментов/ }).click();
  await dialog.waitFor({ state: 'hidden' });

  const [savedRes] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/api/automation/settings')),
    panel.locator('.sidebar-footer button').click(),
  ]);
  assert.ok(savedRes.ok(), 'Saving settings must succeed');

  await mcpSection.getByText('multi-header-api', { exact: true }).waitFor();
  await mcpSection.screenshot({ path: path.join(shots, 'mcp-headers-saved-list.png') });

  // Verify mock MCP received both headers, worker stored named secrets, and zero plaintext secrets leaked
  assert.ok(receivedAuth.some(r => r.method === 'tools/list'), 'Mock MCP must receive tools/list');
  for (const call of receivedAuth) {
    assert.equal(call.auth, `Bearer ${svcTokenVal}`);
    assert.equal(call.apiKey, apiKeyVal);
    assert.equal(call.tenant, 'acme-ui');
  }

  const savedSettings = await app.automationService.settings();
  const savedMulti = savedSettings.mcpServers.find(s => s.name === 'multi-header-api');
  assert.ok(savedMulti && savedMulti.url === mockUrl);
  assert.deepEqual(savedMulti.headers, [
    { name: 'Authorization', value: 'Bearer {env:SERVICE_TOKEN}' },
    { name: 'X-API-Key', value: '{env:SERVICE_API_KEY}' },
    { name: 'X-Tenant', value: 'acme-ui' },
  ]);
  assert.deepEqual(savedMulti.storedSecrets, ['SERVICE_TOKEN', 'SERVICE_API_KEY']);
  assert.deepEqual(readMcpSecrets(savedMulti), { SERVICE_TOKEN: svcTokenVal, SERVICE_API_KEY: apiKeyVal });

  // Existing connections preserved intact
  assert.ok(savedSettings.mcpServers.some(s => s.name === 'legacy-bearer' && s.bearerTokenEnvVar === 'LEGACY_TOKEN'));
  assert.ok(savedSettings.mcpServers.some(s => s.name === 'legacy-query' && s.queryToken?.parameter === 'token'));
  assert.ok(savedSettings.mcpServers.some(s => s.name === 'local-stdio' && s.command === 'node'));

  // Zero plaintext secret leakage in API payloads or persisted settings
  const allSerialized = apiBodies.join('\n') + '\n' + JSON.stringify(savedSettings);
  assert.equal(allSerialized.includes(svcTokenVal), false, 'Plaintext SERVICE_TOKEN must never appear in API payloads or settings');
  assert.equal(allSerialized.includes(apiKeyVal), false, 'Plaintext SERVICE_API_KEY must never appear in API payloads or settings');

  assert.deepEqual(errors.filter(m => !m.includes('Failed to load resource')), []);
  console.log('PASS: UI/e2e MCP headers, JSON switch, validation, worker discovery, secret safety, and legacy regression verified.');
} finally {
  stopped = true;
  clearInterval(pollTimer);
  await browser.close();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  mockMcp.closeAllConnections();
  await new Promise<void>(resolve => mockMcp.close(() => resolve()));
  await app.close();
  if (oldLocalAppData === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = oldLocalAppData;
  rmSync(root, { recursive: true, force: true });
}

