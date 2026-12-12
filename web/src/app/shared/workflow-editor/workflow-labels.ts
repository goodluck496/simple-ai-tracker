import {
  WorkflowConditionField,
  WorkflowConditionOp,
  WorkflowContextInput,
  WorkflowEdgeTrigger,
  WorkflowHumanKind,
  WorkflowNodeKind,
  type WorkflowConditionSpec,
  type WorkflowEdge,
  type WorkflowNode,
} from '../../../../../shared/automation/workflow-graph';

export interface ContextInputMeta {
  value: WorkflowContextInput;
  label: string;
  description: string;
}

export const CONTEXT_INPUT_META: Record<WorkflowContextInput, ContextInputMeta> = {
  [WorkflowContextInput.Description]: {
    value: WorkflowContextInput.Description,
    label: 'Описание задачи',
    description: 'Заголовок, требования и критерии приёмки из карточки задачи.',
  },
  [WorkflowContextInput.Plan]: {
    value: WorkflowContextInput.Plan,
    label: 'План реализации',
    description: 'Утверждённый план работ от аналитика или пользователя.',
  },
  [WorkflowContextInput.Attachments]: {
    value: WorkflowContextInput.Attachments,
    label: 'Вложения карточки',
    description: 'Прикреплённые файлы, ТЗ, документы и референсы.',
  },
  [WorkflowContextInput.Screenshots]: {
    value: WorkflowContextInput.Screenshots,
    label: 'Скриншоты и изображения',
    description: 'Картинки из карточки и скриншоты, снятые на предыдущих шагах.',
  },
  [WorkflowContextInput.DesignMockup]: {
    value: WorkflowContextInput.DesignMockup,
    label: 'Макет дизайна (Penpot / превью)',
    description: 'Спроектированный дизайнером макет, превью и UI-спецификация.',
  },
  [WorkflowContextInput.Comments]: {
    value: WorkflowContextInput.Comments,
    label: 'Комментарии задачи',
    description: 'Обсуждение, замечания и история уточнений в карточке.',
  },
  [WorkflowContextInput.Questions]: {
    value: WorkflowContextInput.Questions,
    label: 'Ответы на вопросы',
    description: 'Ответы пользователя на вопросы, заданные агентами.',
  },
  [WorkflowContextInput.Relations]: {
    value: WorkflowContextInput.Relations,
    label: 'Связанные задачи',
    description: 'Родительская задача, подзадачи и зависимости (blockers).',
  },
  [WorkflowContextInput.GitDiff]: {
    value: WorkflowContextInput.GitDiff,
    label: 'Изменения кода (git diff)',
    description: 'Текущие правки в ветке (полезно для Ревьюера и Тестировщика).',
  },
};

export type EdgeVisualTone = 'pass' | 'true' | 'false' | 'retry' | 'questions' | 'danger' | 'default';

export interface EdgeTriggerMeta {
  value: WorkflowEdgeTrigger;
  label: string;
  shortLabel: string;
  defaultPipeLabel: string;
  icon: string;
  tone: EdgeVisualTone;
  description: string;
  whenToUse: string;
}

export interface ConditionFieldMeta {
  value: WorkflowConditionField;
  label: string;
  shortLabel: string;
  description: string;
  exampleValues: string;
  recommendedOp: WorkflowConditionOp;
}

export interface ConditionOpMeta {
  value: WorkflowConditionOp;
  label: string;
  shortLabel: string;
  description: string;
  needsValue: boolean;
}

export interface HumanKindMeta {
  value: WorkflowHumanKind;
  label: string;
  shortLabel: string;
  description: string;
}

