import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createContainer } from '../../bootstrap/container.js';
import { SilentLogger } from '../../core/logger.js';
import { TrackerToolRegistry } from '../../mcp/tools.js';
import { ProcessExecutor } from '../runners/process-executor.js';
import { AgentRunnerRegistry } from '../runners/registry.js';
import { PipelineWorker } from './pipeline-worker.js';
import { DEFAULT_AUTOMATION_SETTINGS, RunStatus, type AgentJob, type AgentRole } from '../../../../shared/automation/contracts.js';
import { Decomposition } from '../../../../shared/automation/decomposition.js';
import { FeaturePlanning } from '../feature-planning.js';

test('decomposition rejects missing plans, unknown dependencies, duplicates and cycles', () => {
  const a = { key: 'A', title: 'A', description: 'First', plan: '1. Implement A', dependsOn: [] as string[] };
  const b = { ...a, key: 'B', dependsOn: ['A'] };
  assert.deepEqual(Decomposition.validate([b, a]).map(t => t.key), ['A', 'B']);
  for (const parts of [[a], [a, a], [a, { ...b, plan: '' }], [a, { ...b, dependsOn: ['missing'] }], [{ ...a, dependsOn: ['B'] }, b]]) assert.throws(() => Decomposition.validate(parts));
  assert.throws(() => Decomposition.validate(Array.from({ length: 13 }, (_, i) => ({ ...a, key: `T${i}` })), { mode: 'legacy' }));
});

