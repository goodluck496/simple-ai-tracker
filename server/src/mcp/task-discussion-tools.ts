import fs from 'node:fs';
import path from 'node:path';
import type { AppContainer } from '../bootstrap/container.js';
import { TrackerError } from '../core/errors.js';
import { QUESTION_PHASES, type QuestionPhase } from '../domain/entities.js';
import { asBoolean, asString, asStringArray, json, requireString, text, type Args, type McpTextResult, type McpToolDefinition } from './tool-values.js';

export function taskDiscussionToolDefinitions(): McpToolDefinition[] {
  return [
    {
      name: 'tracker_add_comment',
      description: 'Добавляет комментарий в карточку: ход работы, решения, результаты, ссылки на файлы.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          text: { type: 'string' },
          author: { type: 'string', description: 'Автор (по умолчанию "AI Agent")' },
          kind: {
            type: 'string',
            enum: ['note', 'status', 'requirement', 'clarification', 'plan', 'test-report', 'system'],
          },
        },
        required: ['id', 'text'],
      },
    },
    {
      name: 'tracker_ask_questions',
      description:
        'Задаёт вопросы пользователю в карточке и переводит её в статус questions. Единственный разрешённый способ задать вопрос — не в чате.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          questions: { type: 'array', items: { type: 'string' }, description: 'Список вопросов' },
          phase: { type: 'string', enum: [...QUESTION_PHASES], description: 'Фаза: planning/implementation/testing' },
        },
        required: ['id', 'questions'],
      },
    },
    {
      name: 'tracker_answer_questions',
      description:
        'Записывает в карточку ответы пользователя, полученные в чате (в UI ответы сохраняются сами). Когда открытых вопросов не остаётся, карточка переходит в ready (если план есть) или planning.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          answers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                questionId: { type: 'number' },
                questionIndex: { type: 'number' },
                answer: { type: 'string' },
              },
              required: ['answer'],
            },
            description: 'Ответы: укажи questionId (из tracker_get_task) или questionIndex',
          },
          answeredBy: { type: 'string', description: 'Кто ответил (по умолчанию "User")' },
        },
        required: ['id', 'answers'],
      },
    },
    {
      name: 'tracker_attach_plan',
      description:
        'Прикрепляет план реализации (markdown) с автоинкрементом версии. Без вопросов переводит карточку в ready; с вопросами — в questions. История планов сохраняется.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          planContent: { type: 'string', description: 'Текст плана (markdown)' },
          planPath: { type: 'string', description: 'Путь к файлу плана в проекте (если план лежит файлом)' },
          fileName: { type: 'string', description: 'Имя вложения (по умолчанию plan-<id>.md)' },
          summary: { type: 'string', description: 'Краткое резюме плана (1–3 предложения)' },
          questions: { type: 'array', items: { type: 'string' }, description: 'Уточняющие вопросы пользователю' },
          phase: { type: 'string', enum: [...QUESTION_PHASES] },
          statusMode: {
            type: 'string',
            enum: ['auto', 'none'],
            description: 'auto (по умолчанию) — сменить статус, none — только приложить план',
          },
        },
        required: ['id'],
      },
    },
    {
      name: 'tracker_record_clarification',
      description:
        'Фиксирует уточнение пользователя по ходу работы: пишет его в описание, комментарий [CLARIFICATION] и журнал решений, чтобы след «что просили → что уточнили → что изменилось» сохранился. При questions карточка уходит в questions.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          clarification: { type: 'string', description: 'Что именно уточнил пользователь (его формулировка)' },
          reason: { type: 'string', description: 'Зачем и почему' },
          impact: { type: 'string', description: 'Как это меняет прежнее решение' },
          planChanged: { type: 'boolean', description: 'true, если план нужно пересобрать' },
          questions: { type: 'array', items: { type: 'string' }, description: 'Новые вопросы пользователю' },
          phase: { type: 'string', enum: [...QUESTION_PHASES] },
        },
        required: ['id', 'clarification'],
      },
    },
    {
      name: 'tracker_add_attachment',
      description: 'Прикладывает файл к карточке: отчёт о тестах (kind="report"), результаты, прочие документы.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string', description: 'Имя файла, например test-report.md' },
          content: { type: 'string', description: 'Содержимое (markdown/текст)' },
          kind: { type: 'string', enum: ['report', 'file'], description: 'Тип вложения (по умолчанию file)' },
        },
        required: ['id', 'name', 'content'],
      },
    },
  ];
}

function resolvePlanContent(app: AppContainer, args: Args): string {
  const inline = asString(args, 'planContent');
  if (inline) return inline;
  const planPath = asString(args, 'planPath');
  if (!planPath) {
    throw new TrackerError('VALIDATION_FAILED', 'Передай planContent (текст плана) или planPath (файл плана).');
  }
  const candidates = [path.resolve(process.cwd(), planPath), path.resolve(app.config.appRoot, planPath)];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new TrackerError('VALIDATION_FAILED', `Файл плана не найден: ${planPath}`, { candidates });
  }
  return fs.readFileSync(found, 'utf8');
}

