import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { expect } from 'playwright/test';
import { chromium } from 'playwright';
import { createContainer } from '../server/src/bootstrap/container.js';
import { createApiServer } from '../server/src/api/http-server.js';
import { SilentLogger } from '../server/src/core/logger.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../shared/automation/contracts.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'sat-pilot-'));
const app = createContainer({ config: { appRoot: root, dbPath: path.join(root, 'fixture.db'),
  webDistDir: path.resolve('dist/web/browser') }, logger: new SilentLogger() });
const server = createApiServer(app);
const browser = await chromium.launch();
try {
  const tags = ['вне-очереди'];
  const parked = app.taskService.createTask({ title: 'Parked fixture', tags });
  const active = app.taskService.createTask({ title: 'Active fixture' });
  const other = app.taskService.createTask({ title: 'Planning fixture', status: 'planning', tags });
  const service = app.automationService;
  service.configure({ ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/fixture',
    connections: [{ id: 'n', label: 'Native', kind: 'native', supportsImages: false }],
    agents: [{ id: 'analyst', role: 'analyst', runner: 'codex', connectionId: 'n', model: 'fixture', instructions: '' }],
    pipeline: ['analyst'] });
  for (let i = 0; i < 2; i++) {
    const run = service.enqueue(active.id);
    service.claim('fixture');
    service.cancel(run.id);
  }
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(6000);
  await page.goto(base);
  const card = (id: string) => page.locator('[data-task-id="' + id + '"]').first();
  await card(other.id).waitFor();
  assert.equal(await card(parked.id).count(), 0);
  await page.getByText(/Показать отложенные/).click();
  await card(parked.id).waitFor();
  await page.getByText(/Скрыть отложенные/).click();
  await card(parked.id).waitFor({ state: 'hidden' });
  await page.locator('sat-toolbar .search-input').fill('Parked fixture');
  await card(parked.id).waitFor();
  await page.goto(base + '/item/create');
  await page.locator('#sat-description').fill('Мой текст');
  await page.getByText('Добавить шаблон оценки задачи').click();
  await expect(page.locator('#sat-description')).toHaveValue(/^Мой текст[\s\S]+## Приёмка/);
  await page.goto(base + '/automation/runs/metrics');
  const pilot = page.locator('sat-development-pilot');
  await pilot.locator('summary').click();
  const select = pilot.locator('.add select');
  await select.selectOption(active.id);
  assert.match(await select.locator('option:checked').innerText(), /запусков 2/);
  await pilot.getByText('Добавить в выборку').click();
  await pilot.locator('.entry select').first().selectOption('independent');
  await pilot.locator('input').first().fill('12');
  await page.reload();
  await pilot.locator('summary').click();
  await pilot.getByText('1 из 1 оценённых').waitFor();
  await pilot.getByText('12 мин').waitFor();
  assert.equal(await pilot.locator('.entry').count(), 1);
  await pilot.getByRole('button', { name: 'Убрать из выборки ' + active.id }).click();
  await expect(pilot.locator('.entry')).toHaveCount(0);
  assert.deepEqual(errors, []);
  console.log('PASS: reversible backlog, search, template, pilot run grouping, persistence and removal');
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  app.close();
  rmSync(root, { recursive: true, force: true });
}
