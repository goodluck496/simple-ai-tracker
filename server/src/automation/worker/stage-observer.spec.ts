import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_AUTOMATION_SETTINGS,
  ProviderKind,
  RunnerId,
  type ModelConnection,
} from '../../../../shared/automation/contracts.js';
import {
  OBSERVER_LIMITS,
  ObserverSignal,
  ObserverTrigger,
  ObserverVerdict,
  type ObserverAgentProfile,
  type ObserverCheckRecord,
} from '../../../../shared/automation/observer.js';
import { StageObserver, type ObserverAssessor } from './stage-observer.js';

const CONNECTION: ModelConnection = {
  id: 'conn-1',
  label: 'Ollama',
  kind: ProviderKind.Ollama,
  baseUrl: 'http://127.0.0.1:11434',
  supportsImages: false,
};

function makeConfig(overrides: Partial<ObserverAgentProfile> = {}): ObserverAgentProfile {
  return {
    id: 'stage-observer',
    role: 'stage-observer',
    runner: RunnerId.ModelApi,
    connectionId: CONNECTION.id,
    model: 'test-model',
    instructions: '',
    enabled: true,
    fallbackIntervalMs: 60_000,
    maxChecksPerStage: 8,
    maxRedInterrupts: 1,
    autoEscalateYellow: true,
    ...overrides,
  };
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-observer-test-'));
  await fs.mkdir(path.join(dir, '.sat'), { recursive: true });
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

describe('StageObserver', () => {
  it('writes alert file on yellow, clears on green, and deduplicates identical snapshots', async () => {
    await withTempDir(async dir => {
      let diffText = 'diff --git a/a.ts b/a.ts\n+const x = 1;';
      const responses = [
        JSON.stringify({ status: 'yellow', signal: 'scope_drift', stepId: 'S1', reason: 'Лишний файл', correction: 'Убери правку' }),
        JSON.stringify({ status: 'green', reason: 'Всё по плану' }),
      ];
      let calls = 0;
      const records: ObserverCheckRecord[] = [];
      const controller = new AbortController();

      const assessor: ObserverAssessor = async () => ({ raw: responses[calls++] ?? responses[1] });
      const observer = new StageObserver({
        runId: 'run-1',
        cwd: dir,
        settings: DEFAULT_AUTOMATION_SETTINGS,
        config: makeConfig(),
        connection: CONNECTION,
        taskSummary: 'Task summary',
        milestones: [{ id: 'S1', title: 'Step 1', hint: 'Edit a.ts' }],
        runSignal: controller.signal,
        git: async args => (args[0] === 'diff' ? diffText : ''),
        progress: () => {},
        redact: v => v,
        onRecord: r => { records.push(r); },
        onRedInterrupt: () => { assert.fail('Should not interrupt on yellow/green'); },
        milestonePollMs: 5000,
        assessor,
      });

      await observer.start();
      try {
        observer.schedule(ObserverTrigger.Interval);
        await waitFor(() => records.length === 1);
        assert.equal(records[0].status, ObserverVerdict.Yellow);

        const alertRaw = JSON.parse(await fs.readFile(path.join(dir, OBSERVER_LIMITS.alertFile), 'utf8'));
        assert.equal(alertRaw.status, 'yellow');
        assert.equal(alertRaw.stepId, 'S1');

        // Identical snapshot must be deduplicated (no extra LLM call)
        observer.schedule(ObserverTrigger.Interval);
        await new Promise(resolve => setTimeout(resolve, 80));
        assert.equal(calls, 1);

        // New diff -> green -> alert file removed
        diffText = 'diff --git a/a.ts b/a.ts\n+const x = 2;';
        observer.notifyCheckpoint({ summary: 'Fixed drift', completedSteps: ['S1'] });
        await waitFor(() => records.length === 2);
        assert.equal(records[1].status, ObserverVerdict.Green);
        await assert.rejects(() => fs.access(path.join(dir, OBSERVER_LIMITS.alertFile)));
      } finally {
        await observer.close();
      }
    });
  });

  it('auto-escalates 2 consecutive yellow verdicts on the same signal/step to red and triggers interrupt', async () => {
    await withTempDir(async dir => {
      let diffCounter = 0;
      const records: ObserverCheckRecord[] = [];
      let interrupted: ObserverCheckRecord | undefined;
      const controller = new AbortController();

      const assessor: ObserverAssessor = async () => ({
        raw: JSON.stringify({
          status: 'yellow',
          signal: ObserverSignal.ScopeDrift,
          stepId: 'S2',
          reason: 'Всё ещё правит посторонний модуль',
          correction: 'Откати лишнее',
        }),
      });

      const observer = new StageObserver({
        runId: 'run-2',
        cwd: dir,
        settings: DEFAULT_AUTOMATION_SETTINGS,
        config: makeConfig({ autoEscalateYellow: true }),
        connection: CONNECTION,
        taskSummary: 'Task summary',
        milestones: [{ id: 'S2', title: 'Step 2', hint: 'Edit b.ts' }],
        runSignal: controller.signal,
        git: async args => (args[0] === 'diff' ? `diff-${diffCounter}` : ''),
        progress: () => {},
        redact: v => v,
        onRecord: r => { records.push(r); },
        onRedInterrupt: r => { interrupted = r; },
        milestonePollMs: 5000,
        assessor,
      });

      await observer.start();
      try {
        diffCounter = 1;
        observer.schedule(ObserverTrigger.Interval);
        await waitFor(() => records.length === 1);
        assert.equal(records[0].status, ObserverVerdict.Yellow);
        assert.equal(interrupted, undefined);

        diffCounter = 2;
        observer.schedule(ObserverTrigger.Interval);
        await waitFor(() => records.length === 2);
        assert.equal(records[1].status, ObserverVerdict.Red);
        assert.equal(records[1].escalated, true);
        assert.ok(interrupted);
        assert.equal(observer.redInterrupt?.status, ObserverVerdict.Red);
      } finally {
        await observer.close();
      }
    });
  });

  it('triggers on milestone file updates and stays fail-open on assessor errors', async () => {
    await withTempDir(async dir => {
      const logs: string[] = [];
      let calls = 0;
      const controller = new AbortController();

      const assessor: ObserverAssessor = async () => {
        calls++;
        throw new Error('Transient LLM 503');
      };

      const observer = new StageObserver({
        runId: 'run-3',
        cwd: dir,
        settings: DEFAULT_AUTOMATION_SETTINGS,
        config: makeConfig(),
        connection: CONNECTION,
        taskSummary: 'Task summary',
        milestones: [{ id: 'S1', title: 'Step 1', hint: 'Edit a.ts' }],
        runSignal: controller.signal,
        git: async () => 'diff-content',
        progress: text => { logs.push(text); },
        redact: v => v,
        onRecord: () => {},
        onRedInterrupt: () => { assert.fail('Fail-open must not interrupt'); },
        milestonePollMs: 40,
        assessor,
      });

      await observer.start();
      try {
        await fs.writeFile(
          path.join(dir, '.sat', 'milestones.json'),
          JSON.stringify({ milestones: [{ stepId: 'S1', status: 'done', evidence: 'a.ts' }] }),
        );
        await waitFor(() => calls === 1);
        await waitFor(() => logs.some(line => line.includes('fail-open')));
        assert.equal(observer.redInterrupt, undefined);
      } finally {
        await observer.close();
      }
    });
  });
});
