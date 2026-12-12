/**
 * Stage execution budget: soft limit, grace period and hang detection.
 *
 * The worker used to abort an agent exactly at 100% of the stage limit, which lost the final
 * `outcome` when only a commit or a running `npm test` was missing. The policy below splits the
 * stage window into a soft limit (the agent is asked to start finalizing) and a hard limit
 * (kill) that includes the grace buffer. Hang detection stops a silent process immediately.
 *
 * Every value carries its unit: percentages are percent, durations are milliseconds, limits on
 * tool calls are counts.
 */
export const STAGE_GRACE = {
  /** Share of the stage window after which the agent is asked to finalize, in percent (85–90% required). */
  softLimitPercent: 88,
  /** Extra time after the soft limit for the final commit/check, in milliseconds (2.5 minutes). */
  graceMs: 150_000,
  /** Extra tool calls after the soft tool-call limit, in calls. */
  graceToolCalls: 5,
  /** Silence after which a running stage is considered hung, in milliseconds (3 minutes). */
  hangSilenceMs: 180_000,
} as const;

export interface StageTimingInput {
  /** Full stage window from `timeoutMinutes`, in milliseconds. */
  windowMs: number;
  /** What is left of the whole run budget, in milliseconds. */
  remainingMs: number;
  /** `timeoutMinutes` value used in the stop message. */
  stageMinutes: number;
  /** `maxRunMinutes` value used in the stop message. */
  runMinutes: number;
}

export interface StageTiming {
  /** When the agent is warned and asked to finalize, in milliseconds. */
  softMs: number;
  /** When the process is killed, in milliseconds. */
  hardMs: number;
  /** The remaining run budget binds harder than the stage window, so no grace is added. */
  runLimited: boolean;
  /** Text kept compatible with `RunBudget.translate` and `RunBudget.repairField`. */
  hardMessage: string;
}

export interface StageToolCallLimits {
  /** Soft ceiling: the agent is told to finalize, in calls. */
  soft: number;
  /** Hard ceiling: the runner stops the stage, in calls. */
  hard: number;
}

export class StageBudget {
  private static readonly msPerMinute = 60_000;

  /** Splits the stage window into soft and hard deadlines. */
  public static timing(input: StageTimingInput): StageTiming {
    const windowMs = Math.max(0, input.windowMs);
    const remainingMs = Math.max(0, input.remainingMs);
    const runLimited = remainingMs <= windowMs;
    const softMs = Math.min(windowMs, Math.round(windowMs * STAGE_GRACE.softLimitPercent / 100));
    const baseMs = Math.min(windowMs, remainingMs);
    // The grace buffer never extends the run budget: when the run itself is nearly over, the
    // remaining run time is the hard deadline and the soft warning may never fire at all.
    const hardMs = runLimited ? remainingMs : Math.max(softMs, Math.min(baseMs + STAGE_GRACE.graceMs, remainingMs));
    const hardMessage = runLimited
      ? `Run budget exhausted: active time limit ${input.runMinutes} min.`
      : `Run stopped: stage time limit ${input.stageMinutes} min.`;
    return { softMs, hardMs, runLimited, hardMessage };
  }

  /** Soft/hard ceilings for observed tool calls of one stage. */
  public static toolCalls(softMax: number): StageToolCallLimits {
    const soft = Math.max(1, Math.round(softMax));
    return { soft, hard: soft + STAGE_GRACE.graceToolCalls };
  }

  /** True when the stage produced no output for longer than the hang threshold. */
  public static isHung(lastOutputAt: number, now: number): boolean {
    return now - lastOutputAt >= STAGE_GRACE.hangSilenceMs;
  }

  /** Warning text for the agent: the soft limit is reached, finalize now. */
  public static softNotice(): string {
    const minutes = STAGE_GRACE.graceMs / this.msPerMinute;
    return `Мягкий лимит этапа (${STAGE_GRACE.softLimitPercent}%). Прекратите новые правки: завершите текущую проверку, `
      + `сохраните checkpoint и коммит, верните структурированный итог. На финализацию остаётся `
      + `около ${minutes} мин и ${STAGE_GRACE.graceToolCalls} вызовов инструментов.\n`;
  }

  /** Suffix appended to the stop reason when the process was silent for too long. */
  public static hungNotice(): string {
    const minutes = STAGE_GRACE.hangSilenceMs / this.msPerMinute;
    return ` Причина: нет вывода агента дольше ${minutes} мин (зависание).`;
  }
}
