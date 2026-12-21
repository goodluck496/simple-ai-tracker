export type PyramidBlockStatus = 'planned' | 'in_progress' | 'done';

export type PyramidBlockComputedStatus = 'locked' | 'ready' | 'in_progress' | 'done';

export interface PyramidBlockerRef {
  readonly id: string;
  readonly title: string;
  readonly layerTitle: string;
}

export interface PyramidLinkedTask {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly type: string;
  readonly exists: boolean;
}

export interface PyramidBlock {
  readonly id: string;
  readonly layerId: string;
  readonly title: string;
  readonly description: string;
  readonly position: number;
  readonly manualStatus: PyramidBlockStatus;
  readonly tags: readonly string[];
  readonly dependsOn: readonly string[];
  readonly taskIds: readonly string[];
  readonly computedStatus: PyramidBlockComputedStatus;
  readonly blockedBy: readonly PyramidBlockerRef[];
  readonly linkedTasks: readonly PyramidLinkedTask[];
  readonly progress: { readonly done: number; readonly total: number };
}

export interface PyramidLayer {
  readonly id: string;
  readonly level: number;
  readonly title: string;
  readonly subtitle: string;
  readonly color: string;
  readonly blocks: readonly PyramidBlock[];
  readonly progress: { readonly done: number; readonly total: number };
}

export interface PyramidStats {
  readonly totalBlocks: number;
  readonly doneBlocks: number;
  readonly inProgressBlocks: number;
  readonly readyBlocks: number;
  readonly lockedBlocks: number;
}

export interface PyramidRoadmap {
  readonly workspace: string;
  readonly title: string;
  readonly vision: string;
  readonly layers: readonly PyramidLayer[];
  readonly stats: PyramidStats;
}

export interface CreatePyramidLayerInput {
  readonly title: string;
  readonly subtitle?: string;
  readonly color?: string;
  readonly level?: number;
}

export interface UpdatePyramidLayerInput {
  readonly title?: string;
  readonly subtitle?: string;
  readonly color?: string;
  readonly level?: number;
}

export interface CreatePyramidBlockInput {
  readonly layerId: string;
  readonly title: string;
  readonly description?: string;
  readonly manualStatus?: PyramidBlockStatus;
  readonly tags?: readonly string[];
  readonly dependsOn?: readonly string[];
  readonly taskIds?: readonly string[];
}

export interface UpdatePyramidBlockInput {
  readonly layerId?: string;
  readonly title?: string;
  readonly description?: string;
  readonly manualStatus?: PyramidBlockStatus;
  readonly tags?: readonly string[];
  readonly dependsOn?: readonly string[];
  readonly taskIds?: readonly string[];
}

export interface UpdatePyramidMetaInput {
  readonly title?: string;
  readonly vision?: string;
}

export const PYRAMID_GENERATION_TAG = 'roadmap-pyramid';

export interface ReplacePyramidBlockInput {
  readonly id?: string;
  readonly title: string;
  readonly description?: string;
  readonly manualStatus?: PyramidBlockStatus;
  readonly tags?: readonly string[];
  readonly dependsOn?: readonly string[];
  readonly taskIds?: readonly string[];
}

export interface ReplacePyramidLayerInput {
  readonly id?: string;
  readonly level: number;
  readonly title: string;
  readonly subtitle?: string;
  readonly color?: string;
  readonly blocks: readonly ReplacePyramidBlockInput[];
}

export interface ReplacePyramidInput {
  readonly title: string;
  readonly vision?: string;
  readonly layers: readonly ReplacePyramidLayerInput[];
}

export type PyramidGenerationDepth = 'compact' | 'detailed';

export interface PyramidGenerationBrief {
  readonly goal?: string;
  readonly audience?: string;
  readonly stage?: string;
  readonly constraints?: string;
  readonly depth?: PyramidGenerationDepth;
  readonly askQuestionsFirst?: boolean;
  readonly notes?: string;
}

export interface PyramidGenerationQuestion {
  readonly id: number;
  readonly question: string;
  readonly answer: string | null;
  readonly askedAt: string;
}

export type PyramidGenerationState =
  | 'idle'
  | 'queued'
  | 'running'
  | 'questions'
  | 'ready_to_apply'
  | 'applied'
  | 'failed';

