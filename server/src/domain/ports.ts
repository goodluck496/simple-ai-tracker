import type {
  Actor,
  AttachmentKind,
  CommentKind,
  EventType,
  LinkRelation,
  PlanRevision,
  QuestionPhase,
  SearchScope,
  Tag,
  TagWithStats,
  Task,
  TaskAttachment,
  TaskComment,
  TaskEvent,
  TaskFilters,
  TaskImage,
  TaskLink,
  TaskQuestion,
  TaskSummary,
} from '../domain/entities.js';
import type { TaskStatus } from '../domain/task-status.js';
import type { TaskType } from '../domain/task-type.js';

/** Порт: запись задачи. */
export interface CreateTaskRecord {
  readonly id: string;
  readonly seq: number;
  readonly title: string;
  readonly description: string;
  readonly type: TaskType;
  readonly status: TaskStatus;
  readonly parentId: string | null;
  readonly position: number;
  readonly requiresManualTest: boolean;
  readonly trustedExecution?: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TaskPatch {
  readonly title?: string;
  readonly description?: string;
  readonly type?: TaskType;
  readonly status?: TaskStatus;
  readonly parentId?: string | null;
  readonly position?: number;
  readonly requiresManualTest?: boolean;
  readonly trustedExecution?: boolean;
  readonly updatedAt: string;
}

export interface TaskRepository {
  findById(id: string): Promise<Task | null>;
  exists(id: string): Promise<boolean>;
  insert(record: CreateTaskRecord): Promise<Task>;
  update(id: string, patch: TaskPatch): Promise<Task | null>;
  delete(id: string): Promise<boolean>;
  /** Следующий свободный числовой номер задачи. */
  nextSeq(): Promise<number>;
  /** Максимальная позиция в колонке статуса (для вставки в конец). */
  maxPosition(status: TaskStatus): Promise<number>;
  /** Позиции соседей в колонке, отсортированные по возрастанию. */
  listPositionsInStatus(status: TaskStatus): Promise<readonly { readonly id: string; readonly position: number }[]>;
}

/** Порт: чтение задач в виде карточек/списков с агрегатами. */
export interface TaskQueryRepository {
  listSummaries(filters: TaskFilters): Promise<TaskSummary[]>;
  listSummariesByIds(ids: readonly string[]): Promise<TaskSummary[]>;
  getSummary(id: string): Promise<TaskSummary | null>;
  countByStatus(): Promise<Record<string, number>>;
}

export interface NewComment {
  readonly taskId: string;
  readonly author: string;
  readonly text: string;
  readonly kind: CommentKind;
  readonly createdAt: string;
}

export interface CommentRepository {
  add(comment: NewComment): Promise<TaskComment>;
  listByTask(taskId: string, limit?: number): Promise<TaskComment[]>;
  countByTask(taskId: string): Promise<number>;
}

export interface NewQuestion {
  readonly taskId: string;
  readonly text: string;
  readonly phase: QuestionPhase;
  readonly askedBy: string;
  readonly createdAt: string;
}

export interface QuestionRepository {
  add(question: NewQuestion): Promise<TaskQuestion>;
  listByTask(taskId: string): Promise<TaskQuestion[]>;
  findById(questionId: number): Promise<TaskQuestion | null>;
  answer(questionId: number, answer: string, answeredBy: string, answeredAt: string): Promise<TaskQuestion | null>;
  /** Удаляет вопрос (пользователь может снять лишний). */
  removeById(questionId: number): Promise<boolean>;
  countOpen(taskId: string): Promise<number>;
}

export interface NewAttachment {
  readonly taskId: string;
  readonly name: string;
  readonly kind: AttachmentKind;
  readonly content: string;
  readonly sourcePath: string | null;
  readonly size: number;
  readonly createdAt: string;
}

export interface AttachmentRepository {
  /** Добавляет вложение; для kind='plan' версия инкрементируется, прошлые планы теряют is_current. */
  add(attachment: NewAttachment): Promise<TaskAttachment>;
  listByTask(taskId: string): Promise<TaskAttachment[]>;
  currentPlan(taskId: string): Promise<TaskAttachment | null>;
  planHistory(taskId: string): Promise<PlanRevision[]>;
  countByTask(taskId: string): Promise<number>;
  /** Удаляет вложение по id. */
  removeAttachment(attachmentId: number): Promise<boolean>;
}

export interface ImageRepository {
  add(taskId: string, url: string, createdAt: string): Promise<TaskImage>;
  listByTask(taskId: string): Promise<TaskImage[]>;
  /** Полная замена набора скриншотов карточки (используется формой редактирования). */
  replaceForTask(taskId: string, urls: readonly string[], createdAt: string): Promise<TaskImage[]>;
}

export interface NewLink {
  readonly taskId: string;
  readonly linkedTaskId: string;
  readonly relation: LinkRelation;
  readonly createdAt: string;
}

export interface LinkRepository {
  add(link: NewLink): Promise<TaskLink>;
  remove(taskId: string, linkedTaskId: string, relation?: LinkRelation): Promise<number>;
  listByTask(taskId: string): Promise<TaskLink[]>;
  /** Обратные связи: карточки, которые ссылаются на данную. */
  listIncoming(taskId: string): Promise<TaskLink[]>;
}

export interface NewEvent {
  readonly taskId: string;
  readonly type: EventType;
  readonly actor: Actor;
  readonly summary: string;
  readonly payload?: Record<string, unknown>;
  readonly createdAt: string;
}

export interface EventRepository {
  add(event: NewEvent): Promise<TaskEvent>;
  listByTask(taskId: string, limit?: number): Promise<TaskEvent[]>;
}

export interface TagRepository {
  listAll(): Promise<Tag[]>;
  listWithStats(): Promise<TagWithStats[]>;
  findByName(name: string): Promise<Tag | null>;
  upsert(name: string, color: string, description: string, createdAt: string): Promise<Tag>;
  update(id: number, patch: { color?: string; description?: string }): Promise<Tag | null>;
  removeByName(name: string): Promise<boolean>;
  attachToTask(taskId: string, tagId: number): Promise<void>;
  detachFromTask(taskId: string, tagId: number): Promise<void>;
  replaceTaskTags(taskId: string, tagIds: readonly number[]): Promise<void>;
  listByTask(taskId: string): Promise<Tag[]>;
  listByTasks(taskIds: readonly string[]): Promise<Map<string, Tag[]>>;
}

export interface SearchIndex {
  /** Переиндексирует одну карточку (заголовок, описание, комментарии, теги). */
  reindexTask(taskId: string): Promise<void>;
  removeTask(taskId: string): Promise<void>;
  /**
   * Полнотекстовый поиск, возвращает ID в порядке релевантности.
   * `scopes` — набор полей: заголовок, описание, комментарии, теги и/или ID.
   */
  search(query: string, scopes: readonly SearchScope[] | SearchScope, limit: number): Promise<string[]>;
  rebuildAll(): Promise<number>;
}

export interface MetaRepository {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  all(): Promise<Record<string, string>>;
}

/** Набор всех портов хранилища. */
export interface Repositories {
  readonly tasks: TaskRepository;
  readonly taskQueries: TaskQueryRepository;
  readonly comments: CommentRepository;
  readonly questions: QuestionRepository;
  readonly attachments: AttachmentRepository;
  readonly images: ImageRepository;
  readonly links: LinkRepository;
  readonly events: EventRepository;
  readonly tags: TagRepository;
  readonly search: SearchIndex;
  readonly meta: MetaRepository;
}
