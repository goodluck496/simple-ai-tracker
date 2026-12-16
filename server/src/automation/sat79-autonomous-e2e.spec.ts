import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { PreflightChecker } from './preflight.js';
import {
  AGENT_ROLES,
  AgentRole,
  AgentVerdict,
  DEFAULT_AUTOMATION_SETTINGS,
  MergePolicy,
  ProviderKind,
  RunStatus,
} from '../../../shared/automation/contracts.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import { AgentPlaybooks } from '../../../shared/automation/agent-playbooks.js';
import {
  WorkflowEdgeTrigger,
  WorkflowNodeKind,
  WorkflowNodeStatus,
  type WorkflowGraph,
} from '../../../shared/automation/workflow-graph.js';

function createAutonomousSettings(workflowGraph?: WorkflowGraph) {
  return {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    repositoryPath: '/fixture',
    mergePolicy: MergePolicy.Local,
    connections: [{ id: 'n', label: 'Native', kind: ProviderKind.Native, supportsImages: true, isLocal: true }],
    agents: AGENT_ROLES.map(role => ({
      id: role,
      role,
      runner: 'codex' as const,
      connectionId: 'n',
      model: 'fixture',
      instructions: '',
    })),
    pipeline: ['developer', 'reviewer'],
    checks: [{ command: 'npm', args: ['test'] }],
    autoMergeTrusted: true,
    autoEnqueue: {
      enabled: true,
      onReady: true,
      onUnblocked: true,
      triggerTag: 'auto',
      maxActiveRuns: 2,
    },
    ...(workflowGraph ? { workflowGraph } : {}),
  };
}

