import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_AUTOMATION_SETTINGS,
  type AgentJob,
  type AutomationSettings,
  type RunnerId,
} from '../../../../shared/automation/contracts.js';
import { planReviewPanelPreset } from '../../../../shared/automation/migrations/presets-plan-panel.js';
import { AutomationTool } from '../../../../shared/automation/protocol.js';
import { createContainer } from '../../bootstrap/container.js';
import { SilentLogger } from '../../core/logger.js';
import { TrackerToolRegistry } from '../../mcp/tools.js';
import { ProcessExecutor } from '../runners/process-executor.js';
import { AgentRunnerRegistry } from '../runners/registry.js';
import { PipelineWorker } from './pipeline-worker.js';

/** Reorder object keys the way PostgreSQL JSONB stores them (by key length, then lexicographically). */
function toPgJsonbOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toPgJsonbOrder);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.length !== b.length ? a.length - b.length : (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries.map(([k, v]) => [k, toPgJsonbOrder(v)]));
  }
  return value;
}

async function createFixtureRepo(root: string, executor: ProcessExecutor): Promise<string> {
  const repo = path.join(root, 'repo');
  await mkdir(path.join(repo, 'src'), { recursive: true });
  const git = (args: string[]) => executor.run({ command: 'git', args, cwd: repo, signal: AbortSignal.timeout(30000) });
  await git(['init', '-b', 'main']);
  await git(['config', 'user.email', 'fixture@example.invalid']);
  await git(['config', 'user.name', 'Fixture']);
  await writeFile(path.join(repo, 'package.json'), JSON.stringify({
    name: 'plan-panel-fixture',
    private: true,
    scripts: { build: 'node -e "process.exit(0)"' },
  }, null, 2));
  await writeFile(path.join(repo, 'src', 'app.ts'), 'export const value = 1;\n');
  await git(['add', '.']);
  await git(['commit', '-m', 'initial fixture']);
  return repo;
}

function buildPlanPanelSettings(repo: string): AutomationSettings {
  const base: AutomationSettings = {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    repositoryPath: repo,
    baseBranch: 'main',
    setup: [],
    checks: [{ command: 'npm', args: ['run', 'build'] }],
    connections: [{ id: 'native', label: 'Native', kind: 'native', supportsImages: false }],
    agents: [
      { id: 'analyst', role: 'analyst', runner: 'codex', connectionId: 'native', model: 'fixture', instructions: '' },
      { id: 'developer', role: 'developer', runner: 'codex', connectionId: 'native', model: 'fixture', instructions: '' },
      { id: 'plan-reviewer', role: 'plan-reviewer', runner: 'codex', connectionId: 'native', model: 'fixture', instructions: '' },
      { id: 'reviewer', role: 'reviewer', runner: 'codex', connectionId: 'native', model: 'fixture', instructions: '' },
    ],
    pipeline: ['analyst', 'developer', 'plan-reviewer', 'reviewer'],
  };
  const graph = planReviewPanelPreset.build(base);
  const analyst = graph.nodes.find(n => n.id === 'rp-analyst');
  if (analyst?.kind === 'agent') analyst.requireCodeMap = false;
  base.workflowGraph = graph;
  return base;
}

class StubRunnerRegistry extends AgentRunnerRegistry {
  public constructor(private readonly handler: (job: AgentJob) => Promise<string>) {
    super();
  }
  public override get(id: RunnerId) {
    return {
      id,
      run: async (job: AgentJob) => ({ text: await this.handler(job) }),
    };
  }
}

