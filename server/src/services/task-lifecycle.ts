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
  readonly requireTask: (id: string) => Task;
  readonly recordEvent: (
    taskId: string,
    type: TaskEvent['type'],
    actor: Actor,
    summary: string,
    payload?: Record<string, unknown>,
  ) => TaskEvent;
  readonly reindex: (taskId: string) => void;
  readonly getTaskCard: (id: string) => TaskCard;
  readonly relations: TaskRelations;
  readonly addComment: (request: AddCommentRequest) => TaskComment;
  readonly notifyTaskChanged: (taskId: string, reason: 'status' | 'update') => void;
}

export class TaskLifecycle {
  public constructor(private readonly deps: TaskLifecycleDeps) {}

  private assertTrustChange(value: unknown, actor?: Actor): void {
    if (value === undefined) return;
    if (typeof value !== 'boolean') throw new TrackerError('VALIDATION_FAILED', 'trustedExecution must be boolean.');
    if (actor !== 'user') throw new TrackerError('CONFLICT', 'Только пользователь может менять доверенный режим выполнения.');
  }

  public createTask(request: CreateTaskRequest): TaskCard {
    this.assertTrustChange(request.trustedExecution, request.actor);
    const title = (request.title ?? '').trim();
    if (!title) throw new TrackerError('VALIDATION_FAILED', 'Название задачи не может быть пустым.');

    const type = assertTaskType(request.type ?? 'task');
    const status = assertTaskStatus(request.status ?? 'backlog');
    const parentId = request.parentId ?? null;
    if (parentId && !this.deps.repos.tasks.exists(parentId)) {
      throw new TrackerError('TASK_NOT_FOUND', `Родительская задача ${parentId} не найдена.`, { parentId });
    }

    const now = this.deps.now();
    const seq = this.deps.repos.tasks.nextSeq();
    const id = request.id ?? `${this.deps.config.idPrefix}-${seq}`;
    if (this.deps.repos.tasks.exists(id)) {
      throw new TrackerError('CONFLICT', `Задача с ID ${id} уже существует.`, { id });
    }

    const position = this.deps.repos.tasks.maxPosition(status) + POSITION_STEP;
    this.deps.repos.tasks.insert({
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
      this.applyTagNames(id, request.tags);
    }

    if (request.images && request.images.length > 0) {
      this.deps.repos.images.replaceForTask(id, request.images, now);
    }

    for (const relatedId of request.relatedTaskIds ?? []) {
      if (!this.deps.repos.tasks.exists(relatedId)) continue;
      this.deps.relations.linkTasks(id, relatedId, 'related' as LinkRelation, request.actor ?? 'agent');
    }

    this.deps.recordEvent(id, 'created', request.actor ?? 'agent', `Создана карточка «${title}» (${type}, ${status}).`, {
      type,
      status,
      parentId,
    });

    if (request.initialComment) {
      this.deps.addComment({
        id,
        text: request.initialComment,
        author: request.actor === 'user' ? 'User' : 'AI Agent',
        kind: 'note',
        actor: request.actor ?? 'agent',
      });
    }

    this.deps.reindex(id);
    return this.deps.getTaskCard(id);
  }

  public updateTask(request: UpdateTaskRequest): TaskCard {
    this.assertTrustChange(request.trustedExecution, request.actor);
    const task = this.deps.requireTask(request.id);
    const now = this.deps.now();

    if (request.parentId !== undefined) {
      if (request.parentId === task.id) {
        throw new TrackerError('VALIDATION_FAILED', 'Задача не может быть родителем сама себе.');
      }
      if (request.parentId && !this.deps.repos.tasks.exists(request.parentId)) {
        throw new TrackerError('TASK_NOT_FOUND', `Родительская задача ${request.parentId} не найдена.`);
      }
      if (request.parentId && this.deps.relations.isDescendant(request.parentId, task.id)) {
        throw new TrackerError('VALIDATION_FAILED', 'Нельзя сделать потомка родителем (цикл в дереве задач).');
      }
    }

    this.deps.repos.tasks.update(task.id, {
      title: request.title?.trim(),
      description: request.description,
      type: request.type ? assertTaskType(request.type) : undefined,
      parentId: request.parentId === undefined ? undefined : request.parentId,
      requiresManualTest: request.requiresManualTest,
      trustedExecution: request.trustedExecution,
      updatedAt: now,
    });

    if (request.images) {
      this.deps.repos.images.replaceForTask(task.id, request.images, now);
    }

    if (request.tags) {
      this.applyTagNames(task.id, request.tags);
    }
    if (request.addTags && request.addTags.length > 0) {
      const current = this.deps.repos.tags.listByTask(task.id).map((tag) => tag.name);
      this.applyTagNames(task.id, [...current, ...request.addTags]);
    }
    if (request.removeTags && request.removeTags.length > 0) {
      const toRemove = new Set(request.removeTags.map((name) => name.trim().toLowerCase()));
      const remaining = this.deps.repos.tags
        .listByTask(task.id)
        .map((tag) => tag.name)
        .filter((name) => !toRemove.has(name));
      this.applyTagNames(task.id, remaining);
    }

    this.deps.recordEvent(task.id, 'updated', request.actor ?? 'agent', 'Карточка обновлена.', {
      fields: Object.keys(request).filter((key) => key !== 'id' && key !== 'actor'),
    });
    this.deps.reindex(task.id);
    this.deps.notifyTaskChanged(task.id, 'update');
    return this.deps.getTaskCard(task.id);
  }

  public setStatus(request: SetStatusRequest): TaskCard {
    const task = this.deps.requireTask(request.id);
    const status = assertTaskStatus(request.status);
    const actor = request.actor ?? 'agent';
    assertTransition(task.status, status, actor === 'system' ? 'user' : actor);

    const now = this.deps.now();
    this.deps.repos.tasks.update(task.id, { status, updatedAt: now });

    if (request.comment && request.comment.trim()) {
      this.deps.repos.comments.add({
        taskId: task.id,
        author: actor === 'user' ? 'User' : 'AI Agent',
        text: `[${status.toUpperCase()}] ${request.comment.trim()}`,
        kind: 'status',
        createdAt: now,
      });
    }

    this.deps.recordEvent(task.id, 'status_changed', actor, `Статус: ${task.status} → ${status}.`, {
      from: task.status,
      to: status,
      comment: request.comment ?? null,
    });
    this.deps.reindex(task.id);
    this.deps.notifyTaskChanged(task.id, 'status');
    return this.deps.getTaskCard(task.id);
  }

  public moveTask(request: MoveTaskRequest): TaskCard {
    const task = this.deps.requireTask(request.id);
    const actor = request.actor ?? 'user';
    const targetStatus = request.status ? assertTaskStatus(request.status) : task.status;

    if (targetStatus !== task.status) {
      assertTransition(task.status, targetStatus, actor === 'system' ? 'user' : actor);
    }

    const position = this.computePosition(task.id, targetStatus, request);
    const now = this.deps.now();
    this.deps.repos.tasks.update(task.id, { status: targetStatus, position, updatedAt: now });
    this.deps.recordEvent(task.id, 'moved', actor, `Карточка перемещена: ${task.status} → ${targetStatus}.`, {
      from: task.status,
      to: targetStatus,
      position,
    });
    return this.deps.getTaskCard(task.id);
  }

  public deleteTask(id: string, actor: Actor = 'user'): boolean {
    const task = this.deps.requireTask(id);
    this.deps.repos.search.removeTask(id);
    const deleted = this.deps.repos.tasks.delete(task.id);
    this.deps.logger?.info('Задача удалена', { id, actor });
    return deleted;
  }

  public claimNextTask(preferredType?: TaskType, actor: Actor = 'agent'): TaskCard | null {
    const candidates: readonly TaskStatus[] = ['ready', 'backlog'];
    for (const status of candidates) {
      const summaries = this.deps.repos.taskQueries.listSummaries({ status });
      const ordered = preferredType
        ? [...summaries].sort((a, b) => Number(b.type === preferredType) - Number(a.type === preferredType))
        : summaries;
      const next = ordered[0];
      if (!next) continue;
      return this.setStatus({
        id: next.id,
        status: status === 'ready' ? 'in_progress' : 'planning',
        comment: 'Задача взята в работу агентом.',
        actor,
      });
    }
    return null;
  }

  private applyTagNames(taskId: string, names: readonly string[]): Tag[] {
    const now = this.deps.now();
    const normalized = [...new Set(names.map((name) => name.trim().toLowerCase()).filter(Boolean))];
    const tags = normalized.map((name) => this.deps.repos.tags.upsert(name, '', '', now));
    this.deps.repos.tags.replaceTaskTags(
      taskId,
      tags.map((tag) => tag.id),
    );
    return tags;
  }

  private computePosition(taskId: string, status: TaskStatus, request: MoveTaskRequest): number {
    const neighbours = this.deps.repos.tasks.listPositionsInStatus(status).filter((entry) => entry.id !== taskId);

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
