import { statements, type Plan } from '../repository-plan.js';
import type { NewQuestion, QuestionRepository } from '../../domain/ports.js';
import type { TaskQuestion } from '../../domain/entities.js';
import { mapQuestion, type QuestionRow } from '../rows.js';

export class QuestionRepositoryPlan {

  public *add(question: NewQuestion): Plan<TaskQuestion> {
    const result = yield* statements
      .prepare(
        'INSERT INTO task_questions (task_id, text, phase, asked_by, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run([question.taskId, question.text, question.phase, question.askedBy, question.createdAt]);

    const row = yield* statements
      .prepare('SELECT * FROM task_questions WHERE id = ?')
      .get<QuestionRow>([result.lastInsertRowId]);
    if (!row) throw new Error('Не удалось сохранить вопрос');
    return mapQuestion(row);
  }

  public *listByTask(taskId: string): Plan<TaskQuestion[]> {
    return (yield* statements
      .prepare('SELECT * FROM task_questions WHERE task_id = ? ORDER BY created_at ASC, id ASC')
      .all<QuestionRow>([taskId]))
      .map(mapQuestion);
  }

  public *findById(questionId: number): Plan<TaskQuestion | null> {
    const row = yield* statements.prepare('SELECT * FROM task_questions WHERE id = ?').get<QuestionRow>([questionId]);
    return row ? mapQuestion(row) : null;
  }

  public *answer(questionId: number, answer: string, answeredBy: string, answeredAt: string): Plan<TaskQuestion | null> {
    yield* statements
      .prepare('UPDATE task_questions SET answer = ?, answered_by = ?, answered_at = ? WHERE id = ?')
      .run([answer, answeredBy, answeredAt, questionId]);
    return yield* this.findById(questionId);
  }

  public *removeById(questionId: number): Plan<boolean> {
    const result = yield* statements.prepare('DELETE FROM task_questions WHERE id = ?').run([questionId]);
    return result.changes > 0;
  }

  public *countOpen(taskId: string): Plan<number> {
    const row = yield* statements
      .prepare(
        `SELECT COUNT(*) AS total FROM task_questions
         WHERE task_id = ? AND (answer IS NULL OR TRIM(answer) = '')`,
      )
      .get<{ total: number }>([taskId]);
    return row?.total ?? 0;
  }
}