export const EDGE_TRIGGER_META: Record<WorkflowEdgeTrigger, EdgeTriggerMeta> = {
  [WorkflowEdgeTrigger.Pass]: {
    value: WorkflowEdgeTrigger.Pass,
    label: 'Успех (pass)',
    shortLabel: 'Успех',
    defaultPipeLabel: 'Далее',
    icon: '✓',
    tone: 'pass',
    description: 'Узел завершился успешно: агент выдал вердикт pass, проверки прошли или действие выполнилось без ошибок.',
    whenToUse: 'Основная линия вперёд после агента, проверки, действия или ручной приёмки.',
  },
  [WorkflowEdgeTrigger.True]: {
    value: WorkflowEdgeTrigger.True,
    label: 'Да — условие истинно (true)',
    shortLabel: 'Да',
    defaultPipeLabel: 'Да',
    icon: '✓',
    tone: 'true',
    description: 'Срабатывает, когда проверка в блоке «Условие (IF)» вернула ИСТИНА (Да).',
    whenToUse: 'Только для исходящей трубы из блока «Условие (IF)» (например, «нужен дизайнер»).',
  },
  [WorkflowEdgeTrigger.False]: {
    value: WorkflowEdgeTrigger.False,
    label: 'Нет — условие ложно (false)',
    shortLabel: 'Нет',
    defaultPipeLabel: 'Нет',
    icon: '✕',
    tone: 'false',
    description: 'Срабатывает, когда проверка в блоке «Условие (IF)» вернула ЛОЖЬ (Нет).',
    whenToUse: 'Только для исходящей трубы из блока «Условие (IF)» (например, «пропустить дизайнера»).',
  },
  [WorkflowEdgeTrigger.ChangesRequested]: {
    value: WorkflowEdgeTrigger.ChangesRequested,
    label: 'На доработку (changes_requested)',
    shortLabel: 'Доработка',
    defaultPipeLabel: 'На доработку',
    icon: '↺',
    tone: 'retry',
    description: 'Агент (ревьюер, тестировщик, визуальный валидатор) нашёл замечания и вернул задачу на исправление.',
    whenToUse: 'Петля возврата к разработчику или аналитику. Обязательно задайте лимит проходов (maxTraversals).',
  },
  [WorkflowEdgeTrigger.CheckFailed]: {
    value: WorkflowEdgeTrigger.CheckFailed,
    label: 'Ошибка проверок (check_failed)',
    shortLabel: 'Сбой проверок',
    defaultPipeLabel: 'Исправить ошибки',
    icon: '✕',
    tone: 'retry',
    description: 'Одна из команд блока «Проверка» (тесты, сборка, линтер или чистота Git) завершилась с ошибкой.',
    whenToUse: 'Петля возврата из блока «Проверка» к разработчику на починку.',
  },
  [WorkflowEdgeTrigger.Questions]: {
    value: WorkflowEdgeTrigger.Questions,
    label: 'Есть вопросы (questions)',
    shortLabel: 'Вопросы',
    defaultPipeLabel: 'Вопросы',
    icon: '?',
    tone: 'questions',
    description: 'Агент не может продолжить без уточнений и задал вопросы пользователю.',
    whenToUse: 'Ведёт на ручной этап «Ответы на вопросы» или ставит запуск на паузу.',
  },
  [WorkflowEdgeTrigger.Blocked]: {
    value: WorkflowEdgeTrigger.Blocked,
    label: 'Заблокировано (blocked)',
    shortLabel: 'Блокер',
    defaultPipeLabel: 'Заблокировано',
    icon: '⛔',
    tone: 'danger',
    description: 'Агент сообщил о внешнем блокере (нет доступов, сломана среда, недостаточно данных).',
    whenToUse: 'Эскалация на диагностику (Pipeline Doctor) или остановка с уведомлением человека.',
  },
  [WorkflowEdgeTrigger.Error]: {
    value: WorkflowEdgeTrigger.Error,
    label: 'Системная ошибка (error)',
    shortLabel: 'Ошибка',
    defaultPipeLabel: 'Ошибка',
    icon: '⚠',
    tone: 'danger',
    description: 'Технический сбой узла: упала shell-команда, HTTP-запрос, MCP-вызов или процесс раннера.',
    whenToUse: 'Резервная ветка обработки сбоев для действий и агентов.',
  },
  [WorkflowEdgeTrigger.Default]: {
    value: WorkflowEdgeTrigger.Default,
    label: 'По умолчанию / иначе (default)',
    shortLabel: 'Иначе',
    defaultPipeLabel: 'Иначе',
    icon: '→',
    tone: 'default',
    description: 'Запасной переход: срабатывает, если ни один другой исходящий триггер этого узла не подошёл.',
    whenToUse: 'Удобно как страховочная ветка, чтобы граф не зашёл в тупик.',
  },
  [WorkflowEdgeTrigger.Expr]: {
    value: WorkflowEdgeTrigger.Expr,
    label: 'По выражению (expr)',
    shortLabel: 'Выражение',
    defaultPipeLabel: 'По условию',
    icon: 'ƒ',
    tone: 'default',
    description: 'Переход по дополнительному условию выражения на самой трубе.',
    whenToUse: 'Для продвинутого ветвления без создания отдельного блока «Условие (IF)».',
  },
};

