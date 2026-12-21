import type { AgentProfile, RunnerId } from './contracts.js';
import type { TokenUsage } from './token-usage.js';

export const ObserverVerdict = {
  Green: 'green',
  Yellow: 'yellow',
  Red: 'red',
} as const;
export type ObserverVerdict = typeof ObserverVerdict[keyof typeof ObserverVerdict];
export const OBSERVER_VERDICTS: readonly ObserverVerdict[] = Object.values(ObserverVerdict);

export const ObserverSignal = {
  ScopeDrift: 'scope_drift',
  MilestoneMismatch: 'milestone_mismatch',
  RequirementViolation: 'requirement_violation',
  LoopStall: 'loop_stall',
  TestWeakening: 'test_weakening',
} as const;
export type ObserverSignal = typeof ObserverSignal[keyof typeof ObserverSignal];
export const OBSERVER_SIGNALS: readonly ObserverSignal[] = Object.values(ObserverSignal);

export const ObserverTrigger = {
  Milestone: 'milestone',
  Checkpoint: 'checkpoint',
  Interval: 'interval',
} as const;
export type ObserverTrigger = typeof ObserverTrigger[keyof typeof ObserverTrigger];

export const OBSERVER_LIMITS = {
  alertFile: '.sat/observer-alert.json',
  fallbackIntervalMs: { min: 15_000, max: 300_000, default: 45_000 },
  milestonePollMs: 2_000,
  maxChecksPerStage: { min: 1, max: 20, default: 8 },
  maxRedInterrupts: { min: 0, max: 3, default: 1 },
  diffLimitChars: { min: 1_000, max: 24_000, default: 8_000 },
  requestTimeoutMs: 30_000,
  reasonChars: 400,
  correctionChars: 400,
  yellowEscalationCount: 2,
} as const;

export interface ObserverSettings {
  id?: string;
  role?: 'stage-observer';
  enabled?: boolean;
  runner?: RunnerId;
  connectionId: string;
  model: string;
  nativeProfile?: string;
  command?: string;
  args?: string[];
  instructions?: string;
  fallbackIntervalMs?: number;
  maxChecksPerStage?: number;
  maxRedInterrupts?: number;
  diffLimitChars?: number;
  autoEscalateYellow?: boolean;
}

export interface ObserverAssessment {
  status: ObserverVerdict;
  signal?: ObserverSignal;
  stepId?: string;
  reason: string;
  correction?: string;
}

export interface ObserverCheckRecord extends ObserverAssessment {
  at: string;
  trigger: ObserverTrigger;
  snapshotHash: string;
  elapsedMs: number;
  escalated?: boolean;
  usage?: TokenUsage;
}

export interface ObserverRunState {
  status: ObserverVerdict;
  updatedAt: string;
  reason: string;
  signal?: ObserverSignal;
  stepId?: string;
  correction?: string;
  checks: number;
  redInterrupts: number;
}

export interface ObserverAlertFile {
  status: 'yellow' | 'red';
  at: string;
  signal?: ObserverSignal;
  stepId?: string;
  reason: string;
  correction?: string;
}

export type ObserverAgentProfile = Pick<
  AgentProfile,
  'id' | 'runner' | 'connectionId' | 'model' | 'instructions' | 'nativeProfile' | 'command' | 'args'
> & {
  role: 'stage-observer';
  enabled?: boolean;
  fallbackIntervalMs?: number;
  maxChecksPerStage?: number;
  maxRedInterrupts?: number;
  diffLimitChars?: number;
  autoEscalateYellow?: boolean;
};

export const OBSERVER_SYSTEM_INSTRUCTIONS =
  'You are a parallel read-only development observer verifying whether an active coding agent is following the approved plan and task requirements. '
  + 'Inspect ONLY the supplied task brief, acceptance criteria, plan steps, milestone marks, checkpoint note, and current git diff. '
  + 'Do NOT use tools or request file edits. Return ONLY one JSON object: '
  + '{"status":"green|yellow|red","signal":"scope_drift|milestone_mismatch|requirement_violation|loop_stall|test_weakening","stepId":"S1","reason":"concise factual finding in Russian","correction":"one concrete corrective action in Russian"}. '
  + 'Use "green" when work matches the plan and requirements (omit signal and correction). '
  + 'Use "yellow" for mild drift, missing focused test, or unverified milestone claim that can be corrected in-flight. '
  + 'Use "red" ONLY for clear severe violations: editing unrelated files outside scope, contradicting explicit requirements/user answers, weakening/deleting tests, marking a milestone done with no matching code change, or repeating the same broken edit in a loop.';

