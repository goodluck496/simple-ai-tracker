import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AgentRole,
  AgentVerdict,
  DEFAULT_AUTOMATION_SETTINGS,
  ProviderKind,
  RunnerId,
  type AgentJob,
  type AgentRunner,
  type AutomationSettings,
  type CheckCommand,
  type RunnerResult,
} from '../../../shared/automation/contracts.js';
import { WORKFLOW_PRESETS } from '../../../shared/automation/workflow-migration.js';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { AutomationTool } from '../../../shared/automation/protocol.js';
import { ModelApiRunner } from './runners/model-api-runner.js';
import { ProcessExecutor } from './runners/process-executor.js';
import { AgentRunnerRegistry } from './runners/registry.js';
import { PipelineWorker } from './worker/pipeline-worker.js';
import type { TrackerChannel } from './worker/mcp-client.js';
import {
  buildSaboteurBlindProjection,
  createSaboteurSandbox,
  inspectAndTransferSaboteurChanges,
  runSaboteurTests,
  runSaboteurTypecheck,
} from './worker/saboteur-protocol.js';
import { assertTestWritableTarget, isTestWritableRelativePath } from './worker/test-writable-path.js';

const exec = new ProcessExecutor();
const git = (args: string[], cwd: string) => exec.run({ command: 'git', args, cwd, signal: new AbortController().signal });