describe('SAT-79: Live micro-graph progress, MCP preflight, and full autonomous E2E cycle', () => {
  it('PreflightChecker validates stdio commands, env vars, HTTP reachability, and repository path', async () => {
    const broken = await PreflightChecker.check({
      role: AgentRole.Developer,
      repositoryPath: '/definitely-does-not-exist-sat-79',
      checkRepoPath: true,
      env: {},
      commandExists: cmd => cmd === 'node',
      probeUrl: async url => url.includes('healthy'),
      mcpServers: [
        { name: 'missing-cli', command: 'nonexistent-mcp-bin', args: [], envVars: ['API_KEY'], roles: [AgentRole.Developer], tools: ['t1'] },
        { name: 'dead-http', url: 'http://127.0.0.1:9999/mcp', bearerTokenEnvVar: 'MCP_TOKEN', roles: [AgentRole.Developer], tools: ['t2'] },
        { name: 'ok-stdio', command: 'node', args: ['server.js'], envVars: [], roles: [AgentRole.Developer], tools: ['t3'] },
        { name: 'other-role', command: 'missing-other', args: [], envVars: [], roles: [AgentRole.Designer], tools: ['t4'] },
      ],
    });

    assert.equal(broken.ok, false);
    assert.equal(broken.checkedServers, 3, 'Should ignore MCP servers restricted to other roles');
    assert.ok(broken.issues.some(i => i.code === 'REPO_MISSING'));
    assert.ok(broken.issues.some(i => i.code === 'MCP_COMMAND_MISSING' && i.target === 'missing-cli'));
    assert.ok(broken.issues.some(i => i.code === 'MCP_ENV_MISSING' && i.target === 'missing-cli'));
    assert.ok(broken.issues.some(i => i.code === 'MCP_UNREACHABLE' && i.target === 'dead-http'));

    const healthy = await PreflightChecker.check({
      role: AgentRole.Developer,
      env: { API_KEY: 'secret' },
      commandExists: () => true,
      probeUrl: async () => true,
      mcpServers: [
        { name: 'ok-stdio', command: 'node', args: ['server.js'], envVars: ['API_KEY'], roles: [AgentRole.Developer], tools: ['t1'] },
        { name: 'ok-http', url: 'http://127.0.0.1:4100/mcp', roles: [AgentRole.Developer], tools: ['t2'] },
      ],
    });

    assert.equal(healthy.ok, true);
    assert.equal(healthy.issues.length, 0);
  });

  it('Full autonomous E2E: autoEnqueue -> claim -> live micro-graph checkpoints -> StageAudit -> autoMergeTrusted -> metrics', async () => {
    const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
    try {
      const devPlaybook = AgentPlaybooks.defaultForRole(AgentRole.Developer, 'developer');
      const graph: WorkflowGraph = {
        version: 1,
        id: 'e2e-auto-graph',
        name: 'Автономный E2E граф',
        entryNodeId: 'stage-1',
        nodes: [
          { id: 'stage-1', kind: WorkflowNodeKind.Agent, label: 'Разработчик', profileId: 'developer', role: AgentRole.Developer, accessMode: 'write', subGraph: devPlaybook },
          { id: 'check-1', kind: WorkflowNodeKind.Check, label: 'Тесты', commands: [{ command: 'npm', args: ['test'] }] },
          { id: 'stage-2', kind: WorkflowNodeKind.Agent, label: 'Ревьюер', profileId: 'reviewer', role: AgentRole.Reviewer, accessMode: 'read-only' },
        ],
        edges: [
          { id: 'e-1c', from: 'stage-1', to: 'check-1', on: WorkflowEdgeTrigger.Pass },
          { id: 'e-c2', from: 'check-1', to: 'stage-2', on: WorkflowEdgeTrigger.Pass },
        ],
      };

      await app.automationService.configure(createAutonomousSettings(graph));

      // 1. Create trusted task with triggerTag 'auto' and multi-step WorkOrder plan
      const task = await app.taskService.createTask({
        title: 'Автономная E2E задача',
        tags: ['auto'],
        trustedExecution: true,
        requiresManualTest: false,
        actor: 'user',
      });
      const planMarkdown = [
        '## WorkOrder',
        '1. [S1] Подготовить модель данных',
        '2. [S2] Реализовать сервис и эндпоинт',
        '3. [S3] Написать автотесты',
      ].join('\n');
      await app.taskService.attachPlan({ id: task.id, planContent: planMarkdown, summary: 'Пошаговый план', actor: 'agent' });
      await app.taskService.setStatus({ id: task.id, status: TaskStatus.Ready, actor: 'user' });

      // 2. Verify autoEnqueue automatically queued the task
      const queued = (await app.automationService.list()).filter(r => r.taskId === task.id);
      assert.equal(queued.length, 1, 'Task with tag "auto" in Ready status should auto-enqueue');

      // 3. Worker claims and begins Developer stage
      const claimed = (await app.automationService.claim('e2e-worker'))!;
      assert.ok(claimed && claimed.leaseToken);
      const attemptId = await app.automationService.beginStage(claimed.id, claimed.leaseToken);

      const afterBegin = (await app.automationService.detail(claimed.id)).run;
      assert.ok(afterBegin.workflowState?.activeSubNodeId, 'beginStage must initialize activeSubNodeId');

      // 4. Live micro-graph checkpoint updates as agent completes steps S1 and S2
      const key = createHash('sha256').update('e2e-stage-key').digest('hex');
      await app.automationService.checkpoint(claimed.id, claimed.leaseToken, attemptId, {
        key,
        note: {
          summary: 'Шаг S1 выполнен',
          completedSteps: ['S1'],
          files: ['server/src/example.ts'],
          checks: [],
        },
      });
      const afterCp1 = (await app.automationService.detail(claimed.id)).run;
      assert.ok(afterCp1.workflowState?.subTrace?.some(t => t.status === WorkflowNodeStatus.Passed));
      const subNodeAfterS1 = afterCp1.workflowState?.activeSubNodeId;

      await app.automationService.checkpoint(claimed.id, claimed.leaseToken, attemptId, {
        key,
        note: {
          summary: 'Шаги S1 и S2 выполнены',
          completedSteps: ['S1', 'S2'],
          files: ['server/src/example.ts'],
          checks: ['npm test'],
        },
      });
      const afterCp2 = (await app.automationService.detail(claimed.id)).run;
      assert.notEqual(afterCp2.workflowState?.activeSubNodeId, subNodeAfterS1, 'activeSubNodeId should advance after completing S2');
      assert.ok((afterCp2.workflowState?.subNodeProgressPercent ?? 0) >= (afterCp1.workflowState?.subNodeProgressPercent ?? 0));

      // 5. StageAudit persisted into SQLite (same path as MCP tracker_automation_stage_audit)
      await app.automationService.recordStageAudit({
        id: attemptId,
        runId: claimed.id,
        taskId: task.id,
        stage: 0,
        role: AgentRole.Developer,
        model: 'fixture',
        at: new Date().toISOString(),
        repeatedReads: 0,
        repeatedChecks: 0,
        inputGrowth: 1.1,
        elapsedMs: 1200,
      });

      // 6. Complete Developer -> Reviewer -> AutoMergeTrusted -> Merged
      const sha = 'c'.repeat(40);
      const dev = await app.automationService.completeWorkerStage([
        claimed.id, claimed.leaseToken, { verdict: AgentVerdict.Pass, summary: 'Dev done' }, `sat/${claimed.id}`, sha,
      ], [{ nodeId: 'check-1', trigger: WorkflowEdgeTrigger.Pass, summary: 'Fixture checks passed' }]);
      assert.ok(!('workflowNode' in dev));
      await app.automationService.beginStage(claimed.id, claimed.leaseToken);
      const afterRev = await app.automationService.completeStage(claimed.id, claimed.leaseToken, { verdict: AgentVerdict.Pass, summary: 'Review ok' }, `sat/${claimed.id}`, sha);
      assert.equal(afterRev.status, RunStatus.Integrating, 'Trusted task without manual tests should auto-transition to Integrating');

      await app.automationService.integration(claimed.id, claimed.leaseToken, {
        state: 'publishing',
        targetBranch: 'main',
        sourceSha: sha,
        baseSha: 'e'.repeat(40),
        candidateSha: 'd'.repeat(40),
        worktreePath: '/fixture/.sat-wt',
        attempt: 1,
      });
      await app.automationService.merged(claimed.id, claimed.leaseToken);
      const merged = (await app.automationService.detail(claimed.id)).run;
      assert.equal(merged.status, RunStatus.Merged);
      assert.equal(merged.workflowState?.nodeStatus, WorkflowNodeStatus.Passed);
      assert.equal(merged.workflowState?.nodeProgressPercent, 100);

      // 7. Verify telemetry & versioned metrics
      const metrics = await app.automationService.metrics();
      assert.ok(metrics.byWorkflowVersion && metrics.byWorkflowVersion.length >= 1, 'Metrics must include workflowVersion breakdown');
      assert.equal(metrics.byWorkflowVersion[0].runs, 1);
      assert.equal(metrics.byWorkflowVersion[0].acceptedTasks, 1);
      assert.equal(metrics.byWorkflowVersion[0].failures, 0);
      assert.ok((metrics.stageAudit?.totalAudits ?? 0) >= 1, 'StageAudit must be reflected in metrics');
    } finally {
      await app.close();
    }
  });
});
