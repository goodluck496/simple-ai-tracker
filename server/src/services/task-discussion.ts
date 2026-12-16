import { asyncList } from '../core/async-list.js';
import { TrackerError } from '../core/errors.js';
import type { Repositories } from '../domain/ports.js';
import type {
  Actor,
  CommentKind,
  QuestionPhase,
  Task,
  TaskAttachment,
  TaskCard,
  TaskComment,
  TaskEvent,
  TaskQuestion,
} from '../domain/entities.js';
import type { TaskStatus } from '../domain/task-status.js';

const REQUIREMENTS_SECTION = '### Дополнительные требования пользователя (добавлено в процессе):';

export interface AskQuestionsRequest {
  readonly id: string;
  readonly questions: readonly string[];
  readonly phase?: QuestionPhase;
  readonly askedBy?: string;
  readonly actor?: Actor;
}

export interface QuestionAnswer {
  readonly questionId?: number;
  readonly questionIndex?: number;
  readonly answer: string;
}

export interface AnswerQuestionsRequest {
  readonly id: string;
  readonly answers: readonly QuestionAnswer[];
  readonly answeredBy?: string;
  readonly actor?: Actor;
}

export interface AttachPlanRequest {
  readonly id: string;
  readonly planContent?: string;
  readonly planPath?: string;
  readonly fileName?: string;
  readonly summary?: string;
  readonly questions?: readonly string[];
  readonly phase?: QuestionPhase;
  /** Автопереход: вопросы → questions, иначе → ready. 'none' — статус не менять. */
  readonly statusMode?: 'auto' | 'none';
  readonly actor?: Actor;
}

export interface RecordClarificationRequest {
  readonly id: string;
  readonly clarification: string;
  readonly reason?: string;
  readonly impact?: string;
  readonly planChanged?: boolean;
  readonly questions?: readonly string[];
  readonly phase?: QuestionPhase;
  readonly actor?: Actor;
}

export interface AddCommentRequest {
  readonly id: string;
  readonly text: string;
  readonly author?: string;
  readonly kind?: CommentKind;
  readonly actor?: Actor;
}

export interface TaskDiscussionDeps {
  readonly repos: Repositories;
  readonly now: () => string;
  readonly requireTask: (id: string) => Promise<Task>;
  readonly recordEvent: (
    taskId: string,
    type: TaskEvent['type'],
    actor: Actor,
    summary: string,
    payload?: Record<string, unknown>,
  ) => Promise<TaskEvent>;
  readonly reindex: (taskId: string) => Promise<void>;
  readonly getTaskCard: (id: string) => Promise<TaskCard>;
  readonly notifyQuestionsAnswered: (taskId: string) => Promise<void>;
}

export class TaskDiscussion {
  public constructor(private readonly deps: TaskDiscussionDeps) {}

  public async addComment(request: AddCommentRequest): Promise<TaskComment> {
    const task = await this.deps.requireTask(request.id);
    const text = (request.text ?? '').trim();
    if (!text) throw new TrackerError('VALIDATION_FAILED', 'Текст комментария пуст.');

    const kind = request.kind ?? 'note';
    const comment = await this.deps.repos.comments.add({
      taskId: task.id,
      author: request.author ?? (request.actor === 'user' ? 'User' : 'AI Agent'),
      text,
      kind,
      createdAt: this.deps.now(),
    });

    await this.deps.recordEvent(task.id, 'comment_added', request.actor ?? 'agent', text.slice(0, 200), {
      commentId: comment.id,
      kind,
    });
    await this.deps.reindex(task.id);
    return comment;
  }

  public async askQuestions(request: AskQuestionsRequest): Promise<{ task: TaskCard; questions: TaskQuestion[] }> {
    const task = await this.deps.requireTask(request.id);
    const texts = (request.questions ?? []).map((question) => question.trim()).filter(Boolean);
    if (texts.length === 0) {
      throw new TrackerError('VALIDATION_FAILED', 'Нужно передать хотя бы один вопрос.');
    }

    const now = this.deps.now();
    const askedBy = request.askedBy ?? (request.actor === 'user' ? 'User' : 'AI Agent');
    const phase: QuestionPhase = request.phase ?? (task.status === 'in_progress' ? 'implementation' : 'planning');

    const questions = (await asyncList.map(texts, async (text) =>
      await this.deps.repos.questions.add({ taskId: task.id, text, phase, askedBy, createdAt: now }),
    ));

    if (task.status !== 'questions') {
      await this.deps.repos.tasks.update(task.id, { status: 'questions', updatedAt: now });
    }

    await this.deps.repos.comments.add({
      taskId: task.id,
      author: askedBy,
      text: `[QUESTIONS] Заданы вопросы пользователю (${phase}):\n${texts.map((text, index) => `${index + 1}. ${text}`).join('\n')}`,
      kind: 'note',
      createdAt: now,
    });

    await this.deps.recordEvent(task.id, 'question_asked', request.actor ?? 'agent', `Задано вопросов: ${questions.length}.`, {
      questionIds: questions.map((question) => question.id),
      phase,
    });
    await this.deps.reindex(task.id);

    return { task: await this.deps.getTaskCard(task.id), questions };
  }

