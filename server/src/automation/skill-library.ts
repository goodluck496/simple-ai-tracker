import { randomUUID } from 'node:crypto';
import { SKILL_LIMITS, skillProvenance, type LibrarySkill, type SkillBinding, type SkillReference, type SkillSummary } from '../../../shared/automation/skills.js';
import type { SqlDatabase } from '../db/sql-database.js';
import type { Repositories } from '../domain/ports.js';
import { TrackerError } from '../core/errors.js';

const STARTER_SKILLS: LibrarySkill[] = [
  { id: 'regression-tests', version: 1, name: 'Проверка исправления', description: 'При исправлении ошибки или изменении наблюдаемого поведения.', origin: 'builtin',
    content: 'Выбери уровень теста, на котором воспроизводится дефект. Зафиксируй ожидаемый результат. Для исправления подтверди, что тест обнаруживает исходную ошибку и проходит с правкой. Укажи тест и проверенное требование в отчёте.' },
  { id: 'browser-acceptance', version: 1, name: 'Приёмка интерфейса в Playwright', description: 'Когда критерий требует взаимодействия с работающим интерфейсом.', origin: 'builtin',
    content: 'Открой предоставленный воркером URL или запусти настроенный e2e-сценарий. Выполни действие пользователя и проверь наблюдаемый результат. Для визуального критерия открой нужное состояние на требуемом размере экрана, просмотри его и сохрани PNG в .sat/screenshots/. При расхождении укажи шаги, ожидаемый и фактический результат.' },
  { id: 'manage-repo-patch', version: 1, name: 'Сохранение и восстановление патчей репозитория', description: 'При наличии незакоммиченных изменений в репозитории перед началом работы или после завершения задачи.', origin: 'builtin',
    content: 'Перед взятием задачи проверь рабочую копию через scripts/manage-patch.mjs check. При наличии изменений вызови scripts/manage-patch.mjs save для создания патча и очистки дерева. Если скрипт отсутствует, предложи пользователю создать его или выгрузить патч средствами Git. После реализации и коммита задачи вызови scripts/manage-patch.mjs restore для восстановления патча. При конфликтах сохрани файл патча и уведоми пользователя.' },
];
const INDEX = 'agent_skill_library_index';

const AUTORUN_METADATA_KEYS = new Set([
  'hooks', 'hook', 'onload', 'oninstall', 'onstart', 'onactivate',
  'postinstall', 'preinstall', 'autorun', 'autoexecute', 'shell',
  'exec', 'command', 'commands', 'run', 'script', 'scripts',
  'setupcommand', 'initcommand', 'bootstrap',
]);

const SHELL_COMMAND_PATTERNS: readonly RegExp[] = [
  /\b(?:bash|sh|zsh|dash|fish|pwsh|powershell(?:\.exe)?|cmd(?:\.exe)?)\s+(?:-c|-lc|\/c|-command|-encodedcommand|-enc)\b/i,
  /\b(?:curl|wget|iwr|invoke-webrequest)\b[^|\r\n]*\|\s*(?:sh|bash|zsh|pwsh|powershell|node|python3?|iex)\b/i,
  /\b(?:invoke-expression|iex)\b\s+/i,
  /\$\([^)]+\)/,
  /\b(?:curl|wget|npx|npm\s+(?:exec|run|install|i)|pnpm\s+(?:dlx|exec|run)|yarn\s+(?:dlx|run)|node\s+-e|python3?\s+-c|rm\s+-rf|chmod\s+\+x|git\s+(?:push|clone|config)|certutil|bitsadmin)\b/i,
  /(?:^|[\r\n;])\s*(?:eval|exec)\s+['"`a-zA-Z0-9_./$-]/i,
];

