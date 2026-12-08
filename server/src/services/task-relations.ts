import { TrackerError } from '../core/errors.js';
import type { Repositories } from '../domain/ports.js';
import type { Actor, LinkRelation, Task, TaskCard, TaskEvent } from '../domain/entities.js';

export interface TaskRelationsDeps {
  readonly repos: Repositories;
  readonly now: () => string;
  readonly requireTask: (id: string) => Task;
  readonly recordEvent: (
    taskId: string,
    type: TaskEvent['type'],
    actor: Actor,
    summary: string,
    payload?: Record<string, unknown>,
  ) => TaskEvent;
  readonly getTaskCard: (id: string) => TaskCard;
}

export class TaskRelations {
  public constructor(private readonly deps: TaskRelationsDeps) {}

  public linkTasks(id: string, linkedTaskId: string, relation: LinkRelation, actor: Actor = 'agent'): TaskCard {
    const task = this.deps.requireTask(id);
    if (id === linkedTaskId) throw new TrackerError('VALIDATION_FAILED', 'Нельзя связать задачу с самой собой.');
    if (!this.deps.repos.tasks.exists(linkedTaskId)) {
      throw new TrackerError('TASK_NOT_FOUND', `Связанная задача ${linkedTaskId} не найдена.`, { linkedTaskId });
    }

    this.deps.repos.links.add({ taskId: id, linkedTaskId, relation, createdAt: this.deps.now() });
    this.deps.recordEvent(task.id, 'link_added', actor, `Связь ${relation} → ${linkedTaskId}.`, { linkedTaskId, relation });
    return this.deps.getTaskCard(id);
  }

  public unlinkTasks(id: string, linkedTaskId: string, relation?: LinkRelation, actor: Actor = 'agent'): TaskCard {
    const task = this.deps.requireTask(id);
    const removed = this.deps.repos.links.remove(id, linkedTaskId, relation);
    if (removed === 0) {
      throw new TrackerError('LINK_NOT_FOUND', `Связь ${id} → ${linkedTaskId} не найдена.`, { linkedTaskId, relation });
    }
    this.deps.recordEvent(task.id, 'link_removed', actor, `Связь → ${linkedTaskId} удалена.`, {
      linkedTaskId,
      relation: relation ?? null,
    });
    return this.deps.getTaskCard(id);
  }

  public isDescendant(candidateParentId: string, taskId: string): boolean {
    let current: string | null = candidateParentId;
    const guard = new Set<string>();
    while (current) {
      if (guard.has(current)) return true;
      guard.add(current);
      const parent: string | null = this.deps.repos.tasks.findById(current)?.parentId ?? null;
      if (parent === taskId) return true;
      current = parent;
    }
    return false;
  }
}
