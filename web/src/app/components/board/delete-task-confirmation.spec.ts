import assert from 'node:assert/strict';
import test from 'node:test';
import { createDeleteTaskConfirmation } from './delete-task-confirmation.js';

test('createDeleteTaskConfirmation builds confirmation options and invokes callback only on accept', () => {
  let confirmed = 0;
  const options = createDeleteTaskConfirmation(
    { id: 'SAT-60', title: 'Проверить подтверждение удаления' },
    () => { confirmed += 1; },
  );

  assert.equal(options.header, 'Удаление задачи');
  assert.equal(options.message, 'Удалить SAT-60 «Проверить подтверждение удаления»? Действие необратимо.');
  assert.equal(options.icon, 'pi pi-exclamation-triangle');
  assert.equal(options.acceptLabel, 'Удалить');
  assert.equal(options.rejectLabel, 'Отмена');
  assert.equal(confirmed, 0);

  options.reject?.();
  assert.equal(confirmed, 0);

  options.accept?.();
  assert.equal(confirmed, 1);
});
