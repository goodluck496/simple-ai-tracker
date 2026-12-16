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
  private readonly db: TaskServiceDependencies['db'];
  private readonly queries: TaskQueries;
  private readonly relations: TaskRelations;
  private readonly discussion: TaskDiscussion;
  private readonly lifecycle: TaskLifecycle;

  public constructor(deps: TaskServiceDependencies) {
    this.db = deps.db;
    this.repos = deps.repos;
    this.clock = deps.clock ?? systemClock;
    this.searchIndexing = deps.searchIndexing ?? true;

    const now = () => this.clock.now();
    const requireTask = async (id: string) => await this.requireTask(id);
    const recordEvent = async (
      taskId: string,
      type: TaskEvent['type'],
      actor: Actor,
      summary: string,
      payload?: Record<string, unknown>,
    ) => await this.recordEvent(taskId, type, actor, summary, payload);
    const reindex = async (taskId: string) => await this.reindex(taskId);
    const getTaskCard = async (id: string) => await this.getTaskCard(id);

    this.queries = new TaskQueries(deps.db);
    this.relations = new TaskRelations({ repos: this.repos, now, requireTask, recordEvent, getTaskCard });
    this.discussion = new TaskDiscussion({
      repos: this.repos,
      now,
      requireTask,
      recordEvent,
      reindex,
      getTaskCard,
      notifyQuestionsAnswered: (taskId) => Promise.resolve(this.onQuestionsAnswered?.(taskId)),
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
      addComment: async (request) => await this.discussion.addComment(request),
      notifyTaskChanged: (taskId, reason) => Promise.resolve(this.onTaskChanged?.(taskId, reason)),
    });
  }

  public async createTask(request: CreateTaskRequest): Promise<TaskCard> { return this.db.transaction(() => this.lifecycle.createTask(request)); }
  public async getTaskCard(id: string): Promise<TaskCard> { return await this.queries.getTaskCard(id); }
  public async getSummary(id: string): Promise<TaskSummary | null> { return await this.queries.getSummary(id); }
  public async listTasks(filters: TaskFilters): Promise<TaskSummary[]> { return await this.queries.listTasks(filters); }
  public async searchTasks(filters: TaskFilters): Promise<TaskSummary[]> { return await this.queries.searchTasks(filters); }
  public async getStats(): Promise<{ total: number; byStatus: Record<string, number>; tags: number }> { return await this.queries.getStats(); }
  public async updateTask(request: UpdateTaskRequest): Promise<TaskCard> { return this.db.transaction(() => this.lifecycle.updateTask(request)); }
  public async setStatus(request: SetStatusRequest): Promise<TaskCard> { return this.db.transaction(() => this.lifecycle.setStatus(request)); }
  public async moveTask(request: MoveTaskRequest): Promise<TaskCard> { return this.db.transaction(() => this.lifecycle.moveTask(request)); }
  public async addComment(request: AddCommentRequest): Promise<TaskComment> { return this.db.transaction(() => this.discussion.addComment(request)); }
  public async askQuestions(request: AskQuestionsRequest): Promise<{ task: TaskCard; questions: TaskQuestion[] }> { return this.db.transaction(() => this.discussion.askQuestions(request)); }
  public async answerQuestions(request: AnswerQuestionsRequest): Promise<{ task: TaskCard; answered: TaskQuestion[] }> { return this.db.transaction(() => this.discussion.answerQuestions(request)); }
  public async attachPlan(request: AttachPlanRequest): Promise<{ task: TaskCard; plan: TaskAttachment; questions: TaskQuestion[] }> { return this.db.transaction(() => this.discussion.attachPlan(request)); }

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
    return this.db.transaction(() => this.discussion.addAttachment(id, input, actor));
  }

  public async recordClarification(request: RecordClarificationRequest): Promise<{
    task: TaskCard;
    event: TaskEvent;
    questions: TaskQuestion[];
  }> {
    return this.db.transaction(() => this.discussion.recordClarification(request));
  }

  public async linkTasks(id: string, linkedTaskId: string, relation: LinkRelation, actor: Actor = 'agent'): Promise<TaskCard> {
    return this.db.transaction(() => this.relations.linkTasks(id, linkedTaskId, relation, actor));
  }

  public async unlinkTasks(id: string, linkedTaskId: string, relation?: LinkRelation, actor: Actor = 'agent'): Promise<TaskCard> {
    return this.db.transaction(() => this.relations.unlinkTasks(id, linkedTaskId, relation, actor));
  }

  public async deleteTask(id: string, actor: Actor = 'user'): Promise<boolean> { return this.db.transaction(() => this.lifecycle.deleteTask(id, actor)); }
  public async claimNextTask(preferredType?: TaskType, actor: Actor = 'agent'): Promise<TaskCard | null> { return this.db.transaction(() => this.lifecycle.claimNextTask(preferredType, actor)); }

  public async requireTask(id: string): Promise<Task> {
    const task = await this.repos.tasks.findById(id);
    if (!task) throw new TrackerError('TASK_NOT_FOUND', `Задача ${id} не найдена.`, { id });
    return task;
  }

  public async recordEvent(
    taskId: string,
    type: TaskEvent['type'],
    actor: Actor,
    summary: string,
    payload: Record<string, unknown> = {},
  ): Promise<TaskEvent> {
    return await this.repos.events.add({ taskId, type, actor, summary, payload, createdAt: this.clock.now() });
  }

  private async reindex(taskId: string): Promise<void> {
    if (!this.searchIndexing) return;
    await this.repos.search.reindexTask(taskId);
  }
}
