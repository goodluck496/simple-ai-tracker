import type { Logger } from '../core/logger.js';
import { TrackerError } from '../core/errors.js';
import type { TrackerConfig } from '../core/config.js';
import type { Repositories } from '../domain/ports.js';
import type {
  Actor,
  LinkRelation,
  Task,
  TaskAttachment,
  TaskCard,
  TaskComment,
  TaskEvent,
  TaskFilters,
  TaskQuestion,
  TaskSummary,
} from '../domain/entities.js';
import type { TaskType } from '../domain/task-type.js';
import { TaskQueries } from './task-queries.js';
import { TaskRelations } from './task-relations.js';
import {
  TaskDiscussion,
  formatStamp,
  type AddCommentRequest,
  type AnswerQuestionsRequest,
  type AskQuestionsRequest,
  type AttachPlanRequest,
  type QuestionAnswer,
  type RecordClarificationRequest,
} from './task-discussion.js';
import {
  TaskLifecycle,
  type CreateTaskRequest,
  type MoveTaskRequest,
  type SetStatusRequest,
  type UpdateTaskRequest,
} from './task-lifecycle.js';

export { formatStamp };
export type {
  AddCommentRequest,
  AnswerQuestionsRequest,
  AskQuestionsRequest,
  AttachPlanRequest,
  CreateTaskRequest,
  MoveTaskRequest,
  QuestionAnswer,
  RecordClarificationRequest,
  SetStatusRequest,
  UpdateTaskRequest,
};

export interface Clock {
  now(): string;
}

export const systemClock: Clock = {
  now: () => new Date().toISOString(),
};

export interface TaskServiceDependencies {
  readonly db: import('../db/sql-database.js').SqlDatabase;
  readonly config: TrackerConfig;
  readonly repos: Repositories;
  readonly clock?: Clock;
  readonly logger?: Logger;
  /** Позволяет тестам отключить автоиндексацию. */
  readonly searchIndexing?: boolean;
}

/**
 * Доменный сервис карточек: единственная точка мутаций задач.
 * HTTP API и MCP-сервер вызывают только его методы — правила жизненного цикла
 * живут здесь, а не в транспортах.
 */
export class TaskService {
  public onQuestionsAnswered?: (taskId: string) => void;
  public onTaskChanged?: (taskId: string, reason: 'status' | 'update') => void;
  private readonly repos: Repositories;
  private readonly clock: Clock;
  private readonly searchIndexing: boolean;
  private readonly queries: TaskQueries;
  private readonly relations: TaskRelations;
  private readonly discussion: TaskDiscussion;
  private readonly lifecycle: TaskLifecycle;

  public constructor(deps: TaskServiceDependencies) {
    this.repos = deps.repos;
    this.clock = deps.clock ?? systemClock;
    this.searchIndexing = deps.searchIndexing ?? true;

    const now = () => this.clock.now();
    const requireTask = (id: string) => this.requireTask(id);
    const recordEvent = (
      taskId: string,
      type: TaskEvent['type'],
      actor: Actor,
      summary: string,
      payload?: Record<string, unknown>,
    ) => this.recordEvent(taskId, type, actor, summary, payload);
    const reindex = (taskId: string) => this.reindex(taskId);
    const getTaskCard = (id: string) => this.getTaskCard(id);

    this.queries = new TaskQueries(deps.db);
    this.relations = new TaskRelations({ repos: this.repos, now, requireTask, recordEvent, getTaskCard });
    this.discussion = new TaskDiscussion({
      repos: this.repos,
      now,
      requireTask,
      recordEvent,
      reindex,
      getTaskCard,
      notifyQuestionsAnswered: (taskId) => this.onQuestionsAnswered?.(taskId),
    });
    this.lifecycle = new TaskLifecycle({
      config: deps.config,
      repos: this.repos,
      logger: deps.logger,
      now,
      requireTask,
      recordEvent,
      reindex,
      getTaskCard,
      relations: this.relations,
      addComment: (request) => this.discussion.addComment(request),
      notifyTaskChanged: (taskId, reason) => this.onTaskChanged?.(taskId, reason),
    });
  }

