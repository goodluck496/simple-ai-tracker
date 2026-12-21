import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AgentRole,
  ProviderKind,
  type AutomationSettings,
  type ModelConnection,
} from '../../../../shared/automation/contracts.js';
import type { Milestone } from '../../../../shared/automation/milestones.js';
import {
  OBSERVER_LIMITS,
  OBSERVER_SYSTEM_INSTRUCTIONS,
  ObserverProtocol,
  ObserverTrigger,
  ObserverVerdict,
  type ObserverAgentProfile,
  type ObserverCheckRecord,
} from '../../../../shared/automation/observer.js';
import { stageAuditRunner } from '../../../../shared/automation/stage-audit.js';
import type { StageNote } from '../../../../shared/automation/stage-note.js';
import type { TokenUsage } from '../../../../shared/automation/token-usage.js';
import { ExecutionScope } from '../runners/execution-scope.js';
import { NativeAgentRunner } from '../runners/native-runner.js';
import { UsageParser } from '../runners/usage-parser.js';
import { RunWorkspace } from './run-workspace.js';
import { StageMilestones } from './stage-milestones.js';

export interface ObserverSnapshot {
  readonly trigger: ObserverTrigger;
  readonly snapshotHash: string;
  readonly diffStat: string;
  readonly diffPreview: string;
  readonly untrackedFiles: string[];
  readonly closedMilestones: { stepId: string; evidence: string }[];
  readonly latestNote?: StageNote;
}

export interface ObserverModelInput {
  readonly taskSummary: string;
  readonly milestones: readonly { id: string; title: string; hint: string }[];
  readonly snapshot: ObserverSnapshot;
  readonly previousAlerts: readonly { status: string; signal?: string; stepId?: string; reason: string }[];
  readonly customInstructions?: string;
}

export type ObserverAssessor = (
  input: ObserverModelInput,
  signal: AbortSignal,
) => Promise<{ raw: string; usage?: TokenUsage }>;

export interface StageObserverOptions {
  readonly runId: string;
  readonly cwd: string;
  readonly settings: AutomationSettings;
  readonly config: ObserverAgentProfile;
  readonly connection: ModelConnection;
  readonly taskSummary: string;
  readonly milestones: readonly Milestone[];
  readonly runSignal: AbortSignal;
  readonly git: (args: string[], dir?: string) => Promise<string>;
  readonly progress: (text: string) => void;
  readonly redact: (value: string) => string;
  readonly onRecord: (record: ObserverCheckRecord) => Promise<void> | void;
  readonly onRedInterrupt: (record: ObserverCheckRecord) => void;
  readonly milestonePollMs?: number;
  readonly assessor?: ObserverAssessor;
}

/**
 * Parallel read-only observer that monitors an active writable agent stage.
 * Triggers on closed milestones, checkpoints, and a fallback diff interval.
 * Strictly fail-open: observer errors never abort the developer stage.
 */
export class StageObserver {
  private milestoneTimer?: ReturnType<typeof setInterval>;
  private fallbackTimer?: ReturnType<typeof setInterval>;
  private closed = false;
  private running?: Promise<void>;
  private pendingTrigger?: ObserverTrigger;
  private lastSnapshotHash = '';
  private lastMilestonesDigest = '';
  private latestNote?: StageNote;
  private checkCount = 0;
  private consecutiveYellowKey = '';
  private consecutiveYellowCount = 0;
  private readonly history: ObserverCheckRecord[] = [];
  private interruptRecord?: ObserverCheckRecord;

  private readonly maxChecks: number;
  private readonly diffLimitChars: number;
  private readonly fallbackIntervalMs: number;
  private readonly milestonePollMs: number;
  private readonly autoEscalateYellow: boolean;

  public constructor(private readonly options: StageObserverOptions) {
    this.maxChecks = options.config.maxChecksPerStage ?? OBSERVER_LIMITS.maxChecksPerStage.default;
    this.diffLimitChars = options.config.diffLimitChars ?? OBSERVER_LIMITS.diffLimitChars.default;
    this.fallbackIntervalMs = options.config.fallbackIntervalMs ?? OBSERVER_LIMITS.fallbackIntervalMs.default;
    this.milestonePollMs = options.milestonePollMs ?? OBSERVER_LIMITS.milestonePollMs;
    this.autoEscalateYellow = options.config.autoEscalateYellow !== false;
  }

  public get redInterrupt(): ObserverCheckRecord | undefined {
    return this.interruptRecord;
  }

  public get checks(): number {
    return this.checkCount;
  }

  public async start(): Promise<void> {
    if (this.closed) return;
    await this.clearAlertFile();
    this.lastMilestonesDigest = await this.milestonesDigest();
    this.milestoneTimer = setInterval(() => {
      void this.pollMilestones();
    }, this.milestonePollMs);
    this.fallbackTimer = setInterval(() => {
      this.schedule(ObserverTrigger.Interval);
    }, this.fallbackIntervalMs);
  }

