import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentRun } from '../../../../shared/automation/contracts.js';
import { validateMap, type CodeMapDraft, type CodeMap } from '../../../../shared/automation/code-map.js';
import { ProcessExecutor } from '../runners/process-executor.js';

type Git = (args: string[], cwd?: string) => Promise<string>;

async function readSource(cwd: string, file: string) {
  const full = path.resolve(cwd, file);
  if (!full.startsWith(path.resolve(cwd) + path.sep) || await fs.realpath(full) !== full) throw new Error('Недопустимый путь в карте кода.');
  const stat = await fs.stat(full);
  if (!stat.isFile() || stat.size > 4_000_000) throw new Error('Нужен исходный файл до 4 МБ: ' + file);
  const source = await fs.readFile(full, 'utf8');
  if (source.includes('\0')) throw new Error('Ожидался текстовый исходник: ' + file);
  return { lines: source.split(/\r?\n/), digest: createHash('sha256').update(source).digest('hex') };
}

export async function verifySources(draft: CodeMapDraft, run: AgentRun, cwd: string, sha: string, git: Git,
  signal: AbortSignal, executor = new ProcessExecutor()): Promise<CodeMap> {
  validateMap(draft, run);
  const files = [...new Set(draft.references.map(r => r.file))];
  const tracked = new Set((await git(['--literal-pathspecs', 'ls-files', '-z', '--', ...files], cwd)).split('\0'));
  const index = await fs.lstat(path.join(cwd, '.codegraph')).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    return undefined;
  });
  if (index && (!index.isDirectory() || index.isSymbolicLink())) throw new Error('Некорректный индекс CodeGraph.');
  const references: CodeMap['references'] = [];
  const found = new Set<string>();
  if (index) {
    const primary = draft.references.filter(r => r.kind === 'entry' || r.kind === 'change');
    const query = primary.map(r => r.file + ' ' + r.symbol).join(' ');
    const output = await executor.run({ command: 'codegraph', args: ['explore', '--path', cwd, '--max-files', '32', query],
      cwd, signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]), maxOutputChars: 1000000 });
    for (const match of output.matchAll(/^\*\*\x60([^\x60]+)\x60\*\*/gm)) found.add(match[1].replaceAll('\\', '/'));
    if (!primary.some(r => found.has(r.file))) throw new Error('CodeGraph не подтвердил ни одной основной точки изменения. Уточните файлы и символы.');
  }
  for (const file of files) {
    if (!tracked.has(file)) throw new Error('Нет отслеживаемого файла ' + file);
    const { lines, digest } = await readSource(cwd, file);
    for (const r of draft.references.filter(r => r.file === file)) {
      const line = lines.findIndex(value => value.includes(r.symbol)) + 1;
      if (!line) throw new Error('В файле ' + file + ' не найдено: ' + r.symbol);
      if (lines.some((value, index) => index + 1 !== line && value.includes(r.symbol))) {
        throw new Error('Неоднозначная ссылка в ' + file + '. Укажите уникальный фрагмент строки: ' + r.symbol);
      }
      references.push({ file, symbol: r.symbol, kind: r.kind, reason: r.reason, line, digest, indexed: found.has(file) });
    }
  }
  return { references, sha, skills: draft.skills.map(({ id, reason }) => ({ id, reason })) };
}

export async function checkSourceDrift(map: CodeMap, cwd: string) {
  const changed: string[] = [];
  for (const file of new Set(map.references.map(r => r.file))) {
    const { digest } = await readSource(cwd, file);
    if (map.references.some(r => r.file === file && r.digest !== digest)) changed.push(file);
  }
  return changed;
}
