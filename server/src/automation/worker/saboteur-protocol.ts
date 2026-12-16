import { TaskEnvironment } from '../runners/task-environment.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  CheckCommand,
  SaboteurAttackScenario,
  SaboteurProtectedTest,
} from '../../../../shared/automation/contracts.js';
import { checkFingerprint } from '../check-evidence.js';
import { ProcessExecutionError, ProcessExecutor } from '../runners/process-executor.js';
import {
  assertTestWritableTarget,
  isTestWritableRelativePath,
  normalizeRelativePath,
  parseGitStatusPorcelainZ,
  type GitStatusPorcelainEntry,
} from './test-writable-path.js';

export interface SaboteurTypecheckDiagnostic {
  file?: string;
  line?: number;
  message: string;
}

export interface SaboteurTypecheckReport {
  attemptId: string;
  checkedFiles: string[];
  diagnostics?: SaboteurTypecheckDiagnostic[];
}

export interface SaboteurExecutedTest {
  file: string;
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  kind?: 'assertion' | 'load_error' | 'runtime_error';
  expected?: string;
  actual?: string;
  error?: string;
}

export interface SaboteurTestRunReport {
  attemptId: string;
  tests: SaboteurExecutedTest[];
}

export interface SaboteurTypecheckResult {
  ok: boolean;
  repairable: boolean;
  blocked: boolean;
  reason?: string;
  diagnosticsText?: string;
  checkedFiles: string[];
}

export interface SaboteurTestRunResult {
  ok: boolean;
  blocked: boolean;
  reason?: string;
  tests: SaboteurExecutedTest[];
  passedTests: SaboteurExecutedTest[];
  assertionFailures: SaboteurExecutedTest[];
  infraFailures: SaboteurExecutedTest[];
}

export interface SaboteurSandbox {
  sandboxDir: string;
  runtimeDir: string;
  baselineHead: string;
  baselineStatusRaw: string;
  cleanup: () => Promise<void>;
}

export interface SaboteurTransferResult {
  ok: boolean;
  files: string[];
  deletedFiles: string[];
  violations: string[];
}

export interface SaboteurBlindProjection {
  id: string;
  title: string;
  description: string;
  answeredQuestions: { id?: number | string; question: string; answer: string; answeredAt?: string }[];
  criteria: { id: string; requirement: string; method?: string }[];
  repairDiagnostic?: string;
}

export function expandSaboteurCommand(command: CheckCommand, files: readonly string[]): CheckCommand {
  const args: string[] = [];
  for (const arg of command.args) {
    if (arg === '{files}') {
      args.push(...files);
    } else {
      args.push(arg);
    }
  }
  return { command: command.command, args };
}

export function saboteurCommandFingerprint(typecheck: CheckCommand, testRun: CheckCommand): string {
  return checkFingerprint([typecheck, testRun]);
}

export async function sha256File(root: string, relativePath: string): Promise<string | null> {
  const normalized = normalizeRelativePath(relativePath);
  if (!normalized) return null;
  const full = path.join(root, normalized);
  try {
    const stat = await fs.lstat(full);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const content = await fs.readFile(full);
    return createHash('sha256').update(content).digest('hex');
  } catch {
    return null;
  }
}

export async function verifyProtectedTestsIntegrity(
  worktree: string,
  protectedTests: readonly SaboteurProtectedTest[],
): Promise<{ ok: boolean; violations: string[] }> {
  const violations: string[] = [];
  for (const item of protectedTests) {
    const currentHash = await sha256File(worktree, item.file);
    if (!currentHash) {
      violations.push(`Защищённый тест Диверсанта удалён или недоступен: ${item.file}`);
    } else if (currentHash !== item.sha256) {
      violations.push(`Защищённый тест Диверсанта изменён разработчиком: ${item.file}`);
    }
  }
  return { ok: violations.length === 0, violations };
}

