import { asyncList } from '../core/async-list.js';
import type { Logger } from '../core/logger.js';
import { TrackerError } from '../core/errors.js';
import type { TrackerConfig } from '../core/config.js';
import type { Repositories } from '../domain/ports.js';
import type { Actor, LinkRelation, Tag, Task, TaskCard, TaskComment, TaskEvent } from '../domain/entities.js';
import { assertTaskStatus, assertTransition, type TaskStatus } from '../domain/task-status.js';
import { assertTaskType, type TaskType } from '../domain/task-type.js';
import type { AddCommentRequest } from './task-discussion.js';
import type { TaskRelations } from './task-relations.js';

const POSITION_STEP = 1000;

export interface CreateTaskRequest {
  readonly title: string;
  readonly type?: TaskType;
  readonly description?: string;
  readonly status?: TaskStatus;
  readonly parentId?: string | null;
  readonly tags?: readonly string[];
  readonly requiresManualTest?: boolean;
  readonly trustedExecution?: boolean;
  readonly relatedTaskIds?: readonly string[];
  readonly initialComment?: string;
  /** Скриншоты карточки (URL из /api/images). */
  readonly images?: readonly string[];
  readonly actor?: Actor;
  /** Явный ID (используется при импорте из legacy JSON). */
  readonly id?: string;
}

export interface UpdateTaskRequest {
  readonly id: string;
  readonly title?: string;
  readonly description?: string;
  readonly type?: TaskType;
  readonly tags?: readonly string[];
  readonly addTags?: readonly string[];
  readonly removeTags?: readonly string[];
  readonly requiresManualTest?: boolean;
  readonly trustedExecution?: boolean;
  readonly parentId?: string | null;
  /** Полный новый набор скриншотов (URL из /api/images). */
  readonly images?: readonly string[];
  readonly actor?: Actor;
}

export interface SetStatusRequest {
  readonly id: string;
  readonly status: TaskStatus;
  readonly comment?: string;
  readonly actor?: Actor;
}

export interface MoveTaskRequest {
  readonly id: string;
  readonly status?: TaskStatus;
  readonly beforeId?: string;
  readonly afterId?: string;
  readonly toIndex?: number;
  readonly actor?: Actor;
}

export interface TaskLifecycleDeps {
  readonly config: TrackerConfig;
  readonly repos: Repositories;
  readonly logger?: Logger;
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
  readonly relations: TaskRelations;
  readonly addComment: (request: AddCommentRequest) => Promise<TaskComment>;
  readonly notifyTaskChanged: (taskId: string, reason: 'status' | 'update') => Promise<void>;
}

export class TaskLifecycle {
  public constructor(private readonly deps: TaskLifecycleDeps) {}

  private assertTrustChange(value: unknown, actor?: Actor): void {
    if (value === undefined) return;
    if (typeof value !== 'boolean') throw new TrackerError('VALIDATION_FAILED', 'trustedExecution must be boolean.');
    if (actor !== 'user') throw new TrackerError('CONFLICT', 'Только пользователь может менять доверенный режим выполнения.');
  }

  public async createTask(request: CreateTaskRequest): Promise<TaskCard> {
    this.assertTrustChange(request.trustedExecution, request.actor);
    const title = (request.title ?? '').trim();
    if (!title) throw new TrackerError('VALIDATION_FAILED', 'Название задачи не может быть пустым.');

    const type = assertTaskType(request.type ?? 'task');
    const status = assertTaskStatus(request.status ?? 'backlog');
    const parentId = request.parentId ?? null;
    if (parentId && !(await this.deps.repos.tasks.exists(parentId))) {
      throw new TrackerError('TASK_NOT_FOUND', `Родительская задача ${parentId} не найдена.`, { parentId });
    }

    const now = this.deps.now();
    const seq = await this.deps.repos.tasks.nextSeq();
    const id = request.id ?? `${(await this.deps.repos.meta.get("id_prefix")) ?? this.deps.config.idPrefix}-${seq}`;
    if ((await this.deps.repos.tasks.exists(id))) {
      throw new TrackerError('CONFLICT', `Задача с ID ${id} уже существует.`, { id });
    }

    const position = (await this.deps.repos.tasks.maxPosition(status)) + POSITION_STEP;
    await this.deps.repos.tasks.insert({
      id,
      seq,
      title,
      description: request.description ?? '',
      type,
      status,
      parentId,
      position,
      requiresManualTest: request.requiresManualTest ?? false,
      trustedExecution: request.trustedExecution ?? false,
      createdAt: now,
      updatedAt: now,
    });

    if (request.tags && request.tags.length > 0) {
      await this.applyTagNames(id, request.tags);
    }

    if (request.images && request.images.length > 0) {
      await this.deps.repos.images.replaceForTask(id, request.images, now);
    }

    for (const relatedId of request.relatedTaskIds ?? []) {
      if (!(await this.deps.repos.tasks.exists(relatedId))) continue;
      await this.deps.relations.linkTasks(id, relatedId, 'related' as LinkRelation, request.actor ?? 'agent');
    }

    await this.deps.recordEvent(id, 'created', request.actor ?? 'agent', `Создана карточка «${title}» (${type}, ${status}).`, {
      type,
      status,
      parentId,
    });

    if (request.initialComment) {
      await this.deps.addComment({
        id,
        text: request.initialComment,
        author: request.actor === 'user' ? 'User' : 'AI Agent',
        kind: 'note',
        actor: request.actor ?? 'agent',
      });
    }

    await this.deps.reindex(id);
    return await this.deps.getTaskCard(id);
  }