export interface PyramidGenerationStatus {
  readonly state: PyramidGenerationState;
  readonly taskId: string | null;
  readonly taskTitle: string | null;
  readonly runId: string | null;
  readonly runStatus: string | null;
  readonly summary: string | null;
  readonly questions: readonly PyramidGenerationQuestion[];
  readonly workerOnline: boolean;
  readonly hasConfiguredAgent: boolean;
  readonly hasRepositoryPath: boolean;
  readonly canApplyDraft: boolean;
  readonly updatedAt: string | null;
}

export interface AnswerPyramidQuestionsInput {
  readonly taskId: string;
  readonly answers: ReadonlyArray<{ readonly questionId: number; readonly answer: string }>;
}

const DEFAULT_LAYER_PALETTE = [
  '#0284c7',
  '#0ea5e9',
  '#2563eb',
  '#4f46e5',
  '#6366f1',
  '#7c3aed',
  '#9333ea',
  '#c026d3',
  '#db2777',
  '#10b981',
] as const;

const VALID_STATUSES = new Set<PyramidBlockStatus>(['planned', 'in_progress', 'done']);

function cleanStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function extractJsonCandidates(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const candidates: string[] = [];
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    if (match[1]?.trim()) candidates.push(match[1].trim());
  }
  candidates.push(trimmed);
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  return candidates;
}

/**
 * Извлекает и валидирует JSON-спецификацию архитектурной пирамиды из ответа агента.
 * Возвращает `null`, если текст не содержит корректной структуры пирамиды.
 */
export function parsePyramidSpec(raw: string): ReplacePyramidInput | null {
  for (const candidate of extractJsonCandidates(raw)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    const title = typeof obj.title === 'string' ? obj.title.trim() : '';
    const vision = typeof obj.vision === 'string' ? obj.vision.trim() : '';
    if (!title || !Array.isArray(obj.layers) || obj.layers.length === 0) continue;

    const layers: ReplacePyramidLayerInput[] = [];
    let valid = true;
    for (let i = 0; i < obj.layers.length; i += 1) {
      const rawLayer = obj.layers[i];
      if (!rawLayer || typeof rawLayer !== 'object' || Array.isArray(rawLayer)) {
        valid = false;
        break;
      }
      const l = rawLayer as Record<string, unknown>;
      const layerTitle = typeof l.title === 'string' ? l.title.trim() : '';
      if (!layerTitle || !Array.isArray(l.blocks)) {
        valid = false;
        break;
      }
      const level =
        typeof l.level === 'number' && Number.isFinite(l.level) && l.level >= 1 ? Math.round(l.level) : i + 1;
      const color =
        typeof l.color === 'string' && l.color.trim()
          ? l.color.trim()
          : DEFAULT_LAYER_PALETTE[i % DEFAULT_LAYER_PALETTE.length];

      const blocks: ReplacePyramidBlockInput[] = [];
      for (const rawBlock of l.blocks) {
        if (!rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) continue;
        const b = rawBlock as Record<string, unknown>;
        const blockTitle = typeof b.title === 'string' ? b.title.trim() : '';
        if (!blockTitle) continue;
        const rawStatus = typeof b.manualStatus === 'string' ? b.manualStatus.trim() : 'planned';
        const manualStatus: PyramidBlockStatus = VALID_STATUSES.has(rawStatus as PyramidBlockStatus)
          ? (rawStatus as PyramidBlockStatus)
          : 'planned';
        blocks.push({
          ...(typeof b.id === 'string' && b.id.trim() ? { id: b.id.trim() } : {}),
          title: blockTitle,
          description: typeof b.description === 'string' ? b.description.trim() : '',
          manualStatus,
          tags: cleanStringArray(b.tags),
          dependsOn: cleanStringArray(b.dependsOn),
          taskIds: cleanStringArray(b.taskIds),
        });
      }

      layers.push({
        ...(typeof l.id === 'string' && l.id.trim() ? { id: l.id.trim() } : {}),
        level,
        title: layerTitle,
        subtitle: typeof l.subtitle === 'string' ? l.subtitle.trim() : '',
        color,
        blocks,
      });
    }

    if (valid && layers.length > 0 && layers.some((layer) => layer.blocks.length > 0)) {
      return { title, vision, layers };
    }
  }
  return null;
}

/**
 * Формирует структурированный промпт для агента-архитектора по построению пирамиды пространства.
 */
