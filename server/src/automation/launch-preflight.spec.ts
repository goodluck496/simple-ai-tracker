import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AgentRole,
  DEFAULT_AUTOMATION_SETTINGS,
  ProviderKind,
  RunnerId,
  type AutomationSettings,
} from '../../../shared/automation/contracts.js';
import { ProjectAction } from '../../../shared/automation/project.js';
import { WorkflowNodeKind, type WorkflowGraph } from '../../../shared/automation/workflow-graph.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import type { TaskCard } from '../domain/entities.js';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { computeLaunchSnapshotId, runLaunchPreflight } from './launch-preflight.js';
import type { ProjectRequests } from './project-requests.js';
import { TrackerError } from '../core/errors.js';

function makeTask(overrides: Partial<TaskCard> = {}): TaskCard {
  return {
    id: 'SAT-104-T1',
    seq: 1,
    title: 'Test task',
    description: 'desc',
    type: 'feature',
    status: TaskStatus.Ready,
    position: 0,
    parentId: null,
    parent: null,
    plan: null,
    planHistory: [],
    requiresManualTest: false,
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T00:00:00.000Z',
    tags: [],
    comments: [],
    questions: [],
    unansweredQuestions: [],
    openQuestionsCount: 0,
    attachments: [],
    images: [],
    links: [],
    events: [],
    subtasks: [],
    ...overrides,
  };
}

function makeSettings(overrides: Partial<AutomationSettings> = {}): AutomationSettings {
  const base = structuredClone(DEFAULT_AUTOMATION_SETTINGS);
  return {
    ...base,
    repositoryPath: 'C:/repo',
    checks: [{ command: 'npm', args: ['test'] }],
    ...overrides,
  };
}

async function createProjects(): Promise<{ close: () => Promise<void>; projects: ProjectRequests }> {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  return { close: async () => await app.close(), projects: app.automationService.projects };
}

test('SAT-104: traverses all potential branches (condition, parallel, fallback, cycles) and excludes isolated nodes', async () => {
  const settings = makeSettings({
    agents: [
      { id: 'analyst', name: 'Analyst', role: AgentRole.Analyst, runner: RunnerId.Codex, model: 'gpt-5', connectionId: 'codex-native', instructions: '' },
      { id: 'dev', name: 'Dev', role: AgentRole.Developer, runner: RunnerId.Codex, model: 'gpt-5', connectionId: 'codex-native', instructions: '' },
      { id: 'rev', name: 'Reviewer', role: AgentRole.Reviewer, runner: RunnerId.Codex, model: 'gpt-5', connectionId: 'codex-native', instructions: '' },
      { id: 'orphan', name: 'Orphan', role: AgentRole.Tester, runner: RunnerId.Codex, model: 'deepseek-chat', connectionId: 'codex-native', instructions: '' },
    ],
    connections: [
      { id: 'codex-native', label: 'Codex', kind: ProviderKind.Native, supportsImages: false },
    ],
    pipeline: ['analyst', 'dev', 'rev'],
    workflowGraph: {
      id: 'g1',
      name: 'Branching Graph',
      entryNodeId: 'cond',
      nodes: [
        { id: 'cond', kind: WorkflowNodeKind.Condition, label: 'Has Plan?', condition: { field: 'hasPlan', op: 'eq', value: true }, position: { x: 0, y: 0 } },
        { id: 'n-analyst', kind: WorkflowNodeKind.Agent, label: 'Analyze', role: AgentRole.Analyst, profileId: 'analyst', position: { x: 100, y: 0 } },
        { id: 'n-dev', kind: WorkflowNodeKind.Agent, label: 'Develop', role: AgentRole.Developer, profileId: 'dev', position: { x: 200, y: 0 } },
        { id: 'n-rev', kind: WorkflowNodeKind.Agent, label: 'Review', role: AgentRole.Reviewer, profileId: 'rev', position: { x: 300, y: 0 } },
        { id: 'n-orphan', kind: WorkflowNodeKind.Agent, label: 'Isolated', role: AgentRole.Tester, profileId: 'orphan', position: { x: 400, y: 0 } },
      ],
      edges: [
        { id: 'e1', from: 'cond', to: 'n-dev', on: 'true' },
        { id: 'e2', from: 'cond', to: 'n-analyst', on: 'false' },
        { id: 'e3', from: 'n-analyst', to: 'n-dev' },
        { id: 'e4', from: 'n-dev', to: 'n-rev', fallbackNodeId: 'n-analyst' },
        { id: 'e5', from: 'n-rev', to: 'n-dev' }, // cycle
      ],
    } as WorkflowGraph,
  });

  const taskWithPlan = makeTask({
    plan: { attachmentId: 1, name: 'plan.md', version: 1, content: 'plan', sourcePath: null, createdAt: '2026-12-13T00:00:00.000Z' },
  });

  const report = await runLaunchPreflight({
    task: taskWithPlan,
    settings,
    now: '2026-12-13T00:00:00.000Z',
    skipWorkerProbes: true,
  });

  assert.equal(report.ok, true);
  assert.equal(report.firstNode, 'Develop');
  assert.deepEqual(report.profiles.map(p => p.id).sort(), ['analyst', 'dev', 'rev']);
  assert.ok(!report.potentialNodes.some(n => n.id === 'n-orphan'), 'isolated node must be excluded');
});

