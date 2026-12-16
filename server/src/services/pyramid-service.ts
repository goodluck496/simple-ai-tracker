import { asyncList } from '../core/async-list.js';
import crypto from 'node:crypto';
import type { SqlDatabase } from '../db/sql-database.js';
import { TrackerError } from '../core/errors.js';
import type {
  CreatePyramidBlockInput,
  CreatePyramidLayerInput,
  PyramidBlock,
  PyramidBlockComputedStatus,
  PyramidBlockStatus,
  PyramidBlockerRef,
  PyramidLayer,
  PyramidLinkedTask,
  PyramidRoadmap,
  UpdatePyramidBlockInput,
  UpdatePyramidLayerInput,
  UpdatePyramidMetaInput,
} from '../../../shared/roadmap-pyramid.js';

interface MetaRow {
  title: string;
  vision: string;
  seeded: number;
}

interface LayerRow {
  id: string;
  level: number;
  title: string;
  subtitle: string;
  color: string;
}

interface BlockRow {
  id: string;
  layer_id: string;
  title: string;
  description: string;
  position: number;
  manual_status: string;
  tags_json: string;
  depends_on_json: string;
  task_ids_json: string;
}

interface TaskLookupRow {
  id: string;
  title: string;
  status: string;
  type: string;
}

const ACTIVE_TASK_STATUSES = new Set(['in_progress', 'questions', 'testing', 'review', 'planning', 'ready']);
const VALID_MANUAL_STATUSES = new Set<PyramidBlockStatus>(['planned', 'in_progress', 'done']);
const CURRENT_SAT_SEED_VERSION = 2;

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  } catch {
    return [];
  }
}

function normalizeManualStatus(value: string): PyramidBlockStatus {
  return VALID_MANUAL_STATUSES.has(value as PyramidBlockStatus) ? (value as PyramidBlockStatus) : 'planned';
}

interface SeedLayerDef {
  id: string;
  level: number;
  title: string;
  subtitle: string;
  color: string;
  blocks: Array<{
    id: string;
    title: string;
    description: string;
    manualStatus: PyramidBlockStatus;
    tags: string[];
    dependsOn: string[];
    taskIds: string[];
  }>;
}

const SAT_SEED_TITLE = 'Архитектурная пирамида Simple AI Tracker (Dev + 3D)';
const SAT_SEED_VISION =
  'Полная карта системы от базового стека, библиотек и архитектурных паттернов до автономной самоулучшаемой студии разработки и 3D-моделирования.';