export function buildPyramidGenerationPrompt(workspaceName: string, brief: PyramidGenerationBrief): string {
  const depthText =
    brief.depth === 'detailed'
      ? 'подробная (6–10 слоёв, от базового стека и инфраструктуры до целевого продукта)'
      : 'компактная (4–6 слоёв, ключевые архитектурные опоры и вехи к цели)';
  const askFirst = brief.askQuestionsFirst !== false;

  const lines: string[] = [
    `Ты — системный архитектор пространства «${workspaceName}».`,
    'Твоя задача — изучить реальный проект в репозитории и задачи этого пространства, после чего построить его **Архитектурную пирамиду роадмапа** (от фундамента L1 к целевой вершине).',
    '',
    '## Вводные от владельца проекта',
    `- Главная цель / вершина: ${brief.goal?.trim() || 'не указана — определи по проекту и при необходимости уточни'}`,
    `- Аудитория и ключевые сценарии: ${brief.audience?.trim() || 'не указаны — определи по проекту и при необходимости уточни'}`,
    `- Текущая стадия и приоритеты: ${brief.stage?.trim() || 'не указаны — оцени по состоянию кода и задач'}`,
    `- Ограничения и ориентиры: ${brief.constraints?.trim() || 'не указаны'}`,
    `- Глубина пирамиды: ${depthText}`,
    ...(brief.notes?.trim() ? [`- Дополнительные заметки: ${brief.notes.trim()}`] : []),
    '',
    '## Порядок работы',
    '1. Изучи структуру репозитория: манифесты (package.json, pyproject.toml, Cargo.toml, go.mod, docker, конфиги), README/документацию, ключевые модули и текущую архитектуру.',
    '2. Просмотри существующие задачи пространства через `tracker_list_tasks` (и текущую пирамиду через `tracker_get_roadmap_pyramid`, если она есть), чтобы связать релевантные задачи с блоками и корректно отразить прогресс.',
    askFirst
      ? '3. **Сначала уточни неясности**: если в карточке ещё нет ответов пользователя на твои вопросы и после изучения кода остались важные продуктовые или архитектурные развилки (целевая вершина, приоритеты ближайших слоёв, границы MVP, ключевые интеграции), верни `verdict: "questions"` с 3–6 конкретными предметными вопросами, привязанными к реальному коду проекта. Не задавай общих вопросов, ответы на которые уже видны в репозитории.'
      : '3. Если критичных блокеров нет, сразу построй полную пирамиду без этапа вопросов (задавай вопросы только при невозможности определить цель проекта).',
    '4. Когда контекст собран (или ответы пользователя получены), верни `verdict: "pass"`, а в поле `plan` верни **ТОЛЬКО валидный JSON** (без пояснений до/после, можно в блоке ```json```) строго следующего формата:',
    '',
    '```json',
    '{',
    `  "title": "Архитектурная пирамида ${workspaceName}",`,
    '  "vision": "Краткое целевое видение продукта (1–2 предложения)",',
    '  "layers": [',
    '    {',
    '      "id": "l01-foundation",',
    '      "level": 1,',
    '      "title": "Фундамент: стек и инфраструктура",',
    '      "subtitle": "Краткое пояснение роли слоя",',
    '      "color": "#0284c7",',
    '      "blocks": [',
    '        {',
    '          "id": "b-core-stack",',
    '          "title": "Название блока",',
    '          "description": "Конкретное описание с опорой на реальные модули/технологии проекта",',
    '          "manualStatus": "done",',
    '          "tags": ["Стек", "Архитектура"],',
    '          "dependsOn": [],',
    '          "taskIds": []',
    '        }',
    '      ]',
    '    }',
    '  ]',
    '}',
    '```',
    '',
    '## Требования к пирамиде',
    '- Уровни идут снизу вверх: `level: 1` — фундамент (стек, инфраструктура, базовые паттерны), максимальный `level` — вершина (целевое состояние продукта).',
    '- Все ID блоков уникальны; `dependsOn` ссылается только на ID блоков того же или более низких уровней, без циклов.',
    '- `manualStatus`: `"done"` — уже реализовано в коде; `"in_progress"` — в активной разработке; `"planned"` — запланировано.',
    '- `taskIds`: привязывай только реально существующие ID задач из текущего пространства.',
    '- Не используй шаблоны других проектов (например, Simple AI Tracker) — пирамида должна на 100% описывать именно этот проект.',
    '- Если ты работаешь как внешний MCP-агент, после формирования спецификации сразу примени её инструментом `tracker_set_roadmap_pyramid`.',
  ];

  return lines.join('\n');
}
