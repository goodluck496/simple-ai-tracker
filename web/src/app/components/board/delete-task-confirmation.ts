import type { Confirmation } from 'primeng/api';
import type { TaskSummary } from '../../models/tracker.models';

/** Параметры диалога подтверждения удаления задачи с доски. */
export function createDeleteTaskConfirmation(
  task: Pick<TaskSummary, 'id' | 'title'>,
  onConfirm: () => void,
): Confirmation {
  return {
    header: 'Удаление задачи',
    message: `Удалить ${task.id} «${task.title}»? Действие необратимо.`,
    icon: 'pi pi-exclamation-triangle',
    acceptLabel: 'Удалить',
    rejectLabel: 'Отмена',
    acceptButtonStyleClass: 'p-button-danger p-button-sm',
    rejectButtonStyleClass: 'p-button-text p-button-sm',
    accept: onConfirm,
  };
}