const SAT_SEED_LAYERS: readonly SeedLayerDef[] = [
  {
    id: 'l01-stack',
    level: 1,
    title: 'Базовый стек, библиотеки и сборка',
    subtitle: 'Рантайм, фреймворки, визуальные библиотеки и инфраструктура сборки',
    color: '#0284c7',
    blocks: [
      {
        id: 'b-node-sqlite',
        title: 'Node.js 22 + встроенный node:sqlite + TypeScript 5.6',
        description: 'Нативный синхронный SQLite без нативных C++ сборок, строгий ESM TypeScript и быстрые тесты на tsx.',
        manualStatus: 'done',
        tags: ['Стек', 'Библиотеки'],
        dependsOn: [],
        taskIds: ['SAT-65', 'SAT-108'],
      },
      {
        id: 'b-esbuild-docker',
        title: 'Сборка esbuild + Docker-образ + CI (GitHub Actions)',
        description: 'Мгновенная сборка server/mcp/cli/worker бандлов, санитарная гигиена репозитория и воспроизводимый Docker-образ.',
        manualStatus: 'done',
        tags: ['Стек', 'Инфра'],
        dependsOn: [],
        taskIds: ['SAT-6', 'SAT-65', 'SAT-108'],
      },
      {
        id: 'b-angular-primeng',
        title: 'Angular 19 (Standalone + Signals) + PrimeNG 19 + RxJS',
        description: 'Реактивный UI на сигналах без NgModules, единая библиотека компонентов PrimeNG и темы.',
        manualStatus: 'done',
        tags: ['UI/UX', 'Библиотеки'],
        dependsOn: [],
        taskIds: ['SAT-15', 'SAT-54'],
      },
      {
        id: 'b-flow-diff-libs',
        title: 'Библиотеки визуализации: @foblex/flow, diff2html, highlight.js, Playwright',
        description: 'Графы и DAG на Foblex Flow, подсветка кода и diff, headless-проверки браузера через Playwright.',
        manualStatus: 'done',
        tags: ['UI/UX', 'Библиотеки'],
        dependsOn: [],
        taskIds: ['SAT-53', 'SAT-70', 'SAT-129'],
      },
      {
        id: 'b-mcp-sdk',
        title: '@modelcontextprotocol/sdk + cross-spawn + jsonc-parser',
        description: 'Официальный MCP SDK для подключения ИИ-агентов, кроссплатформенный запуск процессов и парсинг конфигов.',
        manualStatus: 'done',
        tags: ['MCP', 'Библиотеки'],
        dependsOn: [],
        taskIds: ['SAT-12', 'SAT-49'],
      },
    ],
  },
  {
    id: 'l02-architecture',
    level: 2,
    title: 'Архитектурные паттерны и изоляция данных',
    subtitle: 'Hexagonal / Ports & Adapters, репозитории, DI-контейнер и независимые SQLite-базы',
    color: '#0ea5e9',
    blocks: [
      {
        id: 'b-hexagonal-di',
        title: 'Hexagonal Architecture (Ports & Adapters), DI и репозитории',
        description: 'Чёткое разделение домена, портов, SQLite-адаптеров и сервисов; контейнер зависимостей переиспользуется API, CLI и MCP.',
        manualStatus: 'done',
        tags: ['Архитектура', 'Паттерн'],
        dependsOn: ['b-node-sqlite'],
        taskIds: ['SAT-109'],
      },
      {
        id: 'b-workspaces',
        title: 'Изоляция пространств (SQLite per workspace, префиксы, переименование)',
        description: 'Каждый проект живёт в своей базе данных с отдельными задачами, префиксами ID, бэкапами и пирамидой.',
        manualStatus: 'done',
        tags: ['Архитектура', 'Паттерн'],
        dependsOn: ['b-node-sqlite'],
        taskIds: ['SAT-1', 'SAT-31', 'SAT-41'],
      },
      {
        id: 'b-migrations-wal',
        title: 'Версионированные SQL-миграции и атомарные WAL-бэкапы',
        description: 'Автоматическое обновление схемы БД при старте, история дат жизненного цикла и живые бэкапы без остановки сервера.',
        manualStatus: 'done',
        tags: ['Архитектура', 'БД'],
        dependsOn: ['b-node-sqlite'],
        taskIds: ['SAT-22', 'SAT-25'],
      },
      {
        id: 'b-http-auth',
        title: 'Zero-dep HTTP Router, единый сервер API+UI и Google OAuth',
        description: 'Минималистичный роутер без тяжёлых фреймворков, раздача SPA и API на одном порту, опциональная авторизация.',
        manualStatus: 'done',
        tags: ['Архитектура', 'API'],
        dependsOn: ['b-esbuild-docker', 'b-angular-primeng'],
        taskIds: ['SAT-109'],
      },
      {
        id: 'b-domain-decomp',
        title: 'Декомпозиция god-файлов на доменные модули и сжатие инструкций',
        description: 'Распил крупных серверных и shared модулей на чистые доменные сервисы с понятными границами.',
        manualStatus: 'done',
        tags: ['Архитектура', 'Паттерн'],
        dependsOn: ['b-hexagonal-di'],
        taskIds: ['SAT-109'],
      },
    ],
  },
  {
    id: 'l03-tracker-core',
    level: 3,
    title: 'Ядро трекера, MCP-хаб и навигация по коду',
    subtitle: 'Домен карточек, протокол взаимодействия с агентами, база знаний и CodeGraph',
    color: '#2563eb',
    blocks: [
      {
        id: 'b-kanban-domain',
        title: 'Карточки, типы, теги, связи, вложения, сортировка и глубокие ссылки',
        description: 'Полный жизненный цикл задач на канбан-доске, независимая сортировка колонок, подтверждение удаления и прямые URL.',
        manualStatus: 'done',
        tags: ['Домен', 'UI/UX'],
        dependsOn: ['b-hexagonal-di', 'b-workspaces'],
        taskIds: ['SAT-38', 'SAT-39', 'SAT-60', 'SAT-62', 'SAT-146'],
      },
      {
        id: 'b-mcp-hub',
        title: 'MCP-сервер трекера, компактные инструкции и каталог MCP-инструментов',
        description: 'Агенты читают и обновляют карточки через MCP без раздувания промпта; реестр и проверка доступности MCP для ролей.',
        manualStatus: 'done',
        tags: ['MCP', 'API'],
        dependsOn: ['b-mcp-sdk', 'b-hexagonal-di'],
        taskIds: ['SAT-12', 'SAT-13', 'SAT-49'],
      },
      {
        id: 'b-codegraph-kb',
        title: 'CodeGraph для навигации по символам и База знаний агентов',
        description: 'Индекс графа вызовов кода на старте этапа и структурированная база знаний для разработки и дизайна.',
        manualStatus: 'done',
        tags: ['Архитектура', 'Знания'],
        dependsOn: ['b-mcp-hub'],
        taskIds: ['SAT-100', 'SAT-101'],
      },
      {
        id: 'b-triage-hygiene',
        title: 'Отбор задач (шаблон 5 вопросов) и защита от ложных авто-карточек',
        description: 'Штатные события остаются в журнале; авто-задачи создаются только по подтверждённым или повторным сбоям.',
        manualStatus: 'done',
        tags: ['Паттерн', 'Процесс'],
        dependsOn: ['b-kanban-domain'],
        taskIds: ['SAT-155', 'SAT-156'],
      },
    ],
  },
  {
    id: 'l04-ui-system',
    level: 4,
    title: 'UI/UX система, монитор очереди и навигация',
    subtitle: 'Визуальная архитектура приложения, таблицы PrimeNG, журналы и тестируемость UI',
    color: '#4f46e5',
    blocks: [
      {
        id: 'b-sidebar-shell',
        title: 'Постоянный сайдбар, шапка, фоны пространств и адаптивная вёрстка',
        description: 'Единая навигация между доской, пирамидой, запусками, метриками и командой агентов без потери контекста.',
        manualStatus: 'done',
        tags: ['UI/UX'],
        dependsOn: ['b-angular-primeng', 'b-workspaces'],
        taskIds: ['SAT-45', 'SAT-47', 'SAT-139'],
      },
      {
        id: 'b-team-ui',
        title: 'Команда агентов: компактная таблица PrimeNG и модальное редактирование',
        description: 'Быстрое управление ролями, моделями, подключениями и профилями агентов в едином стиле PrimeNG.',
        manualStatus: 'done',
        tags: ['UI/UX'],
        dependsOn: ['b-angular-primeng', 'b-sidebar-shell'],
        taskIds: ['SAT-20', 'SAT-40', 'SAT-87', 'SAT-151'],
      },
      {
        id: 'b-queue-monitor',
        title: 'Монитор очереди запусков: таймлайны, поиск, консольный лог и активность',
        description: 'Живой консольный вывод агентов, даты старта/завершения, фильтрация, скрытие завершённых и точная причина остановки.',
        manualStatus: 'done',
        tags: ['UI/UX', 'Автоматизация'],
        dependsOn: ['b-sidebar-shell', 'b-migrations-wal'],
        taskIds: ['SAT-2', 'SAT-4', 'SAT-8', 'SAT-9', 'SAT-10', 'SAT-23', 'SAT-24', 'SAT-34', 'SAT-36', 'SAT-145'],
      },
      {
        id: 'b-ui-tests',
        title: 'Декомпозиция крупных Angular-компонентов и покрытие UI тестами',
        description: 'Разделение тяжёлых экранов на переиспользуемые подкомпоненты и регрессионные UI-тесты.',
        manualStatus: 'planned',
        tags: ['UI/UX', 'Качество'],
        dependsOn: ['b-team-ui', 'b-queue-monitor'],
        taskIds: ['SAT-110'],
      },
    ],
  },
  {
    id: 'l05-execution-runtime',
    level: 5,
    title: 'Среда исполнения, воркеры и провайдеры моделей',
    subtitle: 'Изолированные Git worktree, управление воркером, базовая песочница L0 и раннеры',
    color: '#6366f1',
    blocks: [
      {
        id: 'b-worktree-runtime',
        title: 'Изолированные Git worktree, общие зависимости и очистка Windows-путей',
        description: 'Параллельная работа агентов без конфликтов в рабочем дереве, параллельная подготовка зависимостей и безопасный cleanup.',
        manualStatus: 'done',
        tags: ['Инфра', 'Паттерн'],
        dependsOn: ['b-hexagonal-di'],
        taskIds: ['SAT-3', 'SAT-5', 'SAT-11', 'SAT-42', 'SAT-43'],
      },
      {
        id: 'b-host-supervisor',
        title: 'Host Supervisor: запуск/остановка локального воркера прямо из UI',
        description: 'Подключение хоста, выбор директории проекта и контроль состояния воркера без ручного терминала.',
        manualStatus: 'done',
        tags: ['Инфра', 'UI/UX'],
        dependsOn: ['b-worktree-runtime', 'b-sidebar-shell'],
        taskIds: ['SAT-27', 'SAT-30', 'SAT-46'],
      },
      {
        id: 'b-sandbox-l0',
        title: 'Песочница L0: allowlist env, защита .git/hooks и шаблон коммитов',
        description: 'Базовый контур безопасности: изоляция переменных окружения, защита хуков/refs и единый формат коммитов с ID задачи.',
        manualStatus: 'done',
        tags: ['Безопасность', 'Паттерн'],
        dependsOn: ['b-worktree-runtime'],
        taskIds: ['SAT-14', 'SAT-111'],
      },
      {
        id: 'b-runners-catalog',
        title: 'Раннеры и провайдеры: Antigravity, Codex, DeepSeek Harness (DSH)',
        description: 'Единый контракт запуска CLI-агентов, роутер сложности моделей, переключение моделей на лету и фиксация фактической модели.',
        manualStatus: 'done',
        tags: ['Автоматизация', 'Интеграция'],
        dependsOn: ['b-mcp-hub', 'b-sandbox-l0'],
        taskIds: ['SAT-16', 'SAT-35', 'SAT-52', 'SAT-57', 'SAT-136', 'SAT-140'],
      },
      {
        id: 'b-dsh-free-local',
        title: 'Каталог бесплатных и локальных провайдеров в DSH через подключения',
        description: 'Подключение произвольных OpenAI-совместимых, бесплатных и локальных эндпоинтов без ручной правки конфигов.',
        manualStatus: 'planned',
        tags: ['Интеграция', 'UI/UX'],
        dependsOn: ['b-runners-catalog'],
        taskIds: ['SAT-141', 'SAT-142'],
      },
    ],
  },
  {
    id: 'l06-workflow-engine',
    level: 6,
    title: 'Графовый движок (WorkflowGraph) и визуальный редактор',
    subtitle: 'Декларативные пайплайны, микро-графы Playbook, пресеты и DAG-декомпозиция',
    color: '#7c3aed',
    blocks: [
      {
        id: 'b-wf-schema',
        title: 'Декларативная схема WorkflowGraph, guardrails и симуляция маршрутов',
        description: 'Типизированное описание графа, проверка ограничений до запуска, объяснение маршрута и сценарная симуляция.',
        manualStatus: 'done',
        tags: ['Архитектура', 'Паттерн'],
        dependsOn: ['b-domain-decomp', 'b-runners-catalog'],
        taskIds: ['SAT-68', 'SAT-90', 'SAT-93'],
      },
      {
        id: 'b-wf-executor',
        title: 'Исполнитель графа: IF, Action, Check, Parallel/Join и детерминированные узлы',
        description: 'Полноценное исполнение ветвлений, параллельных веток, MCP/Shell/HTTP-узлов с live-прогрессом рёбер.',
        manualStatus: 'done',
        tags: ['Автоматизация', 'Паттерн'],
        dependsOn: ['b-wf-schema', 'b-worktree-runtime'],
        taskIds: ['SAT-69', 'SAT-74', 'SAT-78', 'SAT-86', 'SAT-91', 'SAT-92'],
      },
      {
        id: 'b-svg-foblex-editor',
        title: 'Визуальный редактор графов с импульсами, Playbook Drill-Down и библиотекой',
        description: 'SVG/Foblex редактор процессов, анимация выполнения в очереди, вложенные микро-графы и дублирование пользовательских графов.',
        manualStatus: 'done',
        tags: ['UI/UX', 'Библиотеки'],
        dependsOn: ['b-flow-diff-libs', 'b-wf-executor'],
        taskIds: ['SAT-70', 'SAT-73', 'SAT-83', 'SAT-137'],
      },
      {
        id: 'b-presets-dag',
        title: 'Пресеты, умный роутер, панель 3 критиков плана и DAG-декомпозиция',
        description: 'Готовые пресеты задач, пропуск лишних ролей, два гейта плана, ревью 3 критиками и авто-декомпозиция в исполняемый DAG.',
        manualStatus: 'done',
        tags: ['Автоматизация', 'Паттерн'],
        dependsOn: ['b-wf-executor', 'b-svg-foblex-editor'],
        taskIds: ['SAT-18', 'SAT-19', 'SAT-94', 'SAT-95', 'SAT-96', 'SAT-97', 'SAT-99', 'SAT-129', 'SAT-131', 'SAT-148', 'SAT-149', 'SAT-150', 'SAT-154'],
      },
    ],
  },
  {
    id: 'l07-reliable-start',
    level: 7,
    title: 'Надёжный старт с первой попытки (Preflight и диагностика)',
    subtitle: 'Задача стартует чисто либо заранее называет узел, причину и действие',
    color: '#9333ea',
    blocks: [
      {
        id: 'b-preflight-check',
        title: 'Preflight-проверка графа, моделей, MCP и отключённого воркера',
        description: 'Валидация всех потенциальных веток, совместимости моделей и обязательных MCP до постановки в очередь; диагностика сбоев CLI.',
        manualStatus: 'in_progress',
        tags: ['Автоматизация', 'Надёжность'],
        dependsOn: ['b-wf-executor', 'b-host-supervisor'],
        taskIds: ['SAT-29', 'SAT-32', 'SAT-79', 'SAT-98', 'SAT-104', 'SAT-84'],
      },
      {
        id: 'b-roles-inspector-fix',
        title: 'Стабильность списка ролей, пресетов и закрытия инспектора графа',
        description: 'Защита пресетов от ролей без модели и предсказуемое закрытие инспектора графа по Esc и клику.',
        manualStatus: 'planned',
        tags: ['UI/UX', 'Надёжность'],
        dependsOn: ['b-svg-foblex-editor', 'b-team-ui'],
        taskIds: ['SAT-152', 'SAT-153'],
      },
      {
        id: 'b-queue-subtasks-ux',
        title: 'Оценка размера плана, пакетные запуски и согласование подзадач из очереди',
        description: 'Точный подсчёт шагов разработки без описания/приёмки и быстрое управление подзадачами прямо в очереди.',
        manualStatus: 'in_progress',
        tags: ['UI/UX', 'Автоматизация'],
        dependsOn: ['b-presets-dag', 'b-queue-monitor'],
        taskIds: ['SAT-33', 'SAT-158', 'SAT-159'],
      },
      {
        id: 'b-system-nodes-start',
        title: 'Полное исполнение системных узлов и функциональный старт графа',
        description: 'Гарантированное выполнение всех системных шагов на старте графа без пропусков и ложных переходов.',
        manualStatus: 'in_progress',
        tags: ['Автоматизация', 'Надёжность'],
        dependsOn: ['b-wf-executor'],
        taskIds: ['SAT-102'],
      },
    ],
  },
  {
    id: 'l08-resilience',
    level: 8,
    title: 'Устойчивость, квоты и непрерывность контекста',
    subtitle: 'После обрыва, квоты или паузы работа продолжается без дублей и потери правок',
    color: '#c026d3',
    blocks: [
      {
        id: 'b-circuit-watchdog',
        title: 'Circuit Breaker, дневные бюджеты, Grace Period и Watchdog зависших запусков',
        description: 'Автоматическая защита от бесконечных циклов, мягкое завершение этапа по бюджету и освобождение зависших лизов.',
        manualStatus: 'done',
        tags: ['Надёжность', 'Паттерн'],
        dependsOn: ['b-wf-executor', 'b-worktree-runtime'],
        taskIds: ['SAT-7', 'SAT-21', 'SAT-80', 'SAT-81', 'SAT-82', 'SAT-133'],
      },
      {
        id: 'b-context-modes',
        title: 'Режимы контекста узла (fresh / continue / blind) и экономные журналы',
        description: 'Явное управление передачей контекста между этапами, компактные патчи и доверенный запуск без лишних передач.',
        manualStatus: 'done',
        tags: ['Паттерн', 'Автоматизация'],
        dependsOn: ['b-codegraph-kb', 'b-wf-executor'],
        taskIds: ['SAT-17', 'SAT-26', 'SAT-37', 'SAT-147'],
      },
      {
        id: 'b-git-recovery',
        title: 'Восстановление после обрыва Git-проверки и Pipeline Doctor при blocked',
        description: 'Различение истечения аренды и незавершённой Git-целостности, показ uncommitted-файлов и безопасный экран восстановления.',
        manualStatus: 'planned',
        tags: ['Надёжность', 'Безопасность'],
        dependsOn: ['b-preflight-check', 'b-circuit-watchdog'],
        taskIds: ['SAT-134', 'SAT-135', 'SAT-144'],
      },
      {
        id: 'b-quota-guard',
        title: 'Умная обработка квот провайдера и исключение пустых повторов',
        description: 'Учёт кэшированных токенов, расширение лимитов и запрет бессмысленного ретрая при исчерпанной квоте.',
        manualStatus: 'planned',
        tags: ['Надёжность'],
        dependsOn: ['b-preflight-check', 'b-circuit-watchdog'],
        taskIds: ['SAT-125'],
      },
      {
        id: 'b-reuse-session',
        title: 'Цикл «вопрос → ответ → план» с reuseSession и Context Pack',
        description: 'Авто-возобновление через роутер после ответа владельца и переиспользование сессии без повторного чтения файлов.',
        manualStatus: 'planned',
        tags: ['Паттерн', 'Автоматизация'],
        dependsOn: ['b-context-modes', 'b-preflight-check'],
        taskIds: ['SAT-56', 'SAT-67', 'SAT-132'],
      },
    ],
  },
  {
    id: 'l09-evidence-qa',
    level: 9,
    title: 'Доказательная приёмка, аудит и метрики качества',
    subtitle: 'Приёмка за минуты на фактах, тестах, диверсанте и измеримой самостоятельности',
    color: '#db2777',
    blocks: [
      {
        id: 'b-stage-audit',
        title: 'StageAudit в SQLite через MCP, доказательства Check и браузерные скриншоты',
        description: 'Подготовленное задание с критериями приёмки, независимая проверка, доказательства по узлам и скриншоты из браузера.',
        manualStatus: 'done',
        tags: ['Качество', 'MCP'],
        dependsOn: ['b-mcp-hub', 'b-wf-executor'],
        taskIds: ['SAT-50', 'SAT-51', 'SAT-53', 'SAT-67', 'SAT-76', 'SAT-103'],
      },
      {
        id: 'b-saboteur-role',
        title: 'Агент-Диверсант (AgentRole.Saboteur): слепое состязательное тестирование',
        description: 'Независимый агент с правами TEST_WRITABLE ищет краевые кейсы и ломает хрупкие решения до приёмки.',
        manualStatus: 'done',
        tags: ['Качество', 'Паттерн'],
        dependsOn: ['b-stage-audit', 'b-sandbox-l0'],
        taskIds: ['SAT-118'],
      },
      {
        id: 'b-autonomy-metrics',
        title: 'Метрики самостоятельности (8/10), анализ сбоев и пост-операции',
        description: 'Оценка десяток реальных задач (самостоятельность, цена для человека, качество, безопасность) и диагностика сбоев.',
        manualStatus: 'done',
        tags: ['Качество', 'Метрики'],
        dependsOn: ['b-triage-hygiene', 'b-stage-audit'],
        taskIds: ['SAT-44', 'SAT-48', 'SAT-58', 'SAT-59', 'SAT-157'],
      },
      {
        id: 'b-decision-diff',
        title: 'Decision Diff в карточке, сравнение версий и импорт/экспорт графа',
        description: 'Связка «требование → изменение → проверка → что проверить руками» в карточке и наглядный diff версий графа.',
        manualStatus: 'planned',
        tags: ['UI/UX', 'Качество'],
        dependsOn: ['b-reuse-session', 'b-stage-audit'],
        taskIds: ['SAT-105', 'SAT-124', 'SAT-138'],
      },
      {
        id: 'b-regression-preset',
        title: 'Пресет «Регрессия: до и после» с воспроизводимым доказательством',
        description: 'Одна команда подтверждает баг до исправления и зелёный проход после; защита от фиктивных фиксов.',
        manualStatus: 'planned',
        tags: ['Качество', 'Автоматизация'],
        dependsOn: ['b-git-recovery', 'b-system-nodes-start', 'b-stage-audit'],
        taskIds: ['SAT-106'],
      },
    ],
  },
  {
    id: 'l10-scale-isolation',
    level: 10,
    title: 'Песочница L1, параллелизм и масштабирование',
    subtitle: 'Контейнерная изоляция, примерка веток, Telegram-пульт и распределённые воркеры',
    color: '#ea580c',
    blocks: [
      {
        id: 'b-sandbox-l1',
        title: 'Контейнерная песочница L1 (SandboxedProcessExecutor + изолированный clone)',
        description: 'Физическая изоляция недоверенного кода и агентских команд на каждый запуск перед расширением автономности.',
        manualStatus: 'planned',
        tags: ['Безопасность', 'Инфра'],
        dependsOn: ['b-sandbox-l0', 'b-regression-preset'],
        taskIds: ['SAT-112'],
      },
      {
        id: 'b-stack-radar',
        title: 'Stack Preview (примерка веток) и Радар коллизий параллельных задач',
        description: 'Бесконфликтная совместная проверка нескольких веток в изолированной копии и раннее предупреждение о пересечениях.',
        manualStatus: 'planned',
        tags: ['Архитектура', 'Автоматизация'],
        dependsOn: ['b-worktree-runtime', 'b-decision-diff'],
        taskIds: ['SAT-117', 'SAT-119', 'SAT-121'],
      },
      {
        id: 'b-hitl-outbox',
        title: 'Outbox-уведомления (Telegram-пульт) и Speculative HITL',
        description: 'Мгновенные уведомления владельцу со ссылкой на вопрос и спекулятивное продолжение обратимых развилок без простоя.',
        manualStatus: 'planned',
        tags: ['Автоматизация', 'Паттерн'],
        dependsOn: ['b-decision-diff', 'b-reuse-session'],
        taskIds: ['SAT-120', 'SAT-122'],
      },
      {
        id: 'b-enterprise-scale',
        title: 'BYO-compute HTTP-воркеры, PostgreSQL, мульти-пользователи и GitHub/GitLab CI + OTel',
        description: 'Масштабирование за пределы одной машины: удалённые воркеры по HTTPS, Postgres-диалект, роли, PR/CI и трейсинг.',
        manualStatus: 'planned',
        tags: ['Инфра', 'Архитектура'],
        dependsOn: ['b-sandbox-l1'],
        taskIds: ['SAT-107', 'SAT-113', 'SAT-114', 'SAT-115', 'SAT-116'],
      },
    ],
  },
  {
    id: 'l11-3d-domain',
    level: 11,
    title: 'Мульти-доменность: 3D-моделирование и визуальный пайплайн',
    subtitle: 'Blender/CAD MCP, процедурная генерация ассетов и визуальная верификация рендеров',
    color: '#d97706',
    blocks: [
      {
        id: 'b-3d-mcp-bridge',
        title: '3D MCP-мост (Blender / CAD): управление сценой, мешами и материалами',
        description: 'Подключение 3D-редакторов как полноценных инструментов агентов в графе с проверкой доступности на preflight.',
        manualStatus: 'planned',
        tags: ['3D', 'MCP'],
        dependsOn: ['b-mcp-hub', 'b-preflight-check', 'b-sandbox-l1'],
        taskIds: [],
      },
      {
        id: 'b-3d-procedural-gen',
        title: 'Генерация и сборка 3D-ассетов: процедурные скрипты, референсы и ассет-каталог',
        description: 'Специализированные графы и скилы для моделирования, параметрических деталей, материалов и освещения.',
        manualStatus: 'planned',
        tags: ['3D', 'Автоматизация'],
        dependsOn: ['b-3d-mcp-bridge', 'b-presets-dag'],
        taskIds: [],
      },
      {
        id: 'b-3d-visual-qa',
        title: 'Визуальная QA-приёмка 3D: мульти-ракурсные рендеры, топология и критика',
        description: 'Автоматический рендер с контрольных камер, проверка сетки/масштаба и визуальное сравнение с референсом до показа человеку.',
        manualStatus: 'planned',
        tags: ['3D', 'Качество'],
        dependsOn: ['b-3d-procedural-gen', 'b-decision-diff', 'b-saboteur-role'],
        taskIds: [],
      },
    ],
  },
  {
    id: 'l12-apex-autonomy',
    level: 12,
    title: 'Вершина: Автономная самоулучшаемая система (Dev + 3D)',
    subtitle: 'Память об ошибках на уровне символов, эволюция пайплайнов и автономная студия',
    color: '#10b981',
    blocks: [
      {
        id: 'b-self-improve-core',
        title: 'Базовый контур самоулучшения: авто-очередь, мета-граф и метрики До/После',
        description: 'Событийный планировщик, авто-триггер мета-графа при повторе сбоев с защитой от рекурсии и UI предложений в Метриках.',
        manualStatus: 'done',
        tags: ['Автономность', 'Паттерн'],
        dependsOn: ['b-autonomy-metrics', 'b-circuit-watchdog'],
        taskIds: ['SAT-55', 'SAT-71', 'SAT-72', 'SAT-75', 'SAT-77'],
      },
      {
        id: 'b-symbol-scars',
        title: '«Шрамы» на символах кода (Symbol-Anchored Negative Memory) поверх CodeGraph',
        description: 'Привязка прошлых регрессий и антипаттернов прямо к символам графа кода, чтобы агенты не повторяли ошибки.',
        manualStatus: 'planned',
        tags: ['Автономность', 'Знания'],
        dependsOn: ['b-self-improve-core', 'b-codegraph-kb', 'b-regression-preset'],
        taskIds: ['SAT-123'],
      },
      {
        id: 'b-autonomous-studio',
        title: 'Автономная самоулучшаемая студия разработки и 3D-моделирования',
        description: 'Единая система, которая сама планирует, реализует, проверяет код и 3D-модели, и эволюционирует на основе реальных метрик.',
        manualStatus: 'planned',
        tags: ['Автономность', '3D'],
        dependsOn: ['b-symbol-scars', 'b-3d-visual-qa', 'b-hitl-outbox', 'b-stack-radar'],
        taskIds: [],
      },
    ],
  },
];

