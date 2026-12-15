import {
  RunStatus,
  type AgentRun,
  type AutomationSettings,
  type AutonomySafetyStatus,
} from '../../../shared/automation/contracts.js';
import { detectQuotaExhausted } from './runners/terminal-agent-error.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Evaluates autonomy safety guardrails (Circuit Breaker, 24h run/token caps)
 * and identifies stalled runs for watchdog recovery.
 */
export class AutonomyGuard {
  public static evaluate(
    settings: AutomationSettings,
    runs: AgentRun[],
    nowIso: string,
  ): AutonomySafetyStatus {
    const nowMs = Date.parse(nowIso);
    const safety = settings.autonomySafety ?? {};
    const maxFailures = safety.circuitBreakerMaxConsecutiveFailures ?? 3;
    const maxDailyRuns = safety.maxDailyAutoRuns ?? 0;
    const maxDailyTokens = safety.maxDailyInputTokens ?? 0;
    const staleMinutes = safety.watchdogStaleMinutes ?? 0;

    // 1. Consecutive failures from newest finished runs
    const terminal = runs
      .filter(r => r.status === RunStatus.Failed || r.status === RunStatus.Merged || r.status === RunStatus.Review)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    let consecutiveFailures = 0;
    for (const run of terminal) {
      if (run.status === RunStatus.Failed) {
        if (detectQuotaExhausted(run.summary ?? '').matched || /исчерпана квота провайдера/i.test(run.summary ?? '')) {
          continue;
        }
        consecutiveFailures++;
      } else {
        break;
      }
    }

    // 2. Daily runs & input tokens in sliding 24h window
    const sinceMs = nowMs - DAY_MS;
    let dailyRuns = 0;
    let dailyInputTokens = 0;
    for (const run of runs) {
      if (Date.parse(run.createdAt) >= sinceMs) dailyRuns++;
      for (const attempt of run.usageAttempts ?? []) {
        const atMs = Date.parse(attempt.updatedAt ?? attempt.startedAt ?? run.updatedAt);
        if (atMs >= sinceMs && attempt.usage) {
          dailyInputTokens += attempt.usage.inputTokens ?? 0;
        }
      }
    }

    const staleRunIds = staleMinutes > 0
      ? this.findStaleRuns(runs, staleMinutes, nowIso).map(r => r.id)
      : [];

    if (safety.paused) {
      return {
        allowed: false,
        paused: true,
        tripped: 'paused',
        reason: safety.pauseReason || 'Автономный режим поставлен на паузу (Circuit Breaker).',
        consecutiveFailures,
        dailyRuns,
        dailyInputTokens,
        staleRunIds,
      };
    }

    if (maxFailures > 0 && consecutiveFailures >= maxFailures) {
      return {
        allowed: false,
        paused: true,
        tripped: 'circuit_breaker',
        reason: `Circuit Breaker: ${consecutiveFailures} падений подряд (лимит ${maxFailures}). Авто-очередь приостановлена.`,
        consecutiveFailures,
        dailyRuns,
        dailyInputTokens,
        staleRunIds,
      };
    }

    if (maxDailyRuns > 0 && dailyRuns >= maxDailyRuns) {
      return {
        allowed: false,
        paused: false,
        tripped: 'daily_runs',
        reason: `Достигнут суточный лимит авто-запусков (${dailyRuns}/${maxDailyRuns}).`,
        consecutiveFailures,
        dailyRuns,
        dailyInputTokens,
        staleRunIds,
      };
    }

    if (maxDailyTokens > 0 && dailyInputTokens >= maxDailyTokens) {
      return {
        allowed: false,
        paused: false,
        tripped: 'daily_tokens',
        reason: `Достигнут суточный лимит токенов (${dailyInputTokens.toLocaleString('ru-RU')}/${maxDailyTokens.toLocaleString('ru-RU')}).`,
        consecutiveFailures,
        dailyRuns,
        dailyInputTokens,
        staleRunIds,
      };
    }

    return {
      allowed: true,
      paused: false,
      consecutiveFailures,
      dailyRuns,
      dailyInputTokens,
      staleRunIds,
    };
  }

  public static findStaleRuns(runs: AgentRun[], staleMinutes: number, nowIso: string): AgentRun[] {
    if (staleMinutes <= 0) return [];
    const thresholdMs = Date.parse(nowIso) - staleMinutes * 60_000;
    return runs.filter(run => {
      if (run.status !== RunStatus.Running && run.status !== RunStatus.Integrating) return false;
      const lastActivity = Math.max(
        Date.parse(run.progressAt ?? run.updatedAt),
        Date.parse(run.updatedAt),
      );
      return Number.isFinite(lastActivity) && lastActivity <= thresholdMs;
    });
  }
}