test('SAT-104: blocks DeepSeek model on Codex native/ChatGPT and deprecated Antigravity model', async () => {
  const settings = makeSettings({
    agents: [
      { id: 'dev', name: 'Dev', role: AgentRole.Developer, runner: RunnerId.Codex, model: 'deepseek-reasoner', connectionId: 'codex-native', instructions: '' },
      { id: 'rev', name: 'Rev', role: AgentRole.Reviewer, runner: RunnerId.Antigravity, model: 'gemini-3.8-flash-high', connectionId: 'agy-native', instructions: '' },
    ],
    connections: [
      { id: 'codex-native', label: 'Codex', kind: ProviderKind.Native, supportsImages: false },
      { id: 'agy-native', label: 'AGY', kind: ProviderKind.Native, supportsImages: false },
    ],
    pipeline: ['dev', 'rev'],
  });

  const report = await runLaunchPreflight({
    task: makeTask({ plan: { attachmentId: 1, name: 'p.md', version: 1, content: 'p', sourcePath: null, createdAt: '2026-12-13T00:00:00.000Z' } }),
    settings,
    now: '2026-12-13T00:00:00.000Z',
    skipWorkerProbes: true,
  });

  assert.equal(report.ok, false);
  assert.equal(report.status, 'error');
  assert.ok(report.issues.some(i => i.code === 'MODEL_INCOMPATIBLE' && i.severity === 'error'));
  assert.ok(report.issues.some(i => i.code === 'MODEL_DEPRECATED' && i.severity === 'error'));
});

test('SAT-104: offline worker produces warning and unverified status without blocking', async () => {
  const { close, projects } = await createProjects();
  try {
    const settings = makeSettings({
      agents: [
        { id: 'dev', name: 'Dev', role: AgentRole.Developer, runner: RunnerId.Codex, model: 'gpt-5', connectionId: 'codex-native', instructions: '' },
      ],
      connections: [
        { id: 'codex-native', label: 'Codex', kind: ProviderKind.Native, supportsImages: false },
      ],
      pipeline: ['dev'],
    });

    const report = await runLaunchPreflight({
      task: makeTask({ plan: { attachmentId: 1, name: 'p.md', version: 1, content: 'p', sourcePath: null, createdAt: '2026-12-13T00:00:00.000Z' } }),
      settings,
      now: '2026-12-13T00:00:00.000Z',
      projects,
    });

    assert.equal(report.ok, true);
    assert.equal(report.status, 'warning');
    assert.equal(report.workerOnline, false);
    assert.ok(report.issues.some(i => i.code === 'WORKER_OFFLINE' && i.severity === 'warning'));
    assert.equal(report.profiles[0]?.status, 'unverified');
  } finally {
    await close();
  }
});

test('SAT-104: online worker verifies model catalog and required MCP tools, deduplicating requests', async () => {
  const { close, projects } = await createProjects();
  try {
    // Mark worker online
    await projects.poll('worker-1', 'win32');

    const settings = makeSettings({
      agents: [
        { id: 'dev', name: 'Dev', role: AgentRole.Developer, runner: RunnerId.Codex, model: 'missing-model', connectionId: 'codex-native', instructions: '' },
      ],
      connections: [
        { id: 'codex-native', label: 'Codex', kind: ProviderKind.Native, supportsImages: false },
      ],
      mcpServers: [
        { name: 'my-mcp', command: 'node', args: ['-v'], envVars: [], tools: ['tool_a'], required: true },
      ],
      pipeline: ['dev'],
    });

    const handledActions: string[] = [];
    const timer = setInterval(async () => {
      const req = await projects.poll('worker-1', 'win32');
      if (!req || !req.token) return;
      handledActions.push(req.action);
      if (req.action === ProjectAction.Models) {
        await projects.complete(req.id, req.token, { path: req.path, models: [{ id: 'gpt-5', label: 'GPT-5' }] });
      } else if (req.action === ProjectAction.ProbeMcp) {
        await projects.complete(req.id, req.token, { path: req.path, mcpTools: ['tool_a'] });
      }
    }, 10);

    try {
      const report = await runLaunchPreflight({
        task: makeTask({ plan: { attachmentId: 1, name: 'p.md', version: 1, content: 'p', sourcePath: null, createdAt: '2026-12-13T00:00:00.000Z' } }),
        settings,
        now: '2026-12-13T00:00:00.000Z',
        projects,
        probeTimeoutMs: 2000,
        pollIntervalMs: 10,
      });

      assert.equal(report.ok, false);
      assert.equal(report.workerOnline, true);
      assert.ok(report.issues.some(i => i.code === 'MODEL_NOT_FOUND' && i.severity === 'error'));
      assert.equal(report.requiredMcps.length, 1);
      assert.equal(report.requiredMcps[0].status, 'ok');
      assert.deepEqual(handledActions.sort(), [ProjectAction.Models, ProjectAction.ProbeMcp].sort());
    } finally {
      clearInterval(timer);
    }
  } finally {
    await close();
  }
});

