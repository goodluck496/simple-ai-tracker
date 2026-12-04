import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WorkflowActionRunner } from './workflow-action-runner.js';
import { WorkflowEngine } from '../../../shared/automation/workflow-engine.js';
import { WorkflowGraphValidator } from '../../../shared/automation/workflow-validator.js';
import { AgentRole, AgentVerdict } from '../../../shared/automation/contracts.js';
import {
  WorkflowActionKind,
  WorkflowEdgeTrigger,
  WorkflowNodeKind,
  type ActionWorkflowNode,
  type WorkflowGraph,
} from '../../../shared/automation/workflow-graph.js';

describe('SAT-86: Deterministic function blocks (shell_command, http_request, mcp_call)', () => {
  it('WorkflowGraphValidator validates function block configs and rejects raw secrets in authTokenEnvVar', () => {
    const invalidGraph: WorkflowGraph = {
      version: 1,
      id: 'fn-invalid',
      name: 'Invalid functions',
      entryNodeId: 'sh-1',
      nodes: [
        { id: 'sh-1', kind: WorkflowNodeKind.Action, label: 'Empty Shell', action: WorkflowActionKind.ShellCommand, config: {} },
        { id: 'mcp-1', kind: WorkflowNodeKind.Action, label: 'Empty MCP', action: WorkflowActionKind.McpCall, config: { mcpServer: 'playwright' } },
        {
          id: 'http-1',
          kind: WorkflowNodeKind.Action,
          label: 'Bad HTTP',
          action: WorkflowActionKind.HttpRequest,
          config: { url: 'ftp://bad.local', authTokenEnvVar: 'Bearer raw-secret-value', timeoutSec: 999 },
        },
      ],
      edges: [
        { id: 'e1', from: 'sh-1', to: 'mcp-1', on: WorkflowEdgeTrigger.Pass },
        { id: 'e2', from: 'mcp-1', to: 'http-1', on: WorkflowEdgeTrigger.Pass },
      ],
    };

    const issues = WorkflowGraphValidator.validate(invalidGraph);
    assert.ok(issues.some(i => i.code === 'MISSING_SHELL_COMMAND'));
    assert.ok(issues.some(i => i.code === 'MISSING_MCP_TARGET'));
    assert.ok(issues.some(i => i.code === 'INVALID_HTTP_URL'));
    assert.ok(issues.some(i => i.code === 'INVALID_ACTION_ENV'));
    assert.ok(issues.some(i => i.code === 'INVALID_ACTION_TIMEOUT'));

    const validGraph: WorkflowGraph = {
      version: 1,
      id: 'fn-valid',
      name: 'Valid functions',
      entryNodeId: 'sh-1',
      nodes: [
        {
          id: 'sh-1',
          kind: WorkflowNodeKind.Action,
          label: 'Build',
          action: WorkflowActionKind.ShellCommand,
          config: { command: 'node', args: ['-v'], timeoutSec: 15, saveOutputAs: 'nodeVer' },
        },
        {
          id: 'mcp-1',
          kind: WorkflowNodeKind.Action,
          label: 'Screenshot',
          action: WorkflowActionKind.McpCall,
          config: { mcpServer: 'playwright', mcpTool: 'browser_take_screenshot', mcpArgsJson: '{"name":"{{task.id}}.png"}' },
        },
        {
          id: 'http-1',
          kind: WorkflowNodeKind.Action,
          label: 'Notify',
          action: WorkflowActionKind.HttpRequest,
          config: { url: 'https://hooks.example.com/{{task.id}}', method: 'POST', authTokenEnvVar: 'WEBHOOK_TOKEN' },
        },
      ],
      edges: [
        { id: 'e1', from: 'sh-1', to: 'mcp-1', on: WorkflowEdgeTrigger.Pass },
        { id: 'e2', from: 'mcp-1', to: 'http-1', on: WorkflowEdgeTrigger.Pass },
      ],
    };

    assert.deepEqual(WorkflowGraphValidator.validate(validGraph), []);
    const sanitized = WorkflowGraphValidator.sanitize(validGraph);
    const sanitizedHttp = sanitized.nodes.find(n => n.id === 'http-1') as ActionWorkflowNode;
    assert.equal(sanitizedHttp.config?.authTokenEnvVar, 'WEBHOOK_TOKEN');
  });

  it('WorkflowActionRunner executes shell_command with templates, captures output, and handles continueOnError', async () => {
    const vars: Record<string, string> = {};
    const node: ActionWorkflowNode = {
      id: 'sh-ok',
      kind: WorkflowNodeKind.Action,
      label: 'Echo task',
      action: WorkflowActionKind.ShellCommand,
      config: {
        command: process.execPath,
        args: ['-e', 'console.log("task=" + process.argv[1])', '{{task.id}}'],
        saveOutputAs: 'shellOut',
      },
    };
    const res = await WorkflowActionRunner.execute(node, {
      cwd: process.cwd(),
      task: { id: 'SAT-86' },
      vars,
    });
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.equal(res.trigger, WorkflowEdgeTrigger.Pass);
    assert.equal(res.output, 'task=SAT-86');
    assert.equal(vars.shellOut, 'task=SAT-86');

    const failNode: ActionWorkflowNode = {
      id: 'sh-fail',
      kind: WorkflowNodeKind.Action,
      label: 'Failing shell',
      action: WorkflowActionKind.ShellCommand,
      config: { command: process.execPath, args: ['-e', 'process.exit(2)'], continueOnError: true },
    };
    const failRes = await WorkflowActionRunner.execute(failNode, { cwd: process.cwd() });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 2);
    assert.equal(failRes.trigger, WorkflowEdgeTrigger.Pass, 'continueOnError should route along Pass edge');
  });

  it('WorkflowActionRunner executes http_request with env Bearer auth and mcp_call inside WorkflowEngine.executeGraph', async () => {
    let capturedAuth = '';
    let capturedBody = '';
    let capturedMcp: { server: string; tool: string; args: Record<string, unknown> } | null = null;
    const vars: Record<string, string> = {};

    const graph: WorkflowGraph = {
      version: 1,
      id: 'fn-pipeline',
      name: 'Agent + Functions',
      entryNodeId: 'agent-dev',
      nodes: [
        { id: 'agent-dev', kind: WorkflowNodeKind.Agent, label: 'Dev', profileId: 'dev', role: AgentRole.Developer, accessMode: 'write' },
        {
          id: 'fn-mcp',
          kind: WorkflowNodeKind.Action,
          label: 'Playwright Snap',
          action: WorkflowActionKind.McpCall,
          config: { mcpServer: 'playwright', mcpTool: 'browser_snapshot', mcpArgsJson: '{"task":"{{task.id}}"}', saveOutputAs: 'snap' },
        },
        {
          id: 'fn-http',
          kind: WorkflowNodeKind.Action,
          label: 'Notify Telegram',
          action: WorkflowActionKind.HttpRequest,
          config: {
            url: 'https://notify.example.local/hook',
            method: 'POST',
            authTokenEnvVar: 'NOTIFY_SECRET',
            bodyTemplate: '{"task":"{{task.id}}","branch":"{{run.branch}}","snap":"{{vars.snap}}"}',
          },
        },
      ],
      edges: [
        { id: 'e1', from: 'agent-dev', to: 'fn-mcp', on: WorkflowEdgeTrigger.Pass },
        { id: 'e2', from: 'fn-mcp', to: 'fn-http', on: WorkflowEdgeTrigger.Pass },
      ],
    };

    const runResult = await WorkflowEngine.executeGraph(graph, {
      runAgent: async () => ({ trigger: WorkflowEdgeTrigger.Pass, verdict: AgentVerdict.Pass, summary: 'Dev done' }),
      runAction: async node => {
        const res = await WorkflowActionRunner.execute(node, {
          cwd: process.cwd(),
          task: { id: 'SAT-86' },
          run: { id: 'r1', branch: 'sat/fn-test', commitSha: 'a'.repeat(40) },
          vars,
          env: { NOTIFY_SECRET: 'tok-999' },
          invokeMcp: async (server, tool, args) => {
            capturedMcp = { server, tool, args };
            return 'snap-ok';
          },
          fetchImpl: (async (_url: unknown, init?: RequestInit) => {
            const headers = (init?.headers ?? {}) as Record<string, string>;
            capturedAuth = headers['Authorization'] ?? '';
            capturedBody = String(init?.body ?? '');
            return new Response('{"delivered":true}', { status: 200 });
          }) as typeof fetch,
        });
        return { trigger: res.trigger, summary: res.summary };
      },
    });

    assert.equal(runResult.outcome, 'completed');
    assert.deepEqual(capturedMcp, { server: 'playwright', tool: 'browser_snapshot', args: { task: 'SAT-86' } });
    assert.equal(capturedAuth, 'Bearer tok-999');
    assert.equal(capturedBody, '{"task":"SAT-86","branch":"sat/fn-test","snap":"snap-ok"}');
  });
});