  public notifyCheckpoint(note: StageNote): void {
    if (this.closed) return;
    this.latestNote = note;
    this.schedule(ObserverTrigger.Checkpoint);
  }

  public async close(): Promise<void> {
    this.closed = true;
    this.pendingTrigger = undefined;
    if (this.milestoneTimer) {
      clearInterval(this.milestoneTimer);
      this.milestoneTimer = undefined;
    }
    if (this.fallbackTimer) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = undefined;
    }
    if (this.running) {
      await this.running.catch(() => {});
    }
  }

  /** Exposed for deterministic testing and immediate event-driven triggers. */
  public schedule(trigger: ObserverTrigger): void {
    if (this.closed || this.interruptRecord || this.options.runSignal.aborted) return;
    if (this.checkCount >= this.maxChecks) return;
    if (this.running) {
      this.pendingTrigger = trigger;
      return;
    }
    this.running = this.runCycle(trigger).finally(() => {
      this.running = undefined;
      const next = this.pendingTrigger;
      this.pendingTrigger = undefined;
      if (next && !this.closed && !this.interruptRecord && !this.options.runSignal.aborted && this.checkCount < this.maxChecks) {
        this.schedule(next);
      }
    });
  }

  private async pollMilestones(): Promise<void> {
    if (this.closed || this.interruptRecord || this.options.runSignal.aborted) return;
    try {
      const digest = await this.milestonesDigest();
      if (digest && digest !== this.lastMilestonesDigest) {
        this.lastMilestonesDigest = digest;
        this.schedule(ObserverTrigger.Milestone);
      }
    } catch {
      // Fail-open on transient filesystem races while the agent writes milestones.json.
    }
  }

  private async milestonesDigest(): Promise<string> {
    const marks = await StageMilestones.read(this.options.cwd);
    if (!marks.length) return '';
    return createHash('sha256').update(JSON.stringify(marks)).digest('hex');
  }

  private async runCycle(trigger: ObserverTrigger): Promise<void> {
    const started = performance.now();
    try {
      const snapshot = await this.collectSnapshot(trigger);
      if (!snapshot) return;
      if (snapshot.snapshotHash === this.lastSnapshotHash) return;
      if (trigger === ObserverTrigger.Interval && !snapshot.diffStat && !snapshot.untrackedFiles.length) return;
      if (this.closed || this.interruptRecord || this.options.runSignal.aborted) return;

      this.lastSnapshotHash = snapshot.snapshotHash;
      this.checkCount++;

      const timeoutSignal = AbortSignal.timeout(OBSERVER_LIMITS.requestTimeoutMs);
      const combinedSignal = AbortSignal.any([this.options.runSignal, timeoutSignal]);
      const input: ObserverModelInput = {
        taskSummary: this.options.taskSummary,
        milestones: this.options.milestones.map(m => ({ id: m.id, title: m.title, hint: m.hint })),
        snapshot,
        previousAlerts: this.history
          .filter(item => item.status !== ObserverVerdict.Green)
          .slice(-3)
          .map(item => ({ status: item.status, signal: item.signal, stepId: item.stepId, reason: item.reason })),
        customInstructions: this.options.config.instructions?.trim() || undefined,
      };

      const assessor = this.options.assessor ?? ((payload, sig) => this.assess(payload, sig));
      const { raw, usage } = await assessor(input, combinedSignal);
      if (this.closed || this.options.runSignal.aborted) return;

      const parsed = ObserverProtocol.parse(raw);
      let status = parsed.status;
      let escalated = false;

      if (status === ObserverVerdict.Yellow) {
        const key = `${parsed.signal ?? ''}:${parsed.stepId ?? ''}`;
        if (key === this.consecutiveYellowKey) {
          this.consecutiveYellowCount++;
        } else {
          this.consecutiveYellowKey = key;
          this.consecutiveYellowCount = 1;
        }
        if (this.autoEscalateYellow && this.consecutiveYellowCount >= OBSERVER_LIMITS.yellowEscalationCount) {
          status = ObserverVerdict.Red;
          escalated = true;
        }
      } else if (status === ObserverVerdict.Green) {
        this.consecutiveYellowKey = '';
        this.consecutiveYellowCount = 0;
      }

      const record: ObserverCheckRecord = {
        status,
        ...(parsed.signal ? { signal: parsed.signal } : {}),
        ...(parsed.stepId ? { stepId: parsed.stepId } : {}),
        reason: this.options.redact(parsed.reason),
        ...(parsed.correction ? { correction: this.options.redact(parsed.correction) } : {}),
        at: new Date().toISOString(),
        trigger,
        snapshotHash: snapshot.snapshotHash,
        elapsedMs: Math.round(performance.now() - started),
        ...(escalated ? { escalated: true } : {}),
        ...(usage ? { usage } : {}),
      };
      this.history.push(record);

      const alertPayload = ObserverProtocol.toAlertFile(record);
      if (alertPayload) {
        await RunWorkspace.atomic(path.join(this.options.cwd, OBSERVER_LIMITS.alertFile), alertPayload);
      } else {
        await this.clearAlertFile();
      }

      this.options.progress(`[Наблюдатель] ${ObserverProtocol.formatEventText(record)}\n`);
      await Promise.resolve(this.options.onRecord(record)).catch(() => {});

      if (record.status === ObserverVerdict.Red && !this.interruptRecord) {
        this.interruptRecord = record;
        this.options.onRedInterrupt(record);
      }
    } catch (error) {
      if (this.closed || this.options.runSignal.aborted) return;
      const detail = error instanceof Error ? error.message : String(error);
      this.options.progress(`[Наблюдатель] Проверка пропущена (fail-open): ${this.options.redact(detail).slice(0, 300)}\n`);
    }
  }

  private async collectSnapshot(trigger: ObserverTrigger): Promise<ObserverSnapshot | null> {
    const { cwd, git } = this.options;
    const [diffStatRaw, diffRaw, untrackedRaw, marks] = await Promise.all([
      git(['diff', '--stat', 'HEAD', '--', '.', ':!.sat'], cwd).catch(() => ''),
      git(['diff', '-U2', 'HEAD', '--', '.', ':!.sat'], cwd).catch(() => ''),
      git(['ls-files', '--others', '--exclude-standard', '--', '.', ':!.sat'], cwd).catch(() => ''),
      StageMilestones.read(cwd),
    ]);
    const diffStat = diffStatRaw.trim().slice(0, 2000);
    const diffPreview = diffRaw.trim().slice(0, this.diffLimitChars);
    const untrackedFiles = untrackedRaw
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => Boolean(line) && !/(^|\/)(?:node_modules|\.sat|\.codegraph)(?:\/|$)/.test(line))
      .slice(0, 40);
    const closedMilestones = marks.map(m => ({ stepId: m.stepId, evidence: m.evidence }));
    const payload = {
      diffStat,
      diffPreview,
      untrackedFiles,
      closedMilestones,
      latestNote: this.latestNote,
    };
    const snapshotHash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    return { trigger, snapshotHash, ...payload };
  }

  private async clearAlertFile(): Promise<void> {
    await fs.rm(path.join(this.options.cwd, OBSERVER_LIMITS.alertFile), { force: true }).catch(() => {});
  }

  private async assess(input: ObserverModelInput, signal: AbortSignal): Promise<{ raw: string; usage?: TokenUsage }> {
    const { config, connection } = this.options;
    const serialized = JSON.stringify(input);
    if (connection.kind === ProviderKind.Native) {
      return await this.assessWithCli(config, connection, serialized, signal);
    }
    return await this.assessWithApi(config, connection, serialized, signal);
  }

  private async assessWithApi(
    config: ObserverAgentProfile,
    connection: ModelConnection,
    input: string,
    signal: AbortSignal,
  ): Promise<{ raw: string; usage?: TokenUsage }> {
    const base = connection.baseUrl?.replace(/\/$/, '');
    if (!base) throw new Error('Observer endpoint missing');
    const url = `${base}${connection.kind === ProviderKind.Ollama && !base.endsWith('/v1') ? '/v1' : ''}/chat/completions`;
    const secret = connection.credentialEnv ? process.env[connection.credentialEnv] : undefined;
    if (connection.credentialEnv && !secret) throw new Error('Observer credential missing');
    const response = await fetch(url, {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(secret ? { Authorization: `Bearer ${secret}` } : {}) },
      body: JSON.stringify({
        model: config.model,
        max_tokens: 500,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: OBSERVER_SYSTEM_INSTRUCTIONS },
          { role: 'user', content: input },
        ],
      }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json() as { choices?: { message?: { content?: unknown } }[]; usage?: unknown };
    const raw = payload.choices?.[0]?.message?.content;
    return { raw: typeof raw === 'string' ? raw : '', usage: UsageParser.compatible(payload.usage) };
  }

  private async assessWithCli(
    config: ObserverAgentProfile,
    connection: ModelConnection,
    input: string,
    signal: AbortSignal,
  ): Promise<{ raw: string; usage?: TokenUsage }> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-observer-'));
    try {
      const runner = stageAuditRunner(connection);
      const prompt = [
        OBSERVER_SYSTEM_INSTRUCTIONS,
        'Use ONLY the supplied JSON snapshot. Do not run tools or inspect files.',
        'Wrap the observer JSON object as a string in the summary field of the required outcome. Use verdict "pass".',
        input,
      ].join('\n\n');
      const result = await ExecutionScope.run({}, () => new NativeAgentRunner(runner).run({
        runId: this.options.runId,
        cwd: dir,
        prompt,
        connection,
        profile: { ...config, runner, role: AgentRole.Doctor },
        settings: { ...this.options.settings, timeoutMinutes: 1 },
        signal,
      }, () => {}, { audit: true }));
      return { raw: result.text, usage: result.usage };
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
