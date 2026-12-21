import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  AgentRole,
  AgentVerdict,
  DEFAULT_AUTOMATION_SETTINGS,
  ProviderKind,
  RunStatus,
  RunnerId,
  type AgentJob,
  type AgentRun,
  type AgentRunner,
  type AutomationSettings,
  type RunnerResult,
} from '../../../../shared/automation/contracts.js';
import { ObserverSignal, ObserverVerdict } from '../../../../shared/automation/observer.js';
import { AutomationTool } from '../../../../shared/automation/protocol.js';
import type { AgentRunnerRegistry } from '../runners/registry.js';
import type { TrackerChannel } from './mcp-client.js';
import { StageCheckpoint } from './stage-checkpoint.js';
import { executeGuardedAgentAttempt } from './stage-execution.js';
import type { ObserverAssessor } from './stage-observer.js';

function makeSettings(maxRedInterrupts: number): AutomationSettings {
  return {
    ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    repositoryPath: '/repo',
    baseBranch: 'main',
    connections: [{ id: 'conn-1', label: 'Ollama', kind: ProviderKind.Ollama, baseUrl: 'http://127.0.0.1:11434', supportsImages: false }],
    agents: [{ id: 'dev', role: AgentRole.Developer, runner: RunnerId.ModelApi, connectionId: 'conn-1', model: 'dev-model', instructions: '' }],
    pipeline: ['dev'],
    observerAgent: {
      id: 'stage-observer',
      role: 'stage-observer',
      runner: RunnerId.ModelApi,
      connectionId: 'conn-1',
      model: 'obs-model',
      instructions: '',
      enabled: true,
      fallbackIntervalMs: 60_000,
      maxChecksPerStage: 4,
      maxRedInterrupts,
    },
  };
}

function makeRun(settings: AutomationSettings): AgentRun {
  const now = new Date().toISOString();
  return {
    id: 'run-obs-1',
    taskId: 'SAT-999',
    status: RunStatus.Running,
    stage: 0,
    revision: 0,
    workerId: 'w1',
    leaseToken: 'tok-1',
    leaseUntil: new Date(Date.now() + 60_000).toISOString(),
    settings,
    createdAt: now,
    updatedAt: now,
    branch: 'sat/run-obs-1',
    commitSha: 'a'.repeat(40),
    summary: '',
  };
}