test('SAT-104: online worker probe timeout produces error', async () => {
  const { close, projects } = await createProjects();
  try {
    await projects.poll('worker-1', 'win32');
    const settings = makeSettings({
      agents: [
        { id: 'dev', name: 'Dev', role: AgentRole.Developer, runner: RunnerId.Codex, model: 'gpt-5', connectionId: 'codex-native', instructions: '' },
      ],
      connections: [
        { id: 'codex-native', label: 'Codex', kind: ProviderKind.Native, supportsImages: false },
      ],
      pipeline: ['dev'],
    });

    const report = await runLaunchPreflight({
      task: makeTask({ plan: { attachmentId: 1, name: 'p.md', version: 1, content: 'p', sourcePath: null, createdAt: '2026-12-13T00:00:00.000Z' } }),
      settings,
      now: '2026-12-13T00:00:00.000Z',
      projects,
      probeTimeoutMs: 60,
      pollIntervalMs: 15,
    });

    assert.equal(report.ok, false);
    assert.ok(report.issues.some(i => i.code === 'MODEL_PROBE_TIMEOUT' && i.severity === 'error'));
  } finally {
    await close();
  }
});

test('SAT-161: native CLIs without model catalog are marked unverified with MODEL_UNVERIFIED warning without probing Models', async () => {
  const { close, projects } = await createProjects();
  try {
    await projects.poll('worker-1', 'win32');
    const settings = makeSettings({
      agents: [
        { id: 'dsh', name: 'DSH', role: AgentRole.Developer, runner: RunnerId.DeepSeekHarness, model: 'deepseek/chat', connectionId: 'dsh-native', instructions: '' },
        { id: 'claude', name: 'Claude', role: AgentRole.Reviewer, runner: RunnerId.ClaudeCode, model: 'claude-sonnet', connectionId: 'claude-native', instructions: '' },
      ],
      connections: [
        { id: 'dsh-native', label: 'DSH', kind: ProviderKind.Native, supportsImages: false },
        { id: 'claude-native', label: 'Claude', kind: ProviderKind.Native, supportsImages: false },
      ],
      pipeline: ['dsh', 'claude'],
    });

    const handledActions: string[] = [];
    const timer = setInterval(async () => {
      const req = await projects.poll('worker-1', 'win32');
      if (!req) return;
      handledActions.push(req.action);
    }, 10);

    try {
      const report = await runLaunchPreflight({
        task: makeTask({ plan: { attachmentId: 1, name: 'p.md', version: 1, content: 'p', sourcePath: null, createdAt: '2026-12-13T00:00:00.000Z' } }),
        settings,
        now: '2026-12-13T00:00:00.000Z',
        projects,
        probeTimeoutMs: 500,
        pollIntervalMs: 10,
      });

      assert.equal(report.ok, true);
      assert.equal(report.status, 'warning');
      assert.deepEqual(handledActions, []);
      assert.equal(report.profiles.length, 2);
      for (const pr of report.profiles) {
        assert.equal(pr.status, 'unverified');
      }
      assert.equal(report.issues.filter(i => i.code === 'MODEL_UNVERIFIED' && i.severity === 'warning').length, 2);
    } finally {
      clearInterval(timer);
    }
  } finally {
    await close();
  }
});

test('SAT-161: model probe failure uses MODEL_PROBE_FAILED error code', async () => {
  const { close, projects } = await createProjects();
  try {
    await projects.poll('worker-1', 'win32');
    const settings = makeSettings({
      agents: [
        { id: 'dev', name: 'Dev', role: AgentRole.Developer, runner: RunnerId.Codex, model: 'gpt-5', connectionId: 'codex-native', instructions: '' },
      ],
      connections: [
        { id: 'codex-native', label: 'Codex', kind: ProviderKind.Native, supportsImages: false },
      ],
      pipeline: ['dev'],
    });

    const timer = setInterval(async () => {
      const req = await projects.poll('worker-1', 'win32');
      if (!req || !req.token) return;
      await projects.complete(req.id, req.token, undefined, 'CLI catalog failed');
    }, 10);

    try {
      const report = await runLaunchPreflight({
        task: makeTask({ plan: { attachmentId: 1, name: 'p.md', version: 1, content: 'p', sourcePath: null, createdAt: '2026-12-13T00:00:00.000Z' } }),
        settings,
        now: '2026-12-13T00:00:00.000Z',
        projects,
        probeTimeoutMs: 1000,
        pollIntervalMs: 10,
      });

      assert.equal(report.ok, false);
      assert.equal(report.status, 'error');
      assert.ok(report.issues.some(i => i.code === 'MODEL_PROBE_FAILED' && i.severity === 'error'));
      assert.equal(report.profiles[0]?.status, 'error');
    } finally {
      clearInterval(timer);
    }
  } finally {
    await close();
  }
});

