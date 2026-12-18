import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { DEFAULT_AUTOMATION_SETTINGS, type AgentJob, type AgentRun } from '../../../../shared/automation/contracts.js';
import {
  CONTEXT_PACK_LIMITS,
  buildContextPack,
  formatContextPack,
  validateContextPack,
  type ContextPack,
} from '../../../../shared/automation/context-pack.js';
import { planReviewPanelPreset } from '../../../../shared/automation/migrations/presets-plan-panel.js';
import { AutomationTool } from '../../../../shared/automation/protocol.js';
import { RunPhase } from '../../../../shared/automation/queue.js';
import { TokenMeter } from '../../../../shared/automation/token-usage.js';
import { createContainer } from '../../bootstrap/container.js';
import { SilentLogger } from '../../core/logger.js';
import { TrackerToolRegistry } from '../../mcp/tools.js';
import { AgentContexts } from '../agent-context.js';
import { AgentRunRepository } from '../run-repository.js';
import { AgentRunnerRegistry } from '../runners/registry.js';
import { verifySources } from './code-map.js';
import { PipelineWorker } from './pipeline-worker.js';
import { RunWorkspace } from './run-workspace.js';
import { StageCheckpoint } from './stage-checkpoint.js';
import { executeGuardedAgentAttempt } from './stage-execution.js';
import { gitFixture } from './testing/git-fixture.js';

function mcpChannel(registry: TrackerToolRegistry) {
  return {
    async call<T>(name: string, args = {}): Promise<T> {
      const result = await registry.call(name, args);
      const response = result.content.filter(block => block.type === 'text').map(block => block.text).join('');
      if (result.isError) throw new Error(response);
      return JSON.parse(response) as T;
    },
  };
}