test('planReviewPanelPreset E2E: skips checks on read-only rp-dev-plan, runs checks after write rp-dev-exec, and survives PostgreSQL JSONB key reordering', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sat-rp-e2e-'));
  const executor = new ProcessExecutor();
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const repo = await createFixtureRepo(root, executor);
    const settings = buildPlanPanelSettings(repo);
    await app.automationService.configure(settings);
    const task = await app.taskService.createTask({
      title: 'Small feature through full plan review panel',
      description: 'Update value in src/app.ts to 2.',
    });
    const run = await app.automationService.enqueue(task.id);
    const registry = new TrackerToolRegistry(app);

    const checkEvents: { nodeId: string; phase?: string }[] = [];
    const visitedNodes: string[] = [];

    const runners = new StubRunnerRegistry(async (job) => {
      const detail = await app.automationService.detail(job.runId);
      const nodeId = detail.run.workflowState?.activeNodeId ?? '';
      visitedNodes.push(nodeId);

      if (nodeId === 'rp-analyst') {
        return JSON.stringify({
          verdict: 'pass',
          summary: 'Analysis ready',
          plan: '# Requirements\nUpdate `src/app.ts` to export `value = 2`.',
          questions: [],
          commitMessage: '',
          decomposition: [],
        });
      }
      if (nodeId === 'rp-dev-plan') {
        return JSON.stringify({
          verdict: 'pass',
          summary: 'Plan ready',
          plan: '1. Изменить src/app.ts на value = 2. Проверка: node -e "1"\n2. Проверить сборку. Проверка: npm run build',
          questions: [],
          commitMessage: '',
          decomposition: [],
        });
      }
      if (nodeId.startsWith('rp-critic-')) {
        return JSON.stringify({
          verdict: 'pass',
          summary: `Critic ${nodeId} approved`,
          plan: '',
          questions: [],
          commitMessage: '',
          decomposition: [],
        });
      }
      if (nodeId === 'rp-dev-exec') {
        await writeFile(path.join(job.cwd, 'src', 'app.ts'), 'export const value = 2;\n');
        await mkdir(path.join(job.cwd, '.sat'), { recursive: true });
        await writeFile(path.join(job.cwd, '.sat', 'milestones.json'), JSON.stringify({
          milestones: [
            { stepId: 'S1', status: 'done', evidence: 'Updated src/app.ts' },
            { stepId: 'S2', status: 'done', evidence: 'npm run build: exit 0' },
          ],
        }));
        return JSON.stringify({
          verdict: 'pass',
          summary: 'Implemented src/app.ts',
          plan: '',
          questions: [],
          commitMessage: `[${task.id}] - update value to 2`,
          decomposition: [],
          verifiedPlan: {
            key: detail.run.planGate?.approvedKey ?? '',
            steps: ['S1', 'S2'],
          },
        });
      }
      if (nodeId === 'rp-reviewer') {
        return JSON.stringify({
          verdict: 'pass',
          summary: 'Review passed',
          plan: '',
          questions: [],
          commitMessage: '',
          decomposition: [],
        });
      }
      throw new Error(`Unexpected node: ${nodeId}`);
    });

    const worker = new PipelineWorker({
      async call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
        if (name === AutomationTool.CheckExecution) {
          const current = await app.automationService.detail(run.id);
          checkEvents.push({
            nodeId: current.run.workflowState?.activeNodeId ?? '',
            phase: typeof args.phase === 'string' ? args.phase : 'finish',
          });
        }
        const result = await registry.call(name, args);
        const text = result.content.filter(item => item.type === 'text').map(item => item.text).join('');
        if (result.isError) throw new Error(text);

        // Simulate PostgreSQL JSONB reordering keys right after beginCheck is persisted.
        if (name === AutomationTool.CheckExecution && args.phase === 'begin') {
          const checkId = (args.result as { id?: string } | undefined)?.id;
          if (checkId) {
            const row = await app.db.prepare('SELECT payload FROM automation_check_intents WHERE id = ?')
              .get<{ payload: string }>([checkId]);
            if (row) {
              const reordered = JSON.stringify(toPgJsonbOrder(JSON.parse(row.payload)));
              await app.db.prepare('UPDATE automation_check_intents SET payload = ? WHERE id = ?')
                .run([reordered, checkId]);
            }
          }
        }
        return JSON.parse(text) as T;
      },
    }, 'e2e-worker', executor, runners);

    assert.equal(await worker.tick(), true);
    const finalDetail = await app.automationService.detail(run.id);
    assert.equal(finalDetail.run.status, 'review', `Expected review, got ${finalDetail.run.status}: ${finalDetail.run.summary}`);

    // Read-only rp-dev-plan must NOT trigger stage checks; write rp-dev-exec MUST trigger them.
    assert.equal(checkEvents.some(e => e.nodeId === 'rp-dev-plan'), false, 'Read-only rp-dev-plan must not run project checks');
    assert.equal(checkEvents.some(e => e.nodeId === 'rp-dev-exec' && e.phase === 'begin'), true, 'Write rp-dev-exec must start checks');
    assert.equal(checkEvents.some(e => e.nodeId === 'rp-dev-exec' && e.phase === 'finish'), true, 'Write rp-dev-exec must finish checks after JSONB key reordering');
    assert.ok(visitedNodes.includes('rp-dev-plan'));
    assert.ok(visitedNodes.includes('rp-dev-exec'));
    assert.ok(visitedNodes.includes('rp-reviewer'));
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('planReviewPanelPreset E2E: passes REQUIRED DECOMPOSITION to read-only rp-dev-plan when analyst plan touches >=10 files', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sat-rp-decomp-'));
  const executor = new ProcessExecutor();
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const repo = await createFixtureRepo(root, executor);
    const settings = buildPlanPanelSettings(repo);
    await app.automationService.configure(settings);
    const task = await app.taskService.createTask({
      title: 'Large refactor across 10 modules',
      description: 'Refactor modules after analysis.',
    });
    const run = await app.automationService.enqueue(task.id);
    const registry = new TrackerToolRegistry(app);

    let plannerPrompt = '';
    let plannerChecks = 0;
    let reachedCriticAfterPlanner = false;
    let workerRef: PipelineWorker | undefined;

    const runners = new StubRunnerRegistry(async (job) => {
      const detail = await app.automationService.detail(job.runId);
      const nodeId = detail.run.workflowState?.activeNodeId ?? '';

      if (nodeId === 'rp-analyst') {
        return JSON.stringify({
          verdict: 'pass',
          summary: 'Analysis found 10 files to update',
          plan: [
            '# Plan',
            '- `src/mod-a.ts`',
            '- `src/mod-b.ts`',
            '- `src/mod-c.ts`',
            '- `src/mod-d.ts`',
            '- `src/mod-e.ts`',
            '- `src/mod-f.ts`',
            '- `src/mod-g.ts`',
            '- `src/mod-h.ts`',
            '- `src/mod-i.ts`',
            '- `src/mod-j.ts`',
          ].join('\n'),
          questions: [],
          commitMessage: '',
          decomposition: [],
        });
      }
      if (nodeId === 'rp-dev-plan') {
        plannerPrompt = job.prompt;
        return JSON.stringify({
          verdict: 'pass',
          summary: 'Plan and decomposition ready',
          plan: '1. Обновить первую группу модулей. Проверка: npm run build\n2. Обновить вторую группу модулей. Проверка: npm run build',
          questions: [],
          commitMessage: '',
          decomposition: [
            {
              key: 'part-1',
              title: 'Update modules A-D',
              description: 'Refactor first batch of modules',
              plan: '1. Update src/mod-a.ts..d.ts. Проверка: npm run build',
              dependsOn: [],
              touchedFiles: ['src/mod-a.ts', 'src/mod-b.ts', 'src/mod-c.ts', 'src/mod-d.ts'],
            },
            {
              key: 'part-2',
              title: 'Update modules E-G',
              description: 'Refactor second batch of modules',
              plan: '1. Update src/mod-e.ts..g.ts. Проверка: npm run build',
              dependsOn: ['part-1'],
              touchedFiles: ['src/mod-e.ts', 'src/mod-f.ts', 'src/mod-g.ts'],
            },
          ],
        });
      }
      if (nodeId.startsWith('rp-critic-')) {
        reachedCriticAfterPlanner = true;
        workerRef?.stop();
        return JSON.stringify({
          verdict: 'pass',
          summary: `Critic ${nodeId} approved split`,
          plan: '',
          questions: [],
          commitMessage: '',
          decomposition: [],
        });
      }
      throw new Error(`Unexpected node: ${nodeId}`);
    });

    const worker = new PipelineWorker({
      async call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
        if (name === AutomationTool.CheckExecution) {
          const current = await app.automationService.detail(run.id);
          if (current.run.workflowState?.activeNodeId === 'rp-dev-plan') plannerChecks++;
        }
        const result = await registry.call(name, args);
        const text = result.content.filter(item => item.type === 'text').map(item => item.text).join('');
        if (result.isError) throw new Error(text);
        return JSON.parse(text) as T;
      },
    }, 'e2e-decomp-worker', executor, runners);
    workerRef = worker;

    assert.equal(await worker.tick(), true);
    assert.equal(reachedCriticAfterPlanner, true, 'rp-dev-plan must pass server decomposition validation and advance to critics');
    assert.match(plannerPrompt, /REQUIRED DECOMPOSITION/, 'rp-dev-plan prompt must include REQUIRED DECOMPOSITION when analyst plan exceeds size threshold');
    assert.equal(plannerChecks, 0, 'Read-only rp-dev-plan must not run project checks');
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
