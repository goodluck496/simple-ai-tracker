import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from '../core/logger.js';

const INSTRUCTIONS_FILE = 'AGENT_INSTRUCTIONS.md';

/**
 * Доступ к жёстким инструкциям для агентов.
 *
 * Инструкции живут в AGENT_INSTRUCTIONS.md рядом с приложением: один файл
 * копируется в инструкцию проекта-потребителя. MCP-сервер отдаёт его целиком
 * через tracker_get_instructions и в поле instructions при инициализации.
 */
export class InstructionsService {
  private cached: string | null = null;

  public constructor(
    private readonly appRoot: string,
    private readonly logger?: Logger,
  ) {}

  public get path(): string {
    return path.join(this.appRoot, INSTRUCTIONS_FILE);
  }

  /** Initialization is repeated by some clients in every tool description. */
  public getSessionInstructions(): string {
    this.get(); // Preserve loading diagnostics and the full document for explicit retrieval.
    return FALLBACK_INSTRUCTIONS + '\nПолная актуальная инструкция: tracker_get_instructions. Прочитай её перед работой с задачами. Всегда передавай явный workspace. Перед реализацией собери контекст и приложи план. При наличии изменений в репозитории предложи сохранить их в файл патча и восстановить после работы, не прерывая процесс. После тестов приложи отчёт и передай в review. Не расширяй область задачи и не отменяй изменения пользователя.\n';
  }

  public get(): string {
    if (this.cached) return this.cached;
    try {
      this.cached = fs.readFileSync(this.path, 'utf8');
      return this.cached;
    } catch (error) {
      this.logger?.warn('Не удалось прочитать AGENT_INSTRUCTIONS.md, используется встроенная версия', {
        path: this.path,
        error: error instanceof Error ? error.message : String(error),
      });
      this.cached = FALLBACK_INSTRUCTIONS;
      return this.cached;
    }
  }
}

/** Минимальная встроенная версия на случай отсутствия файла. */
const FALLBACK_INSTRUCTIONS = `# Simple AI Tracker — правила для агентов
С локальной .codegraph перед поиском исходников используй codegraph_explore или codegraph explore. Без индекса ищи исходники напрямую. По решению владельца возможны установка CodeGraph и codegraph init в этой копии.

1. Работай с задачами ТОЛЬКО через MCP-инструменты tracker_*.
2. ЗАПРЕЩЕНО искать данные задач через grep/rg/find/cat, читать tasks/*.json,
   открывать data/tracker.db или обращаться к REST API напрямую.
3. Каждая задача начинается с tracker_get_task: он отдаёт контекст, связи,
   план и историю решений.
4. Вопросы пользователю — только через tracker_ask_questions (статус questions).
5. План — только через tracker_attach_plan (markdown), реализация строго по плану.
6. После реализации — статус testing, тесты, затем review.
7. В done переводит только пользователь.
8. Любое уточнение пользователя — tracker_record_clarification, затем перечитай
   план и при необходимости приложи новую версию плана.
9. Если в репозитории есть несохранённые изменения — не падай с ошибкой: предложи
   сохранить их в отдельный файл патча, выполни задачу и попробуй восстановить
   патч после работы, чтобы не стопорить процесс.
`;
