import type { AppContainer } from '../bootstrap/container.js';
import { LINK_RELATIONS, SEARCH_SCOPES, type LinkRelation, type SearchScope, type TaskFilters } from '../domain/entities.js';
import { TASK_STATUSES, assertTaskStatus } from '../domain/task-status.js';
import { TASK_TYPES, isTaskType } from '../domain/task-type.js';
import { asBoolean, asNumber, asString, asStringArray, compactList, json, requireString, text, type Args, type McpTextResult, type McpToolDefinition } from './tool-values.js';

const STATUS_ENUM = [...TASK_STATUSES];
const TYPE_ENUM = [...TASK_TYPES];

export function taskCoreToolDefinitions(): McpToolDefinition[] {
  return [
    {
      name: 'tracker_get_task',
      description:
        'ОБЯЗАТЕЛЬНЫЙ первый вызов при работе с задачей. Возвращает контекст-пак: описание, тип, статус, теги, связи (родитель/подзадачи/links), текущий план и историю версий, открытые и отвеченные вопросы, журнал решений (уточнения, смены статусов), комментарии и подсказки nextActions.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'ID задачи, например SAT-12' },
          commentsLimit: { type: 'number', description: 'Сколько последних комментариев вернуть (по умолчанию все)' },
        },
        required: ['id'],
      },
    },
    {
      name: 'tracker_list_tasks',
      description: 'Список задач с фильтрами. Возвращает компактные карточки: id, title, type, status, tags, счётчики.',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: STATUS_ENUM, description: 'Фильтр по статусу' },
          type: { type: 'string', enum: TYPE_ENUM, description: 'Фильтр по типу' },
          tag: { type: 'string', description: 'Фильтр по тегу' },
          parentId: { type: 'string', description: 'Фильтр по родительской задаче' },
          query: { type: 'string', description: 'Текстовый поиск по названию/описанию/комментариям/тегам/ID' },
          limit: { type: 'number', description: 'Максимум записей (по умолчанию 100)' },
        },
      },
    },
    {
      name: 'tracker_search_tasks',
      description: 'Полнотекстовый поиск задач (SQLite FTS5) по заголовку, описанию, комментариям, тегам или ID.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Поисковая фраза' },
          scope: {
            anyOf: [
              { type: 'string', enum: [...SEARCH_SCOPES] },
              { type: 'array', items: { type: 'string', enum: [...SEARCH_SCOPES] } },
            ],
            description: 'Область поиска: одна строка или список (по умолчанию all)',
          },
          status: { type: 'string', enum: STATUS_ENUM },
          type: { type: 'string', enum: TYPE_ENUM },
          tag: { type: 'string' },
          parentId: { type: 'string' },
          limit: { type: 'number' },
        },
        required: ['query'],
      },
    },
    {
      name: 'tracker_get_next_task',
      description:
        'Берёт следующую готовую задачу (сначала ready → in_progress, затем backlog → planning) и возвращает её контекст-пак.',
      inputSchema: {
        type: 'object',
        properties: {
          preferredType: { type: 'string', enum: TYPE_ENUM, description: 'Предпочитаемый тип задачи' },
        },
      },
    },
    {
      name: 'tracker_create_task',
      description: 'Создаёт фичу, задачу или баг. Возвращает контекст-пак созданной карточки.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Название' },
          type: { type: 'string', enum: TYPE_ENUM, description: 'Тип (по умолчанию task)' },
          description: { type: 'string', description: 'Описание, критерии приёмки' },
          status: { type: 'string', enum: STATUS_ENUM, description: 'Начальный статус (по умолчанию backlog)' },
          parentId: { type: 'string', description: 'ID родительской фичи' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Теги' },
          requiresManualTesting: { type: 'boolean', description: 'Требуется ручная проверка пользователем' },
          relatedTaskIds: { type: 'array', items: { type: 'string' }, description: 'ID связанных задач' },
          initialComment: { type: 'string', description: 'Начальный комментарий' },
        },
        required: ['title'],
      },
    },
    {
      name: 'tracker_update_task',
      description: 'Обновляет название, описание, тип, теги или флаг ручного тестирования карточки.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          description: { type: 'string' },
          type: { type: 'string', enum: TYPE_ENUM },
          tags: { type: 'array', items: { type: 'string' }, description: 'Полный новый список тегов' },
          addTags: { type: 'array', items: { type: 'string' } },
          removeTags: { type: 'array', items: { type: 'string' } },
          requiresManualTesting: { type: 'boolean' },
          parentId: { type: 'string' },
        },
        required: ['id'],
      },
    },
    {
      name: 'tracker_set_status',
      description:
        'Меняет статус карточки с проверкой допустимости перехода. Статус done агенту недоступен — его ставит только пользователь.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: STATUS_ENUM },
          comment: { type: 'string', description: 'Комментарий в историю (что сделано/почему)' },
        },
        required: ['id', 'status'],
      },
    },
  ];
}

