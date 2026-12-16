import { TrackerError } from '../core/errors.js';
import type { Repositories } from '../domain/ports.js';
import type { Actor, LinkRelation, Task, TaskCard, TaskEvent } from '../domain/entities.js';

export interface TaskRelationsDeps {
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
  readonly getTaskCard: (id: string) => Promise<TaskCard>;
}

export class TaskRelations {
  public constructor(private readonly deps: TaskRelationsDeps) {}

  public async linkTasks(id: string, linkedTaskId: string, relation: LinkRelation, actor: Actor = 'agent'): Promise<TaskCard> {
    const task = await this.deps.requireTask(id);
    if (id === linkedTaskId) throw new TrackerError('VALIDATION_FAILED', 'Нельзя связать задачу с самой собой.');
    if (!(await this.deps.repos.tasks.exists(linkedTaskId))) {
      throw new TrackerError('TASK_NOT_FOUND', `Связанная задача ${linkedTaskId} не найдена.`, { linkedTaskId });
    }

    await this.deps.repos.links.add({ taskId: id, linkedTaskId, relation, createdAt: this.deps.now() });
    await this.deps.recordEvent(task.id, 'link_added', actor, `Связь ${relation} → ${linkedTaskId}.`, { linkedTaskId, relation });
    return await this.deps.getTaskCard(id);
  }

  public async unlinkTasks(id: string, linkedTaskId: string, relation?: LinkRelation, actor: Actor = 'agent'): Promise<TaskCard> {
    const task = await this.deps.requireTask(id);
    const removed = await this.deps.repos.links.remove(id, linkedTaskId, relation);
    if (removed === 0) {
      throw new TrackerError('LINK_NOT_FOUND', `Связь ${id} → ${linkedTaskId} не найдена.`, { linkedTaskId, relation });
    }
    await this.deps.recordEvent(task.id, 'link_removed', actor, `Связь → ${linkedTaskId} удалена.`, {
      linkedTaskId,
      relation: relation ?? null,
    });
    return await this.deps.getTaskCard(id);
  }

  public async isDescendant(candidateParentId: string, taskId: string): Promise<boolean> {
    let current: string | null = candidateParentId;
    const guard = new Set<string>();
    while (current) {
      if (guard.has(current)) return true;
      guard.add(current);
      const parent: string | null = (await this.deps.repos.tasks.findById(current))?.parentId ?? null;
      if (parent === taskId) return true;
      current = parent;
    }
    return false;
  }
}