  public createTask(request: CreateTaskRequest): TaskCard { return this.lifecycle.createTask(request); }
  public getTaskCard(id: string): TaskCard { return this.queries.getTaskCard(id); }
  public getSummary(id: string): TaskSummary | null { return this.queries.getSummary(id); }
  public listTasksAsync(filters: TaskFilters) { return this.queries.listTasksAsync(filters); }
  public getTaskCardAsync(id: string) { return this.queries.getTaskCardAsync(id); }
  public listTasks(filters: TaskFilters): TaskSummary[] { return this.queries.listTasks(filters); }
  public searchTasks(filters: TaskFilters): TaskSummary[] { return this.queries.searchTasks(filters); }
  public getStats(): { total: number; byStatus: Record<string, number>; tags: number } { return this.queries.getStats(); }
  public updateTask(request: UpdateTaskRequest): TaskCard { return this.lifecycle.updateTask(request); }
  public setStatus(request: SetStatusRequest): TaskCard { return this.lifecycle.setStatus(request); }
  public moveTask(request: MoveTaskRequest): TaskCard { return this.lifecycle.moveTask(request); }
  public addComment(request: AddCommentRequest): TaskComment { return this.discussion.addComment(request); }
  public askQuestions(request: AskQuestionsRequest): { task: TaskCard; questions: TaskQuestion[] } { return this.discussion.askQuestions(request); }
  public answerQuestions(request: AnswerQuestionsRequest): { task: TaskCard; answered: TaskQuestion[] } { return this.discussion.answerQuestions(request); }
  public attachPlan(request: AttachPlanRequest): { task: TaskCard; plan: TaskAttachment; questions: TaskQuestion[] } { return this.discussion.attachPlan(request); }

  public addAttachment(
    id: string,
    input: {
      readonly name: string;
      readonly content: string;
      readonly kind?: 'plan' | 'report' | 'file';
      readonly sourcePath?: string;
    },
    actor: Actor = 'agent',
  ): TaskAttachment {
    return this.discussion.addAttachment(id, input, actor);
  }

  public recordClarification(request: RecordClarificationRequest): {
    task: TaskCard;
    event: TaskEvent;
    questions: TaskQuestion[];
  } {
    return this.discussion.recordClarification(request);
  }

  public linkTasks(id: string, linkedTaskId: string, relation: LinkRelation, actor: Actor = 'agent'): TaskCard {
    return this.relations.linkTasks(id, linkedTaskId, relation, actor);
  }

  public unlinkTasks(id: string, linkedTaskId: string, relation?: LinkRelation, actor: Actor = 'agent'): TaskCard {
    return this.relations.unlinkTasks(id, linkedTaskId, relation, actor);
  }

  public deleteTask(id: string, actor: Actor = 'user'): boolean { return this.lifecycle.deleteTask(id, actor); }
  public claimNextTask(preferredType?: TaskType, actor: Actor = 'agent'): TaskCard | null { return this.lifecycle.claimNextTask(preferredType, actor); }

  public requireTask(id: string): Task {
    const task = this.repos.tasks.findById(id);
    if (!task) throw new TrackerError('TASK_NOT_FOUND', `Задача ${id} не найдена.`, { id });
    return task;
  }

  public recordEvent(
    taskId: string,
    type: TaskEvent['type'],
    actor: Actor,
    summary: string,
    payload: Record<string, unknown> = {},
  ): TaskEvent {
    return this.repos.events.add({ taskId, type, actor, summary, payload, createdAt: this.clock.now() });
  }

  private reindex(taskId: string): void {
    if (!this.searchIndexing) return;
    this.repos.search.reindexTask(taskId);
  }
}