export function taskMetaToolDefinitions(): McpToolDefinition[] {
  return [
    {
      name: 'tracker_link_tasks',
      description: 'Создаёт связь между карточками: related, blocks, blocked_by, duplicates, duplicated_by.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          linkedTaskId: { type: 'string' },
          relation: { type: 'string', enum: [...LINK_RELATIONS], description: 'Тип связи (по умолчанию related)' },
        },
        required: ['id', 'linkedTaskId'],
      },
    },
    {
      name: 'tracker_unlink_tasks',
      description: 'Удаляет связь между карточками.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          linkedTaskId: { type: 'string' },
          relation: { type: 'string', enum: [...LINK_RELATIONS] },
        },
        required: ['id', 'linkedTaskId'],
      },
    },
    {
      name: 'tracker_list_tags',
      description: 'Реестр тегов с количеством задач по каждому тегу.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'tracker_add_tag',
      description: 'Создаёт тег и/или привязывает его к карточке.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          color: { type: 'string', description: 'HEX-цвет, например #38bdf8' },
          description: { type: 'string' },
          taskId: { type: 'string', description: 'ID задачи, к которой добавить тег' },
        },
        required: ['name'],
      },
    },
    {
      name: 'tracker_verify_task',
      description:
        'Компактная проверка целостности карточки (кодировка, план, вопросы, статус, связи). Заменяет git diff/grep по данным задач.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    },
  ];
}