export const CONDITION_FIELD_META: Record<WorkflowConditionField, ConditionFieldMeta> = {
  [WorkflowConditionField.TouchesUi]: {
    value: WorkflowConditionField.TouchesUi,
    label: 'Затрагивает интерфейс / UI (touchesUi)',
    shortLabel: 'Затрагивает UI',
    description: 'Автоматически становится ИСТИНА, если в задаче, тегах, плане или изменённых файлах есть фронтенд/UI (HTML, SCSS, компоненты, дизайн, кнопки, верстка).',
    exampleValues: 'Не требует значения при операторе «Истинно / Ложно».',
    recommendedOp: WorkflowConditionOp.Truthy,
  },
  [WorkflowConditionField.NeedsArchitecture]: {
    value: WorkflowConditionField.NeedsArchitecture,
    label: 'Нужна архитектура (needsArchitecture)',
    shortLabel: 'Нужна архитектура',
    description: 'Сигнал роутера: задача вводит новую архитектуру, контракты или сквозной рефакторинг и требует этапа аналитика. Неизвестное значение читается как ИСТИНА, чтобы старые запуски не пропускали этап.',
    exampleValues: 'Не требует значения при операторе «Истинно / Ложно».',
    recommendedOp: WorkflowConditionOp.Truthy,
  },
  [WorkflowConditionField.NeedsDesign]: {
    value: WorkflowConditionField.NeedsDesign,
    label: 'Нужен дизайн (needsDesign)',
    shortLabel: 'Нужен дизайн',
    description: 'Сигнал роутера: задача меняет интерфейс и требует этапа дизайнера. Неизвестное значение читается как ИСТИНА, чтобы старые запуски не пропускали этап.',
    exampleValues: 'Не требует значения при операторе «Истинно / Ложно».',
    recommendedOp: WorkflowConditionOp.Truthy,
  },
  [WorkflowConditionField.HasPlan]: {
    value: WorkflowConditionField.HasPlan,
    label: 'Есть план реализации (hasPlan)',
    shortLabel: 'Есть план',
    description: 'Проверяет, прикреплён ли уже к задаче план от аналитика или пользователя.',
    exampleValues: 'Не требует значения при операторе «Истинно / Ложно».',
    recommendedOp: WorkflowConditionOp.Truthy,
  },
  [WorkflowConditionField.ChangedFiles]: {
    value: WorkflowConditionField.ChangedFiles,
    label: 'Изменённые файлы (changedFiles)',
    shortLabel: 'Изменённые файлы',
    description: 'Список путей файлов, изменённых в ветке задачи. Удобно проверять по glob-маске.',
    exampleValues: 'web/**/*.scss, server/**, *.spec.ts',
    recommendedOp: WorkflowConditionOp.Matches,
  },
  [WorkflowConditionField.Verdict]: {
    value: WorkflowConditionField.Verdict,
    label: 'Вердикт прошлого агента (verdict)',
    shortLabel: 'Вердикт агента',
    description: 'Итоговый статус, который вернул предыдущий агент.',
    exampleValues: 'pass, changes_requested, questions, blocked',
    recommendedOp: WorkflowConditionOp.Eq,
  },
  [WorkflowConditionField.RequiresManualTest]: {
    value: WorkflowConditionField.RequiresManualTest,
    label: 'Нужна ручная проверка (requiresManualTest)',
    shortLabel: 'Ручной тест',
    description: 'ИСТИНА, если в задаче или плане отмечено, что требуется ручная проверка пользователем.',
    exampleValues: 'Не требует значения при операторе «Истинно / Ложно».',
    recommendedOp: WorkflowConditionOp.Truthy,
  },
  [WorkflowConditionField.TaskType]: {
    value: WorkflowConditionField.TaskType,
    label: 'Тип задачи (taskType)',
    shortLabel: 'Тип задачи',
    description: 'Категория задачи, определённая маршрутизатором или метаданными.',
    exampleValues: 'feature, bug, refactor, chore, docs',
    recommendedOp: WorkflowConditionOp.Eq,
  },
  [WorkflowConditionField.Complexity]: {
    value: WorkflowConditionField.Complexity,
    label: 'Сложность задачи (complexity)',
    shortLabel: 'Сложность',
    description: 'Оценка объёма и сложности задачи от роутера/аналитика.',
    exampleValues: 'simple, normal, complex',
    recommendedOp: WorkflowConditionOp.In,
  },
  [WorkflowConditionField.Risk]: {
    value: WorkflowConditionField.Risk,
    label: 'Уровень риска (risk)',
    shortLabel: 'Риск',
    description: 'Оценка риска регрессий или поломки критических модулей.',
    exampleValues: 'low, medium, high',
    recommendedOp: WorkflowConditionOp.Eq,
  },
  [WorkflowConditionField.Uncertainty]: {
    value: WorkflowConditionField.Uncertainty,
    label: 'Неопределённость (uncertainty)',
    shortLabel: 'Неопределённость',
    description: 'Насколько неясны требования (при высоком уровне стоит сначала прогнать аналитика или задать вопросы).',
    exampleValues: 'low, medium, high',
    recommendedOp: WorkflowConditionOp.Eq,
  },
};