test('SAT-161: worker disconnect during probe returns fast with WORKER_OFFLINE warning', async () => {
  const { close, projects } = await createProjects();
  try {
    await projects.poll('worker-1', 'win32');
    let online = true;
    const origStatus = projects.status.bind(projects);
    projects.status = async () => ({ ...(await origStatus()), online });

    const settings = makeSettings({
      agents: [
        { id: 'dev', name: 'Dev', role: AgentRole.Developer, runner: RunnerId.Codex, model: 'gpt-5', connectionId: 'codex-native', instructions: '' },
      ],
      connections: [
        { id: 'codex-native', label: 'Codex', kind: ProviderKind.Native, supportsImages: false },
      ],
      pipeline: ['dev'],
    });

    setTimeout(() => { online = false; }, 25);
    const started = Date.now();
    const report = await runLaunchPreflight({
      task: makeTask({ plan: { attachmentId: 1, name: 'p.md', version: 1, content: 'p', sourcePath: null, createdAt: '2026-12-13T00:00:00.000Z' } }),
      settings,
      now: '2026-12-13T00:00:00.000Z',
      projects,
      probeTimeoutMs: 5000,
      pollIntervalMs: 10,
    });
    const elapsed = Date.now() - started;

    assert.ok(elapsed < 1000, `expected fast return on disconnect, took ${elapsed}ms`);
    assert.equal(report.ok, true);
    assert.equal(report.status, 'warning');
    assert.equal(report.workerOnline, false);
    assert.ok(report.issues.some(i => i.code === 'WORKER_OFFLINE' && i.severity === 'warning'));
    assert.equal(report.profiles[0]?.status, 'unverified');
  } finally {
    await close();
  }
});

test('SAT-161: offline worker still blocks when static errors exist', async () => {
  const { close, projects } = await createProjects();
  try {
    const settings = makeSettings({
      agents: [
        { id: 'dev', name: 'Dev', role: AgentRole.Developer, runner: RunnerId.Codex, model: 'deepseek-chat', connectionId: 'codex-native', instructions: '' },
      ],
      connections: [
        { id: 'codex-native', label: 'Codex', kind: ProviderKind.Native, supportsImages: false },
      ],
      pipeline: ['dev'],
    });

    const report = await runLaunchPreflight({
      task: makeTask({ plan: { attachmentId: 1, name: 'p.md', version: 1, content: 'p', sourcePath: null, createdAt: '2026-12-13T00:00:00.000Z' } }),
      settings,
      now: '2026-12-13T00:00:00.000Z',
      projects,
    });

    assert.equal(report.ok, false);
    assert.equal(report.status, 'error');
    assert.equal(report.workerOnline, false);
    assert.ok(report.issues.some(i => i.code === 'MODEL_INCOMPATIBLE' && i.severity === 'error'));
  } finally {
    await close();
  }
});

