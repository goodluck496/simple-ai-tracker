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
import { McpSelection } from '../../../shared/automation/mcp-selection.js';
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


test('SAT-168: an analyst selects only allowed MCP for the consuming stage', () => {
  const graph: WorkflowGraph = {
    version: 1, id: 'selection', name: 'MCP selection', entryNodeId: 'analyst',
    nodes: [
      { id: 'analyst', kind: WorkflowNodeKind.Agent, role: AgentRole.Analyst, profileId: 'analyst', label: 'Analyst', accessMode: 'read-only' },
      { id: 'dev', kind: WorkflowNodeKind.Agent, role: AgentRole.Developer, profileId: 'developer', label: 'Developer', accessMode: 'write' },
    ],
    edges: [{ id: 'pass', from: 'analyst', to: 'dev', on: WorkflowEdgeTrigger.Pass }],
  };
  const { settings } = makeRun(graph);
  settings.pipeline = ['analyst', 'developer'];
  const owner = McpSelection.ownerStage(settings, graph);
  assert.equal(owner?.role, AgentRole.Analyst);
  const context = {
    settings, graph, owner: owner!, requirementsKey: 'v1', graphVersion: 'g1', now: '2026-12-18T09:00:00Z',
  };
  const empty = McpSelection.parse({ version: 1, stages: [] }, context);
  assert.equal(empty.modelResult, 'empty');
  assert.deepEqual(McpSelection.effective(settings.mcpServers, empty, 1).servers, []);
  assert.equal(McpSelection.parse(undefined, context).modelResult, 'missing');

  const picked = McpSelection.parse({
    version: 1,
    stages: [{ stage: 1, reason: 'UI acceptance', servers: [
      { name: 'playwright', tools: ['snap', 'unknown_tool'], reason: 'Screenshot' },
      { name: 'unknown_mcp', reason: 'Not allowed' },
    ] }],
  }, context);
  assert.equal(picked.ignored.length, 2);
  const resumed = JSON.parse(JSON.stringify(picked));
  const effective = McpSelection.effective(settings.mcpServers, resumed, 1);
  assert.deepEqual(effective.servers?.map(server => [server.name, server.tools]), [['playwright', ['snap']]]);
  assert.equal(effective.reasons.playwright, 'Screenshot');
  assert.equal(McpSelection.effective(settings.mcpServers, undefined, 1).servers?.length, 2);
});