  public async answerQuestions(request: AnswerQuestionsRequest): Promise<{ task: TaskCard; answered: TaskQuestion[] }> {
    const task = await this.deps.requireTask(request.id);
    const answers = request.answers ?? [];
    if (answers.length === 0) throw new TrackerError('VALIDATION_FAILED', 'Нужно передать хотя бы один ответ.');

    const openQuestions = await this.deps.repos.questions.listByTask(task.id);
    const now = this.deps.now();
    const answeredBy = request.answeredBy ?? (request.actor === 'user' ? 'User' : 'User');
    const answered: TaskQuestion[] = [];

    for (const entry of answers) {
      const target =
        (entry.questionId !== undefined
          ? openQuestions.find((question) => question.id === entry.questionId)
          : undefined) ??
        (entry.questionIndex !== undefined ? openQuestions[entry.questionIndex] : undefined) ??
        openQuestions.find((question) => question.isOpen);

      if (!target) {
        throw new TrackerError('QUESTION_NOT_FOUND', 'Не удалось сопоставить ответ с вопросом карточки.', {
          questionId: entry.questionId,
          questionIndex: entry.questionIndex,
        });
      }

      const answer = (entry.answer ?? '').trim();
      if (!answer) continue;
      const updated = await this.deps.repos.questions.answer(target.id, answer, answeredBy, now);
      if (updated) answered.push(updated);
    }

    if (answered.length > 0) {
      await this.deps.repos.comments.add({
        taskId: task.id,
        author: answeredBy,
        text: `[ANSWERS] Ответы пользователя:\n${answered
          .map((question) => `- Вопрос: ${question.text}\n  Ответ: ${question.answer ?? ''}`)
          .join('\n')}`,
        kind: 'answer',
        createdAt: now,
      });
    }

    const stillOpen = await this.deps.repos.questions.countOpen(task.id);
    let nextStatus = task.status;
    if (stillOpen === 0) {
      nextStatus = (await this.deps.repos.attachments.currentPlan(task.id)) ? 'ready' : 'planning';
      if (nextStatus !== task.status) {
        await this.deps.repos.tasks.update(task.id, { status: nextStatus, updatedAt: now });
      }
    }

    await this.deps.recordEvent(task.id, 'question_answered', request.actor ?? 'user', `Отвечено вопросов: ${answered.length}.`, {
      answeredIds: answered.map((question) => question.id),
      stillOpen,
      nextStatus,
    });
    await this.deps.reindex(task.id);
    if (stillOpen === 0 && answered.length > 0) {
      await this.deps.notifyQuestionsAnswered(task.id);
    }

    return { task: await this.deps.getTaskCard(task.id), answered };
  }

  public async attachPlan(request: AttachPlanRequest): Promise<{ task: TaskCard; plan: TaskAttachment; questions: TaskQuestion[] }> {
    const task = await this.deps.requireTask(request.id);
    const content = (request.planContent ?? '').trim();
    if (!content) {
      throw new TrackerError('VALIDATION_FAILED', 'Содержимое плана пусто: передайте planContent.');
    }

    const now = this.deps.now();
    const fileName = request.fileName?.trim() || `plan-${task.id}.md`;
    const attachment = await this.deps.repos.attachments.add({
      taskId: task.id,
      name: fileName,
      kind: 'plan',
      content,
      sourcePath: request.planPath ?? null,
      size: Buffer.byteLength(content, 'utf8'),
      createdAt: now,
    });

    const questionsInput = (request.questions ?? []).map((question) => question.trim()).filter(Boolean);
    let questions: TaskQuestion[] = [];

    if (request.statusMode !== 'none') {
      const openBeforeAttach = await this.deps.repos.questions.countOpen(task.id);
      const hasOpenQuestions = openBeforeAttach > 0 || questionsInput.length > 0;
      const statusMode = request.statusMode ?? 'auto';
      const nextStatus: TaskStatus =
        statusMode === 'auto' ? (hasOpenQuestions ? 'questions' : 'ready') : task.status;
      if (nextStatus !== task.status) {
        await this.deps.repos.tasks.update(task.id, { status: nextStatus, updatedAt: now });
      }
    }

    if (questionsInput.length > 0) {
      const phase: QuestionPhase = request.phase ?? 'planning';
      questions = (await asyncList.map(questionsInput, async (text) =>
        await this.deps.repos.questions.add({
          taskId: task.id,
          text,
          phase,
          askedBy: request.actor === 'user' ? 'User' : 'AI Agent',
          createdAt: now,
        }),
      ));
      if (request.statusMode !== 'none') {
        await this.deps.repos.tasks.update(task.id, { status: 'questions', updatedAt: now });
      }
    }

    const summaryLine = request.summary ? `\n\nКраткое резюме плана: ${request.summary.trim()}` : '';
    await this.deps.repos.comments.add({
      taskId: task.id,
      author: request.actor === 'user' ? 'User' : 'AI Agent',
      text:
        `[PLAN v${attachment.version}] Прикреплён план «${fileName}» (${attachment.size} байт).` +
        summaryLine +
        (questions.length > 0
          ? `\n\n[PLAN QUESTIONS] Вопросы к пользователю:\n${questions.map((question, index) => `${index + 1}. ${question.text}`).join('\n')}`
          : ''),
      kind: 'plan',
      createdAt: now,
    });

    await this.deps.recordEvent(task.id, 'plan_attached', request.actor ?? 'agent', `План v${attachment.version}: ${fileName}.`, {
      version: attachment.version,
      name: fileName,
      sourcePath: attachment.sourcePath,
      questionsCount: questions.length,
    });
    await this.deps.reindex(task.id);

    return { task: await this.deps.getTaskCard(task.id), plan: attachment, questions };
  }