test('SAT-161: snapshotId reflects workerOnline, workspaceId, and mcp.tools, and createRun rejects drift with CONFLICT', async () => {
  const task = makeTask({ plan: { attachmentId: 1, name: 'p.md', version: 1, content: 'p', sourcePath: null, createdAt: '2026-12-13T00:00:00.000Z' } });
  const baseSettings = makeSettings({
    agents: [
      { id: 'dev', name: 'Dev', role: AgentRole.Developer, runner: RunnerId.Codex, model: 'gpt-5', connectionId: 'codex-native', instructions: '' },
    ],
    connections: [
      { id: 'codex-native', label: 'Codex', kind: ProviderKind.Native, supportsImages: false },
    ],
    mcpServers: [
      { name: 'my-mcp', command: 'node', args: ['-v'], envVars: [], roles: [AgentRole.Developer], tools: ['tool_a'], required: true },
    ],
    pipeline: ['dev'],
  });

  const snapBase = computeLaunchSnapshotId({ workspaceId: 'ws-a', task, settings: baseSettings, workerId: 'w1', workerOnline: true });
  const snapOffline = computeLaunchSnapshotId({ workspaceId: 'ws-a', task, settings: baseSettings, workerId: 'w1', workerOnline: false });
  const snapOtherWs = computeLaunchSnapshotId({ workspaceId: 'ws-b', task, settings: baseSettings, workerId: 'w1', workerOnline: true });
  const snapOtherTools = computeLaunchSnapshotId({
    workspaceId: 'ws-a',
    task,
    settings: { ...baseSettings, mcpServers: [{ ...baseSettings.mcpServers![0], tools: ['tool_a', 'tool_b'] }] },
    workerId: 'w1',
    workerOnline: true,
  });

  assert.notEqual(snapBase, snapOffline, 'workerOnline must affect snapshotId');
  assert.notEqual(snapBase, snapOtherWs, 'workspaceId must affect snapshotId');
  assert.notEqual(snapBase, snapOtherTools, 'mcp.tools must affect snapshotId');

  // Verify end-to-end launchPreflight -> enqueue CONFLICT when workerOnline or mcp.tools changes
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    await app.automationService.configure(baseSettings);
    const created = await app.taskService.createTask({ title: 'Preflight conflict test' });
    await app.taskService.attachPlan({ id: created.id, planContent: 'Plan content' });

    // Worker offline during preflight -> snapshotId has workerOnline: false
    const report = await app.automationService.launchPreflight(created.id, undefined, { skipWorkerProbes: true });
    assert.equal(report.ok, true);

    // Worker comes online before enqueue -> workerOnline changed -> CONFLICT
    await app.automationService.projects.poll('worker-1', 'win32');
    await assert.rejects(
      async () => await app.automationService.enqueue(created.id, undefined, true, report.snapshotId),
      (err: unknown) => err instanceof TrackerError && err.code === 'CONFLICT',
    );

    // Fresh preflight with worker online, then change mcp.tools in draft -> CONFLICT
    const reportOnline = await app.automationService.launchPreflight(created.id, undefined, { skipWorkerProbes: true });
    const modifiedDraft = {
      ...baseSettings,
      mcpServers: [{ ...baseSettings.mcpServers![0], tools: ['tool_b'] }],
    };
    await assert.rejects(
      async () => await app.automationService.enqueue(created.id, modifiedDraft, true, reportOnline.snapshotId),
      (err: unknown) => err instanceof TrackerError && err.code === 'CONFLICT',
    );

    // Unchanged state succeeds with matching snapshotId
    const run = await app.automationService.enqueue(created.id, undefined, true, reportOnline.snapshotId);
    assert.equal(run.taskId, created.id);
  } finally {
    await app.close();
  }
});

test('SAT-162: enqueueWithPreflight, enqueueBatchWithPreflight, restartWithPreflight and applyImprovementProposalWithPreflight include report in error details and block invalid runs', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const task1 = await app.taskService.createTask({ title: 'Invalid route task 1', status: TaskStatus.Ready });
    const task2 = await app.taskService.createTask({ title: 'Invalid route task 2', status: TaskStatus.Ready });

    const invalidSettings: AutomationSettings = {
      ...DEFAULT_AUTOMATION_SETTINGS,
      repositoryPath: process.cwd(),
      connections: [
        { id: 'c1', label: 'AGY', kind: ProviderKind.Native, supportsImages: false },
      ],
      agents: [
        {
          id: 'dev',
          name: 'Dev',
          role: AgentRole.Developer,
          runner: RunnerId.Antigravity,
          model: 'gemini-3.8-flash-low', // deprecated AGY model -> static preflight error
          connectionId: 'c1',
          instructions: '',
        },
      ],
      pipeline: ['dev'],
    };

    await assert.rejects(
      () => app.automationService.enqueueWithPreflight(task1.id, invalidSettings, false),
      (err: unknown) =>
        err instanceof TrackerError
        && err.code === 'VALIDATION_FAILED'
        && typeof err.details['report'] === 'object'
        && (err.details['report'] as { ok: boolean }).ok === false,
    );

    await assert.rejects(
      () => app.automationService.enqueueBatchWithPreflight([task1.id, task2.id], invalidSettings),
      (err: unknown) =>
        err instanceof TrackerError
        && err.code === 'VALIDATION_FAILED'
        && err.details['taskId'] === task1.id
        && typeof err.details['report'] === 'object'
        && (err.details['report'] as { ok: boolean }).ok === false,
    );

    // Valid enqueue -> cancel -> switch team settings to invalid -> restartWithPreflight must block with report in details
    const validSettings: AutomationSettings = {
      ...DEFAULT_AUTOMATION_SETTINGS,
      repositoryPath: process.cwd(),
      checks: [{ command: 'npm', args: ['run', 'typecheck'] }],
      connections: [
        { id: 'c1', label: 'AGY', kind: ProviderKind.Native, supportsImages: false },
      ],
      agents: [
        {
          id: 'analyst',
          name: 'Analyst',
          role: AgentRole.Analyst,
          runner: RunnerId.Antigravity,
          model: 'gemini-3.1-pro',
          connectionId: 'c1',
          instructions: '',
        },
        {
          id: 'dev',
          name: 'Dev',
          role: AgentRole.Developer,
          runner: RunnerId.Antigravity,
          model: 'gemini-3.1-pro',
          connectionId: 'c1',
          instructions: '',
        },
      ],
      pipeline: ['analyst', 'dev'],
    };
    await app.automationService.configure(validSettings);
    const createdRun = await app.automationService.enqueueWithPreflight(task1.id, validSettings, false);
    await app.automationService.cancel(createdRun.id);

    await app.automationService.configure({
      ...validSettings,
      agents: validSettings.agents.map(a => ({ ...a, model: 'gemini-3.8-flash-low' })),
    });
    await assert.rejects(
      () => app.automationService.restartWithPreflight(createdRun.id),
      (err: unknown) =>
        err instanceof TrackerError
        && err.code === 'VALIDATION_FAILED'
        && typeof err.details['report'] === 'object',
    );
    assert.equal((await app.automationService.list(task1.id)).length, 1);

    // applyImprovementProposalWithPreflight blocks meta-enqueue when preflight fails and leaves card untouched
    const target = await app.taskService.createTask({ title: 'Meta target', status: TaskStatus.Backlog });
    await assert.rejects(
      () => app.automationService.applyImprovementProposalWithPreflight({
        kind: 'repeated_failure',
        title: 'Meta fix',
        rationale: 'Test rationale',
        targetId: target.id,
        enqueueMeta: true,
      }),
      (err: unknown) =>
        err instanceof TrackerError
        && err.code === 'VALIDATION_FAILED'
        && typeof err.details['report'] === 'object',
    );
    assert.equal((await app.automationService.list(target.id)).length, 0);
    assert.equal((await app.taskService.getTaskCard(target.id)).status, TaskStatus.Backlog);
  } finally {
    await app.close();
  }
});