test('context-pack unit: buildContextPack truncates optional fields deterministically and validateContextPack enforces boundaries', () => {
  const sha = 'a'.repeat(40);
  const input: ContextPack = {
    sha,
    references: [
      { file: 'src/service.ts', symbol: 'export function runTask()', line: 10, kind: 'entry', reason: 'Primary entry point' },
    ],
    skills: [{ id: 'skill-1', reason: 'Needed for task' }],
    decisions: [
      'Decision one with extra context that should be preserved when space allows.',
      'Decision two with even more detail that will be truncated or dropped under tight budget.',
      'Decision three that exceeds tight budget.',
    ],
    checks: [
      'npm run typecheck (exit 0)',
      'node --import tsx --test server/src/automation/agent-context.spec.ts (exit 0)',
    ],
    nextStep: 'Implement the compact pack and run focused verification checks on the worktree.',
    omitted: ['src/stale.ts#export function obsolete()'],
  };

  const builtA = buildContextPack(input, 360);
  const builtB = buildContextPack(input, 360);
  assert.deepEqual(builtA, builtB);
  assert.ok(JSON.stringify(builtA).length <= 360);
  assert.equal(builtA.sha, sha);
  assert.equal(builtA.references.length, 1);
  assert.equal(builtA.references[0].file, 'src/service.ts');

  const formatted = formatContextPack(buildContextPack(input, CONTEXT_PACK_LIMITS.maxChars));
  assert.match(formatted, /SHA: a{40}/);
  assert.match(formatted, /src\/service\.ts#export function runTask\(\) \(L10, entry\): Primary entry point/);
  assert.match(formatted, /Omitted stale references: src\/stale\.ts#export function obsolete\(\)/);

  // Valid pack with only omitted diagnostics (e.g. when completedSteps exist and all links drifted)
  const omittedOnly = validateContextPack({ sha, references: [], omitted: ['src/stale.ts#oldFn'] });
  assert.equal(omittedOnly.references.length, 0);
  assert.deepEqual(omittedOnly.omitted, ['src/stale.ts#oldFn']);

  // Boundary rejections
  assert.throws(() => validateContextPack({ ...builtA, extraField: true }), /unknown field/i);
  assert.throws(() => validateContextPack({ sha: 'bad-sha', references: builtA.references }), /SHA/i);
  assert.throws(() => validateContextPack({ sha, references: [] }), /at least one reference/i);
  assert.throws(() => validateContextPack({
    sha,
    references: [{ file: 'README.md', symbol: 'Title', line: 1, kind: 'entry', reason: 'Doc' }],
  }), /invalid code reference/i);
  assert.throws(() => validateContextPack({ ...builtA, nextStep: 'line1\nline2' }), /nextStep/i);
  assert.throws(() => validateContextPack({ ...builtA, decisions: ['use ```ts code```'] }), /decisions/i);
  assert.throws(() => validateContextPack({ ...builtA, decisions: ['1', '2', '3', '4', '5', '6', '7'] }), /decisions/i);
  assert.throws(() => validateContextPack({ ...builtA, checks: ['1', '2', '3', '4', '5', '6', '7'] }), /checks/i);
  assert.throws(() => validateContextPack({
    sha,
    references: builtA.references,
    skills: [{ id: 'dup', reason: 'a' }, { id: 'dup', reason: 'b' }],
  }), /duplicate skill/i);
  assert.throws(() => validateContextPack(builtA, 50), /exceeds 50/i);
});

test('AC-1: two different profiles hand off compact Context Pack through agent_contexts snapshot and visible developer prompt', async () => {
  const fixture = await gitFixture();
  const app = await createContainer({ config: { appRoot: fixture.root, dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    await writeFile(path.join(fixture.repository, 'calc.ts'), 'export function compute() {\n  return 1;\n}\n');
    await fixture.git(['add', 'calc.ts']);
    await fixture.git(['commit', '-m', 'add calc']);

    const registry = new TrackerToolRegistry(app);
    const settings = {
      ...DEFAULT_AUTOMATION_SETTINGS,
      repositoryPath: fixture.repository,
      baseBranch: 'master',
      connections: [{ id: 'native', label: 'Native', kind: 'native' as const, supportsImages: false }],
      agents: [
        { id: 'analyst-alpha', role: 'analyst' as const, runner: 'codex' as const, model: 'analyst-model-v1', connectionId: 'native', instructions: '' },
        { id: 'developer-beta', role: 'developer' as const, runner: 'codex' as const, model: 'developer-model-v2', connectionId: 'native', instructions: '' },
      ],
      pipeline: ['analyst-alpha', 'developer-beta'],
      checks: [{ command: process.execPath, args: ['--version'] }],
    };
    const workflowGraph = planReviewPanelPreset.build(settings);
    await app.automationService.configure({ ...settings, workflowGraph });

    const task = await app.taskService.createTask({
      title: 'Update compute return value',
      description: 'AC-CHECK: compute() must return 42 while keeping signature intact.',
    });
    const run = await app.automationService.enqueue(task.id);

    const seenProfiles: { id: string; model: string; role: string }[] = [];
    let developerPrompt = '';

    class TwoProfileFixtures extends AgentRunnerRegistry {
      public override get() {
        return {
          id: 'codex' as const,
          async run(job: AgentJob) {
            seenProfiles.push({ id: job.profile.id, model: job.profile.model, role: job.profile.role });
            if (job.profile.role === 'analyst') {
              assert.equal(job.requireCodeMap, true);
              return {
                text: JSON.stringify({
                  verdict: 'pass',
                  summary: 'Located compute entry point',
                  plan: '1. Update calc.ts compute() to return 42.',
                  codeMap: {
                    references: [
                      { file: 'calc.ts', symbol: 'export function compute()', kind: 'entry', reason: 'Compute entry point to update' },
                    ],
                    skills: [],
                  },
                }),
              };
            }
            developerPrompt = job.prompt;
            assert.match(job.prompt, /Context Pack/);
            assert.match(job.prompt, /calc\.ts#export function compute\(\)/);
            assert.match(job.prompt, /Compute entry point to update/);
            assert.match(job.prompt, /AC-CHECK: compute\(\) must return 42/);
            return { text: JSON.stringify({ verdict: 'questions', summary: 'Confirm constant', questions: ['Use 42?'] }) };
          },
        };
      }
    }

    const worker = new PipelineWorker(mcpChannel(registry), 'context-pack-ac1', fixture.executor, new TwoProfileFixtures());
    await worker.tick();

    const detail = await app.automationService.detail(run.id);
    assert.equal(detail.run.status, 'waiting', detail.run.summary);
    assert.deepEqual(seenProfiles, [
      { id: 'analyst-alpha', model: 'analyst-model-v1', role: 'analyst' },
      { id: 'developer-beta', model: 'developer-model-v2', role: 'developer' },
    ]);

    const devAttempt = detail.run.usageAttempts?.find(attempt => attempt.role === 'developer');
    assert.ok(devAttempt, 'Developer attempt should be recorded');

    const snapshot = await app.automationService.agentContext(run.id, devAttempt.id);
    assert.ok(snapshot.contextPack, 'Developer snapshot should contain contextPack');
    assert.equal(snapshot.contextPack.sha, detail.run.codeMap?.sha);
    assert.equal(snapshot.contextPack.references.length, 1);
    assert.equal(snapshot.contextPack.references[0].file, 'calc.ts');
    assert.equal(snapshot.contextPack.references[0].symbol, 'export function compute()');
    assert.equal('plan' in snapshot.contextPack, false);
    assert.equal('summary' in snapshot.contextPack, false);
    assert.match(snapshot.prompt, /Context Pack/);
    assert.match(snapshot.prompt, /calc\.ts#export function compute\(\)/);
    assert.match(snapshot.prompt, /AC-CHECK: compute\(\) must return 42/);
    assert.ok(developerPrompt.includes('calc.ts#export function compute()'));
  } finally {
    await app.close();
    await fixture.dispose();
  }
});

test('AC-2 stale references: partial drift omits stale file#symbol with diagnostic, full drift throws existing error', async () => {
  const fixture = await gitFixture();
  const app = await createContainer({ config: { appRoot: fixture.root, dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    await writeFile(path.join(fixture.repository, 'fresh.ts'), 'export function keepMe() { return 1; }\n');
    await writeFile(path.join(fixture.repository, 'stale.ts'), 'export function oldFn() { return 0; }\n');
    await fixture.git(['add', 'fresh.ts', 'stale.ts']);
    await fixture.git(['commit', '-m', 'add fresh and stale']);
    const sha = (await fixture.git(['rev-parse', 'HEAD'])).trim();

    const settings = {
      ...DEFAULT_AUTOMATION_SETTINGS,
      repositoryPath: fixture.repository,
      baseBranch: 'master',
      connections: [{ id: 'native', label: 'Native', kind: 'native' as const, supportsImages: false }],
      agents: [{ id: 'dev', role: 'developer' as const, runner: 'codex' as const, model: 'fixture', connectionId: 'native', instructions: '' }],
      pipeline: ['dev'],
      checks: [{ command: process.execPath, args: ['--version'] }],
    };
    await app.automationService.configure(settings);
    const task = await app.taskService.createTask({ title: 'Drift test', description: 'AC-DRIFT: keep fresh refs' });
    const run = await app.automationService.enqueue(task.id);

    const verifiedMap = await verifySources(
      {
        references: [
          { file: 'fresh.ts', symbol: 'export function keepMe()', kind: 'entry', reason: 'Fresh entry point' },
          { file: 'stale.ts', symbol: 'export function oldFn()', kind: 'change', reason: 'Stale target' },
        ],
        skills: [],
      },
      run,
      fixture.repository,
      sha,
      (args, dir) => fixture.git(args, dir),
      AbortSignal.timeout(5000),
    );

    const repo = new AgentRunRepository(app.db);
    const contexts = new AgentContexts(repo);
    const runWithMap: AgentRun = {
      ...run,
      codeMap: { ...verifiedMap, taskId: task.id, requirements: 'req-1', nodeId: 'rp-analyst' },
    };
    await repo.save(runWithMap);

    // Mutate only stale.ts to trigger partial drift.
    await writeFile(path.join(fixture.repository, 'stale.ts'), 'export function oldFn() { return 999; }\n');

    let capturedPrompt = '';
    const attemptId = randomUUID();
    const channel = {
      async call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
        if (name === AutomationTool.BeginStage) {
          const started = await contexts.start(runWithMap, task.id, attemptId, args.result as Parameters<AgentContexts['start']>[3]);
          return { attemptId, ...started } as T;
        }
        if (name === AutomationTool.Heartbeat) return runWithMap as T;
        return {} as T;
      },
    };

    class DriftFixtures extends AgentRunnerRegistry {
      public override get() {
        return {
          id: 'codex' as const,
          async run(job: AgentJob) {
            capturedPrompt = job.prompt;
            return { text: JSON.stringify({ verdict: 'questions', summary: 'Checked drift', questions: ['Proceed?'] }) };
          },
        };
      }
    }

    const packet = JSON.stringify({
      role: 'developer',
      task: { id: task.id, title: task.title, description: task.description },
      previousStage: {
        stage: 0, revision: 0, role: 'analyst', sha, requirementsKey: 'req-1',
        verdict: 'pass', summary: 'Analyzed', changedFiles: [],
        checks: [{ command: 'npm', args: ['run', 'typecheck'], exitCode: 0 }],
        current: true,
      },
    });

    const invokeAttempt = () => executeGuardedAgentAttempt({
      channel,
      registry: new DriftFixtures(),
      run: runWithMap,
      token: 'lease',
      profile: settings.agents[0],
      connection: settings.connections[0],
      stageSettings: settings,
      stageTaskId: task.id,
      worktree: fixture.repository,
      cwd: fixture.repository,
      prompt: 'Task description: AC-DRIFT: keep fresh refs',
      packet,
      requirementsKey: 'req-1',
      baseline: sha,
      key: 'stage-key',
      sessionKey: 'session-key',
      priorSha: sha,
      priorStatus: '',
      checkpoint: new StageCheckpoint(fixture.repository, 0, 0, args => fixture.git(args)),
      needsPreparation: false,
      overlapPreparation: false,
      writerReportsAcceptance: false,
      effectiveMaxToolCalls: 10,
      reviewImageData: [],
      hasDoctorRepair: false,
      hasRecovery: false,
      hasChannelError: () => false,
      controller: new AbortController(),
      phase: async (_p: RunPhase) => {},
      progress: () => {},
      redact: value => value,
      armBudget: () => {},
      clearBudget: () => {},
      setBudgetError: () => {},
      setPreparationError: () => {},
      setRun: () => {},
      setMetering: () => {},
      getMetering: () => undefined,
      reportUsage: async () => {},
      prepareStage: async () => {},
      guardGit: async (_w, _l, fn) => await fn(),
      git: (args, dir) => fixture.git(args, dir),
    });

    await invokeAttempt();

    const snapshot = await contexts.get(runWithMap.id, attemptId);
    assert.ok(snapshot.contextPack);
    assert.deepEqual(snapshot.contextPack.references.map(ref => ref.file), ['fresh.ts']);
    assert.deepEqual(snapshot.contextPack.omitted, ['stale.ts#export function oldFn()']);
    assert.deepEqual(snapshot.contextPack.checks, ['npm run typecheck (exit 0)']);

    const referencesSection = capturedPrompt.split('References:')[1]?.split('Checks:')[0] ?? '';
    assert.match(referencesSection, /fresh\.ts#export function keepMe\(\)/);
    assert.doesNotMatch(referencesSection, /stale\.ts#export function oldFn\(\)/);
    assert.match(capturedPrompt, /Omitted stale references: stale\.ts#export function oldFn\(\)/);
    assert.match(snapshot.prompt, /Omitted stale references: stale\.ts#export function oldFn\(\)/);

    // Mutate fresh.ts too -> all references are stale and no completedSteps -> must throw existing error.
    await writeFile(path.join(fixture.repository, 'fresh.ts'), 'export function keepMe() { return 2; }\n');
    await assert.rejects(invokeAttempt, /Ссылки устарели/);
  } finally {
    await app.close();
    await fixture.dispose();
  }
});

test('AC-2 blind isolation: blind developer receives no contextPack or codeMap and invalid contextPack always fails validation', async () => {
  const fixture = await gitFixture();
  const app = await createContainer({ config: { appRoot: fixture.root, dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    // Part 1: Direct AgentContexts.start validation & blind filtering
    const repo = new AgentRunRepository(app.db);
    const contexts = new AgentContexts(repo);
    const directTaskId = (await app.taskService.createTask({ title: 'Blind direct check' })).id;
    const directRun = {
      id: randomUUID(),
      taskId: directTaskId,
      settings: { ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: fixture.repository },
      stage: 0,
      revision: 0,
      updatedAt: new Date().toISOString(),
      status: 'running',
      codeMap: {
        taskId: directTaskId,
        requirements: 'req',
        nodeId: 'rp-analyst',
        sha: 'b'.repeat(40),
        references: [{ file: 'app.ts', symbol: 'export const x = 1', kind: 'entry' as const, reason: 'Entry', line: 1, digest: 'c'.repeat(64), indexed: false }],
        skills: [],
      },
    } as unknown as AgentRun;
    directRun.settings.agents = [{ id: 'dev', role: 'developer', runner: 'codex', model: 'test', instructions: '', connectionId: 'native' }];
    directRun.settings.pipeline = ['dev'];
    await repo.save(directRun);

    // Invalid contextPack MUST reject with VALIDATION_FAILED even in blind mode.
    await assert.rejects(
      async () => await contexts.start(directRun, directTaskId, randomUUID(), {
        prompt: 'blind prompt',
        promptChars: 12,
        mode: 'blind',
        images: 0,
        contextPack: { sha: 'invalid', references: [] } as unknown as ContextPack,
      }),
      (error: unknown) => (error as { code?: string })?.code === 'VALIDATION_FAILED',
    );

    // Valid contextPack in blind mode MUST NOT be persisted in snapshot (nor codeMap).
    const blindAttemptId = randomUUID();
    const validPack = buildContextPack({
      sha: 'b'.repeat(40),
      references: [{ file: 'app.ts', symbol: 'export const x = 1', line: 1, kind: 'entry', reason: 'Entry' }],
    });
    await contexts.start(directRun, directTaskId, blindAttemptId, {
      prompt: 'blind prompt',
      promptChars: 12,
      mode: 'blind',
      images: 0,
      contextPack: validPack,
    });
    const blindDirectSnapshot = await contexts.get(directRun.id, blindAttemptId);
    assert.equal(blindDirectSnapshot.contextPack, undefined);
    assert.equal(blindDirectSnapshot.codeMap, undefined);

    // Part 2: End-to-end PipelineWorker with blind developer node
    await writeFile(path.join(fixture.repository, 'blind.ts'), 'export function secretEntry() {}\n');
    await fixture.git(['add', 'blind.ts']);
    await fixture.git(['commit', '-m', 'add blind target']);

    const registry = new TrackerToolRegistry(app);
    const settings = {
      ...DEFAULT_AUTOMATION_SETTINGS,
      repositoryPath: fixture.repository,
      baseBranch: 'master',
      connections: [{ id: 'native', label: 'Native', kind: 'native' as const, supportsImages: false }],
      agents: [
        { id: 'analyst', role: 'analyst' as const, runner: 'codex' as const, model: 'analyst-m', connectionId: 'native', instructions: '' },
        { id: 'developer', role: 'developer' as const, runner: 'codex' as const, model: 'dev-m', connectionId: 'native', instructions: '' },
      ],
      pipeline: ['analyst', 'developer'],
      checks: [{ command: process.execPath, args: ['--version'] }],
    };
    const workflowGraph = planReviewPanelPreset.build(settings);
    for (const node of workflowGraph.nodes) {
      if (node.kind === 'agent' && node.role === 'developer') node.contextMode = 'blind';
    }
    await app.automationService.configure({ ...settings, workflowGraph });

    const task = await app.taskService.createTask({ title: 'Blind developer node test' });
    const run = await app.automationService.enqueue(task.id);

    let blindDevPrompt = '';
    class BlindFixtures extends AgentRunnerRegistry {
      public override get() {
        return {
          id: 'codex' as const,
          async run(job: AgentJob) {
            if (job.profile.role === 'analyst') {
              return {
                text: JSON.stringify({
                  verdict: 'pass',
                  summary: 'Mapped blind target',
                  plan: '1. Update blind.ts.',
                  codeMap: {
                    references: [{ file: 'blind.ts', symbol: 'export function secretEntry()', kind: 'entry', reason: 'Secret blind reason' }],
                    skills: [],
                  },
                }),
              };
            }
            blindDevPrompt = job.prompt;
            return { text: JSON.stringify({ verdict: 'questions', summary: 'Need info', questions: ['Clarify?'] }) };
          },
        };
      }
    }

    const worker = new PipelineWorker(mcpChannel(registry), 'context-pack-blind', fixture.executor, new BlindFixtures());
    await worker.tick();

    const detail = await app.automationService.detail(run.id);
    const devAttempt = detail.run.usageAttempts?.find(attempt => attempt.role === 'developer');
    assert.ok(devAttempt);
    const snapshot = await app.automationService.agentContext(run.id, devAttempt.id);
    assert.equal(snapshot.mode, 'blind');
    assert.equal(snapshot.contextPack, undefined);
    assert.equal(snapshot.codeMap, undefined);
    assert.doesNotMatch(blindDevPrompt, /Context Pack/);
    assert.doesNotMatch(blindDevPrompt, /Secret blind reason/);
  } finally {
    await app.close();
    await fixture.dispose();
  }
});

test('AC-3 fixture pilot: control vs experiment on same profile, SHA and checks writes .sat/context-pack-pilot.json', async () => {
  const fixture = await gitFixture();
  try {
    await writeFile(path.join(fixture.repository, 'index.ts'), 'export { formatPrice } from "./target.js";\n');
    await writeFile(path.join(fixture.repository, 'config.ts'), 'export const CURRENCY = "USD";\n');
    await writeFile(path.join(fixture.repository, 'helpers.ts'), 'export const pad = (v: number) => String(v);\n');
    await writeFile(path.join(fixture.repository, 'target.ts'), 'export function formatPrice(n: number) {\n  return String(n);\n}\n');
    await fixture.git(['add', 'index.ts', 'config.ts', 'helpers.ts', 'target.ts']);
    await fixture.git(['commit', '-m', 'pilot fixture repo']);
    const baseSha = (await fixture.git(['rev-parse', 'HEAD'])).trim();

    const sharedDeveloperProfile = {
      id: 'dev-pilot',
      role: 'developer' as const,
      runner: 'codex' as const,
      model: 'pilot-fixture-v1',
      connectionId: 'native',
      instructions: '',
    };
    const sharedCheck = {
      command: process.execPath,
      args: ['-e', "const fs=require('node:fs'); if(!fs.readFileSync('target.ts','utf8').includes('USD')) process.exit(1);"],
    };

    const runTrial = async (variant: 'control' | 'experiment') => {
      const app = await createContainer({ config: { appRoot: fixture.root, dbPath: ':memory:' }, logger: new SilentLogger() });
      try {
        const registry = new TrackerToolRegistry(app);
        const agents = variant === 'experiment'
          ? [
              { id: 'analyst-pilot', role: 'analyst' as const, runner: 'codex' as const, model: 'analyst-fixture-v1', connectionId: 'native', instructions: '' },
              sharedDeveloperProfile,
            ]
          : [sharedDeveloperProfile];
        const settings = {
          ...DEFAULT_AUTOMATION_SETTINGS,
          repositoryPath: fixture.repository,
          baseBranch: 'master',
          connections: [{ id: 'native', label: 'Native', kind: 'native' as const, supportsImages: false }],
          agents,
          pipeline: agents.map(agent => agent.id),
          checks: [sharedCheck],
        };
        const workflowGraph = variant === 'experiment'
          ? (() => {
              const g = planReviewPanelPreset.build(settings);
              return {
                ...g,
                nodes: g.nodes.filter(n => n.id !== 'rp-dev-plan'),
                edges: g.edges
                  .filter(e => e.from !== 'rp-dev-plan')
                  .map(e => (e.to === 'rp-dev-plan' ? { ...e, to: 'rp-dev-exec' } : e)),
              };
            })()
          : undefined;
        await app.automationService.configure({ ...settings, ...(workflowGraph ? { workflowGraph } : {}) });

        const task = await app.taskService.createTask({
          title: `Format price with USD (${variant})`,
          description: 'Append USD suffix in formatPrice(n) in target.ts.',
        });
        const run = await app.automationService.enqueue(task.id);

        const seenFiles = new Set<string>();
        let totalReads = 0;
        let repeatedReads = 0;
        let devDurationMs = 0;

        const recordRead = async (cwd: string, relFile: string) => {
          totalReads++;
          if (seenFiles.has(relFile)) repeatedReads++;
          else seenFiles.add(relFile);
          return await readFile(path.join(cwd, relFile), 'utf8');
        };

        class PilotFixtures extends AgentRunnerRegistry {
          public override get() {
            return {
              id: 'codex' as const,
              async run(job: AgentJob) {
                if (job.profile.role === 'analyst') {
                  return {
                    text: JSON.stringify({
                      verdict: 'pass',
                      summary: 'Located formatPrice in target.ts',
                      plan: '1. Update formatPrice in target.ts to include USD.',
                      codeMap: {
                        references: [
                          { file: 'target.ts', symbol: 'export function formatPrice(n: number)', kind: 'change', reason: 'Add USD suffix here' },
                        ],
                        skills: [],
                      },
                    }),
                  };
                }
                const startedAt = performance.now();
                const refMatch = job.prompt.match(/Context Pack[\s\S]*?- ([^#\s]+)#/);
                if (refMatch) {
                  // Experiment: open exact referenced file directly without exploratory re-reads.
                  const targetFile = refMatch[1];
                  await recordRead(job.cwd, targetFile);
                  await writeFile(path.join(job.cwd, targetFile), 'export function formatPrice(n: number) {\n  return `${n} USD`;\n}\n');
                  await RunWorkspace.atomic(path.join(job.cwd, '.sat', 'milestones.json'), {
                    milestones: [{ stepId: 'S1', status: 'done', evidence: targetFile }],
                  });
                } else {
                  // Control: exploratory scan + re-reads to confirm callers/config/target before editing.
                  for (const file of ['index.ts', 'config.ts', 'helpers.ts', 'target.ts']) {
                    await recordRead(job.cwd, file);
                  }
                  for (const file of ['index.ts', 'config.ts', 'helpers.ts', 'target.ts']) {
                    await recordRead(job.cwd, file);
                  }
                  await job.onCheckpoint?.({
                    summary: 'Located formatPrice after scanning files',
                    implementationPlan: ['Update target.ts formatPrice to append USD and verify with check'],
                  });
                  await writeFile(path.join(job.cwd, 'target.ts'), 'export function formatPrice(n: number) {\n  return `${n} USD`;\n}\n');
                }
                devDurationMs = Math.max(1, Math.round(performance.now() - startedAt));
                return {
                  text: JSON.stringify({
                    verdict: 'pass',
                    summary: `Updated formatPrice (${variant})`,
                    commitMessage: '[#SAT-167] - Обновлена функция formatPrice, чтобы добавить суффикс USD',
                  }),
                };
              },
            };
          }
        }

        const worker = new PipelineWorker(mcpChannel(registry), `pilot-${variant}`, fixture.executor, new PilotFixtures());
        await worker.tick();

        const detail = await app.automationService.detail(run.id);
        const devAttempt = detail.run.usageAttempts?.find(attempt => attempt.role === 'developer');
        assert.ok(devAttempt, `${variant}: developer attempt must exist`);
        const snapshot = await app.automationService.agentContext(run.id, devAttempt.id);
        const usage = devAttempt.usage;
        const hasValidUsage = TokenMeter.valid(usage);

        return {
          variant,
          profile: { id: sharedDeveloperProfile.id, model: sharedDeveloperProfile.model, runner: sharedDeveloperProfile.runner },
          sha: baseSha,
          status: detail.run.status,
          summary: detail.run.summary,
          totalReads,
          repeatedReads,
          tokens: hasValidUsage ? usage.inputTokens + usage.outputTokens : null,
          usageCoverage: { measured: hasValidUsage ? 1 : 0, total: 1, ratio: hasValidUsage ? 1 : 0 },
          promptChars: snapshot.promptChars,
          contextPackChars: snapshot.contextPack ? JSON.stringify(snapshot.contextPack).length : 0,
          referencesCount: snapshot.contextPack?.references.length ?? 0,
          durationMs: devDurationMs,
          checkResult: {
            command: [sharedCheck.command, ...sharedCheck.args].join(' '),
            passed: detail.run.status === 'review',
          },
        };
      } finally {
        await app.close();
      }
    };

    const control = await runTrial('control');
    const experiment = await runTrial('experiment');

    assert.equal(control.sha, experiment.sha);
    assert.equal(control.profile.id, experiment.profile.id);
    assert.equal(control.profile.model, experiment.profile.model);
    assert.equal(control.checkResult.passed, true, `control failed: ${control.status} ${control.summary}`);
    assert.equal(experiment.checkResult.passed, true, `experiment failed: ${experiment.status} ${experiment.summary}`);
    assert.equal(control.tokens, null);
    assert.equal(experiment.tokens, null);
    assert.equal(control.referencesCount, 0);
    assert.equal(experiment.referencesCount, 1);
    assert.ok(
      experiment.repeatedReads <= control.repeatedReads / 2,
      `Expected experiment.repeatedReads (${experiment.repeatedReads}) <= control.repeatedReads / 2 (${control.repeatedReads / 2})`,
    );

    const report = {
      taskId: 'SAT-167',
      kind: 'fixture-proxy',
      isLiveModelRun: false,
      generatedAt: new Date().toISOString(),
      methodology: 'Paired fixture comparison on identical developer profile, git SHA, repository files, and verification check. Repeated reads count re-reads of already opened source files during the developer stage.',
      profile: control.profile,
      sha: baseSha,
      control,
      experiment,
      comparison: {
        repeatedReadsControl: control.repeatedReads,
        repeatedReadsExperiment: experiment.repeatedReads,
        targetMet: experiment.repeatedReads <= control.repeatedReads / 2,
        sameCheckOutcome: control.checkResult.passed === experiment.checkResult.passed,
      },
      limitations: [
        'Fixture proxy run: deterministic local runner simulates file-read behavior rather than invoking a live LLM.',
        'Token usage is null because the fixture runner does not emit provider token telemetry (usageCoverage 0/1).',
      ],
      requiredLiveMeasurements: [
        'Paired live model run on the same task, profile, SHA, and checks (control without Context Pack vs experiment with Context Pack).',
        'Real token usage with provider usage coverage ratio.',
        'Wall-clock duration under live model latency and tool-call execution.',
      ],
    };

    const reportPath = path.join(process.cwd(), '.sat', 'context-pack-pilot.json');
    await RunWorkspace.atomic(reportPath, report);

    const saved = JSON.parse(await readFile(reportPath, 'utf8'));
    assert.equal(saved.isLiveModelRun, false);
    assert.equal(saved.control.tokens, null);
    assert.equal(saved.experiment.tokens, null);
    assert.equal(saved.comparison.targetMet, true);
    assert.equal(saved.comparison.sameCheckOutcome, true);
    assert.ok(Array.isArray(saved.requiredLiveMeasurements) && saved.requiredLiveMeasurements.length >= 3);
  } finally {
    await fixture.dispose();
  }
});
