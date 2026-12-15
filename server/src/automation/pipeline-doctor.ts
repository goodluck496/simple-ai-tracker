import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentRun, ProposedFix, ModelConnection } from '../../../shared/automation/contracts.js';
import { AgentRole, ProviderKind } from '../../../shared/automation/contracts.js';
import { ProcessExecutor } from './runners/process-executor.js';
import { runFailure } from '../../../shared/automation/run-failure.js';
import { customRoleInstructions, DEFAULT_ROLE_INSTRUCTIONS } from '../../../shared/automation/team-profiles.js';

export class PipelineDoctor {
  public constructor(
    private readonly executor: ProcessExecutor = new ProcessExecutor(),
    private readonly request: typeof fetch = fetch
  ) {}

  /**
   * Diagnoses a failed run, inspects worktree changes or error output,
   * consults local Ollama or configured Doctor model when available,
   * and prepares a proposed fix with a readable explanation and Git diff.
   */
  public async diagnose(run: AgentRun, errorLogs: string[]): Promise<ProposedFix> {
    // A stale routing contract is control-flow state, not a source/dependency failure.
    if (/Requirements changed after routing/i.test(run.summary)) return {
      id: randomUUID(), title: 'Обновить маршрутизацию после уточнения требований',
      explanation: 'Описание задачи изменилось после решения роутера. Продолжение повторит роутер и последующие этапы в той же рабочей ветке. Сделанные изменения и потраченный бюджет сохраняются; старые критерии и приёмка будут пересмотрены.',
      diff: '', files: [], createdAt: new Date().toISOString(), scope: 'worktree', action: 'retry_stage',
      applyLabel: 'Обновить требования и продолжить', diagnosis: {confidence:'confirmed',evidence:[run.summary],steps:['Повторить роутер на актуальном описании задачи.', 'Пересмотреть план и критерии приёмки с учётом уточнений.', 'Продолжить в сохранённой ветке и заново проверить результат.']},
    };
    const accessEvidence = /подробности доступны у исполнителя/i.test(run.summary)
      ? run.summary + '\n' + errorLogs.slice(-3).join('\n') : run.summary;
    if (/usage limit|insufficient_quota|quota exceeded|individual quota reached|исчерпана квота провайдера|you.ve hit your|rate.limit|too many requests/i.test(accessEvidence)) return {
      id: randomUUID(), title: 'Исполнитель ограничен лимитом провайдера',
      explanation: 'Провайдер отказал в доступе к модели из-за лимита использования. Проверьте срок восстановления доступа или выберите доступный профиль для оставшихся этапов этого запуска.',
      diff:'', files:[], createdAt:new Date().toISOString(), scope:'worktree', action:'retry_stage', applyLabel:'Повторить после восстановления доступа',
      diagnosis:{confidence:'confirmed',evidence:[accessEvidence.slice(-2400)],steps:['Проверить лимит и время восстановления в аккаунте провайдера.', 'При необходимости сменить профиль текущего остановленного этапа через редактор агентов.', 'Продолжить тот же запуск после восстановления доступа; рабочая ветка сохранена.']},
    };
    const wtCwd = run.checkout?.worktreePath;
    const repoCwd = run.checkout?.repositoryRoot ?? run.settings?.repositoryPath;

    const git = async (cwd: string | undefined, args: string[]) => {
      if (!cwd) return '';
      try {
        const signal = AbortSignal.timeout(15000);
        return (await this.executor.run({ command: 'git', args, cwd, signal })).trim();
      } catch {
        return '';
      }
    };

    // 1. Gather worktree changes
    const wtDiff = await git(wtCwd, ['diff', 'HEAD']);
    const wtUntracked = (await git(wtCwd, ['ls-files', '--others', '--exclude-standard'])).split(/\r?\n/).filter(Boolean);
    const wtChangedFiles = (await git(wtCwd, ['diff', '--name-only', 'HEAD'])).split(/\r?\n/).filter(Boolean);
    const wtAllFiles = [...new Set([...wtChangedFiles, ...wtUntracked])];

    // 2. Gather repository changes
    const repoStatus = await git(repoCwd, ['status', '--porcelain']);
    const repoBranch = await git(repoCwd, ['branch', '--show-current']);
    const repoDiff = await git(repoCwd, ['diff', 'HEAD']);
    const repoUntracked = (await git(repoCwd, ['ls-files', '--others', '--exclude-standard'])).split(/\r?\n/).filter(Boolean);
    const repoChangedFiles = (await git(repoCwd, ['diff', '--name-only', 'HEAD'])).split(/\r?\n/).filter(Boolean);
    const repoAllFiles = [...new Set([...repoChangedFiles, ...repoUntracked])];

    const failureSummary = run.summary || 'Неизвестный сбой этапа конвейера';
    const recentLogs = errorLogs.slice(-20).join('\n');
    const combinedLog = `${failureSummary}\n${recentLogs}`;

    // 3. Detect known deterministic failure patterns
    const isCleanCheckoutError = /clean target checkout|dirty target|requires a clean/i.test(combinedLog) ||
      (run.settings?.mergePolicy === 'local' && Boolean(repoStatus) && !wtCwd);
    const isUncommittedChecksError = /Checks changed the tested commit|left uncommitted files/i.test(combinedLog);
    const isSandboxBlockedError = /Execution blocked|verdict["']?\s*[:=]\s*["']?blocked|taskkill.*Access denied|EPERM|EACCES|sandbox|песочниц/i.test(combinedLog);
    const isBranchError = /target branch must be checked out|not on target branch/i.test(combinedLog);
    const isBuildError = /build|compile|syntax|typescript|ts\(\d+\)/i.test(combinedLog);
    const isTestError = /test|jest|vitest|playwright|assert/i.test(combinedLog);
    const isDepError = /cannot find module|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERESOLVE|npm ERR!|missing dependenc/i.test(combinedLog);

    // Default rule-based diagnosis
    let title = 'Исправление сбоя конвейера';
    let explanation = '';
    let scope: 'worktree' | 'repository' = 'worktree';
    let action: NonNullable<ProposedFix['action']> = 'advice_only';
    let applyLabel: string | undefined;
    let files: string[] = [];
    let diff = '';

    const failure = runFailure(failureSummary)
      ?? (/подробности доступны у исполнителя/i.test(failureSummary) ? runFailure(recentLogs) : undefined);
    if (failure) {
      title = failure.title;
      explanation = `${failure.code ? `Код ошибки: ${failure.code}. ` : ''}${failure.detail}`;
      action = 'retry_stage';
    } else if (/opencode.*(?:Unexpected non-whitespace character after JSON|valid JSON verdict)/i.test(failureSummary)) {
      title = 'Повтор этапа после ошибки формата OpenCode';
      explanation = 'OpenCode завершил вызов, но воркер не смог прочитать вердикт. После обновления адаптера можно повторить текущий этап в прежней рабочей ветке.';
      action = 'retry_stage';
    } else if (isCleanCheckoutError) {
      scope = 'repository';
      action = 'commit_dirty_repo';
      title = 'Сохранение локальных файлов и подготовка репозитория';
      files = repoAllFiles.length > 0 ? repoAllFiles : ['(локальные изменения репозитория)'];
      const fileListStr = files.slice(0, 15).map(f => `  • ${f}`).join('\n');
      explanation = `Автоматическая интеграция требует чистого состояния рабочей ветки в основном репозитории.\n\nОбнаружены несохранённые или новые файлы в репозитории (${files.length} шт.):\n${fileListStr}${files.length > 15 ? '\n  • ...' : ''}\n\nПрименение авто-исправления автоматически закоммитит эти изменения как рабочий прогресс (WIP) перед запуском конвейера, чтобы освободить ветку для безопасной интеграции.`;
      if (repoDiff) {
        diff = repoDiff;
      } else if (repoUntracked.length > 0) {
        diff = repoUntracked.map(f => `+ ${f} (новый неотслеживаемый файл)`).join('\n');
      } else {
        diff = `(Несохранённые локальные файлы в рабочем репозитории: ${files.join(', ')})`;
      }
    } else if (isSandboxBlockedError) {
      scope = 'worktree';
      action = 'retry_stage';
      applyLabel = 'Проверить на хосте и продолжить';
      title = 'Ограничение среды / песочницы (blocked)';
      files = wtAllFiles.length > 0 ? wtAllFiles : [];
      const wtStat = wtCwd ? await git(wtCwd, ['diff', '--stat', 'HEAD']) : '';
      const fileListStr = files.slice(0, 15).map(f => `  • ${f}`).join('\n');
      explanation = `Этап остановлен из-за ограничения среды или песочницы (например, EPERM / Access denied / недоступность браузерной проверки).`
        + (files.length
          ? `\n\nНезакоммиченные файлы в worktree (${files.length} шт.):\n${fileListStr}${files.length > 15 ? '\n  • ...' : ''}`
          : '\n\nНезакоммиченных изменений в worktree не обнаружено.')
        + '\n\nВы можете выполнить проверки на хосте вне песочницы агента и продолжить выполнение в сохранённой рабочей ветке.';
      if (wtDiff) {
        diff = wtDiff;
      } else if (wtStat) {
        diff = wtStat;
      } else if (wtUntracked.length > 0) {
        diff = wtUntracked.map(f => `+ ${f} (новый неотслеживаемый файл)`).join('\n');
      }
    } else if (isUncommittedChecksError) {
      scope = 'worktree';
      action = 'accept_risk';
      applyLabel = 'Принять риск и продолжить';
      title = 'Неотслеживаемые файлы или артефакты после проверок';
      files = wtAllFiles.length > 0 ? wtAllFiles : ['(артефакты проверок)'];
      const fileListStr = files.slice(0, 15).map(f => `  • ${f}`).join('\n');
      explanation = `Команды проверок оставили не закоммиченные файлы (${files.length} шт.):\n${fileListStr}${files.length > 15 ? '\n  • ...' : ''}\n\nЕсли это временные артефакты тестов (кэш, логи, дампы), нажмите «Принять риск и продолжить». Файлы будут локально исключены из проверки чистоты рабочего дерева через git info/exclude (без изменения .gitignore, чтобы не блокировать доступ ИИ к ним), и конвейер продолжит выполнение.`;
      if (wtDiff) {
        diff = wtDiff;
      } else if (wtUntracked.length > 0) {
        diff = wtUntracked.map(f => `+ ${f} (неотслеживаемый артефакт проверок)`).join('\n');
      } else {
        diff = `(Файлы вне индекса git: ${files.join(', ')})`;
      }
    } else if (isBranchError) {
      scope = 'repository';
      action = 'switch_branch';
      title = `Переключение на базовую ветку ${run.settings?.baseBranch || 'main'}`;
      files = [`ветка: ${run.settings?.baseBranch || 'main'}`];
      diff = `(Текущая ветка: ${repoBranch || 'неизвестно'} -> переключение на ${run.settings?.baseBranch || 'main'})`;
      explanation = `Для автоматического слияния требуется, чтобы в основном репозитории была активна базовая ветка ${run.settings?.baseBranch || 'main'}. Применение исправления переключит активную ветку.`;
    } else if (isBuildError) {
      scope = 'worktree';
      title = 'Устранение ошибки компиляции / синтаксиса';
      explanation = `В процессе сборки или проверки возникли ошибки компиляции:\n${failureSummary}\n\nПредлагаются изменения для устранения синтаксических нестыковок и восстановления сборки.`;
      files = wtAllFiles.length > 0 ? wtAllFiles : ['(исходный код)'];
      diff = wtDiff || (wtUntracked.length > 0 ? wtUntracked.map(f => `+ ${f}`).join('\n') : '(Ошибки компиляции зафиксированы в журнале)');
    } else if (isTestError) {
      scope = 'worktree';
      title = 'Исправление упавших проверок / тестов';
      explanation = `Проверка завершилась с ошибкой:\n${failureSummary}\n\nДля исправления нужно проверить код и сценарий упавшего теста.`;
      files = wtAllFiles.length > 0 ? wtAllFiles : ['(тесты)'];
      diff = wtDiff || (wtUntracked.length > 0 ? wtUntracked.map(f => `+ ${f}`).join('\n') : '(Сбой тестовых проверок зафиксирован в журнале)');
    } else if (isDepError) {
      scope = 'worktree';
      title = 'Исправление зависимостей и конфигурации модулей';
      explanation = `Обнаружена проблема с разрешением модулей или зависимостей:\n${failureSummary}`;
      files = wtAllFiles.length > 0 ? wtAllFiles : ['package.json'];
      diff = wtDiff || '(Требуется установка или обновление зависимостей)';
    } else {
      files = wtAllFiles.length > 0 ? wtAllFiles : (repoAllFiles.length > 0 ? repoAllFiles : ['(конфигурация запуска)']);
      diff = wtDiff || (wtUntracked.length > 0 ? wtUntracked.map(f => `+ ${f}`).join('\n') : (repoDiff || '(Изменений в кодовой базе не обнаружено)'));
      explanation = `Сбой конвейера на этапе ${run.stage + 1}:\n${failureSummary}`;
    }

    // 4. Try to consult configured LLM / local Ollama model for intelligent diagnosis
    let modelBadge: string | undefined;
    const connection = this.resolveConnection(run);
    if (connection?.baseUrl && connection.kind !== ProviderKind.Native && action === 'advice_only') {
      const model = this.resolveModel(run, connection);
      try {
        const aiAdvice = await this.consultModel(
          connection,
          model,
          run,
          recentLogs,
          repoStatus,
          repoAllFiles,
          wtDiff,
          wtAllFiles
        );

        if (aiAdvice) {
          modelBadge = `${connection.label || connection.id} (${model})`;
          if (aiAdvice.title) title = aiAdvice.title;
          if (aiAdvice.explanation) explanation = aiAdvice.explanation;
        }
      } catch {
        // Graceful fallback to rule-based diagnosis on connection timeout or offline host
      }
    }

    const known = !!failure || isCleanCheckoutError || isUncommittedChecksError || isBranchError || isBuildError || isTestError || isDepError;
    return {
      diagnosis: {confidence: failure || isCleanCheckoutError || isUncommittedChecksError || isBranchError ? 'confirmed' : known || modelBadge ? 'hypothesis' : 'unknown',
        evidence: [failureSummary.slice(0,2400)],
        steps: failure ? ['Устранить указанное ограничение среды или выбрать доступный профиль модели.', 'Повторить этап в сохранённой рабочей ветке.']
          : isUncommittedChecksError ? ['Просмотреть список не закоммиченных файлов и артефактов проверок.', 'Нажать «Принять риск и продолжить», чтобы локально исключить их через git info/exclude (без изменения .gitignore) и продолжить конвейер.']
          : isBuildError || isTestError || isDepError ? ['Открыть диагностику конкретной команды и проверить ожидаемый и фактический результат.', 'Исправить подтверждённую причину в рабочей ветке.', 'Повторить упавшую проверку, затем обязательные проверки проекта.']
          : isCleanCheckoutError || isBranchError ? ['Проверить состояние и ветку основного репозитория.', 'Применить показанное действие только после просмотра изменений.']
          : ['Причина не установлена: открыть stderr и последнее событие исполнителя.', 'Проверить доступность CLI, модели и проектных инструментов.', 'После установления причины выбрать восстановление или смену профиля.']},
      id: randomUUID(),
      title: !known && !modelBadge ? 'Причина сбоя не установлена' : title,
      explanation,
      diff: action === 'advice_only' ? '' : diff,
      files,
      scope,
      action,
      ...(applyLabel ? { applyLabel } : {}),
      ...(modelBadge ? { model: modelBadge } : {}),
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * Applies the proposed fix by committing changes into the task worktree or main repository.
   */
  public async apply(run: AgentRun, fix: ProposedFix): Promise<void> {
    if (fix.action !== 'commit_dirty_repo' && fix.action !== 'switch_branch' && fix.action !== 'accept_risk') throw new Error('Готового патча для применения нет.');
    if (fix.action === 'accept_risk') {
      const wtCwd = run.checkout?.worktreePath;
      if (!wtCwd || !fs.existsSync(wtCwd)) throw new Error('Рабочая копия задачи недоступна.');
      const signal = AbortSignal.timeout(30000);
      const git = (args: string[]) => this.executor.run({ command: 'git', args, cwd: wtCwd, signal });
      const excludeRel = (await git(['rev-parse', '--git-path', 'info/exclude'])).trim();
      const excludePath = path.resolve(wtCwd, excludeRel);
      await fs.promises.mkdir(path.dirname(excludePath), { recursive: true });
      let currentExclusions = '';
      try { currentExclusions = await fs.promises.readFile(excludePath, 'utf8'); } catch {}
      const existingLines = new Set(currentExclusions.split(/\r?\n/).map(l => l.trim()));
      const untrackedRaw = await git(['ls-files', '--others', '--exclude-standard', '-z', '--', '.', ':!.sat']);
      const untracked = untrackedRaw.split('\0').filter(Boolean);
      const allFiles = [...new Set([...(fix.files || []), ...untracked])];
      const toAdd: string[] = [];
      for (const file of allFiles) {
        const normalized = file.replace(/\\/g, '/');
        if (normalized && !existingLines.has(normalized) && !existingLines.has(`/${normalized}`)) {
          toAdd.push(`/${normalized}`);
        }
      }
      if (toAdd.length) {
        await fs.promises.appendFile(excludePath, '\n# SAT accepted check artifacts\n' + toAdd.join('\n') + '\n', 'utf8');
      }
      const trackedMod = (await git(['diff', 'HEAD', '--name-only'])).trim();
      if (trackedMod) {
        await git(['checkout', '--', '.']);
      }
      return;
    }
    const cwd = run.checkout?.repositoryRoot ?? run.settings.repositoryPath;
    if (!fs.existsSync(cwd)) throw new Error('Серверу недоступен репозиторий воркера. Выполните действие на машине воркера.');
    const signal = AbortSignal.timeout(30000);
    const git = (args: string[]) => this.executor.run({ command: 'git', args, cwd, signal });
    if (fix.action === 'switch_branch') {
      if ((await git(['status', '--porcelain'])).trim()) throw new Error('Сохраните локальные изменения перед переключением ветки.');
      await git(['checkout', run.settings.baseBranch]);
      return;
    }
    const status = (await git(['status', '--porcelain'])).trim();
    if (!status) return;
    const diff = (await git(['diff', 'HEAD'])).trim();
    const untracked = (await git(['ls-files', '--others', '--exclude-standard'])).trim();
    if (untracked || diff !== fix.diff) throw new Error('Состав изменений отличается от показанного. Сохраните изменения вручную.');
    await git(['commit', '-a', '-m', `[#${run.taskId}] - WIP: сохранение локальных изменений перед запуском конвейера`]);
  }

  /**
   * Discards the proposed fix by resetting modified and untracked files.
   */
  private resolveBaseUrl(rawBase: string): string {
    const base = rawBase.replace(/\/$/, '');
    try {
      if (fs.existsSync('/.dockerenv')) {
        return base.replace(/\b(localhost|127\.0\.0\.1)\b/g, 'host.docker.internal');
      }
    } catch {
      // ignore
    }
    return base;
  }

  private resolveConnection(run: AgentRun): ModelConnection | undefined {
    const connections = run.settings?.connections || [];
    // 1. Doctor agent profile connection
    if (run.settings?.doctorAgent?.connectionId) {
      const matched = connections.find(c => c.id === run.settings.doctorAgent!.connectionId);
      if (matched) return matched;
    }
    // 2. Explicit doctorConnectionId if set
    if (run.settings?.doctorConnectionId) {
      const matched = connections.find(c => c.id === run.settings.doctorConnectionId);
      if (matched) return matched;
    }
    // 3. Local model or Ollama
    const local = connections.find(c => c.isLocal || c.kind === ProviderKind.Ollama);
    if (local) return local;
    // 4. Any API connection with baseUrl
    return connections.find(c => Boolean(c.baseUrl));
  }

  private resolveModel(run: AgentRun, connection: ModelConnection): string {
    if (run.settings?.doctorAgent?.model?.trim()) {
      return run.settings.doctorAgent.model.trim();
    }
    if (run.settings?.doctorModel?.trim()) {
      return run.settings.doctorModel.trim();
    }
    const agentUsingConn = run.settings?.agents?.find(a => a.connectionId === connection.id && a.model?.trim());
    if (agentUsingConn?.model) {
      return agentUsingConn.model.trim();
    }
    return 'qwen2.5-coder:latest';
  }

  private resolveInstructions(run: AgentRun): string {
    const custom = customRoleInstructions(AgentRole.Doctor, run.settings?.doctorAgent?.instructions ?? '');
    return [DEFAULT_ROLE_INSTRUCTIONS[AgentRole.Doctor], custom].filter(Boolean).join('\n\n');
  }

  private async consultModel(
    connection: ModelConnection,
    model: string,
    run: AgentRun,
    errorContext: string,
    repoStatus: string,
    repoFiles: string[],
    worktreeDiff: string,
    worktreeFiles: string[]
  ): Promise<{ title?: string; explanation?: string; scope?: 'worktree' | 'repository'; action?: 'commit_dirty_repo' | 'patch_code' | 'switch_branch' | 'retry_stage' | 'accept_risk' } | null> {
    const rawBase = connection.baseUrl?.replace(/\/$/, '');
    if (!rawBase) return null;
    const base = this.resolveBaseUrl(rawBase);
    const url = `${base}${connection.kind === ProviderKind.Ollama && !base.endsWith('/v1') ? '/v1' : ''}/chat/completions`;
    const secret = connection.credentialEnv ? process.env[connection.credentialEnv] : undefined;
    if (connection.credentialEnv && !secret) return null;

    const prompt = [
      `Задача: ${run.taskId}`,
      `Ошибка: ${run.summary || 'Неизвестная ошибка'}`,
      `Журнал последних ошибок:\n${errorContext || '(нет дополнительных записей журнала)'}`,
      `Состояние основного репозитория (git status):\n${repoStatus || '(чисто)'}`,
      repoFiles.length ? `Файлы основного репозитория с изменениями: ${repoFiles.slice(0, 20).join(', ')}` : '',
      worktreeDiff ? `Git diff рабочей ветки (worktree):\n${worktreeDiff.slice(0, 3000)}` : '',
      worktreeFiles.length ? `Файлы рабочей ветки: ${worktreeFiles.slice(0, 20).join(', ')}` : '',
      '',
      'Проанализируй причину сбоя и предложи оптимальное действие для возобновления конвейера.',
      'Верни СТРОГО один валидный JSON-объект без разметки Markdown и без лишнего текста:',
      '{',
      '  "title": "Краткое название исправления на русском (до 70 символов)",',
      '  "explanation": "Подробный разбор причины сбоя и что исправить (на русском языке)",',
      '  "scope": "repository" или "worktree",',
      '  "action": "commit_dirty_repo" или "patch_code" или "switch_branch" или "retry_stage"',
      '}'
    ].filter(Boolean).join('\n\n');

    const signal = AbortSignal.timeout(60000);
    const response = await this.request(url, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: this.resolveInstructions(run) + ' Отвечай только JSON-объектом с полями title, explanation, scope, action.' },
          { role: 'user', content: prompt },
        ],
        temperature: 0.1,
      }),
    });

    if (!response.ok) return null;
    const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const rawText = data?.choices?.[0]?.message?.content?.trim();
    if (!rawText) return null;

    const match = rawText.match(/\{[\s\S]*\}/);
    if (!match) return null;
    const parsed = JSON.parse(match[0]) as Record<string, unknown>;

    return {
      title: typeof parsed.title === 'string' ? parsed.title.trim() : undefined,
      explanation: typeof parsed.explanation === 'string' ? parsed.explanation.trim() : undefined,
      scope: parsed.scope === 'repository' || parsed.scope === 'worktree' ? parsed.scope : undefined,
      action: ['commit_dirty_repo', 'patch_code', 'switch_branch', 'retry_stage', 'accept_risk'].includes(parsed.action as string)
        ? (parsed.action as 'commit_dirty_repo' | 'patch_code' | 'switch_branch' | 'retry_stage' | 'accept_risk')
        : undefined,
    };
  }
}