async function initTempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-118-repo-'));
  await git(['init', '-b', 'main'], dir);
  await git(['config', 'user.email', 'test@example.com'], dir);
  await git(['config', 'user.name', 'Test'], dir);
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.mkdir(path.join(dir, 'scripts'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }), 'utf8');
  // Production code with an intentional edge-case bug: clamp(n) fails to clamp negative numbers to 0
  await fs.writeFile(path.join(dir, 'src', 'calc.mjs'), 'export function clamp(n) { return n > 100 ? 100 : n; }\n', 'utf8');
  // Real deterministic typecheck adapter: fails if file contains "TS_TYPE_ERROR", writes JSON report with checkedFiles
  await fs.writeFile(path.join(dir, 'scripts', 'saboteur-tc.mjs'), `
import fs from 'node:fs';
const files = process.argv.slice(2);
const reportPath = process.env.SAT_SABOTEUR_REPORT_PATH;
const attemptId = process.env.SAT_SABOTEUR_ATTEMPT_ID;
const diagnostics = [];
for (const f of files) {
  const content = fs.readFileSync(f, 'utf8');
  if (content.includes('TS_TYPE_ERROR')) {
    diagnostics.push({ file: f, line: 1, message: 'Type string is not assignable to number' });
  }
}
fs.writeFileSync(reportPath, JSON.stringify({ attemptId, checkedFiles: files, diagnostics }));
process.exit(diagnostics.length ? 1 : 0);
`, 'utf8');
  // Real deterministic test runner adapter: dynamically imports each test file (plain JS-compatible .spec.ts)
  // and runs exported runTest() -> records real pass/fail in JSON report
  await fs.writeFile(path.join(dir, 'scripts', 'saboteur-test.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const files = process.argv.slice(2);
const reportPath = process.env.SAT_SABOTEUR_REPORT_PATH;
const attemptId = process.env.SAT_SABOTEUR_ATTEMPT_ID;
const tests = [];
let failed = false;
for (const f of files) {
  const content = fs.readFileSync(f, 'utf8');
  if (content.includes('SKIP_ONLY')) {
    tests.push({ file: f, name: 'skipped case', status: 'skipped' });
    continue;
  }
  const tmpMjs = path.join(path.dirname(reportPath), path.basename(f) + '.mjs');
  const rewritten = content.replace(/from\\s+['"]\\.\\/src\\/([^'"]+)['"]/g, (_, rel) => 'from ' + JSON.stringify(pathToFileURL(path.resolve('src', rel)).href));
  fs.writeFileSync(tmpMjs, rewritten);
  try {
    const mod = await import(pathToFileURL(tmpMjs).href);
    const res = await mod.runTest();
    if (res.ok) {
      tests.push({ file: f, name: res.name, status: 'passed' });
    } else {
      failed = true;
      tests.push({ file: f, name: res.name, status: 'failed', kind: 'assertion', expected: res.expected, actual: res.actual, error: res.error });
    }
  } catch (err) {
    failed = true;
    tests.push({ file: f, name: 'load', status: 'failed', kind: 'load_error', error: String(err) });
  }
}
fs.writeFileSync(reportPath, JSON.stringify({ attemptId, tests }));
process.exit(failed ? 1 : 0);
`, 'utf8');
  await git(['add', '-A'], dir);
  await git(['commit', '-m', '[#SAT-118] - Инициализация тестового репозитория для проверки Диверсанта'], dir);
  return dir;
}

test('SAT-118 (S4): TEST_WRITABLE policy allows 3 patterns and blocks src/e2e, symlinks, .., and prod files in ModelApiRunner', async () => {
  assert.equal(isTestWritableRelativePath('example.spec.ts'), true);
  assert.equal(isTestWritableRelativePath('server/src/a.spec.ts'), true);
  assert.equal(isTestWritableRelativePath('nested/b.test.ts'), true);
  assert.equal(isTestWritableRelativePath('e2e/login.ts'), true);
  assert.equal(isTestWritableRelativePath('src/e2e/helper.ts'), false);
  assert.equal(isTestWritableRelativePath('server/src/app.ts'), false);
  assert.equal(isTestWritableRelativePath('../outside.spec.ts'), false);
  assert.equal(isTestWritableRelativePath('.git/hooks/a.spec.ts'), false);
  assert.equal(isTestWritableRelativePath('.sat/a.spec.ts'), false);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-118-api-'));
  try {
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src', 'prod.ts'), 'export const x = 1;\n', 'utf8');
    // Create an internal symlink pointing to a production file with a .spec.ts name
    let symlinkCreated = false;
    try {
      await fs.symlink(path.join(dir, 'src', 'prod.ts'), path.join(dir, 'sneaky.spec.ts'));
      symlinkCreated = true;
    } catch { /* Windows without dev mode may skip symlink */ }

    const runner = new ModelApiRunner();
    const job: AgentJob = {
      runId: 'r1',
      cwd: dir,
      prompt: 'test',
      profile: { id: 'sab', role: AgentRole.Saboteur, runner: RunnerId.ModelApi, connectionId: 'c1', model: 'm', instructions: '' },
      connection: { id: 'c1', label: 'API', kind: ProviderKind.OpenAICompatible, baseUrl: 'http://localhost', supportsImages: false },
      settings: structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      signal: new AbortController().signal,
    };

    // Direct tool handler calls: allowed patterns succeed
    const directTool = (name: string, args: Record<string, unknown>) =>
      (runner as unknown as { tool(j: AgentJob, n: string, a: Record<string, unknown>): Promise<unknown> }).tool(job, name, args);

    await directTool('write_file', { path: 'example.spec.ts', content: 'export const ok = 1;\n' });
    await directTool('write_file', { path: 'nested/check.test.ts', content: 'export const ok = 2;\n' });
    await directTool('write_file', { path: 'e2e/flow.ts', content: 'export const ok = 3;\n' });
    await directTool('edit_file', { path: 'example.spec.ts', oldText: 'ok = 1', newText: 'ok = 10' });

    // Forbidden targets fail on direct tool call
    await assert.rejects(() => directTool('write_file', { path: 'src/e2e/helper.ts', content: 'bad' }), /TEST_WRITABLE/);
    await assert.rejects(() => directTool('write_file', { path: 'src/new-prod.ts', content: 'bad' }), /TEST_WRITABLE/);
    await assert.rejects(() => directTool('edit_file', { path: 'src/prod.ts', oldText: 'x = 1', newText: 'x = 2' }), /TEST_WRITABLE/);
    await assert.rejects(() => directTool('write_file', { path: '../escape.spec.ts', content: 'bad' }), /TEST_WRITABLE|Path/);
    if (symlinkCreated) {
      await assert.rejects(() => assertTestWritableTarget(dir, 'sneaky.spec.ts', { allowMissing: false }), /symbolic link/i);
      await assert.rejects(() => directTool('edit_file', { path: 'sneaky.spec.ts', oldText: 'x = 1', newText: 'x = 2' }), /symbolic link/i);
    }

    // Production file stayed untouched
    assert.equal(await fs.readFile(path.join(dir, 'src', 'prod.ts'), 'utf8'), 'export const x = 1;\n');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('SAT-118 (S2): Evidence contract blocks when 2 files requested but runner executes only 1 (even on exit 0)', async () => {
  const dir = await initTempRepo();
  const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-118-ev-'));
  try {
    await fs.writeFile(path.join(dir, 'a.spec.ts'), 'export async function runTest() { return { name: "a", ok: true }; }\n', 'utf8');
    await fs.writeFile(path.join(dir, 'b.spec.ts'), 'export async function runTest() { return { name: "b", ok: true }; }\n', 'utf8');
    // Partial runner script: exits 0 but only reports execution for the first file
    const partialScript = path.join(runtimeDir, 'partial-runner.mjs');
    await fs.writeFile(partialScript, `
import fs from 'node:fs';
const files = process.argv.slice(2);
fs.writeFileSync(process.env.SAT_SABOTEUR_REPORT_PATH, JSON.stringify({
  attemptId: process.env.SAT_SABOTEUR_ATTEMPT_ID,
  tests: [{ file: files[0], name: 'only-first', status: 'passed' }]
}));
process.exit(0);
`, 'utf8');

    const cmd: CheckCommand = { command: process.execPath, args: [partialScript, '{files}'] };
    const result = await runSaboteurTests(cmd, ['a.spec.ts', 'b.spec.ts'], dir, runtimeDir, exec, new AbortController().signal);
    assert.equal(result.blocked, true, 'Missing execution for 2nd file must block even with exit 0');
    assert.match(result.reason ?? '', /b\.spec\.ts/);

    // Skip-only file also blocks
    await fs.writeFile(path.join(dir, 'skip.spec.ts'), '// SKIP_ONLY\n', 'utf8');
    const skipRes = await runSaboteurTests(
      { command: process.execPath, args: ['scripts/saboteur-test.mjs', '{files}'] },
      ['skip.spec.ts'], dir, runtimeDir, exec, new AbortController().signal,
    );
    assert.equal(skipRes.blocked, true);

    // Typecheck with missing checkedFiles blocks
    const badTc = path.join(runtimeDir, 'bad-tc.mjs');
    await fs.writeFile(badTc, `
import fs from 'node:fs';
fs.writeFileSync(process.env.SAT_SABOTEUR_REPORT_PATH, JSON.stringify({ attemptId: 'wrong-id', checkedFiles: [] }));
process.exit(0);
`, 'utf8');
    const tcRes = await runSaboteurTypecheck(
      { command: process.execPath, args: [badTc, '{files}'] },
      ['a.spec.ts'], dir, runtimeDir, exec, new AbortController().signal,
    );
    assert.equal(tcRes.blocked, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(runtimeDir, { recursive: true, force: true });
  }
});

test('SAT-118 (S4): Native CLI sandbox rejects staged index edits, prod edits and boundary renames without mutating main worktree', async () => {
  const dir = await initTempRepo();
  const signal = new AbortController().signal;
  try {
    const beforeStatus = await git(['status', '--porcelain=v1', '-z'], dir);
    const beforeProd = await fs.readFile(path.join(dir, 'src', 'calc.mjs'), 'utf8');

    // Case 1: New production file
    const sb1 = await createSaboteurSandbox(dir, os.tmpdir(), exec, signal);
    try {
      await fs.writeFile(path.join(sb1.sandboxDir, 'src', 'hacked.ts'), 'export const bad = 1;\n', 'utf8');
      await fs.writeFile(path.join(sb1.sandboxDir, 'good.spec.ts'), 'export const ok = 1;\n', 'utf8');
      const res1 = await inspectAndTransferSaboteurChanges(sb1, dir, exec, signal);
      assert.equal(res1.ok, false);
      assert.ok(res1.violations.some(v => v.includes('src/hacked.ts')));
    } finally { await sb1.cleanup(); }

    // Case 2: Index staging attempt
    const sb2 = await createSaboteurSandbox(dir, os.tmpdir(), exec, signal);
    try {
      await fs.writeFile(path.join(sb2.sandboxDir, 'staged.spec.ts'), 'export const s = 1;\n', 'utf8');
      await git(['add', 'staged.spec.ts'], sb2.sandboxDir);
      const res2 = await inspectAndTransferSaboteurChanges(sb2, dir, exec, signal);
      assert.equal(res2.ok, false);
      assert.ok(res2.violations.some(v => /индекс/i.test(v)));
    } finally { await sb2.cleanup(); }

    // Case 3: Rename across boundary (prod file moved to test path)
    const sb3 = await createSaboteurSandbox(dir, os.tmpdir(), exec, signal);
    try {
      await git(['mv', 'src/calc.mjs', 'moved.spec.ts'], sb3.sandboxDir);
      const res3 = await inspectAndTransferSaboteurChanges(sb3, dir, exec, signal);
      assert.equal(res3.ok, false);
    } finally { await sb3.cleanup(); }

    // Main worktree and index must remain completely untouched
    assert.equal(await git(['status', '--porcelain=v1', '-z'], dir), beforeStatus);
    assert.equal(await fs.readFile(path.join(dir, 'src', 'calc.mjs'), 'utf8'), beforeProd);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('SAT-118 (S3): Blind projection excludes all Developer rationale/canaries and preserves description, user answers and AC-* verbatim', () => {
  const pack = {
    id: 'SAT-999',
    title: 'Clamp values',
    description: 'VERBATIM_DESC: clamp(n) must return 0 for negative inputs.',
    plan: { version: 1, content: 'CANARY_PLAN_RATIONALE_DO_NOT_LEAK' },
    comments: [{ text: 'CANARY_COMMENT_DO_NOT_LEAK' }],
    questions: {
      open: [{ id: 1, question: 'CANARY_OPEN_Q' }],
      answered: [{ id: 2, question: 'Lower bound?', answer: 'VERBATIM_USER_ANSWER_ZERO', answeredAt: '2026-12-07T00:00:00Z' }],
    },
    progressNotes: ['CANARY_PROGRESS_NOTE'],
  };
  const blind = buildSaboteurBlindProjection(pack, {
    criteria: [{ id: 'AC-EDGE-1', requirement: 'VERBATIM_AC_NEGATIVE_CLAMP', method: 'unit' }],
  });
  const serialized = JSON.stringify(blind);
  assert.ok(serialized.includes('VERBATIM_DESC'));
  assert.ok(serialized.includes('VERBATIM_USER_ANSWER_ZERO'));
  assert.ok(serialized.includes('AC-EDGE-1'));
  assert.ok(serialized.includes('VERBATIM_AC_NEGATIVE_CLAMP'));
  assert.ok(!serialized.includes('CANARY_PLAN_RATIONALE'));
  assert.ok(!serialized.includes('CANARY_COMMENT'));
  assert.ok(!serialized.includes('CANARY_OPEN_Q'));
  assert.ok(!serialized.includes('CANARY_PROGRESS_NOTE'));
});

test('SAT-118 (S5+S6): End-to-end Saboteur red -> Developer fix -> green -> Check, plus blind prompt, gray-zone rollback, typecheck repair limit and resume', async () => {
  const repo = await initTempRepo();
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const tasks = app.taskService;
    const service = app.automationService;
    const settingsBase: AutomationSettings = {
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      repositoryPath: repo,
      baseBranch: 'main',
      maxRevisions: 2,
      connections: [{ id: 'n', label: 'Native', kind: ProviderKind.Native, supportsImages: false }],
      agents: [
        { id: 'developer', role: AgentRole.Developer, runner: RunnerId.Codex, connectionId: 'n', model: 'fixture', instructions: '' },
        { id: 'saboteur', role: AgentRole.Saboteur, runner: RunnerId.Codex, connectionId: 'n', model: 'fixture', instructions: '' },
      ],
      pipeline: ['developer', 'saboteur'],
      checks: [{ command: process.execPath, args: ['-e', 'process.exit(0)'] }],
      saboteurTypecheck: { command: process.execPath, args: ['scripts/saboteur-tc.mjs', '{files}'] },
      saboteurTestRun: { command: process.execPath, args: ['scripts/saboteur-test.mjs', '{files}'] },
    };
    const graph = WORKFLOW_PRESETS.find(p => p.id === 'saboteur-adversarial')!.build(settingsBase);
    await service.configure({ ...settingsBase, workflowGraph: graph });

    const task = await tasks.createTask({
      title: 'Clamp negative edge-case',
      description: 'AC-1: clamp(n) must return 0 for negative values and 100 for values > 100.',
    });
    await tasks.attachPlan({ id: task.id, planContent: '# Plan\n1. Update clamp in src/calc.mjs\nCANARY_DEV_PLAN_SECRET', summary: 'Plan', actor: 'agent' });
    await tasks.askQuestions({ id: task.id, questions: ['What should clamp(-5) return?'], actor: 'agent' });
    const qId = (await tasks.getTaskCard(task.id)).questions.find(q => !q.answeredAt)!.id;
    await tasks.answerQuestions({ id: task.id, answers: [{ questionId: qId, answer: 'ANSWER_CLAMP_ZERO' }] });
    await tasks.addComment({ id: task.id, text: 'CANARY_CARD_COMMENT_SECRET', actor: 'agent' });

    const observedSaboteurJobs: { prompt: string; workOrder: string; projectMcp: unknown }[] = [];
    let devCalls = 0;
    let saboteurCalls = 0;

    const fakeRunner: AgentRunner = {
      id: RunnerId.Codex,
      async run(job: AgentJob): Promise<RunnerResult> {
        if (job.profile.role === AgentRole.Developer) {
          devCalls += 1;
          if (devCalls === 1) {
            // 1st Developer pass: leaves negative edge-case bug unfixed
            await fs.writeFile(path.join(job.cwd, 'src', 'calc.mjs'), 'export function clamp(n) { return n > 100 ? 100 : n; } // dev1\n', 'utf8');
            return {
              text: JSON.stringify({
                verdict: AgentVerdict.Pass,
                summary: 'CANARY_DEVELOPER_SUMMARY_SECRET implemented clamp upper bound',
                commitMessage: `[#${task.id}] - Обновлён clamp, чтобы ограничить верхнюю границу`,
                questions: [], plan: '', decomposition: [],
              }),
            };
          }
          // 2nd Developer pass: fixes negative edge-case without touching Saboteur's test
          await fs.writeFile(path.join(job.cwd, 'src', 'calc.mjs'), 'export function clamp(n) { if (n < 0) return 0; return n > 100 ? 100 : n; }\n', 'utf8');
          return {
            text: JSON.stringify({
              verdict: AgentVerdict.Pass,
              summary: 'Fixed negative clamp edge case',
              commitMessage: `[#${task.id}] - Исправлен clamp для отрицательных чисел, чтобы пройти красный тест Диверсанта`,
              questions: [], plan: '', decomposition: [],
            }),
          };
        }

        // Saboteur stage
        saboteurCalls += 1;
        const workOrder = await fs.readFile(path.join(job.cwd, '.sat', 'work-order.json'), 'utf8');
        observedSaboteurJobs.push({ prompt: job.prompt, workOrder, projectMcp: job.projectMcp });

        if (saboteurCalls === 1) {
          // 1st Saboteur call: writes a real failing test for negative edge-case
          await fs.writeFile(
            path.join(job.cwd, 'clamp-negative.spec.ts'),
            `import { clamp } from './src/calc.mjs';\nexport async function runTest() {\n  const actual = clamp(-5);\n  return { name: 'clamp negative returns 0', ok: actual === 0, expected: '0', actual: String(actual) };\n}\n`,
            'utf8',
          );
          return {
            text: JSON.stringify({
              verdict: AgentVerdict.ChangesRequested,
              summary: 'AC-1: clamp(-5) returned -5 instead of 0',
              questions: [], plan: '', commitMessage: '', decomposition: [],
            }),
          };
        }

        // 2nd Saboteur call (after Developer fix): adds another edge-case test that passes
        await fs.writeFile(
          path.join(job.cwd, 'clamp-upper.spec.ts'),
          `import { clamp } from './src/calc.mjs';\nexport async function runTest() {\n  const actual = clamp(150);\n  return { name: 'clamp upper returns 100', ok: actual === 100, expected: '100', actual: String(actual) };\n}\n`,
          'utf8',
        );
        return {
          text: JSON.stringify({
            verdict: AgentVerdict.Pass,
            summary: 'All edge-case attacks passed',
            questions: [], plan: '', commitMessage: '', decomposition: [],
          }),
        };
      },
    };

    const registry = { get: () => fakeRunner } as unknown as AgentRunnerRegistry;
    const queued = await service.enqueue(task.id);
    const channel: TrackerChannel = {
      workspace: 'test',
      async call<T>(name: string, args: Record<string, unknown>): Promise<T> {
        switch (name) {
          case AutomationTool.Claim: return (await service.claim(String(args.workerId))) as T;
          case AutomationTool.Heartbeat: return (await service.heartbeat(String(args.id), String(args.leaseToken))) as T;
          case AutomationTool.Progress: await service.progress(String(args.id), String(args.leaseToken), String(args.text), args.phase as never); return { ok: true } as T;
          case AutomationTool.Checkout: await service.checkout(String(args.id), String(args.leaseToken), args.result as never); return { ok: true } as T;
          case AutomationTool.CheckExecution: return (await service.checkExecution(String(args.id), String(args.leaseToken), args.result, args.phase === 'begin')) as T;
          case AutomationTool.BeginStage: return { attemptId: (await service.beginStage(String(args.id), String(args.leaseToken))) } as T;
          case AutomationTool.Usage: await service.usage(String(args.id), String(args.leaseToken), String(args.attemptId), args.usage as never, Boolean(args.complete)); return { ok: true } as T;
          case AutomationTool.CompleteStage: {
            const res = args.result as { screenshots?: unknown; checkFailed?: boolean; checkIds?: string[]; criterionImages?: unknown; workflowReceipts?: never[]; saboteur?: never } | undefined;
            return (await service.completeWorkerStage(
              [String(args.id), String(args.leaseToken), args.outcome as never, String(args.branch), String(args.commitSha),
                res?.screenshots, Boolean(res?.checkFailed), res?.checkIds, res?.criterionImages],
              res?.workflowReceipts ?? [],
              res?.saboteur,
            )) as T;
          }
          case AutomationTool.Fail: await service.fail(String(args.id), String(args.leaseToken), String(args.text), args.error as string | undefined, args.result); return { ok: true } as T;
          case 'tracker_get_task': return (await app.contextService.build(String(args.id))) as T;
          default: return { ok: true } as T;
        }
      },
    };

    const worker = new PipelineWorker(channel, 'worker-1', exec, registry);
    await worker.tick();

    const finalDetail = await service.detail(queued.id);
    assert.equal(finalDetail.run.status, 'review', `Expected review, got ${finalDetail.run.status}: ${finalDetail.run.summary}`);
    assert.equal(devCalls, 2);
    assert.equal(saboteurCalls, 2);

    // Blindness check on actual AgentJob, prompt, work-order.json and projectMcp
    for (const obs of observedSaboteurJobs) {
      assert.deepEqual(obs.projectMcp, []);
      for (const text of [obs.prompt, obs.workOrder]) {
        assert.ok(text.includes('ANSWER_CLAMP_ZERO'), 'User answer must be preserved');
        assert.ok(text.includes('AC-1'), 'AC-* criteria must be preserved');
        assert.ok(!text.includes('CANARY_DEVELOPER_SUMMARY_SECRET'), 'Developer summary must NOT leak');
        assert.ok(!text.includes('CANARY_DEV_PLAN_SECRET'), 'Plan rationale must NOT leak');
        assert.ok(!text.includes('CANARY_CARD_COMMENT_SECRET'), 'Card comments must NOT leak');
      }
    }

    // Attack report must include red -> green SHA transition and passed edge-case attack
    const attacks = finalDetail.run.saboteur?.attacks ?? [];
    assert.ok(attacks.some(a => a.file === 'clamp-negative.spec.ts' && a.outcome === 'fixed' && a.redSha && a.greenSha && a.redSha !== a.greenSha));
    assert.ok(attacks.some(a => a.file === 'clamp-upper.spec.ts' && a.outcome === 'passed' && a.greenSha));
  } finally {
    await app.close();
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('SAT-118 (S5): Gray-zone questions roll back test; typecheck allows exactly 1 repair even in trustedExecution; resume avoids duplicate commit', async () => {
  const repo = await initTempRepo();
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const tasks = app.taskService;
    const service = app.automationService;
    const settingsBase: AutomationSettings = {
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      repositoryPath: repo,
      baseBranch: 'main',
      maxRevisions: 2,
      connections: [{ id: 'n', label: 'Native', kind: ProviderKind.Native, supportsImages: false }],
      agents: [
        { id: 'developer', role: AgentRole.Developer, runner: RunnerId.Codex, connectionId: 'n', model: 'fixture', instructions: '' },
        { id: 'saboteur', role: AgentRole.Saboteur, runner: RunnerId.Codex, connectionId: 'n', model: 'fixture', instructions: '' },
      ],
      pipeline: ['developer', 'saboteur'],
      checks: [{ command: process.execPath, args: ['-e', 'process.exit(0)'] }],
      saboteurTypecheck: { command: process.execPath, args: ['scripts/saboteur-tc.mjs', '{files}'] },
      saboteurTestRun: { command: process.execPath, args: ['scripts/saboteur-test.mjs', '{files}'] },
    };
    const graph = WORKFLOW_PRESETS.find(p => p.id === 'saboteur-adversarial')!.build(settingsBase);
    await service.configure({ ...settingsBase, workflowGraph: graph });

    const makeChannel = (failOnceOnSaboteurComplete = false): TrackerChannel => {
      let failedOnce = false;
      return {
        workspace: 'test',
        async call<T>(name: string, args: Record<string, unknown>): Promise<T> {
          switch (name) {
            case AutomationTool.Claim: return (await service.claim(String(args.workerId))) as T;
            case AutomationTool.Heartbeat: return (await service.heartbeat(String(args.id), String(args.leaseToken))) as T;
            case AutomationTool.Progress: await service.progress(String(args.id), String(args.leaseToken), String(args.text), args.phase as never); return { ok: true } as T;
            case AutomationTool.Checkout: await service.checkout(String(args.id), String(args.leaseToken), args.result as never); return { ok: true } as T;
          case AutomationTool.CheckExecution: return (await service.checkExecution(String(args.id), String(args.leaseToken), args.result, args.phase === 'begin')) as T;
            case AutomationTool.BeginStage: return { attemptId: (await service.beginStage(String(args.id), String(args.leaseToken))) } as T;
            case AutomationTool.Usage: await service.usage(String(args.id), String(args.leaseToken), String(args.attemptId), args.usage as never, Boolean(args.complete)); return { ok: true } as T;
            case AutomationTool.CompleteStage: {
              const run = (await service.detail(String(args.id))).run;
              if (failOnceOnSaboteurComplete && !failedOnce && run.workflowState?.activeNodeId === 'node-saboteur') {
                failedOnce = true;
                throw new Error('Simulated crash between Saboteur commit and CompleteStage');
              }
              const res = args.result as { screenshots?: unknown; checkFailed?: boolean; checkIds?: string[]; criterionImages?: unknown; workflowReceipts?: never[]; saboteur?: never } | undefined;
              return (await service.completeWorkerStage(
                [String(args.id), String(args.leaseToken), args.outcome as never, String(args.branch), String(args.commitSha),
                  res?.screenshots, Boolean(res?.checkFailed), res?.checkIds, res?.criterionImages],
                res?.workflowReceipts ?? [],
                res?.saboteur,
              )) as T;
            }
            case AutomationTool.Fail: await service.fail(String(args.id), String(args.leaseToken), String(args.text), args.error as string | undefined, args.result); return { ok: true } as T;
            case 'tracker_get_task': return (await app.contextService.build(String(args.id))) as T;
            default: return { ok: true } as T;
          }
        },
      };
    };

    // Scenario A: Gray zone -> questions + rollback of speculative test
    const tGray = await tasks.createTask({ title: 'Gray zone test', description: 'Clamp NaN behavior unspecified' });
    await tasks.attachPlan({ id: tGray.id, planContent: '# Plan\n1. Implement', summary: 'Plan', actor: 'agent' });
    const grayRun = await service.enqueue(tGray.id);
    const grayRunner: AgentRunner = {
      id: RunnerId.Codex,
      async run(job: AgentJob): Promise<RunnerResult> {
        if (job.profile.role === AgentRole.Developer) {
          return { text: JSON.stringify({ verdict: 'pass', summary: 'ok', questions: [], plan: '', commitMessage: '', decomposition: [] }) };
        }
        await fs.writeFile(path.join(job.cwd, 'gray.spec.ts'), 'export async function runTest() { return { name: "nan", ok: false }; }\n', 'utf8');
        return { text: JSON.stringify({ verdict: 'questions', summary: 'NaN behavior undefined', questions: ['Should clamp(NaN) throw or return 0?'], plan: '', commitMessage: '', decomposition: [] }) };
      },
    };
    await new PipelineWorker(makeChannel(), 'w-gray', exec, { get: () => grayRunner } as unknown as AgentRunnerRegistry).tick();
    const grayDetail = await service.detail(grayRun.id);
    assert.equal(grayDetail.run.status, 'waiting');
    assert.equal((await tasks.getTaskCard(tGray.id)).questions.filter(q => !q.answeredAt).length, 1);
    const grayWorktree = grayDetail.run.checkout!.worktreePath;
    await assert.rejects(() => fs.access(path.join(grayWorktree, 'gray.spec.ts')), 'Speculative test must be rolled back');

    // Scenario B: Repeated typecheck error -> exactly 1 repair attempt even in trustedExecution, then blocked
    const tTc = await tasks.createTask({ title: 'Typecheck limit in trusted', description: 'Check 1 repair attempt' });
    await tasks.attachPlan({ id: tTc.id, planContent: '# Plan\n1. Implement', summary: 'Plan', actor: 'agent' });
    await tasks.updateTask({ id: tTc.id, trustedExecution: true, actor: 'user' });
    const tcRun = await service.enqueue(tTc.id);
    let tcSaboteurCalls = 0;
    const tcRunner: AgentRunner = {
      id: RunnerId.Codex,
      async run(job: AgentJob): Promise<RunnerResult> {
        if (job.profile.role === AgentRole.Developer) {
          return { text: JSON.stringify({ verdict: 'pass', summary: 'ok', questions: [], plan: '', commitMessage: '', decomposition: [] }) };
        }
        tcSaboteurCalls += 1;
        await fs.writeFile(path.join(job.cwd, 'broken.spec.ts'), '// TS_TYPE_ERROR\nexport async function runTest() { return { name: "x", ok: true }; }\n', 'utf8');
        return { text: JSON.stringify({ verdict: 'pass', summary: 'wrote test', questions: [], plan: '', commitMessage: '', decomposition: [] }) };
      },
    };
    await new PipelineWorker(makeChannel(), 'w-tc', exec, { get: () => tcRunner } as unknown as AgentRunnerRegistry).tick();
    assert.equal(tcSaboteurCalls, 2, 'Saboteur must get exactly 1 initial call + 1 repair attempt even in trustedExecution');
    assert.equal((await service.detail(tcRun.id)).run.status, 'failed');
    assert.match((await service.detail(tcRun.id)).run.summary, /проверку типов/i);

    // Scenario C: Crash between Saboteur green commit and CompleteStage -> resume delivers without calling Saboteur again
    const tRes = await tasks.createTask({ title: 'Resume after Saboteur commit', description: 'Check no duplicate commit' });
    await tasks.attachPlan({ id: tRes.id, planContent: '# Plan\n1. Implement', summary: 'Plan', actor: 'agent' });
    const resRun = await service.enqueue(tRes.id);
    let resSaboteurCalls = 0;
    const resRunner: AgentRunner = {
      id: RunnerId.Codex,
      async run(job: AgentJob): Promise<RunnerResult> {
        if (job.profile.role === AgentRole.Developer) {
          return { text: JSON.stringify({ verdict: 'pass', summary: 'ok', questions: [], plan: '', commitMessage: '', decomposition: [] }) };
        }
        resSaboteurCalls += 1;
        await fs.writeFile(path.join(job.cwd, 'green-resume.spec.ts'), 'export async function runTest() { return { name: "ok", ok: true }; }\n', 'utf8');
        return { text: JSON.stringify({ verdict: 'pass', summary: 'green test', questions: [], plan: '', commitMessage: '', decomposition: [] }) };
      },
    };
    await new PipelineWorker(makeChannel(true), 'w-res-1', exec, { get: () => resRunner } as unknown as AgentRunnerRegistry).tick();
    assert.equal((await service.detail(resRun.id)).run.status, 'failed');
    assert.equal(resSaboteurCalls, 1);
    await service.resume(resRun.id);
    await new PipelineWorker(makeChannel(false), 'w-res-2', exec, { get: () => resRunner } as unknown as AgentRunnerRegistry).tick();
    assert.equal(resSaboteurCalls, 1, 'Resume must restore committed Saboteur checkpoint without recalling Saboteur');
    assert.equal((await service.detail(resRun.id)).run.status, 'review');
  } finally {
    await app.close();
    await fs.rm(repo, { recursive: true, force: true });
  }
});
