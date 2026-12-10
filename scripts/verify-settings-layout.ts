import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { createContainer } from '../server/src/bootstrap/container.js';
import { createApiServer } from '../server/src/api/http-server.js';
import { SilentLogger } from '../server/src/core/logger.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../shared/automation/contracts.js';

const source = path.resolve(import.meta.dirname, '..');
const shots = path.join(source, '.sat', 'screenshots');
mkdirSync(shots, { recursive: true });
const root = mkdtempSync(path.join(os.tmpdir(), 'sat-settings-layout-'));
const app = createContainer({ config: { appRoot: root, dbPath: path.join(root, 'fixture.db'), webDistDir: path.join(source, 'dist', 'web', 'browser') }, logger: new SilentLogger() });
const longPreset = 'Claude Code · длинный пресет для проверки обрезки';
app.automationService.configure({
  ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/fixture', mergePolicy: 'local',
  connections: [
    { id: 'native', label: 'Fixture CLI', kind: 'native', nativeRunner: 'codex', supportsImages: false },
    { id: 'long-native', label: 'Очень длинное название подключения для проверки усечения', kind: 'native', nativeRunner: 'claude-code', supportsImages: true },
    { id: 'deepseek', label: 'DeepSeek API', kind: 'openai-compatible', baseUrl: 'https://api.deepseek.com', credentialEnv: 'DEEPSEEK_API_KEY', supportsImages: false },
    { id: 'ollama', label: 'Ollama', kind: 'ollama', baseUrl: 'http://localhost:11434', supportsImages: true, isLocal: true },
  ],
  providerPresets: [
    { id: 'preset-long', name: longPreset, connectionId: 'long-native', runner: 'claude-code', model: 'claude-sonnet-4-5' },
    { id: 'preset-ds', name: 'DeepSeek', connectionId: 'deepseek', runner: 'model-api', model: 'deepseek-chat' },
  ],
  activePresetId: 'preset-long',
  auditAgent: { id: 'stage-audit', role: 'stage-audit' as const, runner: 'claude-code' as const, connectionId: 'long-native', model: 'claude-audit-model', instructions: '', enabled: true },
  agents: (['router', 'analyst', 'developer', 'reviewer'] as const).map(role => ({
    id: role, role, runner: 'claude-code' as const, connectionId: 'long-native', model: 'claude-sonnet-4-5', instructions: '',
  })),
  pipeline: ['analyst', 'developer', 'reviewer'],
  checks: [{ command: 'node', args: ['--version'] }],
});
const server = createApiServer(app);
const browser = await chromium.launch({ headless: true });
try {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(20000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(base);
  const panel = page.locator('sat-automation-panel');
  const sidebarToggle = page.locator('sat-sidebar .sidebar-toggle-btn');
  await sidebarToggle.waitFor();
  if (await sidebarToggle.getAttribute('aria-label') === 'Развернуть') await sidebarToggle.click();
  await page.locator('sat-sidebar button').filter({ hasText: 'Команда агентов' }).click();
  await panel.locator('.panel-layout').waitFor();
  const nav = panel.locator('.panel-sidebar .nav-item');

  // --- AC-1 / AC-2: role table cells, chips and the provider select ---
  const teamCheck = async (width: number) => {
    await page.setViewportSize({ width, height: 900 });
    await nav.filter({ hasText: 'Команда агентов' }).click();
    await panel.locator('.team-agents-table').waitFor();
    const rows = panel.locator('.team-agents-table tbody tr');
    assert.ok(await rows.count() >= 4, 'role rows are rendered');
    const cells = panel.locator('.team-agents-table td.col-resources');
    const pane = (await panel.locator('.panel-main').boundingBox())!;
    for (let index = 0; index < await rows.count(); index += 1) {
      const cell = (await cells.nth(index).boundingBox())!;
      const chips = cells.nth(index).locator('.resource-chip');
      assert.equal(await chips.count(), 2, 'both resource chips exist');
      for (let chipIndex = 0; chipIndex < 2; chipIndex += 1) {
        const chip = chips.nth(chipIndex);
        const clipped = await chip.evaluate(element => element.scrollWidth > element.clientWidth + 1);
        assert.equal(clipped, false, `chip ${chipIndex} of row ${index} is not truncated at ${width}px`);
        const text = (await chip.textContent())!.trim();
        assert.match(text, /^(Навыки|MCP): \d+$/, 'chip text keeps its label and counter');
        const box = (await chip.boundingBox())!;
        assert.ok(box.x + box.width <= cell.x + cell.width + 1, `chip stays inside the resources cell at ${width}px`);
        assert.ok(box.x >= pane.x - 1 && box.x + box.width <= pane.x + pane.width + 1, `chip is visible inside the settings pane at ${width}px`);
      }
    }
    const scrollOverflow = await panel.locator('.team-table-scroll').evaluate(element => element.scrollWidth - element.clientWidth);
    assert.ok(scrollOverflow <= 1, `role table needs no horizontal scrolling at ${width}px, overflow ${scrollOverflow}`);
    const runnerHeader = panel.locator('.team-agents-table thead th.col-runner');
    assert.equal(await runnerHeader.evaluate(element => element.scrollWidth > element.clientWidth + 1), false, `role table header fits its column at ${width}px`);
    if (width > 1200) {
      assert.equal(await runnerHeader.locator('.th-wide').evaluate(element => element.getClientRects().length), 1, `runner header stays on one line at ${width}px`);
    } else {
      assert.equal(await runnerHeader.locator('.th-narrow').isVisible(), true, `narrow runner header label is visible at ${width}px`);
    }
    const select = panel.locator('.team-agents-table .role-provider-select').first();
    assert.equal(await select.count(), 1, 'provider select is rendered in the role row');
    const label = select.locator('.p-select-label');
    assert.equal(await label.evaluate(element => getComputedStyle(element).textOverflow), 'ellipsis', 'provider select label truncates with ellipsis');
    assert.ok((await select.getAttribute('title'))!.length > 0, 'provider select exposes the full value in title');
    const selectBox = (await select.boundingBox())!;
    const connectionCell = (await panel.locator('.team-agents-table td.col-connection').first().boundingBox())!;
    assert.ok(selectBox.width <= connectionCell.width + 1, `provider select is bounded by its cell at ${width}px`);
    await panel.locator('.team-master-panel').scrollIntoViewIfNeeded();
    await panel.locator('.team-master-panel').screenshot({ path: path.join(shots, `team-${width}-table.png`) });
    await page.screenshot({ path: path.join(shots, `team-${width}.png`) });
  };
  await teamCheck(1280);
  await teamCheck(1024);

  // --- AC-3 / AC-4: connections table, one dialog form ---
  await page.setViewportSize({ width: 1280, height: 900 });
  await nav.filter({ hasText: 'Подключения моделей' }).click();
  await panel.locator('.connections-table').waitFor();
  assert.equal(await panel.locator('.connection-card').count(), 0, 'connection cards are replaced by the table');
  const rows = panel.locator('.connections-table tbody tr');
  assert.equal(await rows.count(), 4, 'every connection has one table row');
  const header = panel.locator('.connections-table thead th');
  const headerNames = (await header.allTextContents()).map(text => text.trim()).filter(Boolean);
  assert.deepEqual(headerNames, ['Имя', 'Тип провайдера', 'CLI или Endpoint', 'Локальная', 'Изображения', 'Действия'], 'table columns cover the comparable fields');
  assert.ok((await panel.locator('.connections-table').innerText()).includes('Очень длинное название'), 'long connection names are listed in the table');
  for (const cell of await header.all()) {
    const label = (await cell.textContent())!.trim();
    const overflow = await cell.evaluate(element => ({ client: element.clientWidth, scroll: element.scrollWidth }));
    assert.ok(overflow.scroll <= overflow.client + 1, `connection header "${label}" is not clipped: ${JSON.stringify(overflow)}`);
  }
  const deepseekRow = rows.filter({ hasText: 'DeepSeek API' });
  assert.ok((await deepseekRow.innerText()).includes('https://api.deepseek.com'), 'row shows the endpoint without opening a form');

  const stretch = await panel.evaluate(() => {
    const paneElement = document.querySelector('sat-automation-panel .main-scroll-pane') as HTMLElement;
    const content = document.querySelector('sat-automation-panel .tab-pane-content') as HTMLElement;
    const style = getComputedStyle(paneElement);
    const available = paneElement.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return { available, content: content.clientWidth };
  });
  assert.ok(stretch.available - stretch.content < 24, `settings content fills the pane ${JSON.stringify(stretch)}`);

  await panel.locator('.panel-card-header').getByRole('button', { name: 'Добавить подключение' }).click();
  const dialog = page.getByRole('dialog', { name: 'Новое подключение' });
  await dialog.waitFor();
  await page.waitForTimeout(600);
  const nameField = dialog.getByRole('textbox', { name: 'Имя' });
  assert.equal(await nameField.inputValue(), '', 'create form starts empty');
  await dialog.getByRole('button', { name: 'Добавить подключение' }).click();
  await dialog.locator('.error-line').waitFor();
  assert.ok(await dialog.isVisible(), 'validation keeps the dialog open');
  await nameField.fill('Подключение из таблицы');
  await dialog.getByRole('button', { name: 'Добавить подключение' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await rows.count(), 5, 'created connection appears in the table');
  await page.screenshot({ path: path.join(shots, 'connections-table.png') });

  const created = rows.filter({ hasText: 'Подключение из таблицы' });
  await created.click();
  const editDialog = page.getByRole('dialog', { name: 'Подключение: Подключение из таблицы' });
  await editDialog.waitFor();
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(shots, 'connection-dialog.png') });
  assert.equal(await editDialog.getByRole('textbox', { name: 'Имя' }).inputValue(), 'Подключение из таблицы', 'edit form is prefilled');
  await editDialog.getByRole('textbox', { name: 'Имя' }).fill('Подключение после правки');
  await page.getByRole('dialog').getByRole('button', { name: 'Сохранить подключение' }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(await rows.count(), 5, 'editing does not duplicate the row');
  assert.equal(await rows.filter({ hasText: 'Подключение после правки' }).count(), 1, 'edited label is shown in the table');

  // --- AC-4: the dialog edits a draft only, Cancel must not rebind saved settings ---
  await rows.filter({ hasText: 'Очень длинное название' }).click();
  const boundDialog = page.getByRole('dialog', { name: /^Подключение: Очень длинное/ });
  await boundDialog.waitFor();
  await boundDialog.getByRole('combobox', { name: 'Тип провайдера подключения' }).click();
  await page.getByRole('option', { name: 'Ollama — локальные модели', exact: true }).click();
  await boundDialog.getByText('Адрес API').waitFor();
  await boundDialog.getByRole('button', { name: 'Отмена' }).click();
  await boundDialog.waitFor({ state: 'hidden' });
  const [saved] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST' && response.url().includes('/automation/')),
    panel.locator('.sidebar-footer button').click(),
  ]);
  assert.ok(saved.ok(), 'settings save succeeds after cancelling the dialog');
  const stored = app.automationService.settings();
  assert.equal(stored.auditAgent?.connectionId, 'long-native', 'cancel keeps the auditor connection');
  assert.equal(stored.auditAgent?.runner, 'claude-code', 'cancel keeps the auditor runner');
  assert.equal(stored.auditAgent?.model, 'claude-audit-model', 'cancel keeps the auditor model');
  assert.equal(stored.auditAgent?.enabled, true, 'cancel keeps the auditor enabled');
  assert.ok(stored.agents.every(agent => agent.model === 'claude-sonnet-4-5'), 'cancel keeps role models');

  assert.deepEqual(errors.filter(message => !message.includes('Failed to load resource')), []);
  console.log('PASS: role table cells are not clipped at 1280/1024, provider select is bounded with ellipsis and title, connections render as a table, one dialog form creates and edits connections, settings content fills the pane.');
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  app.close();
  rmSync(root, { recursive: true, force: true });
}
