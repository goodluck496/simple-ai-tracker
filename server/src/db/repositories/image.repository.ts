import { statements, type Plan } from '../repository-plan.js';
import type { ImageRepository } from '../../domain/ports.js';
import type { TaskImage } from '../../domain/entities.js';
import { mapImage, type ImageRow } from '../rows.js';

export class ImageRepositoryPlan {

  public *add(taskId: string, url: string, createdAt: string): Plan<TaskImage> {
    const result = yield* statements
      .prepare('INSERT INTO task_images (task_id, url, created_at) VALUES (?, ?, ?)')
      .run([taskId, url, createdAt]);
    const row = yield* statements.prepare('SELECT * FROM task_images WHERE id = ?').get<ImageRow>([result.lastInsertRowId]);
    if (!row) throw new Error('Не удалось сохранить изображение');
    return mapImage(row);
  }

  public *replaceForTask(taskId: string, urls: readonly string[], createdAt: string): Plan<TaskImage[]> {
    yield* statements.prepare('DELETE FROM task_images WHERE task_id = ?').run([taskId]);
    for (const url of urls) {
      if (url && url.trim()) yield* this.add(taskId, url.trim(), createdAt);
    }
    return yield* this.listByTask(taskId);
  }

  public *listByTask(taskId: string): Plan<TaskImage[]> {
    return (yield* statements
      .prepare('SELECT * FROM task_images WHERE task_id = ? ORDER BY id ASC')
      .all<ImageRow>([taskId]))
      .map(mapImage);
  }
}