test('SAT-162: background autoEnqueue uses preflight gateway (offline static check + online async dedup)', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const invalidSettings: AutomationSettings = {
      ...DEFAULT_AUTOMATION_SETTINGS,
      repositoryPath: process.cwd(),
      autoEnqueue: { enabled: true, onReady: true, onUnblocked: false },
      connections: [
        { id: 'c1', label: 'AGY', kind: ProviderKind.Native, supportsImages: false },
      ],
      agents: [
        {
          id: 'analyst',
          name: 'Analyst',
          role: AgentRole.Analyst,
          runner: RunnerId.Antigravity,
          model: 'gemini-3.8-flash-low', // deprecated -> static preflight failure
          connectionId: 'c1',
          instructions: '',
        },
      ],
      pipeline: ['analyst'],
    };
    await app.automationService.configure(invalidSettings);

    // Offline worker: static preflight blocks autoEnqueue without creating run or changing status
    const offlineTask = await app.taskService.createTask({ title: 'Offline auto task', status: TaskStatus.Ready });
    const offlineRuns = await app.automationService.handleTaskChanged(offlineTask.id, 'status');
    assert.equal(offlineRuns.length, 0);
    assert.equal((await app.automationService.list(offlineTask.id)).length, 0);
    assert.equal((await app.taskService.getTaskCard(offlineTask.id)).status, TaskStatus.Ready);

    // Online worker: async preflight gateway deduplicates by taskId and swallows preflight rejection
    await app.automationService.projects.poll('worker-online-sat162');
    const onlineTask = await app.taskService.createTask({ title: 'Online auto task', status: TaskStatus.Ready });
    const first = await app.automationService.handleTaskChanged(onlineTask.id, 'status');
    const second = await app.automationService.handleTaskChanged(onlineTask.id, 'status');
    assert.equal(first.length, 0);
    assert.equal(second.length, 0);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal((await app.automationService.list(onlineTask.id)).length, 0);
    assert.equal((await app.taskService.getTaskCard(onlineTask.id)).status, TaskStatus.Ready);
  } finally {
    await app.close();
  }
});