export const CONDITION_OP_META: Record<WorkflowConditionOp, ConditionOpMeta> = {
  [WorkflowConditionOp.Truthy]: {
    value: WorkflowConditionOp.Truthy,
    label: 'Истинно / заполнено (truthy)',
    shortLabel: 'истинно',
    description: 'Верно, если поле равно «Да» (true) или список (например, файлы) не пуст.',
    needsValue: false,
  },
  [WorkflowConditionOp.Falsy]: {
    value: WorkflowConditionOp.Falsy,
    label: 'Ложно / пусто (falsy)',
    shortLabel: 'ложно',
    description: 'Верно, если поле равно «Нет» (false), пусто или список не содержит элементов.',
    needsValue: false,
  },
  [WorkflowConditionOp.Eq]: {
    value: WorkflowConditionOp.Eq,
    label: 'Равно (= eq)',
    shortLabel: '=',
    description: 'Точное совпадение значения поля с указанной строкой.',
    needsValue: true,
  },
  [WorkflowConditionOp.Neq]: {
    value: WorkflowConditionOp.Neq,
    label: 'Не равно (≠ neq)',
    shortLabel: '≠',
    description: 'Верно, если значение поля отличается от указанного.',
    needsValue: true,
  },
  [WorkflowConditionOp.In]: {
    value: WorkflowConditionOp.In,
    label: 'Одно из списка (in)',
    shortLabel: 'из списка',
    description: 'Верно, если значение поля входит в перечисление через запятую (например: medium, high).',
    needsValue: true,
  },
  [WorkflowConditionOp.Matches]: {
    value: WorkflowConditionOp.Matches,
    label: 'Совпадает с маской (matches)',
    shortLabel: 'по маске',
    description: 'Проверка по glob-маске (*, **, ?). Для списка файлов достаточно совпадения хотя бы одного файла.',
    needsValue: true,
  },
};

export const HUMAN_KIND_META: Record<WorkflowHumanKind, HumanKindMeta> = {
  [WorkflowHumanKind.Review]: {
    value: WorkflowHumanKind.Review,
    label: 'Ручная приёмка / ревью (review)',
    shortLabel: 'Ручная приёмка',
    description: 'Останавливает пайплайн перед слиянием, чтобы вы проверили изменения и нажали «Принять».',
  },
  [WorkflowHumanKind.PlanApproval]: {
    value: WorkflowHumanKind.PlanApproval,
    label: 'Согласование плана (plan_approval)',
    shortLabel: 'Согласование плана',
    description: 'Ставит задачу на паузу после аналитика, пока вы не утвердите план работ.',
  },
  [WorkflowHumanKind.Questions]: {
    value: WorkflowHumanKind.Questions,
    label: 'Ответы на вопросы (questions)',
    shortLabel: 'Ответы на вопросы',
    description: 'Ожидает ваши ответы на вопросы, заданные агентом.',
  },
};

