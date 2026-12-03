import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGENT_ROLES,
  AgentRole,
  DEFAULT_AUTOMATION_SETTINGS,
  RunStatus,
  type AgentRun,
} from '../../../shared/automation/contracts.js';
import {
  WorkflowEdgeTrigger,
  WorkflowHumanKind,
  WorkflowNodeKind,
  type WorkflowGraph,
} from '../../../shared/automation/workflow-graph.js';
import { WorkflowNodeContext } from '../../../shared/automation/workflow-prompt.js';

function makeRun(workflowGraph?: WorkflowGraph): AgentRun {
  const settings = {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    repositoryPath: '/fixture',
    connections: [{ id: 'n', label: 'Native', kind: 'native' as const, supportsImages: true }],
    agents: AGENT_ROLES.map(role => ({ id: role, role, runner: 'codex' as const, connectionId: 'n', model: 'fixture', instructions: '' })),
    pipeline: ['developer'],
    checks: [{ command: 'npm', args: ['test'] }],
    mcpServers: [
      { name: 'tracker', transport: 'stdio' as const, command: 'node', args: ['mcp.mjs'], envVars: [], roles: [AgentRole.Developer], tools: ['get_task'] },
      { name: 'playwright', transport: 'stdio' as const, command: 'npx', args: ['pw'], envVars: [], roles: [AgentRole.Developer], tools: ['snap'] },
    ],
    ...(workflowGraph ? { workflowGraph } : {}),
  };
  return {
    id: 'run-1',
    taskId: 'SAT-1',
    status: RunStatus.Running,
    stage: 0,
    revision: 0,
    workerId: 'w1',
    leaseToken: 'tok',
    leaseUntil: '2099-01-01T00:00:00Z',
    settings,
    createdAt: '2026-12-04T00:00:00Z',
    updatedAt: '2026-12-04T00:00:00Z',
    branch: 'sat/run-1',
    commitSha: null,
    summary: '',
  };
}

test('SAT-74: WorkflowNodeContext resolves node prompt, micro-graph playbook, MCP/skill filters, maxToolCalls and check commands', () => {
  const customGraph: WorkflowGraph = {
    version: 1,
    id: 'custom-worker',
    name: 'Кастомный граф',
    entryNodeId: 'dev-node',
    nodes: [
      {
        id: 'dev-node',
        kind: WorkflowNodeKind.Agent,
        label: 'Разработчик API',
        description: 'Сначала напиши unit-тест, затем реализацию по TDD.',
        profileId: 'developer',
        role: AgentRole.Developer,
        accessMode: 'write',
        mcpServers: ['tracker'],
        skillIds: ['tdd-skill'],
        maxToolCalls: 25,
        subGraph: {
          version: 1,
          id: 'sub-dev',
          name: 'TDD Playbook',
          entryNodeId: 's1',
          nodes: [
            { id: 's1', kind: WorkflowNodeKind.Agent, label: 'Написать падающий тест', description: 'Создать spec', profileId: 'developer', role: AgentRole.Developer, accessMode: 'write' },
            { id: 's2', kind: WorkflowNodeKind.Agent, label: 'Реализовать фичу', profileId: 'developer', role: AgentRole.Developer, accessMode: 'write' },
          ],
          edges: [{ id: 'se1', from: 's1', to: 's2', on: WorkflowEdgeTrigger.Pass }],
        },
      },
      {
        id: 'chk-node',
        kind: WorkflowNodeKind.Check,
        label: 'Узкие проверки',
        commands: [{ command: 'npm', args: ['run', 'typecheck'] }],
      },
      {
        id: 'rev-node',
        kind: WorkflowNodeKind.Human,
        label: 'Приёмка',
        humanKind: WorkflowHumanKind.Review,
      },
    ],
    edges: [
      { id: 'e1', from: 'dev-node', to: 'chk-node', on: WorkflowEdgeTrigger.Pass },
      { id: 'e2', from: 'chk-node', to: 'rev-node', on: WorkflowEdgeTrigger.Pass },
    ],
  };

  const run = makeRun(customGraph);
  const ctx = WorkflowNodeContext.resolveForStage(run);
  assert.ok(ctx);
  assert.equal(ctx.nodeId, 'dev-node');
  assert.equal(ctx.nodeInstructions, 'Сначала напиши unit-тест, затем реализацию по TDD.');
  assert.deepEqual(ctx.mcpServers, ['tracker']);
  assert.deepEqual(ctx.skillIds, ['tdd-skill']);
  assert.equal(ctx.maxToolCalls, 25);
  assert.deepEqual(ctx.checkCommands, [{ command: 'npm', args: ['run', 'typecheck'] }]);
  assert.equal(ctx.playbookSteps.length, 2);
  assert.equal(ctx.playbookSteps[0].label, 'Написать падающий тест');

  const filteredMcp = WorkflowNodeContext.filterMcp(run.settings.mcpServers, ctx.mcpServers);
  assert.equal(filteredMcp?.length, 1);
  assert.equal(filteredMcp?.[0].name, 'tracker');

  const promptBlock = WorkflowNodeContext.formatPromptSection(ctx);
  assert.match(promptBlock, /Сначала напиши unit-тест/);
  assert.match(promptBlock, /1\. Написать падающий тест — Создать spec/);
  assert.match(promptBlock, /2\. Реализовать фичу/);
});