test('SAT-164: DeepSeek on Codex with authMode=chatgpt is blocked with MODEL_INCOMPATIBLE even on non-native connection', async () => {
  const chatgptConn = {
    id: 'codex-chatgpt',
    label: 'Codex ChatGPT',
    kind: ProviderKind.OpenAICompatible,
    baseUrl: 'https://api.openai.com/v1',
    supportsImages: false,
    authMode: 'chatgpt',
  } as AutomationSettings['connections'][number];

  const apiKeyConn: AutomationSettings['connections'][number] = {
    id: 'deepseek-api',
    label: 'DeepSeek API',
    kind: ProviderKind.OpenAICompatible,
    baseUrl: 'https://api.deepseek.com/v1',
    supportsImages: false,
  };

  const blockedSettings = makeSettings({
    agents: [
      { id: 'dev', name: 'Dev', role: AgentRole.Developer, runner: RunnerId.Codex, model: 'deepseek-chat', connectionId: 'codex-chatgpt', instructions: '' },
    ],
    connections: [chatgptConn],
    pipeline: ['dev'],
  });

  const blocked = await runLaunchPreflight({
    task: makeTask({ plan: { attachmentId: 1, name: 'p.md', version: 1, content: 'p', sourcePath: null, createdAt: '2026-12-13T00:00:00.000Z' } }),
    settings: blockedSettings,
    now: '2026-12-13T00:00:00.000Z',
    skipWorkerProbes: true,
  });

  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 'error');
  assert.ok(blocked.issues.some(i => i.code === 'MODEL_INCOMPATIBLE' && i.severity === 'error'));
  assert.equal(blocked.profiles[0]?.status, 'error');

  // Same DeepSeek model on OpenAI-compatible connection without authMode=chatgpt is not statically rejected
  const allowedSettings = makeSettings({
    agents: [
      { id: 'dev', name: 'Dev', role: AgentRole.Developer, runner: RunnerId.Codex, model: 'deepseek-chat', connectionId: 'deepseek-api', instructions: '' },
    ],
    connections: [apiKeyConn],
    pipeline: ['dev'],
  });

  const allowed = await runLaunchPreflight({
    task: makeTask({ plan: { attachmentId: 1, name: 'p.md', version: 1, content: 'p', sourcePath: null, createdAt: '2026-12-13T00:00:00.000Z' } }),
    settings: allowedSettings,
    now: '2026-12-13T00:00:00.000Z',
    skipWorkerProbes: true,
  });

  assert.equal(allowed.ok, true);
  assert.ok(!allowed.issues.some(i => i.code === 'MODEL_INCOMPATIBLE'));
});

test('SAT-164: preflight never triggers model generation or MCP tool execution and creates no runs', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const projects = app.automationService.projects;
    await projects.poll('worker-1', 'win32');

    const settings = makeSettings({
      agents: [
        { id: 'dev', name: 'Dev', role: AgentRole.Developer, runner: RunnerId.Codex, model: 'gpt-5', connectionId: 'codex-native', instructions: '' },
        { id: 'claude', name: 'Claude', role: AgentRole.Reviewer, runner: RunnerId.ClaudeCode, model: 'claude-sonnet', connectionId: 'claude-native', instructions: '' },
        { id: 'dsh', name: 'DSH', role: AgentRole.Tester, runner: RunnerId.DeepSeekHarness, model: 'deepseek/chat', nativeProfile: 'default', connectionId: 'dsh-native', instructions: '' },
      ],
      connections: [
        { id: 'codex-native', label: 'Codex', kind: ProviderKind.Native, supportsImages: false },
        { id: 'claude-native', label: 'Claude', kind: ProviderKind.Native, supportsImages: false },
        { id: 'dsh-native', label: 'DSH', kind: ProviderKind.Native, supportsImages: false },
      ],
      mcpServers: [
        { name: 'my-mcp', command: 'node', args: ['-v'], envVars: [], roles: [AgentRole.Developer], tools: ['read_only_probe'], required: true },
      ],
      pipeline: ['dev', 'claude', 'dsh'],
    });
    await app.automationService.configure(settings);
    const task = await app.taskService.createTask({ title: 'No side effects preflight', status: TaskStatus.Ready });
    await app.taskService.attachPlan({ id: task.id, planContent: 'Plan' });

    const observedActions: Array<{ action: ProjectAction; runner?: string; mcpName?: string }> = [];
    const timer = setInterval(async () => {
      const req = await projects.poll('worker-1', 'win32');
      if (!req || !req.token) return;
      observedActions.push({ action: req.action, runner: req.catalog?.runner, mcpName: req.mcp?.name });
      if (req.action === ProjectAction.Models) {
        await projects.complete(req.id, req.token, { path: req.path, models: [{ id: 'gpt-5', label: 'GPT-5' }] });
      } else if (req.action === ProjectAction.ProbeMcp) {
        await projects.complete(req.id, req.token, { path: req.path, mcpTools: ['read_only_probe'] });
      }
    }, 10);

    try {
      const report = await app.automationService.launchPreflight(task.id, undefined, {
        probeTimeoutMs: 2000,
        pollIntervalMs: 10,
      });

      assert.equal(report.ok, true);
      assert.equal(report.status, 'warning');
      // Only read-only Models (for Codex) and ProbeMcp (discovery only) were dispatched
      assert.deepEqual(
        observedActions.map(a => a.action).sort(),
        [ProjectAction.Models, ProjectAction.ProbeMcp].sort(),
      );
      assert.equal(observedActions.filter(a => a.action === ProjectAction.Models).length, 1);
      assert.equal(observedActions.find(a => a.action === ProjectAction.Models)?.runner, RunnerId.Codex);
      // ClaudeCode and DeepSeekHarness marked unverified with MODEL_UNVERIFIED warning
      assert.equal(report.profiles.find(p => p.id === 'claude')?.status, 'unverified');
      assert.equal(report.profiles.find(p => p.id === 'dsh')?.status, 'unverified');
      assert.equal(report.issues.filter(i => i.code === 'MODEL_UNVERIFIED' && i.severity === 'warning').length, 2);
      // No runs created and task state untouched
      assert.equal((await app.automationService.list(task.id)).length, 0);
      assert.equal((await app.taskService.getTaskCard(task.id)).status, TaskStatus.Ready);
    } finally {
      clearInterval(timer);
    }
  } finally {
    await app.close();
  }
});

