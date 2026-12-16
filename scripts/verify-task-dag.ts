import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { createContainer } from '../server/src/bootstrap/container.js';
import { createApiServer } from '../server/src/api/http-server.js';
import { SilentLogger } from '../server/src/core/logger.js';
import { DEFAULT_AUTOMATION_SETTINGS, type AgentRole, type AutomationSettings } from '../shared/automation/contracts.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'sat-task-dag-e2e-'));
const screenshotsDir = path.resolve(import.meta.dirname, '../.sat/screenshots');
mkdirSync(screenshotsDir, { recursive: true });
const app = createContainer({
  config: {
    appRoot: root,
    dbPath: path.join(root, 'data', 'tracker.db'),
    webDistDir: path.resolve(import.meta.dirname, '../dist/web/browser'),
  },
  logger: new SilentLogger(),
});
const server = createApiServer(app);
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

try {
  const roles: AgentRole[] = ['router', 'analyst', 'developer', 'reviewer'];
  const settings: AutomationSettings = {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    repositoryPath: '/fixture',
    maxParallelRuns: 2,
    connections: [{ id: 'native', label: 'Codex', kind: 'native', supportsImages: false }],
    agents: roles.map(role => ({ id: role, role, runner: 'codex', model: 'fixture-model', connectionId: 'native', instructions: '' })),
    pipeline: roles,
    checks: [{ command: 'npm', args: ['test'] }],
  };
  app.automationService.configure(settings);

  // 1. Complex task with a 3-node diamond DAG draft (A || B -> C)
  const dagTask = app.taskService.createTask({
    title: 'Complex Task with Foblex DAG',
    type: 'task',
    description: 'Two parallel branches A and B joining into C.',
  });
  const queued = app.automationService.enqueue(dagTask.id);
  const run = app.automationService.claim('e2e-worker')!;
  const token = run.leaseToken!;
  app.automationService.beginStage(run.id, token);
  app.automationService.completeStage(run.id, token, {
    verdict: 'pass',
    summary: 'Complex routing',
    plan: JSON.stringify({
      version: 1, complexity: 'complex', risk: 'medium', uncertainty: 'low', estimatedFileCount: 6, reason: 'Multiple modules',
      brief: { goal: 'Deliver DAG', scope: 'A, B, C', criteria: [{ id: 'AC-1', requirement: 'Works', method: 'unit' }] },
      assignments: [],
    }),
  }, `sat/${run.id}`, 'a'.repeat(40));
  app.automationService.beginStage(run.id, token);
  app.automationService.completeStage(run.id, token, {
    verdict: 'pass',
    summary: 'Draft DAG created',
    plan: 'Длинный план. '.repeat(400) + '# Master Plan\n1. Run A and B in parallel.\n2. Run C after both merge.',
    decomposition: [
      { key: 'A', title: 'Backend Contract', description: 'Define API schema', plan: '1. Add schema.\n2. Run unit test.', dependsOn: [], touchedFiles: ['shared/api.ts'] },
      { key: 'B', title: 'UI Canvas Adapter', description: 'Prepare UI state', plan: '1. Add adapter.\n2. Verify build.', dependsOn: [], touchedFiles: ['web/adapter.ts'] },
      { key: 'C', title: 'End-to-End Wiring', description: 'Wire UI to API', plan: '1. Connect UI.\n2. Run e2e.', dependsOn: ['A', 'B'], touchedFiles: ['web/app.ts'] },
    ],
  }, `sat/${run.id}`, 'a'.repeat(40));

  // 2. Plain task without DAG
  const plainTask = app.taskService.createTask({
    title: 'Plain Task Without DAG',
    type: 'task',
    description: 'Simple single-step task.',
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(15000);
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.goto(`${baseUrl}/automation/runs/history?run=${run.id}`);
  const review = page.getByTestId('review-subtasks');
  await review.waitFor();
  assert.match(await review.innerText(), /Проверить подзадачи \(3\)/);
  await review.click();
  const list = page.getByTestId('draft-subtasks');
  await list.waitFor();
  assert.equal(await list.locator('summary').count(), 3);
  await list.getByText('После выполнения № 1, 2').waitFor();
  await list.locator('summary').first().click();
  await list.getByText('Define API schema').waitFor();
  assert.equal((await page.getByTestId('dag-confirm-btn').boundingBox())!.y < 950, true);
  assert.equal(app.automationService.getRunDag(run.id).dag.phase, 'draft');
  await page.goto(baseUrl);
  await page.getByText(dagTask.title).first().click();

  // Switch to Plan tab
  await page.getByRole('tab', { name: /План/ }).click();
  const dagSection = page.getByTestId('task-dag-section');
  await dagSection.waitFor({ state: 'visible' });
  await page.getByText('Backend Contract').first().waitFor({ state: 'visible' });
  await page.getByText('UI Canvas Adapter').first().waitFor({ state: 'visible' });
  await page.getByText('End-to-End Wiring').first().waitFor({ state: 'visible' });

  // Verify initial revision and edges
  assert.match((await page.getByTestId('task-dag-revision-tag').textContent()) ?? '', /Рев\. 1/);
  await page.locator('[data-edge="A->C"]').waitFor({ state: 'visible' });
  await page.locator('[data-edge="B->C"]').waitFor({ state: 'visible' });

  // Screenshot 1: Draft DAG
  await page.screenshot({ path: path.join(screenshotsDir, 'task-dag-draft.png'), fullPage: false });

  // Add valid dependency A -> B via PrimeNG selects
  await page.getByTestId('dag-from-select').click();
  await page.getByRole('option', { name: /A — Backend Contract/ }).last().click();
  await page.getByTestId('dag-to-select').click();
  await page.getByRole('option', { name: /B — UI Canvas Adapter/ }).last().click();
  await page.getByTestId('dag-add-edge-btn').click();
  await page.locator('[data-edge="A->B"]').waitFor({ state: 'visible' });
  assert.match((await page.getByTestId('task-dag-revision-tag').textContent()) ?? '', /Рев\. 2/);

  // Remove A -> B back to parallel
  await page.getByRole('button', { name: 'Удалить зависимость A перед B' }).click();
  await page.locator('[data-edge="A->B"]').waitFor({ state: 'hidden' });
  assert.match((await page.getByTestId('task-dag-revision-tag').textContent()) ?? '', /Рев\. 3/);

  // Try to add cycle C -> A -> must show error banner and keep draft open
  await page.getByTestId('dag-from-select').click();
  await page.getByRole('option', { name: /C — End-to-End Wiring/ }).last().click();
  await page.getByTestId('dag-to-select').click();
  await page.getByRole('option', { name: /A — Backend Contract/ }).last().click();
  await page.getByTestId('dag-add-edge-btn').click();
  const errorBanner = page.getByTestId('task-dag-error');
  await errorBanner.waitFor({ state: 'visible' });
  assert.match((await errorBanner.textContent()) ?? '', /Цикл/);

  // Confirm and start DAG
  await page.getByTestId('dag-confirm-btn').click();
  await page.getByTestId('dag-live-summary').waitFor({ state: 'visible' });
  assert.equal(await page.getByTestId('dag-add-edge-btn').count(), 0, 'Edit controls must disappear after confirmation');

  // Simulate live execution: claim A and B in parallel so live polling updates the open card
  const claimedA = app.automationService.claim('live-w1');
  const claimedB = app.automationService.claim('live-w2');
  assert.equal(claimedA?.dagNodeKey, 'A');
  assert.equal(claimedB?.dagNodeKey, 'B');

  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="dag-live-summary"]');
    return Boolean(el?.textContent?.includes('В работе: 2'));
  }, undefined, { timeout: 10000 });

  // Screenshot 2: Live running DAG
  await page.screenshot({ path: path.join(screenshotsDir, 'task-dag-running.png'), fullPage: false });

  // Close card and open plain task without DAG -> verify DAG section is not rendered
  await page.keyboard.press('Escape');
  await page.getByText(plainTask.title).first().click();
  await page.getByRole('tab', { name: /План/ }).click();
  await page.waitForTimeout(400);
  assert.equal(await page.getByTestId('task-dag-section').count(), 0, 'Plain task without DAG must not render Task DAG');

  assert.deepEqual(pageErrors, [], `Unexpected browser page errors: ${pageErrors.join('; ')}`);
  console.log('verify-task-dag.ts: PASS (draft, edit, cycle reject, confirm, live polling, plain card)');
} finally {
  await browser?.close();
  server.close();
  app.close();
  rmSync(root, { recursive: true, force: true });
}
