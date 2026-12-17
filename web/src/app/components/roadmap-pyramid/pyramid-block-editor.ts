import type { PyramidBlockStatus } from '../../../../../shared/roadmap-pyramid';

/** Сколько подсказок задач показывать в выпадающем списке редактора блока. */
export const TASK_SUGGESTION_LIMIT = 50;

/** Подпись задачи, которой нет в текущем пространстве. */
export const MISSING_TASK_TITLE = 'не найдена в этом пространстве';

/** Номер задачи в свободном тексте: «SAT-104», «sat-104 · Название». */
const TASK_ID_PATTERN = /[A-Za-z]{1,10}-\d+/;

/** Минимальные данные карточки, нужные редактору блока. */
export interface BlockTaskSource {
  readonly id: string;
  readonly title: string;
  readonly status: string;
}

/** Привязанная к блоку задача в виде чипа. */
export interface BlockTaskChip {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly exists: boolean;
}

/** Вариант списка задач: и подсказка, и значение модели p-autocomplete. */
export interface BlockTaskOption {
  readonly id: string;
  readonly label: string;
  readonly title: string;
  readonly status: string;
  readonly exists: boolean;
}

/** Значения формы блока, которые уходят на сервер. */
export interface BlockFormValues {
  readonly layerId: string;
  readonly title: string;
  readonly description: string;
  readonly manualStatus: PyramidBlockStatus;
  readonly tags: readonly string[];
  readonly dependsOn: readonly string[];
  readonly taskIds: readonly string[];
}

/** Чипы привязанных задач: id + название карточки; отсутствующие помечаются. */
export function buildBlockTaskChips(
  taskIds: readonly string[],
  tasks: readonly BlockTaskSource[],
): BlockTaskChip[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  return taskIds.map((id) => {
    const task = byId.get(id);
    return {
      id,
      title: task?.title ?? MISSING_TASK_TITLE,
      status: task?.status ?? '',
      exists: !!task,
    };
  });
}

/** Вариант списка для существующей карточки. */
export function buildBlockTaskOption(task: BlockTaskSource): BlockTaskOption {
  return {
    id: task.id,
    label: `${task.id} · ${task.title}`,
    title: task.title,
    status: task.status,
    exists: true,
  };
}

/** Вариант списка для привязанной задачи, которой нет в этом пространстве. */
export function buildMissingBlockTaskOption(taskId: string): BlockTaskOption {
  return {
    id: taskId,
    label: `${taskId} · ${MISSING_TASK_TITLE}`,
    title: MISSING_TASK_TITLE,
    status: '',
    exists: false,
  };
}

/** Значение модели p-autocomplete: выбранные задачи в форме опций списка. */
export function buildSelectedBlockTaskOptions(chips: readonly BlockTaskChip[]): BlockTaskOption[] {
  return chips.map((chip) =>
    chip.exists
      ? { id: chip.id, label: `${chip.id} · ${chip.title}`, title: chip.title, status: chip.status, exists: true }
      : buildMissingBlockTaskOption(chip.id),
  );
}

/** Вес совпадения при поиске: точный номер, потом начало номера, потом остальное. */
function taskMatchRank(task: BlockTaskSource, needle: string): number {
  if (!needle) return 0;
  const id = task.id.toLowerCase();
  if (id === needle) return 0;
  if (id.startsWith(needle)) return 1;
  if (id.includes(needle)) return 2;
  return task.title.toLowerCase().includes(needle) ? 3 : -1;
}

/**
 * Варианты для списка задач: поиск по номеру и названию, точный номер — первым.
 *
 * Уже выбранные задачи остаются в списке: по ним рисуется галочка и снятие выбора.
 */
export function filterBlockTaskOptions(
  tasks: readonly BlockTaskSource[],
  query: string,
  limit = TASK_SUGGESTION_LIMIT,
): BlockTaskOption[] {
  const needle = query.trim().toLowerCase();
  return tasks
    .map((task, index) => ({ task, index, rank: taskMatchRank(task, needle) }))
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .slice(0, limit)
    .map((entry) => buildBlockTaskOption(entry.task));
}

/** Номер задачи из свободного текста: «sat-104 · Название» → «SAT-104». */
export function extractTaskIdToken(text: string): string {
  return TASK_ID_PATTERN.exec(text)?.[0]?.toUpperCase() ?? '';
}

/**
 * Канонический id существующей карточки по введённому тексту.
 *
 * Принимает и голый номер («SAT-104»), и подпись из списка
 * («SAT-104 · Название») — номер извлекается из начала текста.
 */
export function resolveBlockTaskId(
  rawId: string,
  tasks: readonly BlockTaskSource[],
): string | null {
  const token = extractTaskIdToken(rawId);
  if (!token) return null;
  const task = tasks.find((item) => item.id.toUpperCase() === token);
  return task ? task.id : null;
}

/** Подсказки тегов блока: из пирамиды и реестра тегов, отсортированы и без дублей. */
export function filterBlockTagSuggestions(knownTags: readonly string[], query: string): string[] {
  const needle = query.trim().toLowerCase();
  return Array.from(new Set(knownTags))
    .filter((tag) => (needle ? tag.toLowerCase().includes(needle) : true))
    .sort((a, b) => a.localeCompare(b));
}

/** Добавляет значение в список без дублей и без пустых строк. */
export function appendUniqueValue(values: readonly string[], value: string): readonly string[] {
  const trimmed = value.trim();
  if (!trimmed || values.includes(trimmed)) return values;
  return [...values, trimmed];
}

/** Убирает значение из списка. */
export function removeValue(values: readonly string[], value: string): readonly string[] {
  return values.filter((item) => item !== value);
}

/** Готовит тело запроса к серверу: чипы уже нормализованы, строка не разбирается. */
export function buildBlockPayload(form: BlockFormValues): BlockFormValues {
  return {
    layerId: form.layerId,
    title: form.title.trim(),
    description: form.description,
    manualStatus: form.manualStatus,
    tags: form.tags.map((tag) => tag.trim()).filter(Boolean),
    dependsOn: [...form.dependsOn],
    taskIds: form.taskIds.map((id) => id.trim()).filter(Boolean),
  };
}
