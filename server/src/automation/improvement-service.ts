import { createHash } from 'node:crypto';
import { TrackerError } from '../core/errors.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import type { ImprovementOccurrence } from '../../../shared/automation/improvement-metrics.js';
import type { TaskService } from '../services/task-service.js';
import type { AgentRunRepository } from './run-repository.js';

const legacyGeneric = new Set([
  'Этап потребовал исправления по итогам проверки.', 'Выполнение остановлено с ошибкой.',
  'Обязательная проверка завершилась отказом.', 'Интеграция остановлена.',
]);
const LEGACY_TRACKER_FEATURE_ID = 'SAT-55';
const SECTION_START = '<!-- automation-improvement:start -->';
const SECTION_END = '<!-- automation-improvement:end -->';

interface OccurrenceInput extends Omit<ImprovementOccurrence, 'id' | 'reviewState' | 'improvementTaskId' | 'confirmedCause'> {
  cause?: { key: string; description: string };
  cluster?: boolean;
  diagnostic?: string;
  node?: string;
}

export class ImprovementService {
  private static researchFields<K extends string>(input: unknown, fields: readonly K[]) {
    const proposal = {} as Record<K, string>;
    for (const field of fields) {
      const value = (input as Record<string, unknown> | null)?.[field];
      if (typeof value !== 'string' || !value.trim()) throw new TrackerError('VALIDATION_FAILED', `Заполните поле ${field}`);
      proposal[field] = value.trim();
    }
    return proposal;
  }

  public static researchEvidence(input: unknown) {
    const proposal = this.researchFields(input, ['process', 'problem', 'source', 'date', 'observation', 'comparison', 'uncertainty'] as const);
    if (!URL.canParse(proposal.source) || !['http:', 'https:'].includes(new URL(proposal.source).protocol))
      throw new TrackerError('VALIDATION_FAILED', 'source должен содержать ссылку HTTP(S)');
    const day = new Date(proposal.date);
    if (!Number.isFinite(day.valueOf()) || day.toISOString().slice(0, 10) !== proposal.date)
      throw new TrackerError('VALIDATION_FAILED', 'date должна быть календарной датой YYYY-MM-DD');
    return proposal;
  }

  public static reviewMarketResearch(input: unknown) {
    const proposal = { ...this.researchEvidence(input), ...this.researchFields(input, ['solution', 'experiment', 'metric', 'cost'] as const) };
    const reviewKey = createHash('sha256').update(JSON.stringify(proposal)).digest('hex');
    return { proposal, reviewKey };
  }

  public async isMarketExperiment(taskId: string): Promise<boolean> {
    return !!(await this.runs.db.prepare("SELECT 1 FROM automation_improvement_cases WHERE improvement_task_id = ? AND cause_key LIKE 'market:%'").get([taskId]));
  }

  public async approveMarketResearch(input: unknown, reviewKey: unknown, create: (title: string, rationale: string) => Promise<{ taskId: string }>) {
    const reviewed = ImprovementService.reviewMarketResearch(input);
    if (reviewed.reviewKey !== reviewKey) throw new TrackerError('VALIDATION_FAILED', 'Подтвердите текущую версию предложения');
    const p = reviewed.proposal;
    const identity = [p.process, p.problem, p.solution].map(part => part.toLowerCase().replace(/\s+/g, ' '));
    const key = 'market:' + createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    return await this.runs.db.transaction(async () => {
      const existing = await this.runs.db.prepare('SELECT improvement_task_id AS id FROM automation_improvement_cases WHERE cause_key = ?')
        .get<{ id: string }>([key]);
      if (existing) return { taskId: existing.id };
      const card = await create(p.solution, Object.entries(p).map(([label, value]) => `${label}: ${value}`).join('\n\n'));
      await this.runs.db.prepare('INSERT INTO automation_improvement_cases(cause_key, improvement_task_id) VALUES (?, ?)').run([key, card.taskId]);
      return card;
    });
  }

  public constructor(
    private readonly runs: AgentRunRepository,
    private readonly tasks: TaskService,
    private readonly workspace: string,
    private readonly resolveFeatureId?: () => string | undefined | Promise<string | undefined>,
  ) {}