export class PyramidService {
  constructor(private readonly db: SqlDatabase) {}

  public async getRoadmap(workspaceName: string): Promise<PyramidRoadmap> {
    await this.ensureMetaAndAutoSeed(workspaceName);
    const meta = (await this.db.prepare('SELECT title, vision, seeded FROM roadmap_meta WHERE id = 1').get<MetaRow>()) ?? {
      title: 'Архитектурная пирамида',
      vision: '',
      seeded: 0,
    };

    const layerRows = await this.db
      .prepare('SELECT id, level, title, subtitle, color FROM roadmap_layers ORDER BY level ASC, id ASC')
      .all<LayerRow>();
    const blockRows = await this.db
      .prepare(
        'SELECT id, layer_id, title, description, position, manual_status, tags_json, depends_on_json, task_ids_json FROM roadmap_blocks ORDER BY position ASC, id ASC',
      )
      .all<BlockRow>();

    const allTaskIds = new Set<string>();
    const parsedBlocks = blockRows.map((row) => {
      const taskIds = parseJsonStringArray(row.task_ids_json);
      for (const id of taskIds) allTaskIds.add(id);
      return {
        row,
        tags: parseJsonStringArray(row.tags_json),
        dependsOn: parseJsonStringArray(row.depends_on_json),
        taskIds,
        manualStatus: normalizeManualStatus(row.manual_status),
      };
    });

    const taskMap = await this.loadTasksByIds(Array.from(allTaskIds));
    const layerById = new Map(layerRows.map((layer) => [layer.id, layer]));
    const blockById = new Map(parsedBlocks.map((entry) => [entry.row.id, entry]));

    const isDoneMap = new Map<string, boolean>();
    const isInProgressMap = new Map<string, boolean>();
    const linkedTasksMap = new Map<string, PyramidLinkedTask[]>();
    const progressMap = new Map<string, { done: number; total: number }>();

    for (const entry of parsedBlocks) {
      const linked: PyramidLinkedTask[] = entry.taskIds.map((taskId) => {
        const found = taskMap.get(taskId);
        if (found) {
          return {
            id: found.id,
            title: found.title,
            status: found.status,
            type: found.type,
            exists: true,
          };
        }
        return {
          id: taskId,
          title: taskId,
          status: 'backlog',
          type: 'task',
          exists: false,
        };
      });
      linkedTasksMap.set(entry.row.id, linked);

      const existingTasks = linked.filter((t) => t.exists);
      if (existingTasks.length > 0) {
        const doneCount = existingTasks.filter((t) => t.status === 'done').length;
        const activeCount = existingTasks.filter((t) => ACTIVE_TASK_STATUSES.has(t.status)).length;
        progressMap.set(entry.row.id, { done: doneCount, total: existingTasks.length });
        isDoneMap.set(entry.row.id, doneCount === existingTasks.length || entry.manualStatus === 'done');
        isInProgressMap.set(entry.row.id, activeCount > 0 || entry.manualStatus === 'in_progress');
      } else {
        const isDone = entry.manualStatus === 'done';
        progressMap.set(entry.row.id, { done: isDone ? 1 : 0, total: 1 });
        isDoneMap.set(entry.row.id, isDone);
        isInProgressMap.set(entry.row.id, entry.manualStatus === 'in_progress');
      }
    }

    const computedBlocksByLayer = new Map<string, PyramidBlock[]>();
    let doneBlocks = 0;
    let inProgressBlocks = 0;
    let readyBlocks = 0;
    let lockedBlocks = 0;

    for (const entry of parsedBlocks) {
      const blockedBy: PyramidBlockerRef[] = [];
      for (const depId of entry.dependsOn) {
        const dep = blockById.get(depId);
        if (!dep) continue;
        if (!isDoneMap.get(depId)) {
          const depLayer = layerById.get(dep.row.layer_id);
          blockedBy.push({
            id: dep.row.id,
            title: dep.row.title,
            layerTitle: depLayer?.title ?? '',
          });
        }
      }

      let computedStatus: PyramidBlockComputedStatus;
      if (isDoneMap.get(entry.row.id)) {
        computedStatus = 'done';
        doneBlocks += 1;
      } else if (blockedBy.length > 0) {
        computedStatus = 'locked';
        lockedBlocks += 1;
      } else if (isInProgressMap.get(entry.row.id)) {
        computedStatus = 'in_progress';
        inProgressBlocks += 1;
      } else {
        computedStatus = 'ready';
        readyBlocks += 1;
      }

      const block: PyramidBlock = {
        id: entry.row.id,
        layerId: entry.row.layer_id,
        title: entry.row.title,
        description: entry.row.description,
        position: entry.row.position,
        manualStatus: entry.manualStatus,
        tags: entry.tags,
        dependsOn: entry.dependsOn,
        taskIds: entry.taskIds,
        computedStatus,
        blockedBy,
        linkedTasks: linkedTasksMap.get(entry.row.id) ?? [],
        progress: progressMap.get(entry.row.id) ?? { done: 0, total: 1 },
      };

      const list = computedBlocksByLayer.get(entry.row.layer_id) ?? [];
      list.push(block);
      computedBlocksByLayer.set(entry.row.layer_id, list);
    }

    const layers: PyramidLayer[] = layerRows.map((layer) => {
      const blocks = computedBlocksByLayer.get(layer.id) ?? [];
      const done = blocks.filter((b) => b.computedStatus === 'done').length;
      return {
        id: layer.id,
        level: layer.level,
        title: layer.title,
        subtitle: layer.subtitle,
        color: layer.color,
        blocks,
        progress: { done, total: blocks.length },
      };
    });

    return {
      workspace: workspaceName,
      title: meta.title,
      vision: meta.vision,
      layers,
      stats: {
        totalBlocks: parsedBlocks.length,
        doneBlocks,
        inProgressBlocks,
        readyBlocks,
        lockedBlocks,
      },
    };
  }