  public async updateTask(request: UpdateTaskRequest): Promise<TaskCard> {
    this.assertTrustChange(request.trustedExecution, request.actor);
    const task = await this.deps.requireTask(request.id);
    const now = this.deps.now();

    if (request.parentId !== undefined) {
      if (request.parentId === task.id) {
        throw new TrackerError('VALIDATION_FAILED', 'Задача не может быть родителем сама себе.');
      }
      if (request.parentId && !(await this.deps.repos.tasks.exists(request.parentId))) {
        throw new TrackerError('TASK_NOT_FOUND', `Родительская задача ${request.parentId} не найдена.`);
      }
      if (request.parentId && (await this.deps.relations.isDescendant(request.parentId, task.id))) {
        throw new TrackerError('VALIDATION_FAILED', 'Нельзя сделать потомка родителем (цикл в дереве задач).');
      }
    }

    await this.deps.repos.tasks.update(task.id, {
      title: request.title?.trim(),
      description: request.description,
      type: request.type ? assertTaskType(request.type) : undefined,
      parentId: request.parentId === undefined ? undefined : request.parentId,
      requiresManualTest: request.requiresManualTest,
      trustedExecution: request.trustedExecution,
      updatedAt: now,
    });

    if (request.images) {
      await this.deps.repos.images.replaceForTask(task.id, request.images, now);
    }

    if (request.tags) {
      await this.applyTagNames(task.id, request.tags);
    }
    if (request.addTags && request.addTags.length > 0) {
      const current = (await this.deps.repos.tags.listByTask(task.id)).map((tag) => tag.name);
      await this.applyTagNames(task.id, [...current, ...request.addTags]);
    }
    if (request.removeTags && request.removeTags.length > 0) {
      const toRemove = new Set(request.removeTags.map((name) => name.trim().toLowerCase()));
      const remaining = (await this.deps.repos.tags
        .listByTask(task.id))
        .map((tag) => tag.name)
        .filter((name) => !toRemove.has(name));
      await this.applyTagNames(task.id, remaining);
    }

    await this.deps.recordEvent(task.id, 'updated', request.actor ?? 'agent', 'Карточка обновлена.', {
      fields: Object.keys(request).filter((key) => key !== 'id' && key !== 'actor'),
    });
    await this.deps.reindex(task.id);
    await this.deps.notifyTaskChanged(task.id, 'update');
    return await this.deps.getTaskCard(task.id);
  }

  public async setStatus(request: SetStatusRequest): Promise<TaskCard> {
    const task = await this.deps.requireTask(request.id);
    const status = assertTaskStatus(request.status);
    const actor = request.actor ?? 'agent';
    assertTransition(task.status, status, actor === 'system' ? 'user' : actor);

    const now = this.deps.now();
    await this.deps.repos.tasks.update(task.id, { status, updatedAt: now });

    if (request.comment && request.comment.trim()) {
      await this.deps.repos.comments.add({
        taskId: task.id,
        author: actor === 'user' ? 'User' : 'AI Agent',
        text: `[${status.toUpperCase()}] ${request.comment.trim()}`,
        kind: 'status',
        createdAt: now,
      });
    }

    await this.deps.recordEvent(task.id, 'status_changed', actor, `Статус: ${task.status} → ${status}.`, {
      from: task.status,
      to: status,
      comment: request.comment ?? null,
    });
    await this.deps.reindex(task.id);
    await this.deps.notifyTaskChanged(task.id, 'status');
    return await this.deps.getTaskCard(task.id);
  }