const AUTO_EDGE_LABELS = new Set<string>([
  '',
  'Далее',
  ...Object.values(WorkflowEdgeTrigger),
  ...Object.values(EDGE_TRIGGER_META).map(m => m.defaultPipeLabel),
  ...Object.values(EDGE_TRIGGER_META).map(m => m.shortLabel),
]);

export function getEdgeTriggerMeta(trigger: WorkflowEdgeTrigger): EdgeTriggerMeta {
  return EDGE_TRIGGER_META[trigger] ?? EDGE_TRIGGER_META[WorkflowEdgeTrigger.Pass];
}

export function isAutoEdgeLabel(label?: string): boolean {
  return AUTO_EDGE_LABELS.has((label ?? '').trim());
}

export function describeCondition(spec: WorkflowConditionSpec): string {
  const field = CONDITION_FIELD_META[spec.field]?.shortLabel ?? spec.field;
  const op = CONDITION_OP_META[spec.op];
  if (!op) return `${field} ${spec.op}`;
  if (!op.needsValue) return `${field}: ${op.shortLabel}`;
  const val = Array.isArray(spec.value) ? spec.value.join(', ') : String(spec.value ?? '…');
  return `${field} ${op.shortLabel} ${val}`;
}

export interface BlockUsageGuide {
  kind: WorkflowNodeKind;
  title: string;
  badge: string;
  color: string;
  summary: string;
  diagram: string[];
  steps: string[];
}