export class ObserverProtocol {
  public static parse(raw: string): ObserverAssessment {
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    let parsed: unknown = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && typeof (parsed as { summary?: unknown }).summary === 'string' && !(parsed as { status?: unknown }).status) {
      // Native CLI runners wrap JSON inside {"verdict":"pass","summary":"{...}"}.
      parsed = JSON.parse((parsed as { summary: string }).summary);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Observer response must be a JSON object.');
    }
    const obj = parsed as Record<string, unknown>;
    const status = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
    if (!OBSERVER_VERDICTS.includes(status as ObserverVerdict)) {
      throw new Error(`Invalid observer status: ${String(obj.status)}`);
    }
    const rawReason = typeof obj.reason === 'string' ? obj.reason.trim() : '';
    const reason = (rawReason || (status === ObserverVerdict.Green ? 'Разработка идёт по плану.' : '')).slice(0, OBSERVER_LIMITS.reasonChars);
    if (status !== ObserverVerdict.Green && !reason) {
      throw new Error('Non-green observer verdict requires a non-empty reason.');
    }
    const rawSignal = typeof obj.signal === 'string' ? obj.signal.trim().toLowerCase() : '';
    const signal = OBSERVER_SIGNALS.includes(rawSignal as ObserverSignal) ? rawSignal as ObserverSignal : undefined;
    const rawStep = typeof obj.stepId === 'string' ? obj.stepId.trim().toUpperCase() : '';
    const stepId = /^S\d{1,2}$/.test(rawStep) ? rawStep : undefined;
    const rawCorrection = typeof obj.correction === 'string' ? obj.correction.trim().slice(0, OBSERVER_LIMITS.correctionChars) : '';
    return {
      status: status as ObserverVerdict,
      ...(signal ? { signal } : {}),
      ...(stepId ? { stepId } : {}),
      reason,
      ...(rawCorrection ? { correction: rawCorrection } : {}),
    };
  }

  public static formatEventText(record: ObserverCheckRecord): string {
    const badge = record.status === ObserverVerdict.Red ? '🔴 RED'
      : record.status === ObserverVerdict.Yellow ? '🟡 YELLOW'
        : '🟢 GREEN';
    const meta = [
      record.stepId ? `[${record.stepId}]` : '',
      record.signal ? `(${record.signal})` : '',
      record.escalated ? '[эскалация]' : '',
    ].filter(Boolean).join(' ');
    const base = `${badge}${meta ? ` ${meta}` : ''}: ${record.reason}`;
    return record.correction ? `${base}\nКорректировка: ${record.correction}` : base;
  }

  public static formatRecovery(record: ObserverCheckRecord): string {
    const parts = [
      `Параллельный наблюдатель остановил попытку (RED${record.signal ? ` / ${record.signal}` : ''}${record.stepId ? ` / шаг ${record.stepId}` : ''}).`,
      `Причина: ${record.reason}`,
      ...(record.correction ? [`Что исправить: ${record.correction}`] : []),
      'Сохрани валидные правки в worktree, устрани указанное отклонение и продолжи строго по утверждённому плану.',
    ];
    return parts.join('\n');
  }

  public static toAlertFile(record: ObserverCheckRecord): ObserverAlertFile | null {
    if (record.status === ObserverVerdict.Green) return null;
    return {
      status: record.status,
      at: record.at,
      ...(record.signal ? { signal: record.signal } : {}),
      ...(record.stepId ? { stepId: record.stepId } : {}),
      reason: record.reason,
      ...(record.correction ? { correction: record.correction } : {}),
    };
  }
}