  public async updateMeta(workspaceName: string, input: UpdatePyramidMetaInput): Promise<PyramidRoadmap> {
    await this.ensureMetaAndAutoSeed(workspaceName);
    const current = await this.db.prepare('SELECT title, vision FROM roadmap_meta WHERE id = 1').get<MetaRow>();
    const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : (current?.title ?? 'Архитектурная пирамида');
    const vision = typeof input.vision === 'string' ? input.vision.trim() : (current?.vision ?? '');
    await this.db.prepare('UPDATE roadmap_meta SET title = ?, vision = ? WHERE id = 1').run([title, vision]);
    return await this.getRoadmap(workspaceName);
  }

  public async createLayer(workspaceName: string, input: CreatePyramidLayerInput): Promise<PyramidRoadmap> {
    await this.ensureMetaAndAutoSeed(workspaceName);
    const title = input.title?.trim();
    if (!title) throw new TrackerError('VALIDATION_FAILED', 'Название слоя обязательно.');

    const maxLevelRow = await this.db.prepare('SELECT COALESCE(MAX(level), 0) AS max_level FROM roadmap_layers').get<{ max_level: number }>();
    const level = typeof input.level === 'number' && Number.isFinite(input.level) ? Math.max(1, Math.round(input.level)) : (maxLevelRow?.max_level ?? 0) + 1;
    const id = `layer-${crypto.randomBytes(4).toString('hex')}`;
    const subtitle = input.subtitle?.trim() ?? '';
    const color = input.color?.trim() || '#3b82f6';

    await this.db
      .prepare('INSERT INTO roadmap_layers (id, level, title, subtitle, color) VALUES (?, ?, ?, ?, ?)')
      .run([id, level, title, subtitle, color]);
    return await this.getRoadmap(workspaceName);
  }

