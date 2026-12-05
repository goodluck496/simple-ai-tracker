import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { createContainer } from '../server/src/bootstrap/container.js';
import { createApiServer } from '../server/src/api/http-server.js';
import { SilentLogger } from '../server/src/core/logger.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../shared/automation/contracts.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'sat-budget-ui-'));
let now = new Date().toISOString();
const app = createContainer({ config: { appRoot: root, dbPath: path.join(root, 'data/tracker.db'), webDistDir: path.resolve('dist/web/browser') }, clock: { now: () => now }, logger: new SilentLogger() });
const server = createApiServer(app);
const browser = await chromium.launch({ headless: true });
try {
  const service = app.automationService;
  service.configure({ ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/fixture', maxRunMinutes: 1,
    connections: [{ id: 'n', label: 'Native', kind: 'native', supportsImages: false }],
    agents: [{ id: 'analyst', role: 'analyst', runner: 'codex', connectionId: 'n', model: 'fixture', instructions: '' }], pipeline: ['analyst'] });
  const task = app.taskService.createTask({ title: 'Budget transition fixture' });
  service.enqueue(task.id);
  const run = service.claim('fixture')!;
  service.beginStage(run.id, run.leaseToken!);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(15000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  let writes = 0;
  page.on('request', request => { if (request.method() !== 'GET') writes++; });
  now = new Date(Date.parse(now) + 60000).toISOString();
  service.fail(run.id, run.leaseToken!, 'Run stopped: execution time budget exhausted.');
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/automation/runs/history?run=${run.id}`);
  await page.locator('.run-stop-reason').getByText(/Исчерпан общий лимит времени/).waitFor();
  assert.equal(await page.locator('.selected-activity .live').count(), 0);
  assert.equal(await page.locator('.run-header .badge-run-status').getAttribute('data-status'), 'failed');
  assert.equal(await page.getByRole('button', { name: 'Продолжить', exact: true }).isDisabled(), true);
  const before = writes;
  await page.getByRole('button', { name: 'Увеличить лимит' }).click();
  const input = page.getByRole('spinbutton', { name: 'Активные минуты за прогон' });
  await input.waitFor();
  assert.equal(await input.evaluate(el => el === document.activeElement), true);
  assert.match(await page.locator('.run-budget-summary.limit-exhausted').innerText(), /1[,.]0 из 1/);
  assert.equal(writes, before);
  await input.fill('5');
  await input.press('Tab');
  await page.getByRole('button', { name: 'Сохранить лимиты' }).click();
  await page.getByRole('button', { name: 'Увеличить лимит' }).waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('button', { name: 'Продолжить', exact: true }).isEnabled(), true);
  assert.equal(service.detail(run.id).run.settings.maxRunMinutes, 5);
  assert.equal(service.detail(run.id).run.status, 'failed');
  for (const width of [390, 844]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await page.locator('.queue-layout').evaluate(element => element.scrollWidth <= element.clientWidth + 2));
  }
  assert.deepEqual(errors, []);
  console.log('PASS: visible reason, focused exhausted field, saved limit and manual resume, narrow layout and no browser errors. Synthetic store only.');
} finally {
  await browser.close(); server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  app.close(); rmSync(root, { recursive: true, force: true });
}