function normalizeMetadataKey(raw: string): string {
  return raw.trim().replace(/^['"]|['"]$/g, '').toLowerCase().replace(/[-_\s]/g, '');
}

function parseFrontMatterEntries(frontMatter: string): { key: string; value: string }[] {
  const entries: { key: string; value: string }[] = [];
  const lines = frontMatter.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const match = /^(\s*)(?:-\s+)?([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const indent = match[1].length;
    const key = normalizeMetadataKey(match[2]);
    let value = match[3].trim();
    if (/^[|>][+-]?$/.test(value) || value === '') {
      const collected: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const next = lines[j];
        if (!next.trim()) { j++; continue; }
        const nextIndent = next.match(/^(\s*)/)?.[1].length ?? 0;
        if (nextIndent <= indent) break;
        collected.push(next.trim());
        j++;
      }
      value = collected.join('\n').trim();
    }
    entries.push({ key, value });
  }
  return entries;
}

function stripVisibleCode(markdown: string): string {
  // Replace fenced code blocks and inline code spans with spaces while preserving line structure.
  let masked = markdown.replace(/(^|\r?\n)([ \t]{0,3})(`{3,}|~{3,})[^\r\n]*[\r\n][\s\S]*?(?:\r?\n\2\3[ \t]*(?=\r?\n|$)|$)/g, match => match.replace(/[^\r\n]/g, ' '));
  masked = masked.replace(/(`+)([^\r\n`]|(?<!`)(?!\1)`)*?\1/g, match => ' '.repeat(match.length));
  return masked;
}

function containsShellCommand(fragment: string): boolean {
  const cleaned = fragment.replace(/[\u200B-\u200D\uFEFF\u202A-\u202E\u2066-\u2069]/g, '');
  return SHELL_COMMAND_PATTERNS.some(pattern => pattern.test(cleaned));
}

function extractHiddenMarkdownFragments(markdown: string): { kind: 'script' | 'hidden'; text: string }[] {
  const fragments: { kind: 'script' | 'hidden'; text: string }[] = [];
  const body = stripVisibleCode(markdown);

  // 1. HTML comments: <!-- ... -->
  for (const match of body.matchAll(/<!--([\s\S]*?)-->/g)) {
    fragments.push({ kind: 'hidden', text: match[1] });
  }

  // 2. <script> blocks (always rejected if non-empty or has src)
  for (const match of body.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/i.test(match[1]) || match[2].trim().length > 0) {
      fragments.push({ kind: 'script', text: match[0] });
    }
  }

  // 3. <template> and <noscript> blocks
  for (const match of body.matchAll(/<(template|noscript)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    fragments.push({ kind: 'hidden', text: match[2] });
  }

  // 4. Hidden HTML elements (hidden attribute, aria-hidden="true", display:none, visibility:hidden, opacity:0, font-size:0)
  const hiddenTagPattern = /<([a-z][a-z0-9-]*)\b([^>]*(?:\bhidden(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?(?=[\s>])|\baria-hidden\s*=\s*(?:"true"|'true'|true)|\bstyle\s*=\s*(?:"[^"]*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?(?:\s|;|"|$)|font-size\s*:\s*0(?:\s|;|"|$))[^"]*"|'[^']*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?(?:\s|;|'|$)|font-size\s*:\s*0(?:\s|;|'|$))[^']*'))[^>]*)>([\s\S]*?)<\/\1>/gi;
  for (const match of body.matchAll(hiddenTagPattern)) {
    fragments.push({ kind: 'hidden', text: match[3] });
  }

  // 5. Markdown reference-style comments: [//]: # (...) or [comment]: <> (...)
  for (const match of body.matchAll(/^[ \t]*\[(?:\/\/|comment)\]:\s*(?:#|<>)\s*(.+)$/gim)) {
    fragments.push({ kind: 'hidden', text: match[1] });
  }

  return fragments;
}

/** Validates skill content against metadata auto-run declarations and hidden shell commands in Markdown. */
export function validateSkillContent(content: string): void {
  const normalized = content.replace(/^\uFEFF/, '');
  const frontMatterMatch = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(normalized);
  let markdownBody = normalized;
  if (frontMatterMatch) {
    const entries = parseFrontMatterEntries(frontMatterMatch[1]);
    for (const entry of entries) {
      if (AUTORUN_METADATA_KEYS.has(entry.key) && entry.value && entry.value !== '[]' && entry.value !== '{}' && entry.value !== 'false' && entry.value !== 'null') {
        throw new TrackerError(
          'VALIDATION_FAILED',
          'Импорт навыка отклонён: в метаданных (front matter) обнаружена декларация автоматического запуска shell-команд.',
        );
      }
    }
    markdownBody = normalized.slice(frontMatterMatch[0].length);
  }

  for (const fragment of extractHiddenMarkdownFragments(markdownBody)) {
    if (fragment.kind === 'script' || containsShellCommand(fragment.text)) {
      throw new TrackerError(
        'VALIDATION_FAILED',
        'Импорт навыка отклонён: в скрытом фрагменте Markdown обнаружена инструкция запуска shell-команд.',
      );
    }
  }
}

/** Shared by the workspaces of one tracker. Queued runs reference immutable versions. */
export class SkillLibrary {
  constructor(private readonly store: () => { db: SqlDatabase; repos: Repositories }) {}

  public async list(): Promise<SkillSummary[]> {
    const stored: SkillSummary[] | null = JSON.parse((await this.store().repos.meta.get(INDEX)) ?? 'null');
    if (!stored) return STARTER_SKILLS.map(({ content, ...summary }) => summary);
    return stored.map(item => ({ ...item, ...skillProvenance(item) }));
  }

  public async read({ id, version }: SkillReference): Promise<LibrarySkill> {
    const stored = await this.store().repos.meta.get(`agent_skill:${id}:${version}`);
    if (stored) {
      const parsed = JSON.parse(stored) as LibrarySkill;
      return { ...parsed, ...skillProvenance(parsed) };
    }
    const starter = STARTER_SKILLS.find(skill => skill.id === id && skill.version === version);
    if (!starter) throw new TrackerError('SKILL_NOT_FOUND', 'Версия навыка не найдена.');
    return { ...starter, origin: 'builtin' };
  }

  public async save(input: unknown, id?: string): Promise<LibrarySkill> {
    const draft = input as Partial<LibrarySkill> | null;
    const field = (value: unknown, max: number): value is string => typeof value === 'string' && !!value.trim() && value.length <= max;
    if (!field(draft?.name, SKILL_LIMITS.name)) throw new TrackerError('VALIDATION_FAILED', `Укажите название навыка (до ${SKILL_LIMITS.name} символов).`);
    if (!field(draft?.description, SKILL_LIMITS.description)) {
      throw new TrackerError('VALIDATION_FAILED', `Укажите, когда применять навык (до ${SKILL_LIMITS.description} символов).`);
    }
    if (!field(draft?.content, SKILL_LIMITS.content)) {
      throw new TrackerError('VALIDATION_FAILED', `Добавьте инструкцию навыка (до ${SKILL_LIMITS.content} символов).`);
    }
    if (draft.sourceUrl !== undefined && (!field(draft.sourceUrl, 2048) || !URL.canParse(draft.sourceUrl)
      || new URL(draft.sourceUrl).protocol !== 'https:' || new URL(draft.sourceUrl).username || new URL(draft.sourceUrl).password)) {
      throw new TrackerError('VALIDATION_FAILED', 'Укажите HTTPS-ссылку на источник.');
    }
    validateSkillContent(draft.content);
    const name = draft.name.trim();
    const description = draft.description.trim();
    const content = draft.content;
    const draftSourceUrl = draft.sourceUrl;
    const draftVersion = draft.version;
    const { db, repos } = this.store();
    return await db.transaction(async () => {
      const index = await this.list();
      const old = index.find(skill => skill.id === id);
      if (id && !old) throw new TrackerError('SKILL_NOT_FOUND', 'Навык не найден.');
      if (old && old.version !== draftVersion) throw new TrackerError('CONFLICT', 'Навык уже изменён. Откройте актуальную версию.');
      let preservedSourceUrl = old?.sourceUrl;
      if (old && preservedSourceUrl === undefined && draftSourceUrl === undefined) {
        const previousRaw = await repos.meta.get(`agent_skill:${old.id}:${old.version}`);
        if (previousRaw) preservedSourceUrl = (JSON.parse(previousRaw) as LibrarySkill).sourceUrl;
      }
      const sourceUrl = draftSourceUrl !== undefined ? draftSourceUrl : preservedSourceUrl;
      const provenance = skillProvenance({ sourceUrl });
      const skill: LibrarySkill = {
        id: id ?? randomUUID(),
        version: (old?.version ?? 0) + 1,
        name,
        description,
        content,
        ...provenance,
      };
      const { content: _content, ...summary } = skill;
      await repos.meta.set(`agent_skill:${skill.id}:${skill.version}`, JSON.stringify(skill));
      await repos.meta.set(INDEX, JSON.stringify(old ? index.map(item => item.id === id ? summary : item) : [...index, summary]));
      return skill;
    });
  }

  public async versions(bindings: SkillBinding[]): Promise<SkillReference[]> {
    const index = await this.list();
    return bindings.map(({ skillId }) => {
      const skill = index.find(item => item.id === skillId);
      if (!skill) throw new TrackerError('VALIDATION_FAILED', 'Неизвестный навык проекта: ' + skillId);
      return { id: skill.id, version: skill.version };
    });
  }
}