  public async updateLayer(workspaceName: string, layerId: string, input: UpdatePyramidLayerInput): Promise<PyramidRoadmap> {
    await this.ensureMetaAndAutoSeed(workspaceName);
    const existing = await this.db.prepare('SELECT id, level, title, subtitle, color FROM roadmap_layers WHERE id = ?').get<LayerRow>([layerId]);
    if (!existing) throw new TrackerError('ROADMAP_NOT_FOUND', `Слой ${layerId} не найден.`);

    const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : existing.title;
    const subtitle = typeof input.subtitle === 'string' ? input.subtitle.trim() : existing.subtitle;
    const color = typeof input.color === 'string' && input.color.trim() ? input.color.trim() : existing.color;
    const level = typeof input.level === 'number' && Number.isFinite(input.level) ? Math.max(1, Math.round(input.level)) : existing.level;

    await this.db
      .prepare('UPDATE roadmap_layers SET title = ?, subtitle = ?, color = ?, level = ? WHERE id = ?')
      .run([title, subtitle, color, level, layerId]);
    return await this.getRoadmap(workspaceName);
  }

  public async deleteLayer(workspaceName: string, layerId: string): Promise<PyramidRoadmap> {
    await this.ensureMetaAndAutoSeed(workspaceName);
    await this.db.transaction(async () => {
      const blocksInLayer = await this.db.prepare('SELECT id FROM roadmap_blocks WHERE layer_id = ?').all<{ id: string }>([layerId]);
      const removedIds = new Set(blocksInLayer.map((b) => b.id));
      await this.db.prepare('DELETE FROM roadmap_layers WHERE id = ?').run([layerId]);
      if (removedIds.size > 0) {
        await this.cleanupRemovedDependencies(removedIds);
      }
    });
    return await this.getRoadmap(workspaceName);
  }