  public async addAttachment(
    id: string,
    input: {
      readonly name: string;
      readonly content: string;
      readonly kind?: 'plan' | 'report' | 'file';
      readonly sourcePath?: string;
    },
    actor: Actor = 'agent',
  ): Promise<TaskAttachment> {
    const task = await this.deps.requireTask(id);
    const content = input.content ?? '';
    if (!content.trim()) throw new TrackerError('VALIDATION_FAILED', 'Содержимое вложения пусто.');

    const attachment = await this.deps.repos.attachments.add({
      taskId: task.id,
      name: input.name?.trim() || 'attachment.txt',
      kind: input.kind ?? 'file',
      content,
      sourcePath: input.sourcePath ?? null,
      size: Buffer.byteLength(content, 'utf8'),
      createdAt: this.deps.now(),
    });

    await this.deps.recordEvent(task.id, 'attachment_added', actor, `Вложение «${attachment.name}».`, {
      attachmentId: attachment.id,
      kind: attachment.kind,
    });
    return attachment;
  }

  public async recordClarification(request: RecordClarificationRequest): Promise<{
    task: TaskCard;
    event: TaskEvent;
    questions: TaskQuestion[];
  }> {
    const task = await this.deps.requireTask(request.id);
    const clarification = (request.clarification ?? '').trim();
    if (!clarification) throw new TrackerError('VALIDATION_FAILED', 'Текст уточнения пуст.');

    const now = this.deps.now();
    const stamp = formatStamp(now);
    const reason = (request.reason ?? '').trim();
    const impact = (request.impact ?? '').trim();
    const bulletParts = [`- [${stamp}] ${clarification}`];
    if (reason) bulletParts.push(`Причина: ${reason}.`);
    if (impact) bulletParts.push(`Влияние на решение: ${impact}.`);
    const bullet = bulletParts.join(' ');

    const description = task.description.includes(REQUIREMENTS_SECTION)
      ? task.description.replace(REQUIREMENTS_SECTION, `${REQUIREMENTS_SECTION}\n${bullet}`)
      : `${task.description.trim()}\n\n${REQUIREMENTS_SECTION}\n${bullet}\n`;

    await this.deps.repos.tasks.update(task.id, { description, updatedAt: now });

    const comment = await this.deps.repos.comments.add({
      taskId: task.id,
      author: request.actor === 'user' ? 'User' : 'AI Agent',
      text:
        `[CLARIFICATION] ${clarification}` +
        (reason ? `\nПричина: ${reason}` : '') +
        (impact ? `\nВлияние на решение: ${impact}` : '') +
        (request.planChanged ? '\nПлан требует пересборки: агент обязан приложить новую версию плана.' : ''),
      kind: 'clarification',
      createdAt: now,
    });

    const questionsInput = (request.questions ?? []).map((question) => question.trim()).filter(Boolean);
    const questions = (await asyncList.map(questionsInput, async (text) =>
      await this.deps.repos.questions.add({
        taskId: task.id,
        text,
        phase: request.phase ?? 'implementation',
        askedBy: request.actor === 'user' ? 'User' : 'AI Agent',
        createdAt: now,
      }),
    ));

    if (questions.length > 0 && task.status !== 'questions') {
      await this.deps.repos.tasks.update(task.id, { status: 'questions', updatedAt: now });
    }

    const event = await this.deps.recordEvent(
      task.id,
      'clarification',
      request.actor ?? 'user',
      clarification.slice(0, 200),
      {
        clarification,
        reason,
        impact,
        planChanged: request.planChanged ?? false,
        commentId: comment.id,
        questionIds: questions.map((question) => question.id),
      },
    );
    await this.deps.reindex(task.id);

    return { task: await this.deps.getTaskCard(task.id), event, questions };
  }
}

/** Формат метки времени для блока «Дополнительные требования пользователя». */
export function formatStamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)}.${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}