export async function dispatchTaskDiscussionTool(app: AppContainer, name: string, args: Args): Promise<McpTextResult | undefined> {
  const { taskService } = app;
  switch (name) {
    case 'tracker_add_comment': {
      const comment = await taskService.addComment({
        id: requireString(args, 'id'),
        text: requireString(args, 'text'),
        author: asString(args, 'author') ?? 'AI Agent',
        kind: (asString(args, 'kind') as never) ?? 'note',
        actor: 'agent',
      });
      return text(`Комментарий добавлен в ${comment.taskId} (id ${comment.id}).`);
    }

    case 'tracker_ask_questions': {
      const phase = asString(args, 'phase');
      const result = await taskService.askQuestions({
        id: requireString(args, 'id'),
        questions: asStringArray(args, 'questions'),
        phase: (phase as QuestionPhase | undefined) ?? undefined,
        actor: 'agent',
      });
      return json({
        task: result.task.id,
        status: result.task.status,
        questions: result.questions.map((question) => ({ id: question.id, text: question.text })),
        notification:
          'Сообщи пользователю: вопросы опубликованы в карточке, работа ждёт ответов. Вопросы в чат не дублируй.',
      });
    }

    case 'tracker_answer_questions': {
      const rawAnswers = Array.isArray(args['answers']) ? args['answers'] : [];
      const answers = rawAnswers.map((entry) => {
        const record = (entry ?? {}) as Record<string, unknown>;
        return {
          questionId: typeof record['questionId'] === 'number' ? record['questionId'] : undefined,
          questionIndex: typeof record['questionIndex'] === 'number' ? record['questionIndex'] : undefined,
          answer: String(record['answer'] ?? ''),
        };
      });
      const result = await taskService.answerQuestions({
        id: requireString(args, 'id'),
        answers,
        answeredBy: asString(args, 'answeredBy') ?? 'User',
        actor: 'agent',
      });
      return json({
        task: result.task.id,
        status: result.task.status,
        answered: result.answered.length,
        openQuestions: result.task.openQuestionsCount,
      });
    }

    case 'tracker_attach_plan': {
      const planContent = resolvePlanContent(app, args);
      const statusMode = asString(args, 'statusMode');
      const phase = asString(args, 'phase');
      const result = await taskService.attachPlan({
        id: requireString(args, 'id'),
        planContent,
        planPath: asString(args, 'planPath'),
        fileName: asString(args, 'fileName'),
        summary: asString(args, 'summary'),
        questions: asStringArray(args, 'questions'),
        phase: (phase as QuestionPhase | undefined) ?? undefined,
        statusMode: statusMode === 'none' ? 'none' : 'auto',
        actor: 'agent',
      });
      return json({
        task: result.task.id,
        planVersion: result.plan.version,
        planName: result.plan.name,
        planSize: result.plan.size,
        status: result.task.status,
        questions: result.questions.map((question) => ({ id: question.id, text: question.text })),
        planHistory: result.task.planHistory.map((revision) => revision.version),
      });
    }

    case 'tracker_record_clarification': {
      const phase = asString(args, 'phase');
      const result = await taskService.recordClarification({
        id: requireString(args, 'id'),
        clarification: requireString(args, 'clarification'),
        reason: asString(args, 'reason'),
        impact: asString(args, 'impact'),
        planChanged: asBoolean(args, 'planChanged'),
        questions: asStringArray(args, 'questions'),
        phase: (phase as QuestionPhase | undefined) ?? undefined,
        actor: 'user',
      });
      return json({
        task: result.task.id,
        status: result.task.status,
        eventId: result.event.id,
        planVersion: result.task.plan?.version ?? null,
        questions: result.questions.map((question) => ({ id: question.id, text: question.text })),
        reminder: result.questions.length
          ? 'Вопросы заданы: работа останавливается до ответов пользователя.'
          : 'Уточнение зафиксировано. Перечитай план и при необходимости приложи новую версию через tracker_attach_plan.',
      });
    }

    case 'tracker_add_attachment': {
      const kind = asString(args, 'kind');
      const attachment = await taskService.addAttachment(
        requireString(args, 'id'),
        {
          name: requireString(args, 'name'),
          content: requireString(args, 'content'),
          kind: kind === 'report' ? 'report' : 'file',
        },
        'agent',
      );
      return text(`Вложение «${attachment.name}» (${attachment.kind}, ${attachment.size} байт) добавлено в ${attachment.taskId}.`);
    }

    default:
      return undefined;
  }
}