  public async moveTask(request: MoveTaskRequest): Promise<TaskCard> {
    const task = await this.deps.requireTask(request.id);
    const actor = request.actor ?? 'user';
    const targetStatus = request.status ? assertTaskStatus(request.status) : task.status;

    if (targetStatus !== task.status) {
      assertTransition(task.status, targetStatus, actor === 'system' ? 'user' : actor);
    }

    const position = await this.computePosition(task.id, targetStatus, request);
    const now = this.deps.now();
    await this.deps.repos.tasks.update(task.id, { status: targetStatus, position, updatedAt: now });
    await this.deps.recordEvent(task.id, 'moved', actor, `Карточка перемещена: ${task.status} → ${targetStatus}.`, {
      from: task.status,
      to: targetStatus,
      position,
    });
    return await this.deps.getTaskCard(task.id);
  }

  public async deleteTask(id: string, actor: Actor = 'user'): Promise<boolean> {
    const task = await this.deps.requireTask(id);
    await this.deps.repos.search.removeTask(id);
    const deleted = await this.deps.repos.tasks.delete(task.id);
    this.deps.logger?.info('Задача удалена', { id, actor });
    return deleted;
  }

  public async claimNextTask(preferredType?: TaskType, actor: Actor = 'agent'): Promise<TaskCard | null> {
    const candidates: readonly TaskStatus[] = ['ready', 'backlog'];
    for (const status of candidates) {
      const summaries = await this.deps.repos.taskQueries.listSummaries({ status });
      const ordered = preferredType
        ? [...summaries].sort((a, b) => Number(b.type === preferredType) - Number(a.type === preferredType))
        : summaries;
      const next = ordered[0];
      if (!next) continue;
      return await this.setStatus({
        id: next.id,
        status: status === 'ready' ? 'in_progress' : 'planning',
        comment: 'Задача взята в работу агентом.',
        actor,
      });
    }
    return null;
  }

  private async applyTagNames(taskId: string, names: readonly string[]): Promise<Tag[]> {
    const now = this.deps.now();
    const normalized = [...new Set(names.map((name) => name.trim().toLowerCase()).filter(Boolean))];
    const tags = (await asyncList.map(normalized, async (name) => await this.deps.repos.tags.upsert(name, '', '', now)));
    await this.deps.repos.tags.replaceTaskTags(
      taskId,
      tags.map((tag) => tag.id),
    );
    return tags;
  }

  private async computePosition(taskId: string, status: TaskStatus, request: MoveTaskRequest): Promise<number> {
    const neighbours = (await this.deps.repos.tasks.listPositionsInStatus(status)).filter((entry) => entry.id !== taskId);

    const beforeIndex = request.beforeId ? neighbours.findIndex((entry) => entry.id === request.beforeId) : -1;
    const afterIndex = request.afterId ? neighbours.findIndex((entry) => entry.id === request.afterId) : -1;

    if (beforeIndex >= 0) {
      const before = neighbours[beforeIndex].position;
      const previous = beforeIndex > 0 ? neighbours[beforeIndex - 1].position : before - POSITION_STEP * 2;
      return (previous + before) / 2;
    }
    if (afterIndex >= 0) {
      const after = neighbours[afterIndex].position;
      const next = afterIndex + 1 < neighbours.length ? neighbours[afterIndex + 1].position : after + POSITION_STEP * 2;
      return (after + next) / 2;
    }
    if (request.toIndex !== undefined && request.toIndex >= 0) {
      const index = Math.min(request.toIndex, neighbours.length);
      if (index === 0) {
        const first = neighbours[0];
        return first ? first.position - POSITION_STEP : POSITION_STEP;
      }
      const previous = neighbours[index - 1];
      const next = neighbours[index];
      if (!previous) return POSITION_STEP;
      if (!next) return previous.position + POSITION_STEP;
      return (previous.position + next.position) / 2;
    }

    const last = neighbours[neighbours.length - 1];
    return last ? last.position + POSITION_STEP : POSITION_STEP;
  }
}