/**
 * Builds a strict whitelist-only blind input projection for Saboteur.
 * Excludes Developer summary, plans, comments, partialCheckpoint, previousStage, and progressNotes.
 */
export function buildSaboteurBlindProjection(
  task: Record<string, unknown>,
  preparedTask?: { criteria?: { id: string; requirement: string; method?: string }[] },
  repairDiagnostic?: string,
): SaboteurBlindProjection {
  const rawQuestions = (task.questions as { answered?: unknown[] } | undefined)?.answered;
  const answeredQuestions = Array.isArray(rawQuestions)
    ? rawQuestions
      .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === 'object'))
      .map(q => ({
        ...(q.id !== undefined ? { id: q.id as number | string } : {}),
        question: typeof q.question === 'string' ? q.question : '',
        answer: typeof q.answer === 'string' ? q.answer : '',
        ...(typeof q.answeredAt === 'string' ? { answeredAt: q.answeredAt } : {}),
      }))
      .filter(q => q.question && q.answer)
    : [];

  const criteria = Array.isArray(preparedTask?.criteria)
    ? preparedTask!.criteria.map(c => ({
      id: String(c.id),
      requirement: String(c.requirement),
      ...(c.method ? { method: String(c.method) } : {}),
    }))
    : [];

  return {
    id: typeof task.id === 'string' ? task.id : '',
    title: typeof task.title === 'string' ? task.title : '',
    description: typeof task.description === 'string' ? task.description : '',
    answeredQuestions,
    criteria,
    ...(repairDiagnostic ? { repairDiagnostic } : {}),
  };
}

/**
 * Creates a disposable copy of the current worktree for Saboteur execution so neither
 * native CLIs nor executed tests can mutate the main run worktree directly.
 */