test('SAT-164: worker disconnect during MCP probe returns fast with WORKER_OFFLINE warning and unverified MCP', async () => {
  const { close, projects } = await createProjects();
  try {
    await projects.poll('worker-1', 'win32');
    let online = true;
    const origStatus = projects.status.bind(projects);
    projects.status = async () => ({ ...(await origStatus()), online });

    const settings = makeSettings({
      agents: [
        { id: 'dsh', name: 'DSH', role: AgentRole.Developer, runner: RunnerId.DeepSeekHarness, model: 'deepseek/chat', connectionId: 'dsh-native', instructions: '' },
      ],
      connections: [
        { id: 'dsh-native', label: 'DSH', kind: ProviderKind.Native, supportsImages: false },
      ],
      mcpServers: [
        { name: 'slow-mcp', command: 'node', args: ['-v'], envVars: [], tools: ['tool_x'], required: true },
      ],
      pipeline: ['dsh'],
    });

    setTimeout(() => { online = false; }, 25);
    const started = Date.now();
    const report = await runLaunchPreflight({
      task: makeTask({ plan: { attachmentId: 1, name: 'p.md', version: 1, content: 'p', sourcePath: null, createdAt: '2026-12-13T00:00:00.000Z' } }),
      settings,
      now: '2026-12-13T00:00:00.000Z',
      projects,
      probeTimeoutMs: 5000,
      pollIntervalMs: 10,
    });
    const elapsed = Date.now() - started;

    assert.ok(elapsed < 1000, `expected fast return on MCP probe disconnect, took ${elapsed}ms`);
    assert.equal(report.ok, true);
    assert.equal(report.status, 'warning');
    assert.equal(report.workerOnline, false);
    assert.ok(report.issues.some(i => i.code === 'WORKER_OFFLINE' && i.severity === 'warning'));
    assert.equal(report.requiredMcps[0]?.status, 'unverified');
  } finally {
    await close();
  }
});

test('SAT-164: offline worker blocks missing connection and invalid static config errors', async () => {
  const { close, projects } = await createProjects();
  try {
    const settings = makeSettings({
      agents: [
        { id: 'dev', name: 'Dev', role: AgentRole.Developer, runner: RunnerId.Codex, model: 'gpt-5', connectionId: 'non-existent-conn', instructions: '' },
      ],
      connections: [],
      pipeline: ['dev'],
    });

    const report = await runLaunchPreflight({
      task: makeTask({ plan: { attachmentId: 1, name: 'p.md', version: 1, content: 'p', sourcePath: null, createdAt: '2026-12-13T00:00:00.000Z' } }),
      settings,
      now: '2026-12-13T00:00:00.000Z',
      projects,
    });

    assert.equal(report.ok, false);
    assert.equal(report.status, 'error');
    assert.equal(report.workerOnline, false);
    assert.ok(report.issues.some(i => i.severity === 'error'));
  } finally {
    await close();
  }
});


test('SAT-168: start preflight defers MCP on downstream stages until the analyst has selected them', async () => {
  const settings = makeSettings({
    agents: [
      { id: 'a', role: AgentRole.Analyst, runner: RunnerId.Codex, model: 'gpt-5', connectionId: 'native', instructions: '' },
      { id: 'd', role: AgentRole.Developer, runner: RunnerId.Codex, model: 'gpt-5', connectionId: 'native', instructions: '' },
    ],
    pipeline: ['a', 'd'],
    connections: [{ id: 'native', label: 'Codex', kind: ProviderKind.Native, supportsImages: false }],
    mcpServers: [
      { name: 'playwright', command: 'npx', args: [], envVars: [], tools: ['snapshot'], roles: [AgentRole.Developer] },
      { name: 'project-api', command: 'node', args: [], envVars: [], tools: ['get'], roles: [AgentRole.Developer], required: true },
    ],
  });
  const report = await runLaunchPreflight({
    task: makeTask(), settings, now: '2026-12-18T09:00:00Z', skipWorkerProbes: true,
  });
  assert.equal(report.ok, true);
  assert.deepEqual(report.requiredMcps, []);
});
