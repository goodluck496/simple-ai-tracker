import assert from 'node:assert/strict';
import test from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import {
  AGENT_ROLES,
  AgentVerdict,
  DEFAULT_AUTOMATION_SETTINGS,
} from '../../../shared/automation/contracts.js';
import { WORKFLOW_PRESETS } from '../../../shared/automation/workflow-migration.js';
import { WorkflowGraphValidator } from '../../../shared/automation/workflow-validator.js';
import { ImprovementService } from './improvement-service.js';

function baseSettings() {
  return {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    repositoryPath: '/fixture',
    connections: [{ id: 'n', label: 'Native', kind: 'native' as const, supportsImages: true }],
    agents: AGENT_ROLES.map(role => ({ id: role, role, runner: 'codex' as const, connectionId: 'n', model: 'fixture', instructions: '' })),
    pipeline: ['developer', 'reviewer'],
    checks: [{ command: 'npm', args: ['test'] }],
  };
}

test('SAT-72: collectMetrics breaks down technical and acceptance stats by workflowVersion and emits proposals', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const s1 = await app.automationService.configure(baseSettings());
    const t1 = await app.taskService.createTask({ title: 'Run on workflow v1' });
    await app.taskService.attachPlan({ id: t1.id, planContent: '# Plan 1', actor: 'agent' });
    const r1 = await app.automationService.enqueue(t1.id, { ...s1, pipeline: ['developer'] }, false);
    const o1 = (await app.automationService.claim('w1'))!;
    await app.automationService.beginStage(r1.id, o1.leaseToken!);
    await app.automationService.fail(r1.id, o1.leaseToken!, 'Repeated crash');

    const t2 = await app.taskService.createTask({ title: 'Run 2 on workflow v1' });
    await app.taskService.attachPlan({ id: t2.id, planContent: '# Plan 2', actor: 'agent' });
    const r2 = await app.automationService.enqueue(t2.id, { ...s1, pipeline: ['developer'] }, false);
    const o2 = (await app.automationService.claim('w1'))!;
    await app.automationService.beginStage(r2.id, o2.leaseToken!);
    await app.automationService.fail(r2.id, o2.leaseToken!, 'Repeated crash');

    // Second workflow version (developer + reviewer)
    const t3 = await app.taskService.createTask({ title: 'Run on workflow v2' });
    await app.taskService.attachPlan({ id: t3.id, planContent: '# Plan 3', actor: 'agent' });
    const r3 = await app.automationService.enqueue(t3.id, { ...s1, pipeline: ['developer', 'reviewer'] }, false);
    const o3 = (await app.automationService.claim('w1'))!;
    await app.automationService.beginStage(r3.id, o3.leaseToken!);
    await app.automationService.completeStage(r3.id, o3.leaseToken!, { verdict: AgentVerdict.Pass, summary: 'Dev ok' }, `sat/${r3.id}`, 'a'.repeat(40));

    const metrics = await app.automationService.metrics();
    assert.ok((metrics.byWorkflowVersion?.length ?? 0) >= 2, 'Metrics must group by distinct workflowVersion');
    assert.ok(metrics.proposals?.some(p => p.kind === 'code_fix'), 'Repeated failures must generate code_fix proposal');
  } finally {
    await app.close();
  }
});

test('SAT-72: ImprovementService.generateProposals produces code_fix, workflow_tweak and skill_update', () => {
  const proposals = ImprovementService.generateProposals(
    [
      { id: '1:1', runId: '1', eventId: 1, taskId: 'SAT-1', at: '2026-12-03T00:00:00Z', phase: 'checks', role: 'tester', fact: 'npm test failed', reviewState: 'new', technicalRejection: true },
      { id: '2:2', runId: '2', eventId: 2, taskId: 'SAT-2', at: '2026-12-03T01:00:00Z', phase: 'checks', role: 'tester', fact: 'npm test failed', reviewState: 'repeated', technicalRejection: true },
      { id: '3:3', runId: '3', eventId: 3, taskId: 'SAT-3', at: '2026-12-03T02:00:00Z', phase: 'preparing', role: 'developer', fact: 'worktree locked', reviewState: 'new' },
      { id: '4:4', runId: '4', eventId: 4, taskId: 'SAT-4', at: '2026-12-03T03:00:00Z', phase: 'preparing', role: 'developer', fact: 'worktree locked', reviewState: 'repeated' },
    ],
    [
      { id: 'a1', runId: '1', taskId: 'SAT-1', stage: 0, role: 'developer', model: 'm', at: '2026-12-03T00:00:00Z', repeatedReads: 5, repeatedChecks: 2, inputGrowth: 8000, elapsedMs: 1200, findings: [{ signal: 'repeatedReads', observed: 5, suggestion: 'Использовать CodeGraph' }] },
    ],
    2,
  );
  assert.ok(proposals.some(p => p.kind === 'workflow_tweak'));
  assert.ok(proposals.some(p => p.kind === 'code_fix'));
  assert.ok(proposals.some(p => p.kind === 'skill_update'));
});

test('SAT-72: self-improvement meta-graph preset passes WorkflowGraphValidator', () => {
  const settings = baseSettings();
  const preset = WORKFLOW_PRESETS.find(p => p.id === 'self-improvement');
  assert.ok(preset, 'self-improvement preset must exist');
  const graph = preset.build(settings);
  assert.deepEqual(WorkflowGraphValidator.validate(graph, settings), []);
});