  public async createBlock(workspaceName: string, input: CreatePyramidBlockInput): Promise<PyramidRoadmap> {
    await this.ensureMetaAndAutoSeed(workspaceName);
    const title = input.title?.trim();
    if (!title) throw new TrackerError('VALIDATION_FAILED', 'Название блока обязательно.');
    const layer = await this.db.prepare('SELECT id FROM roadmap_layers WHERE id = ?').get<{ id: string }>([input.layerId]);
    if (!layer) throw new TrackerError('ROADMAP_NOT_FOUND', `Слой ${input.layerId} не найден.`);

    const maxPosRow = await this.db
      .prepare('SELECT COALESCE(MAX(position), -1) AS max_pos FROM roadmap_blocks WHERE layer_id = ?')
      .get<{ max_pos: number }>([input.layerId]);
    const position = (maxPosRow?.max_pos ?? -1) + 1;
    const id = `blk-${crypto.randomBytes(4).toString('hex')}`;
    const description = input.description?.trim() ?? '';
    const manualStatus = normalizeManualStatus(input.manualStatus ?? 'planned');
    const tags = Array.from(new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean)));
    const dependsOn = Array.from(new Set((input.dependsOn ?? []).filter((d) => typeof d === 'string' && d.trim().length > 0 && d !== id)));
    const taskIds = Array.from(new Set((input.taskIds ?? []).map((t) => t.trim()).filter(Boolean)));

    await this.db
      .prepare(
        'INSERT INTO roadmap_blocks (id, layer_id, title, description, position, manual_status, tags_json, depends_on_json, task_ids_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run([
        id,
        input.layerId,
        title,
        description,
        position,
        manualStatus,
        JSON.stringify(tags),
        JSON.stringify(dependsOn),
        JSON.stringify(taskIds),
      ]);

    return await this.getRoadmap(workspaceName);
  }

  public async updateBlock(workspaceName: string, blockId: string, input: UpdatePyramidBlockInput): Promise<PyramidRoadmap> {
    await this.ensureMetaAndAutoSeed(workspaceName);
    const existing = await this.db
      .prepare(
        'SELECT id, layer_id, title, description, position, manual_status, tags_json, depends_on_json, task_ids_json FROM roadmap_blocks WHERE id = ?',
      )
      .get<BlockRow>([blockId]);
    if (!existing) throw new TrackerError('ROADMAP_NOT_FOUND', `Блок ${blockId} не найден.`);

    const layerId = typeof input.layerId === 'string' && input.layerId.trim() ? input.layerId.trim() : existing.layer_id;
    const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : existing.title;
    const description = typeof input.description === 'string' ? input.description.trim() : existing.description;
    const manualStatus = input.manualStatus ? normalizeManualStatus(input.manualStatus) : normalizeManualStatus(existing.manual_status);
    const tags = input.tags
      ? Array.from(new Set(input.tags.map((t) => t.trim()).filter(Boolean)))
      : parseJsonStringArray(existing.tags_json);
    const dependsOn = input.dependsOn
      ? Array.from(new Set(input.dependsOn.filter((d) => typeof d === 'string' && d.trim().length > 0 && d !== blockId)))
      : parseJsonStringArray(existing.depends_on_json);
    const taskIds = input.taskIds
      ? Array.from(new Set(input.taskIds.map((t) => t.trim()).filter(Boolean)))
      : parseJsonStringArray(existing.task_ids_json);

    if (input.dependsOn && (await this.wouldCreateCycle(blockId, dependsOn))) {
      throw new TrackerError('VALIDATION_FAILED', 'Обнаружена циклическая зависимость между блоками пирамиды.');
    }

    await this.db
      .prepare(
        'UPDATE roadmap_blocks SET layer_id = ?, title = ?, description = ?, manual_status = ?, tags_json = ?, depends_on_json = ?, task_ids_json = ? WHERE id = ?',
      )
      .run([
        layerId,
        title,
        description,
        manualStatus,
        JSON.stringify(tags),
        JSON.stringify(dependsOn),
        JSON.stringify(taskIds),
        blockId,
      ]);

    return await this.getRoadmap(workspaceName);
  }

  public async deleteBlock(workspaceName: string, blockId: string): Promise<PyramidRoadmap> {
    await this.ensureMetaAndAutoSeed(workspaceName);
    await this.db.transaction(async () => {
      await this.db.prepare('DELETE FROM roadmap_blocks WHERE id = ?').run([blockId]);
      await this.cleanupRemovedDependencies(new Set([blockId]));
    });
    return await this.getRoadmap(workspaceName);
  }

  public async seedTemplate(workspaceName: string, template: 'sat' | 'blank' = 'sat'): Promise<PyramidRoadmap> {
    await this.db.transaction(async () => {
      await this.db.prepare('DELETE FROM roadmap_blocks').run();
      await this.db.prepare('DELETE FROM roadmap_layers').run();
      await this.db.prepare('DELETE FROM roadmap_meta').run();

      if (template === 'sat') {
        await this.insertSatSeed();
      } else {
        await this.db
          .prepare('INSERT INTO roadmap_meta (id, title, vision, seeded) VALUES (1, ?, ?, ?)')
          .run([
            `Пирамида проекта: ${workspaceName}`,
            'Опишите целевое видение продукта и добавьте слои от фундамента к вершине.',
            CURRENT_SAT_SEED_VERSION,
          ]);
      }
    });
    return await this.getRoadmap(workspaceName);
  }

  private async ensureMetaAndAutoSeed(workspaceName: string): Promise<void> {
    const meta = await this.db.prepare('SELECT title, vision, seeded FROM roadmap_meta WHERE id = 1').get<MetaRow>();
    if (meta) {
      // Автоматически обновляем старый v1 6-слойный шаблон на расширенный 12-слойный v2
      if (meta.seeded === 1 && (await this.shouldAutoSeedSat(workspaceName))) {
        const oldLayer = await this.db
          .prepare("SELECT id FROM roadmap_layers WHERE id = 'layer-1-foundation'")
          .get<{ id: string }>();
        if (oldLayer) {
          await this.seedTemplate(workspaceName, 'sat');
        }
      }
      return;
    }

    const shouldSeedSat = await this.shouldAutoSeedSat(workspaceName);
    await this.db.transaction(async () => {
      if (shouldSeedSat) {
        await this.insertSatSeed();
      } else {
        await this.db
          .prepare('INSERT INTO roadmap_meta (id, title, vision, seeded) VALUES (1, ?, ?, ?)')
          .run([
            `Пирамида проекта: ${workspaceName}`,
            'Соберите архитектуру, стек, паттерны и роадмап от фундамента к целевой вершине.',
            CURRENT_SAT_SEED_VERSION,
          ]);
      }
    });
  }

  private async shouldAutoSeedSat(workspaceName: string): Promise<boolean> {
    const normalized = workspaceName.toLowerCase();
    if (normalized === 'default' || normalized === 'simple-ai-tracker') return true;
    const satTask = await this.db.prepare("SELECT id FROM tasks WHERE id LIKE 'SAT-%' LIMIT 1").get<{ id: string }>();
    return Boolean(satTask);
  }

  private async insertSatSeed(): Promise<void> {
    await this.db
      .prepare('INSERT INTO roadmap_meta (id, title, vision, seeded) VALUES (1, ?, ?, ?)')
      .run([SAT_SEED_TITLE, SAT_SEED_VISION, CURRENT_SAT_SEED_VERSION]);

    const insertLayer = this.db.prepare(
      'INSERT INTO roadmap_layers (id, level, title, subtitle, color) VALUES (?, ?, ?, ?, ?)',
    );
    const insertBlock = this.db.prepare(
      'INSERT INTO roadmap_blocks (id, layer_id, title, description, position, manual_status, tags_json, depends_on_json, task_ids_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );

    for (const layer of SAT_SEED_LAYERS) {
      await insertLayer.run([layer.id, layer.level, layer.title, layer.subtitle, layer.color]);
      (await asyncList.forEach(layer.blocks, async (block, index) => {
        await insertBlock.run([
          block.id,
          layer.id,
          block.title,
          block.description,
          index,
          block.manualStatus,
          JSON.stringify(block.tags),
          JSON.stringify(block.dependsOn),
          JSON.stringify(block.taskIds),
        ]);
      }));
    }
  }

  private async loadTasksByIds(ids: readonly string[]): Promise<Map<string, TaskLookupRow>> {
    const map = new Map<string, TaskLookupRow>();
    if (ids.length === 0) return map;
    const placeholders = ids.map(() => '?').join(', ');
    const rows = await this.db
      .prepare(`SELECT id, title, status, type FROM tasks WHERE id IN (${placeholders})`)
      .all<TaskLookupRow>(ids);
    for (const row of rows) {
      map.set(row.id, row);
    }
    return map;
  }

  private async cleanupRemovedDependencies(removedIds: ReadonlySet<string>): Promise<void> {
    const rows = await this.db.prepare('SELECT id, depends_on_json FROM roadmap_blocks').all<{ id: string; depends_on_json: string }>();
    const update = this.db.prepare('UPDATE roadmap_blocks SET depends_on_json = ? WHERE id = ?');
    for (const row of rows) {
      const deps = parseJsonStringArray(row.depends_on_json);
      const filtered = deps.filter((d) => !removedIds.has(d));
      if (filtered.length !== deps.length) {
        await update.run([JSON.stringify(filtered), row.id]);
      }
    }
  }

  private async wouldCreateCycle(startId: string, newDeps: readonly string[]): Promise<boolean> {
    const rows = await this.db.prepare('SELECT id, depends_on_json FROM roadmap_blocks').all<{ id: string; depends_on_json: string }>();
    const graph = new Map<string, string[]>();
    for (const row of rows) {
      graph.set(row.id, row.id === startId ? [...newDeps] : parseJsonStringArray(row.depends_on_json));
    }

    const visited = new Set<string>();
    const stack = [...newDeps];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current === startId) return true;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const next of graph.get(current) ?? []) {
        stack.push(next);
      }
    }
    return false;
  }
}