export async function createSaboteurSandbox(
  sourceWorktree: string,
  tempBaseDir: string,
  executor: ProcessExecutor,
  signal: AbortSignal,
): Promise<SaboteurSandbox> {
  const id = randomUUID().slice(0, 12);
  const sandboxRoot = path.join(tempBaseDir, `sat-saboteur-${id}`);
  const sandboxDir = path.join(sandboxRoot, 'repo');
  const runtimeDir = path.join(sandboxRoot, 'runtime');
  await fs.mkdir(sandboxDir, { recursive: true });
  await fs.mkdir(runtimeDir, { recursive: true });

  await fs.cp(sourceWorktree, sandboxDir, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => {
      const rel = path.relative(sourceWorktree, src);
      if (!rel) return true;
      const top = rel.split(/[\\/]/)[0];
      return top !== '.sat' && top !== 'node_modules';
    },
  });

  const baselineHead = (await executor.run({
    command: 'git',
    args: ['rev-parse', 'HEAD'],
    cwd: sandboxDir,
    signal,
  })).trim();

  const baselineStatusRaw = await executor.run({
    command: 'git',
    args: ['status', '--porcelain=v1', '-z', '-uall'],
    cwd: sandboxDir,
    signal,
  });

  return {
    sandboxDir,
    runtimeDir,
    baselineHead,
    baselineStatusRaw,
    cleanup: async () => {
      await fs.rm(sandboxRoot, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

function statusEntryKey(entry: GitStatusPorcelainEntry): string {
  return `${entry.xy}\t${entry.path}\t${entry.origPath ?? ''}`;
}

/**
 * Verifies that Saboteur only created/modified allowed TEST_WRITABLE regular files inside
 * the disposable sandbox without touching HEAD, git index, symlinks, or non-test files,
 * and selectively transfers only verified test files to `targetWorktree`.
 */
export async function inspectAndTransferSaboteurChanges(
  sandbox: SaboteurSandbox,
  targetWorktree: string,
  executor: ProcessExecutor,
  signal: AbortSignal,
): Promise<SaboteurTransferResult> {
  const violations: string[] = [];
  const currentHead = (await executor.run({
    command: 'git',
    args: ['rev-parse', 'HEAD'],
    cwd: sandbox.sandboxDir,
    signal,
  })).trim();
  if (currentHead !== sandbox.baselineHead) {
    violations.push(`Диверсант изменил HEAD (${sandbox.baselineHead.slice(0, 8)} → ${currentHead.slice(0, 8)}).`);
  }

  const currentStatusRaw = await executor.run({
    command: 'git',
    args: ['status', '--porcelain=v1', '-z', '-uall'],
    cwd: sandbox.sandboxDir,
    signal,
  });

  const baselineEntries = parseGitStatusPorcelainZ(sandbox.baselineStatusRaw);
  const baselineKeys = new Set(baselineEntries.map(statusEntryKey));
  const currentEntries = parseGitStatusPorcelainZ(currentStatusRaw);

  // Detect if baseline entries were altered/removed from index
  const currentKeys = new Set(currentEntries.map(statusEntryKey));
  for (const baseEntry of baselineEntries) {
    if (!currentKeys.has(statusEntryKey(baseEntry))) {
      violations.push(`Изменено исходное состояние файла/индекса: ${baseEntry.path}`);
    }
  }

  const candidateFiles = new Set<string>();
  const deletedFiles = new Set<string>();

  for (const entry of currentEntries) {
    if (baselineKeys.has(statusEntryKey(entry))) continue;

    // Index modifications (staged changes, renames, deletions) are forbidden for Saboteur
    if (entry.indexStatus !== ' ' && entry.indexStatus !== '?') {
      violations.push(`Запрещённая модификация Git-индекса (${entry.xy}): ${entry.path}`);
      continue;
    }

    if (entry.origPath && !isTestWritableRelativePath(entry.origPath)) {
      violations.push(`Запрещённый исходный путь при переименовании: ${entry.origPath}`);
      continue;
    }

    const normalized = normalizeRelativePath(entry.path);
    if (!normalized || !isTestWritableRelativePath(normalized)) {
      violations.push(`Запрещённая правка не-тестового файла: ${entry.path}`);
      continue;
    }

    if (entry.worktreeStatus === 'D') {
      deletedFiles.add(normalized);
      continue;
    }

    try {
      await assertTestWritableTarget(sandbox.sandboxDir, normalized, { allowMissing: false });
      candidateFiles.add(normalized);
    } catch (error) {
      violations.push(error instanceof Error ? error.message : String(error));
    }
  }

  if (violations.length > 0) {
    return { ok: false, files: [], deletedFiles: [], violations };
  }

  const files = [...candidateFiles].sort();
  for (const rel of files) {
    const src = await assertTestWritableTarget(sandbox.sandboxDir, rel, { allowMissing: false });
    const dst = await assertTestWritableTarget(targetWorktree, rel, { allowMissing: true });
    const content = await fs.readFile(src.absolutePath);
    await fs.mkdir(path.dirname(dst.absolutePath), { recursive: true });
    await fs.writeFile(dst.absolutePath, content);
  }

  return { ok: true, files, deletedFiles: [...deletedFiles].sort(), violations: [] };
}

async function readJsonReport<T>(reportPath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(reportPath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function runSaboteurTypecheck(
  command: CheckCommand,
  files: readonly string[],
  cwd: string,
  runtimeDir: string,
  executor: ProcessExecutor,
  signal: AbortSignal,
): Promise<SaboteurTypecheckResult> {
  const attemptId = randomUUID();
  const reportPath = path.join(runtimeDir, `typecheck-${attemptId}.json`);
  const expanded = expandSaboteurCommand(command, files);
  const env = TaskEnvironment.forCommand(expanded.command, undefined, { extras: {
    SAT_SABOTEUR_REPORT_PATH: reportPath,
    SAT_SABOTEUR_ATTEMPT_ID: attemptId,
  } });

  let exitCode = 0;
  let outputText = '';
  try {
    outputText = await executor.run({ ...expanded, cwd, env, signal });
  } catch (error) {
    if (!(error instanceof ProcessExecutionError)) throw error;
    exitCode = error.exitCode ?? 1;
    outputText = `${error.stdout}\n${error.stderr}`.trim();
  }

  const report = await readJsonReport<SaboteurTypecheckReport>(reportPath);
  if (!report || report.attemptId !== attemptId || !Array.isArray(report.checkedFiles)) {
    return {
      ok: false,
      repairable: false,
      blocked: true,
      reason: `Отчёт типизации Диверсанта отсутствует или устарел (ожидался attemptId=${attemptId}).`,
      diagnosticsText: outputText.slice(-4000),
      checkedFiles: [],
    };
  }

  const checkedSet = new Set(
    report.checkedFiles.map(f => normalizeRelativePath(f)).filter((f): f is string => Boolean(f)),
  );
  const normalizedSelected = files.map(f => normalizeRelativePath(f) ?? f);
  const uncovered = normalizedSelected.filter(f => !checkedSet.has(f));

  if (exitCode === 0) {
    if (uncovered.length > 0) {
      return {
        ok: false,
        repairable: false,
        blocked: true,
        reason: `Команда типизации не охватила выбранные тесты: ${uncovered.join(', ')}.`,
        checkedFiles: [...checkedSet],
      };
    }
    return { ok: true, repairable: false, blocked: false, checkedFiles: [...checkedSet] };
  }

  const diagnostics = Array.isArray(report.diagnostics) ? report.diagnostics : [];
  const selectedSet = new Set(normalizedSelected);
  const testDiagnostics = diagnostics.filter(d => {
    const norm = d.file ? normalizeRelativePath(d.file) : null;
    return Boolean(norm && selectedSet.has(norm));
  });

  if (testDiagnostics.length > 0) {
    const formatted = testDiagnostics
      .map(d => `${d.file}${d.line ? `:${d.line}` : ''}: ${d.message}`)
      .join('\n');
    return {
      ok: false,
      repairable: true,
      blocked: false,
      reason: 'Тест Диверсанта не прошёл проверку типов.',
      diagnosticsText: formatted,
      checkedFiles: [...checkedSet],
    };
  }

  return {
    ok: false,
    repairable: false,
    blocked: true,
    reason: 'Проверка типов завершилась ошибкой вне файлов Диверсанта или сбоем команды.',
    diagnosticsText: (diagnostics.map(d => `${d.file ?? '<project>'}: ${d.message}`).join('\n') || outputText).slice(-4000),
    checkedFiles: [...checkedSet],
  };
}

export async function runSaboteurTests(
  command: CheckCommand,
  files: readonly string[],
  cwd: string,
  runtimeDir: string,
  executor: ProcessExecutor,
  signal: AbortSignal,
): Promise<SaboteurTestRunResult> {
  const attemptId = randomUUID();
  const reportPath = path.join(runtimeDir, `testrun-${attemptId}.json`);
  const expanded = expandSaboteurCommand(command, files);
  const env = TaskEnvironment.forCommand(expanded.command, undefined, { extras: {
    SAT_SABOTEUR_REPORT_PATH: reportPath,
    SAT_SABOTEUR_ATTEMPT_ID: attemptId,
  } });

  let exitCode = 0;
  let outputText = '';
  try {
    outputText = await executor.run({ ...expanded, cwd, env, signal });
  } catch (error) {
    if (!(error instanceof ProcessExecutionError)) throw error;
    exitCode = error.exitCode ?? 1;
    outputText = `${error.stdout}\n${error.stderr}`.trim();
  }

  const report = await readJsonReport<SaboteurTestRunReport>(reportPath);
  if (!report || report.attemptId !== attemptId || !Array.isArray(report.tests)) {
    return {
      ok: false,
      blocked: true,
      reason: `Отчёт исполнения тестов Диверсанта отсутствует или устарел (ожидался attemptId=${attemptId}). ${outputText.slice(-500)}`.trim(),
      tests: [],
      passedTests: [],
      assertionFailures: [],
      infraFailures: [],
    };
  }

  const normalizedTests: SaboteurExecutedTest[] = report.tests
    .filter(t => t && typeof t.file === 'string' && typeof t.name === 'string')
    .map(t => ({
      ...t,
      file: normalizeRelativePath(t.file) ?? t.file.replace(/\\/g, '/'),
    }));

  const normalizedSelected = files.map(f => normalizeRelativePath(f) ?? f);
  const executedByFile = new Map<string, SaboteurExecutedTest[]>();
  for (const t of normalizedTests) {
    if (t.status === 'passed' || t.status === 'failed') {
      const list = executedByFile.get(t.file) ?? [];
      list.push(t);
      executedByFile.set(t.file, list);
    }
  }

  const missingExecution = normalizedSelected.filter(f => !(executedByFile.get(f)?.length));
  if (missingExecution.length > 0) {
    return {
      ok: false,
      blocked: true,
      reason: `Не подтверждено фактическое исполнение тестов (0 запусков или только skip) для файлов: ${missingExecution.join(', ')}.`,
      tests: normalizedTests,
      passedTests: normalizedTests.filter(t => t.status === 'passed'),
      assertionFailures: [],
      infraFailures: [],
    };
  }

  const passedTests = normalizedTests.filter(t => t.status === 'passed');
  const failedTests = normalizedTests.filter(t => t.status === 'failed');
  const infraFailures = failedTests.filter(t => t.kind === 'load_error' || t.kind === 'runtime_error');
  const assertionFailures = failedTests.filter(t => t.kind !== 'load_error' && t.kind !== 'runtime_error');

  if (exitCode !== 0 && failedTests.length === 0) {
    return {
      ok: false,
      blocked: true,
      reason: `Команда запуска тестов завершилась с кодом ${exitCode} без зафиксированных падений тестов.`,
      tests: normalizedTests,
      passedTests,
      assertionFailures,
      infraFailures,
    };
  }

  if (infraFailures.length > 0) {
    return {
      ok: false,
      blocked: true,
      reason: `Сбой загрузки/исполнения теста Диверсанта: ${infraFailures.map(f => `${f.file} (${f.name}): ${f.error ?? f.kind}`).join('; ')}`,
      tests: normalizedTests,
      passedTests,
      assertionFailures,
      infraFailures,
    };
  }

  return {
    ok: assertionFailures.length === 0 && exitCode === 0,
    blocked: false,
    tests: normalizedTests,
    passedTests,
    assertionFailures,
    infraFailures,
  };
}

export function formatSaboteurReportMarkdown(attacks: readonly SaboteurAttackScenario[]): string {
  if (!attacks.length) return '';
  const lines = ['### Отчёт Диверсанта (проверенные атаки)'];
  for (const a of attacks) {
    const badge = a.outcome === 'fixed'
      ? 'ИСПРАВЛЕНО'
      : a.outcome === 'passed'
        ? 'ВЫДЕРЖАНО'
        : a.outcome === 'failed'
          ? 'ПРОБИТО (RED)'
          : a.outcome === 'question'
            ? 'СЕРАЯ ЗОНА'
            : 'BLOCKED';
    const shaInfo = a.redSha && a.greenSha
      ? ` [red ${a.redSha.slice(0, 8)} → green ${a.greenSha.slice(0, 8)}]`
      : a.redSha
        ? ` [red ${a.redSha.slice(0, 8)}]`
        : a.greenSha
          ? ` [sha ${a.greenSha.slice(0, 8)}]`
          : '';
    const ac = a.criterionId ? ` (${a.criterionId})` : '';
    lines.push(`- **[${badge}]** \`${a.file}\` :: ${a.testName}${ac}${shaInfo} — ${a.expectation}${a.details ? ` (${a.details})` : ''}`);
  }
  return lines.join('\n');
}
