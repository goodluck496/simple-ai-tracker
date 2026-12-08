import { TrackerError } from '../core/errors.js';
import type { Repositories } from '../domain/ports.js';
import type { PlanSnapshot, TaskCard, TaskFilters, TaskSummary } from '../domain/entities.js';

export class TaskQueries {
  public constructor(private readonly repos: Repositories) {}

  public getTaskCard(id: string): TaskCard {
    const task = this.repos.tasks.findById(id);
    if (!task) throw new TrackerError('TASK_NOT_FOUND', `Задача ${id} не найдена.`, { id });

    const summary = this.repos.taskQueries.getSummary(id);
    const parent = task.parentId ? this.repos.taskQueries.getSummary(task.parentId) : null;
    const currentPlan = this.repos.attachments.currentPlan(id);
    const questions = this.repos.questions.listByTask(id);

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
      tags: this.repos.tags.listByTask(id),
      comments: this.repos.comments.listByTask(id),
      questions,
      attachments: this.repos.attachments.listByTask(id),
      images: this.repos.images.listByTask(id),
      links: [...this.repos.links.listByTask(id), ...this.repos.links.listIncoming(id)],
      events: this.repos.events.listByTask(id),
      subtasks: summary && summary.subtasksCount > 0 ? this.repos.taskQueries.listSummaries({ parentId: id }) : [],
      parent,
      plan,
      planHistory: this.repos.attachments.planHistory(id),
      openQuestionsCount: questions.filter((question) => question.isOpen).length,
      unansweredQuestions: questions.filter((question) => question.isOpen),
    };
  }

  public getSummary(id: string): TaskSummary | null {
    return this.repos.taskQueries.getSummary(id);
  }

  public listTasks(filters: TaskFilters): TaskSummary[] {
    if (filters.query && filters.query.trim()) {
      return this.searchTasks(filters);
    }
    return this.repos.taskQueries.listSummaries(filters);
  }

  public searchTasks(filters: TaskFilters): TaskSummary[] {
    const query = (filters.query ?? '').trim();
    const scopes = filters.scopes ?? (filters.scope ? [filters.scope] : ['all']);
    const limit = filters.limit ?? 100;
    if (!query) return this.repos.taskQueries.listSummaries({ ...filters, query: undefined, limit });

    const ids = this.repos.search.search(query, scopes, Math.max(limit * 2, 50));
    let summaries = this.repos.taskQueries.listSummariesByIds(ids);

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

  public getStats(): { total: number; byStatus: Record<string, number>; tags: number } {
    return {
      total: Object.values(this.repos.taskQueries.countByStatus()).reduce((sum, value) => sum + value, 0),
      byStatus: this.repos.taskQueries.countByStatus(),
      tags: this.repos.tags.listAll().length,
    };
  }
}
