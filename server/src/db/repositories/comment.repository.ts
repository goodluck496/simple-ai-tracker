import { statements, type Plan } from '../repository-plan.js';
import type { CommentRepository, NewComment } from '../../domain/ports.js';
import type { TaskComment } from '../../domain/entities.js';
import { mapComment, type CommentRow } from '../rows.js';

export class CommentRepositoryPlan {

  public *add(comment: NewComment): Plan<TaskComment> {
    const result = yield* statements
      .prepare('INSERT INTO task_comments (task_id, author, text, kind, created_at) VALUES (?, ?, ?, ?, ?)')
      .run([comment.taskId, comment.author, comment.text, comment.kind, comment.createdAt]);

    const row = yield* statements.prepare('SELECT * FROM task_comments WHERE id = ?').get<CommentRow>([result.lastInsertRowId]);
    if (!row) throw new Error('Не удалось сохранить комментарий');
    return mapComment(row);
  }

  public *listByTask(taskId: string, limit?: number): Plan<TaskComment[]> {
    if (limit && limit > 0) {
      // Последние N комментариев в хронологическом порядке.
      const rows = yield* statements
        .prepare('SELECT * FROM task_comments WHERE task_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
        .all<CommentRow>([taskId, Math.trunc(limit)]);
      return rows.reverse().map(mapComment);
    }
    return (yield* statements
      .prepare('SELECT * FROM task_comments WHERE task_id = ? ORDER BY created_at ASC, id ASC')
      .all<CommentRow>([taskId]))
      .map(mapComment);
  }

  public *countByTask(taskId: string): Plan<number> {
    const row = yield* statements
      .prepare('SELECT COUNT(*) AS total FROM task_comments WHERE task_id = ?')
      .get<{ total: number }>([taskId]);
    return row?.total ?? 0;
  }
}