describe('executeGuardedAgentAttempt with StageObserver', () => {
  it('aborts only the agent attempt on RED and returns recovered=true while preserving run controller', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-exec-obs-'));
    await fs.mkdir(path.join(dir, '.sat'), { recursive: true });
    try {
      const settings = makeSettings(1);
      const run = makeRun(settings);
      const observerEvents: unknown[] = [];

      const channel: TrackerChannel = {
        workspace: 'default',
        async call<T>(tool: string, args?: Record<string, unknown>): Promise<T> {
          if (tool === AutomationTool.BeginStage) return { attemptId: 'att-1' } as T;
          if (tool === AutomationTool.Heartbeat) return run as T;
          if (tool === AutomationTool.StageObserver) {
            observerEvents.push(args?.['record']);
            return { status: 'red', checks: 1, redInterrupts: 1 } as T;
          }
          return { ok: true } as T;
        },
      };

      const fakeRunner: AgentRunner = {
        id: RunnerId.ModelApi,
        async run(job: AgentJob): Promise<RunnerResult> {
          // Trigger observer via checkpoint callback and wait until agentAbort fires.
          await job.onCheckpoint?.({ summary: 'Editing unrelated file', completedSteps: [] });
          await new Promise<void>((_, reject) => {
            if (job.signal.aborted) { reject(new Error('Aborted')); return; }
            job.signal.addEventListener('abort', () => reject(new Error('Aborted by observer')), { once: true });
          });
          return { text: '{"verdict":"pass","summary":"done"}' };
        },
      };

      const registry = { get: () => fakeRunner } as unknown as AgentRunnerRegistry;
      const assessor: ObserverAssessor = async () => ({
        raw: JSON.stringify({
          status: ObserverVerdict.Red,
          signal: ObserverSignal.ScopeDrift,
          stepId: 'S1',
          reason: 'Агент правит посторонний модуль вне плана',
          correction: 'Откати правки и работай только с целевым файлом',
        }),
      });

      const controller = new AbortController();
      const packet = JSON.stringify({
        role: 'developer',
        task: { id: 'SAT-999', title: 'Test task', description: 'Fix bug' },
        workOrder: { steps: [{ id: 'S1', kind: 'step', text: '1. Edit target.ts. Verify: test' }] },
      });
      const checkpoint = new StageCheckpoint(dir, 0, 0, async () => '');

      const first = await executeGuardedAgentAttempt({
        channel,
        registry,
        run,
        token: 'tok-1',
        profile: settings.agents[0],
        connection: settings.connections[0],
        stageSettings: settings,
        stageTaskId: 'SAT-999',
        worktree: dir,
        cwd: dir,
        prompt: 'prompt',
        packet,
        requirementsKey: 'req-1',
        baseline: 'a'.repeat(40),
        key: 'k'.repeat(64),
        sessionKey: 's'.repeat(64),
        priorSha: 'a'.repeat(40),
        priorStatus: '',
        checkpoint,
        needsPreparation: false,
        overlapPreparation: false,
        writerReportsAcceptance: false,
        effectiveMaxToolCalls: 20,
        reviewImageData: [],
        hasDoctorRepair: false,
        hasRecovery: false,
        observerRedInterrupts: 0,
        observerAssessor: assessor,
        hasChannelError: () => false,
        controller,
        phase: async () => {},
        progress: () => {},
        redact: v => v,
        armBudget: () => {},
        clearBudget: () => {},
        setBudgetError: () => {},
        setPreparationError: () => {},
        setRun: () => {},
        setMetering: () => {},
        getMetering: () => undefined,
        reportUsage: async () => {},
        prepareStage: async () => {},
        guardGit: async (_w, _s, fn) => await fn(),
        git: async args => (args[0] === 'diff' ? 'diff --git a/other.ts b/other.ts' : ''),
      });

      assert.equal(controller.signal.aborted, false, 'Run-level controller must remain active');
      assert.equal(first.recovered, true);
      if (first.recovered) {
        assert.equal(first.observerRedInterrupt, true);
        assert.match(first.recoveryError, /посторонний модуль/);
      }
      assert.equal(observerEvents.length, 1);

      // Second RED when maxRedInterrupts=1 is already exhausted -> ChangesRequested (not recovered)
      const second = await executeGuardedAgentAttempt({
        channel,
        registry,
        run,
        token: 'tok-1',
        profile: settings.agents[0],
        connection: settings.connections[0],
        stageSettings: settings,
        stageTaskId: 'SAT-999',
        worktree: dir,
        cwd: dir,
        prompt: 'prompt',
        packet,
        requirementsKey: 'req-1',
        baseline: 'a'.repeat(40),
        key: 'k'.repeat(64),
        sessionKey: 's'.repeat(64),
        priorSha: 'a'.repeat(40),
        priorStatus: '',
        checkpoint,
        needsPreparation: false,
        overlapPreparation: false,
        writerReportsAcceptance: false,
        effectiveMaxToolCalls: 20,
        reviewImageData: [],
        hasDoctorRepair: false,
        hasRecovery: true,
        observerRedInterrupts: 1,
        observerAssessor: assessor,
        hasChannelError: () => false,
        controller,
        phase: async () => {},
        progress: () => {},
        redact: v => v,
        armBudget: () => {},
        clearBudget: () => {},
        setBudgetError: () => {},
        setPreparationError: () => {},
        setRun: () => {},
        setMetering: () => {},
        getMetering: () => undefined,
        reportUsage: async () => {},
        prepareStage: async () => {},
        guardGit: async (_w, _s, fn) => await fn(),
        git: async args => (args[0] === 'diff' ? 'diff --git a/other.ts b/other.ts' : ''),
      });

      assert.equal(second.recovered, false);
      if (!second.recovered) {
        assert.equal(second.outcome.verdict, AgentVerdict.ChangesRequested);
        assert.match(second.outcome.summary, /посторонний модуль/);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
