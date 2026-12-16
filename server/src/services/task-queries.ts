import { TrackerError } from '../core/errors.js';
import { plans } from '../db/repositories/index.js';
import { executeSync, executeAsync, type Plan } from '../db/repository-plan.js';
import type { SqlDatabase } from '../db/sql-database.js';
import type { PlanSnapshot, TaskCard, TaskFilters, TaskSummary } from '../domain/entities.js';

class TaskReads {
  public constructor(private readonly repos: ReturnType<typeof plans>) {}

  public *getTaskCard(id: string): Plan<TaskCard> {
    const task = (yield* this.repos.tasks.findById(id));
    if (!task) throw new TrackerError('TASK_NOT_FOUND', `Задача ${id} не найдена.`, { id });

    const summary = (yield* this.repos.taskQueries.getSummary(id));
    const parent = task.parentId ? (yield* this.repos.taskQueries.getSummary(task.parentId)) : null;
    const currentPlan = (yield* this.repos.attachments.currentPlan(id));
    const questions = (yield* this.repos.questions.listByTask(id));

    const plan: PlanSnapshot | null = currentPlan
      ? {
          attachmentId: currentPlan.id,
          name: currentPlan.name,
          version: currentPlan.version,
          content: currentPlan.content,
          sourcePath: currentPlan.sourcePath,
          createdAt: currentPlan.createdAt,
        }
      : null;

    return {
      ...task,
      tags: (yield* this.repos.tags.listByTask(id)),
      comments: (yield* this.repos.comments.listByTask(id)),
      questions,
      attachments: (yield* this.repos.attachments.listByTask(id)),
      images: (yield* this.repos.images.listByTask(id)),
      links: [...(yield* this.repos.links.listByTask(id)), ...(yield* this.repos.links.listIncoming(id))],
      events: (yield* this.repos.events.listByTask(id)),
      subtasks: summary && summary.subtasksCount > 0 ? (yield* this.repos.taskQueries.listSummaries({ parentId: id })) : [],
      parent,
      plan,
      planHistory: (yield* this.repos.attachments.planHistory(id)),
      openQuestionsCount: questions.filter((question) => question.isOpen).length,
      unansweredQuestions: questions.filter((question) => question.isOpen),
    };
  }

  public *getSummary(id: string): Plan<TaskSummary | null> {
    return (yield* this.repos.taskQueries.getSummary(id));
  }

  public *listTasks(filters: TaskFilters): Plan<TaskSummary[]> {
    if (filters.query && filters.query.trim()) {
      return (yield* this.searchTasks(filters));
    }
    return (yield* this.repos.taskQueries.listSummaries(filters));
  }

  public *searchTasks(filters: TaskFilters): Plan<TaskSummary[]> {
    const query = (filters.query ?? '').trim();
    const scopes = filters.scopes ?? (filters.scope ? [filters.scope] : ['all']);
    const limit = filters.limit ?? 100;
    if (!query) return (yield* this.repos.taskQueries.listSummaries({ ...filters, query: undefined, limit }));

    const ids = (yield* this.repos.search.search(query, scopes, Math.max(limit * 2, 50)));
    let summaries = (yield* this.repos.taskQueries.listSummariesByIds(ids));

    summaries = summaries.filter((summary) => {
      if (filters.status && summary.status !== filters.status) return false;
      if (filters.type && summary.type !== filters.type) return false;
      if (filters.parentId && summary.parentId !== filters.parentId) return false;
      if (filters.tag) {
        const tag = filters.tag.trim().toLowerCase();
        if (!summary.tags.some((item) => item.name === tag)) return false;
      }
      return true;
    });

    return summaries.slice(0, limit);
  }

  public *getStats(): Plan<{ total: number; byStatus: Record<string, number>; tags: number }> {
    const byStatus = yield* this.repos.taskQueries.countByStatus();
    return {
      total: Object.values(byStatus).reduce((sum, value) => sum + value, 0),
      byStatus,
      tags: (yield* this.repos.tags.listAll()).length,
    };
  }
}

export class TaskQueries {
  private readonly reads: TaskReads;
  constructor(private readonly db: SqlDatabase) { this.reads = new TaskReads(plans(db)); }

  getTaskCard(id: string) { return executeSync(this.db, this.reads.getTaskCard(id)); }
  getSummary(id: string) { return executeSync(this.db, this.reads.getSummary(id)); }
  listTasks(filters: TaskFilters) { return executeSync(this.db, this.reads.listTasks(filters)); }
  searchTasks(filters: TaskFilters) { return executeSync(this.db, this.reads.searchTasks(filters)); }
  getStats() { return executeSync(this.db, this.reads.getStats()); }

  getTaskCardAsync(id: string) { return executeAsync(this.db, this.reads.getTaskCard(id), false); }
  listTasksAsync(filters: TaskFilters) { return executeAsync(this.db, this.reads.listTasks(filters), false); }
}
