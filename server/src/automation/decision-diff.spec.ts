import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_AUTOMATION_SETTINGS, RunStatus, type AgentRun } from '../../../shared/automation/contracts.js';
import { buildDecisionDiff } from '../../../shared/automation/decision-diff.js';

function makeRun(overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id: 'run-124',
    taskId: 'SAT-124',
    status: RunStatus.Review,
    stage: 0,
    revision: 0,
    settings: structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    summary: 'Done',
    workerId: null,
    leaseToken: null,
    leaseUntil: null,
    branch: 'agent/sat-124',
    commitSha: 'abc1234',
    createdAt: '2026-12-13T10:00:00.000Z',
    updatedAt: '2026-12-13T10:05:00.000Z',
    ...overrides,
  };
}

const SAMPLE_DIFF = `diff --git a/shared/automation/contracts.ts b/shared/automation/contracts.ts
--- a/shared/automation/contracts.ts
+++ b/shared/automation/contracts.ts
@@ -1,2 +1,4 @@
+export interface Foo { id: string; }
+export type Bar = 'a' | 'b';
diff --git a/server/src/api/routes/automation.routes.ts b/server/src/api/routes/automation.routes.ts
--- a/server/src/api/routes/automation.routes.ts
+++ b/server/src/api/routes/automation.routes.ts
@@ -10,1 +10,2 @@
+router.get('/api/test', () => {});
diff --git a/server/src/automation/service.ts b/server/src/automation/service.ts
--- a/server/src/automation/service.ts
+++ b/server/src/automation/service.ts
@@ -5,1 +5,2 @@
-old();
+next();
diff --git a/server/src/automation/service.spec.ts b/server/src/automation/service.spec.ts
--- a/server/src/automation/service.spec.ts
+++ b/server/src/automation/service.spec.ts
@@ -1,1 +1,3 @@
+test('ok', () => {});
+test('ok2', () => {});
diff --git a/web/src/styles.scss b/web/src/styles.scss
--- a/web/src/styles.scss
+++ b/web/src/styles.scss
@@ -1,1 +1,2 @@
+.foo { color: red; }
`;

test('SAT-124: classifies diff into 3 layers and collapses mechanics when checks are green', () => {
  const run = makeRun({
    workflowState: {
      activeNodeId: null,
      status: 'completed',
      startedAt: '2026-12-13T10:00:00.000Z',
      trace: [
        {
          nodeId: 'n-check',
          kind: 'check',
          label: 'Tests',
          enteredAt: '2026-12-13T10:04:00.000Z',
          completedAt: '2026-12-13T10:05:00.000Z',
          outcome: 'pass',
          checkEvidence: [{ command: 'npm', args: ['test'], exitCode: 0, commitSha: 'abc1234' }],
        } as unknown as NonNullable<AgentRun['workflowState']>['trace'][number],
      ],
    } as unknown as AgentRun['workflowState'],
  });

  const report = buildDecisionDiff({ run, diffText: SAMPLE_DIFF, requiresManualTest: false });
  assert.equal(report.diffAvailable, true);
  assert.deepEqual(
    report.layer1Decisions.contractsAndRoutes.map(f => f.path),
    ['shared/automation/contracts.ts', 'server/src/api/routes/automation.routes.ts'],
  );
  assert.deepEqual(report.layer1Decisions.logicFiles.map(f => f.path), ['server/src/automation/service.ts']);
  assert.equal(report.layer1Decisions.totalChangedLines, 5);
  assert.equal(report.layer2Evidence.missingChecks, false);
  assert.equal(report.layer2Evidence.checks.length, 1);
  assert.equal(report.layer2Evidence.checks[0].passed, true);
  assert.deepEqual(report.layer3Mechanics.files.map(f => f.path), ['server/src/automation/service.spec.ts', 'web/src/styles.scss']);
  assert.equal(report.layer3Mechanics.collapsedByDefault, true);
});

test('SAT-124: flags missing checks and manual verification items, keeping mechanics expanded', () => {
  const run = makeRun();
  const report = buildDecisionDiff({ run, diffText: SAMPLE_DIFF, requiresManualTest: true });
  assert.equal(report.layer2Evidence.missingChecks, true);
  assert.equal(report.layer2Evidence.manualItems.length, 2);
  assert.equal(report.layer3Mechanics.collapsedByDefault, false);
});
