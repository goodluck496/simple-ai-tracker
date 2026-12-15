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
import { runLaunchPreflight } from './launch-preflight.js';
import type { ProjectRequests } from './project-requests.js';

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

function createProjects(): { close: () => void; projects: ProjectRequests } {
  const app = createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  return { close: () => app.close(), projects: app.automationService.projects };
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
  const { close, projects } = createProjects();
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
    close();
  }
});

test('SAT-104: online worker verifies model catalog and required MCP tools, deduplicating requests', async () => {
  const { close, projects } = createProjects();
  try {
    // Mark worker online
    projects.poll('worker-1', 'win32');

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
    const timer = setInterval(() => {
      const req = projects.poll('worker-1', 'win32');
      if (!req || !req.token) return;
      handledActions.push(req.action);
      if (req.action === ProjectAction.Models) {
        projects.complete(req.id, req.token, { path: req.path, models: [{ id: 'gpt-5', label: 'GPT-5' }] });
      } else if (req.action === ProjectAction.ProbeMcp) {
        projects.complete(req.id, req.token, { path: req.path, mcpTools: ['tool_a'] });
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
    close();
  }
});

test('SAT-104: online worker probe timeout produces error', async () => {
  const { close, projects } = createProjects();
  try {
    projects.poll('worker-1', 'win32');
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
    assert.ok(report.issues.some(i => i.code === 'MCP_PROBE_TIMEOUT' && i.severity === 'error'));
  } finally {
    close();
  }
});