export const BLOCK_USAGE_GUIDES: Record<WorkflowNodeKind, BlockUsageGuide> = {
  [WorkflowNodeKind.Agent]: {
    kind: WorkflowNodeKind.Agent,
    title: 'ИИ-Агент',
    badge: 'AI',
    color: '#8b5cf6',
    summary: 'Запускает выбранный профиль агента (Аналитик, Дизайнер, Разработчик, Диверсант, Ревьюер) с его моделью, MCP и скилами.',
    diagram: [
      '[Предыдущий блок] ──✓ Успех──▶ [ИИ-Агент] ──✓ Успех──▶ [Следующий блок]',
      '                                    └──↺ Доработка──▶ [Разработчик]',
    ],
    steps: [
      'Выберите профиль агента и при необходимости уточните промпт/MCP/лимит вызовов.',
      'Протяните жёлтый выход к следующему блоку (триггер «Успех»).',
      'Двойной клик по блоку агента открывает его внутренний микро-граф.',
    ],
  },
  [WorkflowNodeKind.Condition]: {
    kind: WorkflowNodeKind.Condition,
    title: 'Условие (IF)',
    badge: 'IF',
    color: '#eab308',
    summary: 'Мгновенно (0 токенов LLM) разветвляет маршрут на «Да» и «Нет» по свойствам задачи, плану или файлам.',
    diagram: [
      '                      ┌── ✓ Да (зелёный выход) ──▶ [Дизайнер]',
      '[Аналитик] ──▶ [IF] ──┤',
      '                      └── ✕ Нет (красный выход) ─▶ [Разработчик]',
    ],
    steps: [
      'Выберите поле условия (например, «Затрагивает UI») и оператор («Истинно»).',
      'Протяните зелёный порт «✓» к ветке «Да», а красный порт «✕» — к ветке «Нет».',
      'Убедитесь, что обе ветки сходятся дальше (например, в «Разработчик»).',
    ],
  },
  [WorkflowNodeKind.Check]: {
    kind: WorkflowNodeKind.Check,
    title: 'Проверка (Check)',
    badge: 'CHK',
    color: '#22c55e',
    summary: 'Запускает консольные проверки (тесты, сборку, линтер) и проверяет чистоту Git-дерева без вызова LLM.',
    diagram: [
      '[Разработчик] ──▶ [Проверки] ──✓ Успех──▶ [Ревьюер]',
      '                      └──✕ Сбой проверок (0/2)──▶ [Разработчик]',
    ],
    steps: [
      'Оставьте список команд пустым (возьмутся проверки проекта) или добавьте свои команды.',
      'Ведите линию «Успех» дальше, а линию «Ошибка проверок» — обратно к разработчику.',
      'На обратной линии задайте лимит проходов (например, 2), чтобы не было бесконечного цикла.',
    ],
  },
  [WorkflowNodeKind.Action]: {
    kind: WorkflowNodeKind.Action,
    title: 'Системное действие',
    badge: 'ACT',
    color: '#06b6d4',
    summary: 'Детерминированная операция (0 токенов LLM): Git Commit, Squash Merge, shell-команда, MCP-вызов или HTTP-запрос.',
    diagram: [
      '[Ручная приёмка] ──✓ Принято──▶ [Squash Merge] ──✓──▶ [HTTP / Shell]',
    ],
    steps: [
      'Выберите тип действия (например, Shell-команда, MCP-вызов, HTTP-запрос или Squash Merge).',
      'Для shell/HTTP/MCP можно использовать шаблоны {{task.id}} и {{run.branch}}.',
      'При желании сохраните вывод в переменную (saveOutputAs) для следующих шагов.',
    ],
  },
  [WorkflowNodeKind.Human]: {
    kind: WorkflowNodeKind.Human,
    title: 'Ручной этап',
    badge: 'USER',
    color: '#f43f5e',
    summary: 'Ставит пайплайн на паузу и ждёт вашего решения: приёмки изменений, согласования плана или ответа на вопросы.',
    diagram: [
      '[Ревьюер] ──▶ [Ручная приёмка] ──✓ Принято──▶ [Squash Merge]',
    ],
    steps: [
      'Выберите тип паузы: «Ручная приёмка», «Согласование плана» или «Ответы на вопросы».',
      'Подключите выход «Успех» к следующему шагу (например, слиянию ветки).',
    ],
  },
  [WorkflowNodeKind.Parallel]: {
    kind: WorkflowNodeKind.Parallel,
    title: 'Параллель',
    badge: 'PAR',
    color: '#6366f1',
    summary: 'Запускает одновременно 2 и более независимых веток (например, Ревьюер + Визуальный валидатор или 2 проверки).',
    diagram: [
      '                    ┌──▶ [Ветка A: Ревьюер] ──┐',
      '[Проверки] ──▶ [PAR]┤                         ├──▶ [Слияние (Join)]',
      '                    └──▶ [Ветка B: UI-тест] ──┘',
    ],
    steps: [
      'В инспекторе выберите минимум 2 узла в поле «Параллельные ветки».',
      'В конце этих веток поставьте блок «Слияние (Join)», чтобы дождаться их завершения.',
    ],
  },
  [WorkflowNodeKind.Join]: {
    kind: WorkflowNodeKind.Join,
    title: 'Слияние (Join)',
    badge: 'JOIN',
    color: '#6366f1',
    summary: 'Точка синхронизации после блока «Параллель»: ждёт результатов всех веток (all) или продолжает после первого успеха и пропускает оставшиеся ветки (any).',
    diagram: [
      '[Ветка A] ──┐',
      '            ├──▶ [Слияние (Join)] ──✓ Успех──▶ [Ручная приёмка]',
      '[Ветка B] ──┘',
    ],
    steps: [
      'Протяните выходы всех параллельных веток во вход блока «Слияние».',
      'От выхода «Слияния» ведите единую трубу дальше по пайплайну.',
    ],
  },
};

export const BLOCK_USAGE_GUIDE_LIST: BlockUsageGuide[] = Object.values(BLOCK_USAGE_GUIDES);

export function smartDefaultTriggerForNode(node: WorkflowNode | undefined, edges: readonly WorkflowEdge[]): WorkflowEdgeTrigger {
  if (!node) return WorkflowEdgeTrigger.Pass;
  const outgoing = edges.filter(e => e.from === node.id);
  if (node.kind === WorkflowNodeKind.Condition) {
    const hasTrue = outgoing.some(e => e.on === WorkflowEdgeTrigger.True);
    const hasFalse = outgoing.some(e => e.on === WorkflowEdgeTrigger.False);
    if (!hasTrue) return WorkflowEdgeTrigger.True;
    if (!hasFalse) return WorkflowEdgeTrigger.False;
    return WorkflowEdgeTrigger.Default;
  }
  if (node.kind === WorkflowNodeKind.Check) {
    const hasPass = outgoing.some(e => e.on === WorkflowEdgeTrigger.Pass);
    if (hasPass && !outgoing.some(e => e.on === WorkflowEdgeTrigger.CheckFailed)) {
      return WorkflowEdgeTrigger.CheckFailed;
    }
  }
  return WorkflowEdgeTrigger.Pass;
}