export async function dispatchTaskTool(app: AppContainer, name: string, args: Args): Promise<McpTextResult | undefined> {
  const { taskService, contextService, tagService, verificationService } = app;
  switch (name) {
    case 'tracker_get_task': {
      const pack = await contextService.build(requireString(args, 'id'));
      const limit = asNumber(args, 'commentsLimit');
      if (limit && limit > 0) {
        return json({ ...pack, comments: pack.comments.slice(-Math.trunc(limit)) });
      }
      return json(pack);
    }

    case 'tracker_list_tasks': {
      const filters: TaskFilters = {
        status: asString(args, 'status') ? assertTaskStatus(args['status']) : undefined,
        type: asString(args, 'type') && isTaskType(args['type']) ? (args['type'] as never) : undefined,
        tag: asString(args, 'tag'),
        parentId: asString(args, 'parentId'),
        query: asString(args, 'query'),
        limit: asNumber(args, 'limit') ?? 100,
      };
      return json(compactList((await taskService.listTasks(filters))));
    }

    case 'tracker_search_tasks': {
      const rawScope = args['scope'];
      const scopes: SearchScope[] = Array.isArray(rawScope)
        ? rawScope.map((value) => String(value)).filter((value): value is SearchScope =>
            (SEARCH_SCOPES as readonly string[]).includes(value),
          )
        : asString(args, 'scope')
          ? [asString(args, 'scope') as SearchScope]
          : ['all'];

      const filters: TaskFilters = {
        query: requireString(args, 'query'),
        scopes,
        status: asString(args, 'status') ? assertTaskStatus(args['status']) : undefined,
        type: asString(args, 'type') && isTaskType(args['type']) ? (args['type'] as never) : undefined,
        tag: asString(args, 'tag'),
        parentId: asString(args, 'parentId'),
        limit: asNumber(args, 'limit') ?? 50,
      };
      return json(compactList((await taskService.searchTasks(filters))));
    }

    case 'tracker_get_next_task': {
      const preferred = asString(args, 'preferredType');
      const card = await taskService.claimNextTask(
        preferred && isTaskType(preferred) ? (preferred as never) : undefined,
        'agent',
      );
      if (!card) return text('Нет задач в статусе ready или backlog.');
      return json({ claimed: card.id, status: card.status, context: (await contextService.build(card.id)) });
    }

    case 'tracker_create_task': {
      const card = await taskService.createTask({
        title: requireString(args, 'title'),
        type: asString(args, 'type') && isTaskType(args['type']) ? (args['type'] as never) : 'task',
        description: asString(args, 'description') ?? '',
        status: asString(args, 'status') ? assertTaskStatus(args['status']) : 'backlog',
        parentId: asString(args, 'parentId') ?? null,
        tags: asStringArray(args, 'tags'),
        requiresManualTest: asBoolean(args, 'requiresManualTesting') ?? false,
        relatedTaskIds: asStringArray(args, 'relatedTaskIds'),
        initialComment: asString(args, 'initialComment'),
        actor: 'agent',
      });
      return json({ created: card.id, context: (await contextService.build(card.id)) });
    }

    case 'tracker_update_task': {
      const card = await taskService.updateTask({
        id: requireString(args, 'id'),
        title: asString(args, 'title'),
        description: typeof args['description'] === 'string' ? String(args['description']) : undefined,
        type: asString(args, 'type') && isTaskType(args['type']) ? (args['type'] as never) : undefined,
        tags: Array.isArray(args['tags']) ? asStringArray(args, 'tags') : undefined,
        addTags: Array.isArray(args['addTags']) ? asStringArray(args, 'addTags') : undefined,
        removeTags: Array.isArray(args['removeTags']) ? asStringArray(args, 'removeTags') : undefined,
        requiresManualTest: asBoolean(args, 'requiresManualTesting'),
        parentId: typeof args['parentId'] === 'string' ? args['parentId'] : undefined,
        actor: 'agent',
      });
      return text(
        `Карточка ${card.id} обновлена. Статус: ${card.status}. Теги: ${card.tags.map((tag) => tag.name).join(', ') || '—'}.`,
      );
    }

    case 'tracker_set_status': {
      const card = await taskService.setStatus({
        id: requireString(args, 'id'),
        status: assertTaskStatus(args['status']),
        comment: asString(args, 'comment'),
        actor: 'agent',
      });
      return text(
        `Статус ${card.id}: ${card.status}.${card.openQuestionsCount > 0 ? ` Открытых вопросов: ${card.openQuestionsCount}.` : ''}`,
      );
    }

    case 'tracker_link_tasks': {
      const relation = (asString(args, 'relation') as LinkRelation | undefined) ?? 'related';
      const card = await taskService.linkTasks(requireString(args, 'id'), requireString(args, 'linkedTaskId'), relation, 'agent');
      return text(`Связь ${relation} создана: ${card.id} → ${String(args['linkedTaskId'])}.`);
    }

    case 'tracker_unlink_tasks': {
      const relation = asString(args, 'relation') as LinkRelation | undefined;
      const card = await taskService.unlinkTasks(
        requireString(args, 'id'),
        requireString(args, 'linkedTaskId'),
        relation,
        'agent',
      );
      return text(`Связь удалена у ${card.id}.`);
    }

    case 'tracker_list_tags':
      return json({ tags: (await tagService.list()) });

    case 'tracker_add_tag': {
      const tag = await tagService.add({
        name: requireString(args, 'name'),
        color: asString(args, 'color'),
        description: asString(args, 'description'),
      });
      const taskId = asString(args, 'taskId');
      if (taskId) {
        await taskService.updateTask({ id: taskId, addTags: [tag.name], actor: 'agent' });
      }
      return text(`Тег «${tag.name}» сохранён${taskId ? ` и привязан к ${taskId}` : ''}.`);
    }

    case 'tracker_verify_task':
      return json((await verificationService.verify(requireString(args, 'id'))));

    default:
      return undefined;
  }
}