  public static clusterKey(input: Pick<OccurrenceInput, 'phase' | 'role' | 'fact' | 'cause'>): string {
    if (input.cause?.key) return `cause:${input.cause.key}`;
    const normalizedFact = input.fact
      .toLowerCase()
      .replace(/\b[a-f0-9]{7,64}\b/g, '<sha>')
      .replace(/\b[a-z]{2,10}-\d+\b/gi, '<task>')
      .replace(/\d+/g, '<n>')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);
    const digest = createHash('sha256')
      .update(JSON.stringify([input.phase, input.role ?? '', normalizedFact]))
      .digest('hex')
      .slice(0, 16);
    return `cluster:${input.phase}:${input.role ?? 'any'}:${digest}`;
  }

  /**
   * Analyzes recurring failure clusters and StageAudit signals to emit actionable proposals
   * across 3 improvement classes: code_fix, skill_update, and workflow_tweak.
   */
  public static generateProposals(
    occurrences: ImprovementOccurrence[],
    audits: import('../../../shared/automation/improvement-metrics.js').StageAuditRecord[] = [],
    minRepeats = 2,
  ): import('../../../shared/automation/improvement-metrics.js').ImprovementProposal[] {
    const proposals: import('../../../shared/automation/improvement-metrics.js').ImprovementProposal[] = [];
    const clusters = new Map<string, ImprovementOccurrence[]>();
    for (const item of occurrences) {
      if (item.journalOnly || (!item.signalKey && !item.confirmedCause && legacyGeneric.has(item.fact))) continue;
      const key = item.signalKey ?? (item.confirmedCause ? 'legacy:' + item.confirmedCause : this.clusterKey(item));
      const list = clusters.get(key) ?? [];
      list.push(item);
      clusters.set(key, list);
    }

    for (const [causeKey, list] of clusters.entries()) {
      const repeats = new Set(list.map(item => item.runId)).size;
      if (repeats < Math.max(2, minRepeats)) continue;
      const sample = list.find(item => item.improvementTaskId) ?? list[0];
      const isCheckOrReview = sample.technicalRejection || sample.phase === 'checks' || sample.role === 'reviewer' || sample.role === 'tester';
      if (isCheckOrReview) {
        proposals.push({
          kind: 'workflow_tweak',
          causeKey,
          occurrences: repeats,
          title: `Усилить маршрут для этапа «${sample.role ?? sample.phase}» (${repeats} запусков)`,
          rationale: `Повторяющийся отказ: ${sample.fact.slice(0, 220)}. Рекомендуется добавить ранний check-узел или fallback-модель на ребро onExhausted.`,
          targetId: sample.improvementTaskId,
        });
      } else {
        proposals.push({
          kind: 'code_fix',
          causeKey,
          occurrences: repeats,
          title: `Устранить системный сбой в фазе «${sample.phase}» (${repeats} запусков)`,
          rationale: `Повторяющееся падение: ${sample.fact.slice(0, 220)}. Создать/прогнать задачу правки кода трекера или проекта.`,
          targetId: sample.improvementTaskId,
        });
      }
    }

    const totalRepeatedReads = audits.reduce((sum, a) => sum + a.repeatedReads, 0);
    const totalRepeatedChecks = audits.reduce((sum, a) => sum + a.repeatedChecks, 0);
    if (totalRepeatedReads >= minRepeats || totalRepeatedChecks >= minRepeats) {
      const topSuggestion = audits.flatMap(a => a.findings ?? [])[0]?.suggestion;
      proposals.push({
        kind: 'skill_update',
        causeKey: 'stage-audit:efficiency',
        occurrences: audits.length,
        title: `Обновить скил/инструкции агентов (повторных чтений: ${totalRepeatedReads}, проверок: ${totalRepeatedChecks})`,
        rationale: topSuggestion || 'Закрепить в SkillLibrary использование CodeGraph и точечного чтения файлов без повторного сканирования.',
      });
    }

    return proposals.sort((a, b) => b.occurrences - a.occurrences);
  }

  public async recordOccurrence(input: OccurrenceInput): Promise<ImprovementOccurrence> {
    return await this.runs.db.transaction(async () => {
      const existing = await this.runs.occurrence(input.runId, input.eventId);
      if (existing) return existing;
      const { cause, diagnostic, node, cluster, ...source } = input;
      const detail = (diagnostic ?? input.fact).trim();
      const integrity = /Тревога безопасности Git|Git integrity (?:alert|violation)/i.test(detail);
      const routine = !cause && !integrity && (input.journalOnly ||
        /Run budget exhausted:|Worker остановлен|cancelled by (?:the )?user|отмен[её]н пользователем/i.test(detail));
      const fingerprint = createHash('sha256').update(JSON.stringify([
        input.phase, input.role, node, input.executor,
        detail.replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b/gi, '<uuid>').replace(/\s+/g, ' '),
      ])).digest('hex');
      const key = cause ? 'cause:' + cause.key : cluster || integrity ? 'signal:' + fingerprint : 'event:' + input.runId + ':' + input.eventId;
      const occurrence: ImprovementOccurrence = {
        ...source,
        id: `${input.runId}:${input.eventId}`,
        confirmedCause: cause?.description,
        journalOnly: routine || (!cause && !integrity && (!cluster || !detail || legacyGeneric.has(detail))),
        fact: integrity ? 'Тревога проверки целостности Git.' : input.fact,
        signalKey: key,
        reviewState: 'new',
      };
      const featureId = await this.targetFeatureId();
      const previous = !occurrence.journalOnly && !cause && !integrity
        ? (await this.runs.db.prepare('SELECT run_id, event_id FROM automation_occurrences WHERE cause_key = ? AND run_id <> ? AND at BETWEEN ? AND ? ORDER BY at DESC LIMIT 1')
          .get<{ run_id: string; event_id: number }>([key, input.runId, new Date(Date.parse(input.at) - 30 * 86400000).toISOString(), input.at]))
        : undefined;
      if (!occurrence.journalOnly && (cause || integrity || previous) && featureId && (await this.canCreateCard(input.taskId, featureId))) {
        await this.updateCard(occurrence, key, featureId, previous);
      }
      await this.runs.db.prepare(`INSERT INTO automation_occurrences(event_id, run_id, task_id, at, cause_key, improvement_task_id, payload)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run([
        input.eventId,
        input.runId,
        input.taskId,
        input.at,
        occurrence.journalOnly ? null : cause?.key ?? key,
        occurrence.improvementTaskId ?? null,
        JSON.stringify(occurrence),
      ]);
      return occurrence;
    });
  }

  public async recommend(occurrence: ImprovementOccurrence, recommendation: string): Promise<void> {
    await this.runs.db.prepare('UPDATE automation_occurrences SET payload = ? WHERE run_id = ? AND event_id = ?')
      .run([JSON.stringify({ ...occurrence, recommendation: recommendation.slice(0, 1000) }), occurrence.runId, occurrence.eventId]);
  }

  private async targetFeatureId(): Promise<string | undefined> {
    const configured = (await this.resolveFeatureId?.())?.trim();
    if (configured) return configured;
    return this.workspace === 'simple-ai-tracker' ? LEGACY_TRACKER_FEATURE_ID : undefined;
  }

  private async canCreateCard(taskId: string, featureId: string): Promise<boolean> {
    const task = await this.runs.db.prepare('SELECT parent_id FROM tasks WHERE id = ?').get<{ parent_id: string | null }>([taskId]);
    const feature = await this.runs.db.prepare('SELECT type FROM tasks WHERE id = ?').get<{ type: string }>([featureId]);
    return !!task && taskId !== featureId && task.parent_id !== featureId && feature?.type === 'feature';
  }

  private async updateCard(occurrence: ImprovementOccurrence, key: string, featureId: string, previous?: { run_id: string; event_id: number }): Promise<void> {
    const link = await this.runs.db.prepare(`SELECT c.improvement_task_id AS id FROM automation_improvement_cases c
      JOIN tasks t ON t.id = c.improvement_task_id WHERE c.cause_key = ?`).get<{ id: string }>([key]);
    const card = link ? (await this.tasks.getTaskCard(link.id)) : undefined;
    const evidence = `[Запуск ${occurrence.runId}, событие ${occurrence.eventId}](?workspace=${encodeURIComponent(this.workspace)}&automationRun=${encodeURIComponent(occurrence.runId)}&eventId=${occurrence.eventId})`;
    const body = [
      SECTION_START,
      card?.status === TaskStatus.Done ? 'Сбой повторился после исправления. Предлагается повторное ознакомление.' : 'Предлагается ознакомиться со случаем.',
      evidence,
      ...(previous ? [`Предыдущее наблюдение — запуск ${previous.run_id}, событие ${previous.event_id}.`] : []),
      `Наблюдение: ${occurrence.fact}`,
      occurrence.confirmedCause ? `Установленная причина: ${occurrence.confirmedCause}` : 'Открытый вопрос: что вызвало этот отказ?',
      `Предлагаемое изменение: ${occurrence.recommendation ?? 'установить причину по журналу и устранить её в месте возникновения'}.`,
      'Проверка: воспроизвести сопоставимый сценарий и сверить результат по событию и исполнению проверки.',
      SECTION_END,
    ].join('\n\n');
    if (card) {
      occurrence.improvementTaskId = card.id;
      occurrence.reviewState = card.status === TaskStatus.Done ? 'repeated_after_done' : 'repeated';
      const start = card.description.indexOf(SECTION_START);
      const end = start < 0 ? -1 : card.description.indexOf(SECTION_END, start + SECTION_START.length);
      const description = end < 0 ? `${card.description}\n\n${body}`
        : card.description.slice(0, start) + body + card.description.slice(end + SECTION_END.length);
      await this.tasks.updateTask({ id: card.id, description });
      await this.tasks.addComment({ id: card.id, text: `Новое свидетельство отказа. ${evidence}\n\n${occurrence.fact}`, actor: 'agent' });
    } else {
      const created = await this.tasks.createTask({
        title: `${occurrence.taskId} · ${occurrence.role ?? occurrence.phase} · ${occurrence.confirmedCause ?? occurrence.fact}`.slice(0, 200),
        parentId: featureId,
        status: TaskStatus.Backlog,
        description: body,
      });
      occurrence.improvementTaskId = created.id;
      await this.runs.db.prepare(`INSERT INTO automation_improvement_cases(cause_key, improvement_task_id) VALUES (?, ?)
        ON CONFLICT(cause_key) DO UPDATE SET improvement_task_id = excluded.improvement_task_id`).run([key, created.id]);
    }
  }
}