test('Task DAG executes parallel branches A||B concurrently in separate worktrees, blocks C until both merge, handles retry and restart idempotently', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sat-dag-'));
  const repo = path.join(root, 'r');
  await mkdir(repo);
  const executor = new ProcessExecutor();
  const git = (args: string[], cwd = repo) => executor.run({ command: 'git', args, cwd, signal: AbortSignal.timeout(30000) });
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  let bDevAttempts = 0;
  let finalReviewerCalls = 0;
  let activeParallel = 0;
  let maxObservedParallel = 0;
  const worktreesByNode = new Map<string, string>();
  let releaseBarrier!: () => void;
  const bothStarted = new Promise<void>(resolve => { releaseBarrier = resolve; });
  let startedCount = 0;

  try {
    await git(['init', '-b', 'main']);
    await git(['config', 'user.email', 'fixture@example.invalid']);
    await git(['config', 'user.name', 'Fixture']);
    await writeFile(path.join(repo, 'base.txt'), 'base');
    await git(['add', '.']);
    await git(['commit', '-m', 'initial']);

    const roles: AgentRole[] = ['router', 'analyst', 'developer', 'reviewer'];
    await app.automationService.configure({
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      repositoryPath: repo,
      baseBranch: 'main',
      mergePolicy: 'manual',
      maxParallelRuns: 2,
      maxAgentCalls: 30,
      maxRevisions: 2,
      connections: [{ id: 'fixture', label: 'Fixture', kind: 'native', supportsImages: false }],
      agents: roles.map(role => ({ id: role, role, runner: 'codex', connectionId: 'fixture', model: 'fixture', instructions: '' })),
      pipeline: roles,
      checks: [{ command: process.execPath, args: ['-e', 'process.exit(0)'] }],
    });

    const task = await app.taskService.createTask({
      title: 'Complex parallel DAG task',
      type: 'task',
      description: 'Deliver A and B in parallel, then C combining both.',
    });
    const parentRun = await app.automationService.enqueue(task.id);

    class DagFixtureRunners extends AgentRunnerRegistry {
      public override get() {
        return {
          id: 'codex' as const,
          async run(job: AgentJob) {
            const order = JSON.parse(await readFile(path.join(job.cwd, '.sat', 'work-order.json'), 'utf8'));
            const role = job.profile.role;
            if (role === 'router') {
              return {
                text: JSON.stringify({
                  verdict: 'pass',
                  summary: 'Complex task routed',
                  questions: [],
                  plan: JSON.stringify({
                    version: 1, complexity: 'complex', risk: 'medium', uncertainty: 'low', estimatedFileCount: 6, reason: 'Parallelizable modules',
                    brief: { goal: 'Deliver A, B, C', scope: 'Three files', criteria: [{ id: 'AC-1', requirement: 'All files exist', method: 'unit' }] },
                    assignments: [],
                  }),
                  commitMessage: '',
                  decomposition: [],
                  screenshots: [],
                }),
              };
            }
            if (role === 'analyst') {
              return {
                text: JSON.stringify({
                  verdict: 'pass',
                  summary: 'DAG draft ready',
                  questions: [],
                  plan: '# Master Plan\n1. Deliver A and B in parallel.\n2. Deliver C after both.',
                  commitMessage: '',
                  screenshots: [],
                  decomposition: [
                    { key: 'A', title: 'Branch A', description: 'Write a.txt', plan: '1. Write a.txt', dependsOn: [], touchedFiles: ['a.txt'] },
                    { key: 'B', title: 'Branch B', description: 'Write b.txt', plan: '1. Write b.txt', dependsOn: [], touchedFiles: ['b.txt'] },
                    { key: 'C', title: 'Join C', description: 'Read a.txt and b.txt and write c.txt', plan: '1. Write c.txt', dependsOn: ['A', 'B'], touchedFiles: ['c.txt'] },
                  ],
                }),
              };
            }
            const isChild = order.task.id !== task.id;
            if (isChild && role === 'developer') {
              const title = order.task.title as string;
              worktreesByNode.set(title, job.cwd);
              if (title === 'Branch A' || (title === 'Branch B' && bDevAttempts === 0)) {
                activeParallel++;
                maxObservedParallel = Math.max(maxObservedParallel, activeParallel);
                startedCount++;
                if (startedCount >= 2) releaseBarrier();
                await Promise.race([bothStarted, new Promise(r => setTimeout(r, 15000))]);
              }
              try {
                if (title === 'Branch A') {
                  await writeFile(path.join(job.cwd, 'a.txt'), 'from-A');
                } else if (title === 'Branch B') {
                  bDevAttempts++;
                  await writeFile(path.join(job.cwd, 'b.txt'), `from-B-${bDevAttempts}`);
                } else if (title === 'Join C') {
                  const aContent = await readFile(path.join(job.cwd, 'a.txt'), 'utf8');
                  const bContent = await readFile(path.join(job.cwd, 'b.txt'), 'utf8');
                  assert.equal(aContent, 'from-A', 'Child C must see merged result of A');
                  assert.equal(bContent, 'from-B-2', 'Child C must see final reviewed result of B');
                  assert.equal(order.dagPredecessors?.length, 2, 'Child C receives predecessor delivery metadata');
                  await writeFile(path.join(job.cwd, 'c.txt'), `${aContent}+${bContent}`);
                }
              } finally {
                if (title === 'Branch A' || (title === 'Branch B' && bDevAttempts === 1)) activeParallel--;
              }
              return {
                text: JSON.stringify({
                  verdict: 'pass',
                  summary: `Implemented ${title}`,
                  questions: [],
                  plan: '',
                  commitMessage: `[#${order.task.id}] - Реализована подзадача ${title} для выполнения DAG`,
                  decomposition: [],
                  screenshots: [],
                }),
              };
            }
            if (isChild && role === 'reviewer') {
              const title = order.task.title as string;
              if (title === 'Branch B' && bDevAttempts === 1) {
                return {
                  text: JSON.stringify({
                    verdict: 'changes_requested',
                    summary: 'Branch B needs revision 2',
                    questions: [],
                    plan: '',
                    commitMessage: '',
                    decomposition: [],
                    screenshots: [],
                  }),
                };
              }
              return {
                text: JSON.stringify({
                  verdict: 'pass',
                  summary: `Reviewed ${title}`,
                  questions: [],
                  plan: '',
                  commitMessage: '',
                  decomposition: [],
                  screenshots: [],
                }),
              };
            }
            // Final parent reviewer stage on combined branch
            finalReviewerCalls++;
            assert.equal(await readFile(path.join(job.cwd, 'a.txt'), 'utf8'), 'from-A');
            assert.equal(await readFile(path.join(job.cwd, 'b.txt'), 'utf8'), 'from-B-2');
            assert.equal(await readFile(path.join(job.cwd, 'c.txt'), 'utf8'), 'from-A+from-B-2');
            return {
              text: JSON.stringify({
                verdict: 'pass',
                summary: 'Final combined review passed',
                questions: [],
                plan: JSON.stringify({ results: [{ id: 'AC-1', status: 'passed', evidence: 'a.txt, b.txt, c.txt verified', checkPosition: 0 }] }),
                commitMessage: '',
                decomposition: [],
                screenshots: [],
              }),
            };
          },
        };
      }
    }

    const registry = new TrackerToolRegistry(app);
    let injectAckFailureOnce = true;
    const channel = {
      async call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
        const outcome = args.outcome as { delivery?: { childKey?: string } } | undefined;
        if (name.endsWith('complete_stage') && outcome?.delivery?.childKey === 'B' && injectAckFailureOnce) {
          injectAckFailureOnce = false;
          throw new Error('Injected acknowledgement failure after B Git merge');
        }
        const result = await registry.call(name, args);
        const text = result.content.filter(c => c.type === 'text').map(c => c.type === 'text' ? c.text : '').join('');
        if (result.isError) throw new Error(text);
        return JSON.parse(text) as T;
      },
    };
    const makeWorker = (id: string) => new PipelineWorker(channel, id, executor, new DagFixtureRunners());

    // Step 1: Router + Analyst produce DAG draft and pause in waiting
    await makeWorker('w-plan').tick();
    const drafted = (await app.automationService.detail(parentRun.id)).run;
    assert.equal(drafted.status, RunStatus.Waiting);
    assert.equal(drafted.dag?.phase, 'draft');
    assert.equal((await app.taskService.getTaskCard(task.id)).subtasks.length, 0);

    // Step 2: Confirm DAG
    const confirmed = await app.automationService.confirmDag(parentRun.id, drafted.dag!.revision);
    assert.equal(confirmed.dag.phase, 'confirmed');
    assert.equal((await app.taskService.getTaskCard(task.id)).subtasks.length, 3);

    // Step 3: Two workers execute A and B in parallel
    await Promise.all([makeWorker('w-1').tick(), makeWorker('w-2').tick()]);
    assert.equal(maxObservedParallel, 2, 'A and B must execute concurrently');
    assert.notEqual(worktreesByNode.get('Branch A'), worktreesByNode.get('Branch B'), 'Parallel branches must use distinct worktrees');

    // B failed ack after Git merge; C must still be blocked in backlog
    const midDag = (await app.automationService.getRunDag(parentRun.id)).dag;
    const nodeA = midDag.nodes.find(n => n.key === 'A')!;
    const nodeB = midDag.nodes.find(n => n.key === 'B')!;
    const nodeC = midDag.nodes.find(n => n.key === 'C')!;
    assert.equal(nodeA.status, 'merged', `nodeA failed: ${nodeA.error}`);
    assert.equal(nodeB.status, 'failed');
    assert.equal(nodeC.status, 'backlog');
    assert.equal((await app.automationService.claim('w-check')), null, 'C must not start while B is not merged');

    // Step 4: Resume failed child B -> idempotent delivery reuses existing commit without duplicate card
    const commitsBeforeResume = Number((await git(['rev-list', '--count', `main..sat/${parentRun.id}`])).trim());
    await app.automationService.resume(nodeB.childRunId!);
    assert.equal((await app.taskService.getTaskCard(task.id)).subtasks.length, 3, 'Resuming child B must not create a second card');
    await makeWorker('w-1').tick();
    const commitsAfterResume = Number((await git(['rev-list', '--count', `main..sat/${parentRun.id}`])).trim());
    assert.equal(commitsAfterResume, commitsBeforeResume, 'Restart after Git merge must reuse existing delivery commit');

    // Step 5: Now C is unlocked and runs, seeing both A and B
    await makeWorker('w-1').tick();
    const afterC = (await app.automationService.getRunDag(parentRun.id)).dag;
    assert.equal(afterC.phase, 'completed');
    assert.equal(afterC.nodes.find(n => n.key === 'C')?.status, 'merged');

    // Step 6: Parent resumes ONCE for final reviewer stage
    await makeWorker('w-1').tick();
    assert.equal(finalReviewerCalls, 1, 'Parent final stage must execute exactly once');
    const finalParent = (await app.automationService.detail(parentRun.id)).run;
    assert.equal(finalParent.status, RunStatus.Review, `Final parent failed: ${finalParent.summary}`);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Task DAG completes sequentially when maxParallelRuns = 1 and legacy >6-child feature runs remain readable/resumable', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const roles: AgentRole[] = ['analyst', 'developer', 'reviewer'];
    await app.automationService.configure({
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      repositoryPath: '/fixture',
      maxParallelRuns: 1,
      connections: [{ id: 'n', label: 'Native', kind: 'native', supportsImages: false }],
      agents: roles.map(role => ({ id: role, role, runner: 'codex', connectionId: 'n', model: 'm', instructions: '' })),
      pipeline: roles,
      checks: [{ command: 'npm', args: ['test'] }],
    });

    // Waiting parent must not occupy a slot when maxParallelRuns = 1
    const feature = await app.taskService.createTask({ title: 'Sequential DAG feature', type: 'feature', description: 'Two tasks' });
    const parent = await app.automationService.enqueue(feature.id);
    const claimedParent = (await app.automationService.claim('w1'))!;
    await app.automationService.beginStage(claimedParent.id, claimedParent.leaseToken!);
    await app.automationService.completeStage(claimedParent.id, claimedParent.leaseToken!, {
      verdict: 'pass',
      summary: 'Draft',
      plan: '# Plan',
      decomposition: [
        { key: 'A', title: 'A', description: 'A', plan: '1. A', dependsOn: [], touchedFiles: ['a.ts'] },
        { key: 'B', title: 'B', description: 'B', plan: '1. B', dependsOn: [], touchedFiles: ['b.ts'] },
      ],
    }, `sat/${claimedParent.id}`, 'a'.repeat(40));
    await app.automationService.confirmDag(claimedParent.id, 1);
    const childA = await app.automationService.claim('w1');
    assert.ok(childA, 'Waiting parent must not block slot limit 1');
    assert.equal(childA.dagNodeKey, 'A');

    // Legacy compatibility: FeaturePlanning.apply supports 7-12 children and Decomposition.child resolves active child
    const legacyTask = await app.taskService.createTask({ title: 'Legacy 7-child feature', type: 'feature', description: 'Legacy' });
    const legacyRun = await app.automationService.enqueue(legacyTask.id);
    const sevenParts = Array.from({ length: 7 }, (_, i) => ({
      key: `P${i + 1}`, title: `Part ${i + 1}`, description: `Desc ${i + 1}`, plan: `1. Step ${i + 1}`, dependsOn: i === 0 ? [] : [`P${i}`],
    }));
    const legacyPlanned = await FeaturePlanning.apply(legacyRun, { verdict: 'pass', summary: 'Legacy', decomposition: sevenParts }, app.taskService);
    assert.equal(legacyPlanned.feature.children.length, 7);
    const midRun = { ...legacyRun, stage: legacyPlanned.feature.children[3].developerStage, feature: legacyPlanned.feature };
    assert.equal(Decomposition.child(midRun)?.key, 'P4', 'Decomposition.child must resolve mid-run legacy >6-child feature');
  } finally {
    await app.close();
  }
});
