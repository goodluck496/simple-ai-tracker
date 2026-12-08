import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AgentVerdict,
  type AgentOutcome,
  type AgentRun,
  type SaboteurAttackScenario,
  type SaboteurProtectedTest,
  type SaboteurRunState,
} from '../../../../shared/automation/contracts.js';
import { AutomationTool } from '../../../../shared/automation/protocol.js';
import { RunPhase } from '../../../../shared/automation/queue.js';
import type { TokenUsage } from '../../../../shared/automation/token-usage.js';
import type { WorkflowNodeContext } from '../../../../shared/automation/workflow-prompt.js';
import type { ProcessExecutor } from '../runners/process-executor.js';
import type { AgentRunnerRegistry } from '../runners/registry.js';
import type { TrackerChannel } from './mcp-client.js';
import { RunWorkspace } from './run-workspace.js';
import {
  buildSaboteurBlindProjection,
  createSaboteurSandbox,
  formatSaboteurReportMarkdown,
  inspectAndTransferSaboteurChanges,
  runSaboteurTests,
  runSaboteurTypecheck,
  saboteurCommandFingerprint,
  sha256File,
  verifyProtectedTestsIntegrity,
} from './saboteur-protocol.js';
import type { StageCheckpoint, StageResult } from './stage-checkpoint.js';
import { buildSaboteurPrompt, parseAgentOutcome } from './stage-prompt.js';

export interface SaboteurStageInput {
  readonly channel: TrackerChannel;
  readonly executor: ProcessExecutor;
  readonly registry: AgentRunnerRegistry;
  readonly run: AgentRun;
  readonly profile: AgentRun['settings']['agents'][number];
  readonly connection: AgentRun['settings']['connections'][number];
  readonly stageTaskId: string;
  readonly pack: Record<string, unknown>;
  readonly cwd: string;
  readonly priorSha: string;
  readonly priorStatus: string;
  readonly key: string;
  readonly checkpoint: StageCheckpoint;
  readonly wfNode: ReturnType<typeof WorkflowNodeContext.resolveForStage>;
  readonly controller: AbortController;
  readonly phase: (value: RunPhase, message: string) => Promise<void>;
  readonly progress: (text: string) => void;
  readonly redact: (text: string) => string;
  readonly reportUsage: (sample: { attemptId: string; usage?: TokenUsage; terminal?: boolean }, complete: boolean) => Promise<void>;
  readonly armBudget: () => void;
  readonly git: (args: string[], dir?: string) => Promise<string>;
  readonly token: string;
}

export async function executeSaboteurStage(
  input: SaboteurStageInput,
): Promise<{ outcome: AgentOutcome; saved: StageResult; saboteurState: SaboteurRunState }> {
  const {
    channel, executor, registry, run, profile, connection, stageTaskId, pack, cwd, priorSha, priorStatus, key,
    checkpoint, wfNode, controller, phase, progress, redact, reportUsage, armBudget, git, token,
  } = input;
  const typecheckCmd = run.settings.saboteurTypecheck!;
  const testRunCmd = run.settings.saboteurTestRun!;
  const cmdFingerprint = saboteurCommandFingerprint(typecheckCmd, testRunCmd);
  const repairKey = `${priorSha}:${run.stage}:${run.revision}`;
  const existingSaboteur: SaboteurRunState = run.saboteur
    ? { ...run.saboteur, protectedTests: [...run.saboteur.protectedTests], attacks: [...run.saboteur.attacks] }
    : { protectedTests: [], attacks: [] };

  let repairUsed = existingSaboteur.typecheckRepairKey === repairKey ? (existingSaboteur.typecheckRepairUsed ?? 0) : 0;
  let repairDiagnostic: string | undefined;
  let repairSeedFiles = new Map<string, Buffer>();

  const rollbackFiles = async (files: readonly string[]) => {
    for (const rel of files) {
      try {
        await git(['ls-files', '--error-unmatch', '--', rel], cwd);
        await git(['checkout', 'HEAD', '--', rel], cwd);
      } catch {
        await fs.rm(path.join(cwd, rel), { force: true }).catch(() => undefined);
      }
    }
  };

  const blindStageSettings = { ...run.settings, mcpServers: [], checks: [] };

  while (true) {
    const blindProjection = buildSaboteurBlindProjection(pack, run.routing?.decision.brief, repairDiagnostic);
    const saboteurPrompt = buildSaboteurPrompt(profile.instructions, blindProjection, wfNode);

    const sandbox = await createSaboteurSandbox(cwd, os.tmpdir(), executor, controller.signal);
    for (const [rel, content] of repairSeedFiles.entries()) {
      const dest = path.join(sandbox.sandboxDir, rel);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, content);
    }
    let candidateFiles: string[] = [];
    let outcome: AgentOutcome;
    let metering: { attemptId: string; usage?: TokenUsage; terminal?: boolean } | undefined;
    let usageComplete = false;
    try {
      await RunWorkspace.atomic(path.join(sandbox.sandboxDir, '.sat', 'work-order.json'), {
        role: profile.role,
        task: blindProjection,
      });
      await phase(RunPhase.Preparing, repairDiagnostic
        ? 'Роль saboteur: повторная попытка исправления типизации теста (1/1).'
        : 'Роль saboteur: слепое состязательное тестирование в изолированной песочнице.');
      const started = await channel.call<{ attemptId?: string }>(AutomationTool.BeginStage, { id: run.id, leaseToken: token });
      metering = started.attemptId ? { attemptId: started.attemptId } : undefined;
      armBudget();

      const result = await registry.get(profile.runner).run({
        runId: run.id,
        cwd: sandbox.sandboxDir,
        worktreeRoot: sandbox.sandboxDir,
        prompt: saboteurPrompt,
        profile,
        connection,
        settings: blindStageSettings,
        projectMcp: [],
        trustedExecution: run.trustedExecution,
        signal: controller.signal,
        maxToolCalls: wfNode?.maxToolCalls ?? run.settings.maxStageToolCalls ?? 60,
        onUsage: (usage, state) => {
          if (metering) metering = { ...metering, usage, terminal: state?.terminal };
        },
      }, progress);
      if (result.usage && metering) metering = { ...metering, usage: result.usage };
      usageComplete = true;

      try {
        outcome = parseAgentOutcome(result.text);
      } catch {
        throw new Error('Saboteur returned an invalid JSON verdict.');
      }
      outcome.summary = redact(outcome.summary);
      if (outcome.questions) outcome.questions = outcome.questions.map(redact);

      const transfer = await inspectAndTransferSaboteurChanges(sandbox, cwd, executor, controller.signal);
      if (!transfer.ok) {
        const blockedOutcome: AgentOutcome = {
          verdict: AgentVerdict.Blocked,
          summary: `Диверсант нарушил границу TEST_WRITABLE и изменения отклонены: ${transfer.violations.join('; ')}`,
        };
        const saved: StageResult = {
          key, head: priorSha, fingerprint: '', priorHead: priorSha, priorStatus, outcome: blockedOutcome,
          saboteur: existingSaboteur, saboteurRepairUsed: repairUsed,
        };
        return { outcome: blockedOutcome, saved, saboteurState: existingSaboteur };
      }
      candidateFiles = transfer.files;

      if (outcome.verdict === AgentVerdict.Questions || outcome.questions?.some(q => q.trim())) {
        await rollbackFiles(candidateFiles);
        const questions = (outcome.questions ?? []).filter(q => q.trim());
        const questionOutcome: AgentOutcome = {
          verdict: AgentVerdict.Questions,
          summary: outcome.summary || 'Диверсант выявил неоднозначность в требованиях; спорный тест откатан.',
          questions: questions.length ? questions : ['Уточните ожидаемое поведение для обнаруженного граничного сценария.'],
        };
        const updatedState: SaboteurRunState = {
          ...existingSaboteur,
          commandFingerprint: cmdFingerprint,
          attacks: [
            ...existingSaboteur.attacks,
            {
              file: candidateFiles[0] ?? '(откатан)',
              testName: 'Серый сценарий требований',
              expectation: questionOutcome.questions![0],
              outcome: 'question',
            },
          ],
        };
        const saved: StageResult = {
          key, head: priorSha, fingerprint: '', priorHead: priorSha, priorStatus, outcome: questionOutcome,
          saboteur: updatedState, saboteurRepairUsed: repairUsed,
        };
        return { outcome: questionOutcome, saved, saboteurState: updatedState };
      }

      const protectedFiles = existingSaboteur.protectedTests.map(t => t.file);
      const filesToVerify = [...new Set([...candidateFiles, ...protectedFiles])];
      if (filesToVerify.length === 0) {
        const blockedOutcome: AgentOutcome = {
          verdict: AgentVerdict.Blocked,
          summary: transfer.deletedFiles.length > 0
            ? 'Удаление существующего теста само по себе не образует нового проверенного сценария.'
            : 'Диверсант не создал и не изменил ни одного тестового файла для проверки.',
        };
        const saved: StageResult = {
          key, head: priorSha, fingerprint: '', priorHead: priorSha, priorStatus, outcome: blockedOutcome,
          saboteur: existingSaboteur, saboteurRepairUsed: repairUsed,
        };
        return { outcome: blockedOutcome, saved, saboteurState: existingSaboteur };
      }

      await phase(RunPhase.Checks, `Диверсант: проверка типов (${filesToVerify.length} файл(ов)).`);
      const tc = await runSaboteurTypecheck(typecheckCmd, filesToVerify, cwd, sandbox.runtimeDir, executor, controller.signal);
      if (!tc.ok) {
        if (tc.repairable && repairUsed < 1) {
          repairUsed = 1;
          repairDiagnostic = tc.diagnosticsText ?? tc.reason ?? 'Typecheck failed for Saboteur test.';
          existingSaboteur.typecheckRepairKey = repairKey;
          existingSaboteur.typecheckRepairUsed = repairUsed;
          repairSeedFiles = new Map<string, Buffer>();
          for (const rel of candidateFiles) {
            const content = await fs.readFile(path.join(cwd, rel)).catch(() => null);
            if (content) repairSeedFiles.set(rel, content);
          }
          await rollbackFiles(candidateFiles);
          await checkpoint.save({
            key: `${key}:saboteur-repair`, head: priorSha, fingerprint: '', priorHead: priorSha, priorStatus,
            outcome: { verdict: AgentVerdict.Blocked, summary: 'Ремонт типизации теста Диверсанта (1/1)' },
            saboteur: existingSaboteur, saboteurRepairUsed: repairUsed, saboteurRepairDiagnostic: repairDiagnostic,
          });
          progress(`Диверсант: ошибка типизации нового теста; запускается 1 попытка ремонта.\n`);
          continue;
        }
        await rollbackFiles(candidateFiles);
        const blockedOutcome: AgentOutcome = {
          verdict: AgentVerdict.Blocked,
          summary: tc.repairable
            ? `Тест Диверсанта не прошёл проверку типов после повторной попытки: ${tc.diagnosticsText ?? tc.reason}`
            : `${tc.reason ?? 'Ошибка проверки типов.'}${tc.diagnosticsText ? `\n${tc.diagnosticsText}` : ''}`,
        };
        const saved: StageResult = {
          key, head: priorSha, fingerprint: '', priorHead: priorSha, priorStatus, outcome: blockedOutcome,
          saboteur: existingSaboteur, saboteurRepairUsed: repairUsed,
        };
        return { outcome: blockedOutcome, saved, saboteurState: existingSaboteur };
      }

      await phase(RunPhase.Checks, `Диверсант: запуск выбранных тестов (${filesToVerify.length} файл(ов)).`);
      const tr = await runSaboteurTests(testRunCmd, filesToVerify, cwd, sandbox.runtimeDir, executor, controller.signal);
      if (tr.blocked) {
        await rollbackFiles(candidateFiles);
        const blockedOutcome: AgentOutcome = {
          verdict: AgentVerdict.Blocked,
          summary: tr.reason ?? 'Отсутствует подтверждённое исполнение тестов Диверсанта.',
        };
        const saved: StageResult = {
          key, head: priorSha, fingerprint: '', priorHead: priorSha, priorStatus, outcome: blockedOutcome,
          saboteur: existingSaboteur, saboteurRepairUsed: repairUsed,
        };
        return { outcome: blockedOutcome, saved, saboteurState: existingSaboteur };
      }

      if (tr.assertionFailures.length > 0) {
        if (candidateFiles.length > 0) {
          await git(['add', '--', ...candidateFiles], cwd);
          if ((await git(['diff', '--cached', '--name-only'], cwd)).trim()) {
            const redCommitMsg = `[#${stageTaskId}] - Добавлен красный тест Диверсанта, чтобы воспроизвести дефект по ТЗ`;
            await git(['commit', '-m', redCommitMsg], cwd);
          }
        }
        const redSha = (await git(['rev-parse', 'HEAD'], cwd)).trim();
        const newProtected: SaboteurProtectedTest[] = [...existingSaboteur.protectedTests];
        const failingByFile = new Map<string, string[]>();
        for (const fail of tr.assertionFailures) {
          const list = failingByFile.get(fail.file) ?? [];
          list.push(fail.name);
          failingByFile.set(fail.file, list);
        }
        for (const [file, testNames] of failingByFile.entries()) {
          const hash = await sha256File(cwd, file);
          if (!hash) continue;
          const filtered = newProtected.filter(p => p.file !== file);
          filtered.push({
            file, sha256: hash, testNames, redSha, redAttempt: run.revision + 1, commandFingerprint: cmdFingerprint,
          });
          newProtected.splice(0, newProtected.length, ...filtered);
        }
        const newAttacks: SaboteurAttackScenario[] = [
          ...existingSaboteur.attacks,
          ...tr.assertionFailures.map(f => ({
            file: f.file, testName: f.name, expectation: f.expected ?? outcome.summary.slice(0, 200),
            outcome: 'failed' as const, redSha,
            details: [f.expected ? `ожидалось: ${f.expected}` : '', f.actual ? `фактически: ${f.actual}` : '', f.error ?? ''].filter(Boolean).join('; '),
          })),
        ];
        const updatedState: SaboteurRunState = {
          ...existingSaboteur, lastCommittedSha: redSha, lastCommitKey: key,
          protectedTests: newProtected, attacks: newAttacks, commandFingerprint: cmdFingerprint, verifiedSha: redSha,
        };
        const failureSummary = tr.assertionFailures
          .map(f => `- ${f.file} :: ${f.name}${f.expected ? ` | ожидалось: ${f.expected}` : ''}${f.actual ? ` | фактически: ${f.actual}` : ''}${f.error ? ` | ${f.error}` : ''}`)
          .join('\n');
        const redOutcome: AgentOutcome = {
          verdict: AgentVerdict.ChangesRequested,
          summary: `Диверсант зафиксировал красный тест (SHA ${redSha.slice(0, 8)}). Исправь реализацию, не удаляя и не ослабляя тест:\n${failureSummary}\n\n${outcome.summary}`.trim(),
        };
        const saved: StageResult = {
          key, head: redSha, fingerprint: '', priorHead: priorSha, priorStatus, outcome: redOutcome,
          saboteur: updatedState, saboteurRepairUsed: repairUsed, saboteurCommittedSha: redSha,
        };
        await checkpoint.save(saved);
        return { outcome: redOutcome, saved, saboteurState: updatedState };
      }

      if (candidateFiles.length > 0) {
        await git(['add', '--', ...candidateFiles], cwd);
        if ((await git(['diff', '--cached', '--name-only'], cwd)).trim()) {
          const greenCommitMsg = `[#${stageTaskId}] - Добавлены edge-case тесты Диверсанта, чтобы закрепить граничные сценарии`;
          await git(['commit', '-m', greenCommitMsg], cwd);
        }
      }
      const greenSha = (await git(['rev-parse', 'HEAD'], cwd)).trim();
      const updatedProtected = existingSaboteur.protectedTests.map(p => ({ ...p, greenSha }));
      const existingAttacksUpdated: SaboteurAttackScenario[] = existingSaboteur.attacks.map(a =>
        a.outcome === 'failed' ? { ...a, outcome: 'fixed', greenSha } : a,
      );
      const passedAttacks: SaboteurAttackScenario[] = tr.passedTests
        .filter(t => !existingAttacksUpdated.some(a => a.file === t.file && a.testName === t.name && a.outcome === 'fixed'))
        .map(t => ({
          file: t.file, testName: t.name, expectation: outcome.summary.slice(0, 200) || 'Граничный сценарий по ТЗ/AC-*',
          outcome: 'passed', greenSha,
        }));
      const allAttacks = [...existingAttacksUpdated, ...passedAttacks];
      const updatedState: SaboteurRunState = {
        ...existingSaboteur, lastCommittedSha: greenSha, lastCommitKey: key,
        protectedTests: updatedProtected, attacks: allAttacks, commandFingerprint: cmdFingerprint, verifiedSha: greenSha,
      };
      const reportMd = formatSaboteurReportMarkdown(allAttacks);
      const greenOutcome: AgentOutcome = {
        verdict: AgentVerdict.Pass,
        summary: `${outcome.summary}\n\n${reportMd}`.trim(),
      };
      const saved: StageResult = {
        key, head: greenSha, fingerprint: '', priorHead: priorSha, priorStatus, outcome: greenOutcome,
        saboteur: updatedState, saboteurRepairUsed: repairUsed, saboteurCommittedSha: greenSha,
      };
      await checkpoint.save(saved);
      return { outcome: greenOutcome, saved, saboteurState: updatedState };
    } finally {
      await sandbox.cleanup();
      if (metering) {
        const sample = metering;
        metering = undefined;
        await reportUsage(sample, usageComplete);
      }
    }
  }
}

export async function verifyDeveloperProtectedTests(input: {
  readonly run: AgentRun;
  readonly cwd: string;
  readonly sha: string;
  readonly outcome: AgentOutcome;
  readonly stageSaboteurState?: SaboteurRunState;
  readonly executor: ProcessExecutor;
  readonly signal: AbortSignal;
}): Promise<{ outcome: AgentOutcome; stageSaboteurState?: SaboteurRunState }> {
  const { run, cwd, sha, executor, signal } = input;
  let { outcome, stageSaboteurState } = input;
  if (!run.saboteur?.protectedTests?.length) return { outcome, stageSaboteurState };

  const integrity = await verifyProtectedTestsIntegrity(cwd, run.saboteur.protectedTests);
  if (!integrity.ok) {
    return {
      outcome: { verdict: AgentVerdict.Blocked, summary: `Нарушена целостность защищённых тестов Диверсанта: ${integrity.violations.join('; ')}` },
      stageSaboteurState,
    };
  }
  if (!run.settings.saboteurTestRun) return { outcome, stageSaboteurState };

  const verifyRuntimeDir = path.join(os.tmpdir(), `sat-saboteur-verify-${run.id}-${Date.now()}`);
  await fs.mkdir(verifyRuntimeDir, { recursive: true });
  try {
    const protectedFiles = [...new Set(run.saboteur.protectedTests.map(t => t.file))];
    const verifyResult = await runSaboteurTests(run.settings.saboteurTestRun, protectedFiles, cwd, verifyRuntimeDir, executor, signal);
    if (verifyResult.blocked) {
      outcome = {
        verdict: AgentVerdict.Blocked,
        summary: `Не удалось подтвердить повторное исполнение защищённых тестов Диверсанта на SHA ${sha.slice(0, 8)}: ${verifyResult.reason}`,
      };
    } else if (!verifyResult.ok) {
      const details = verifyResult.assertionFailures.map(f => `${f.file} :: ${f.name}${f.error ? ` — ${f.error}` : ''}`).join('; ');
      outcome = {
        verdict: AgentVerdict.ChangesRequested,
        summary: `Защищённые тесты Диверсанта по-прежнему падают на исправлении ${sha.slice(0, 8)}: ${details}`,
      };
    } else {
      const updatedProtected = run.saboteur.protectedTests.map(t => ({ ...t, greenSha: sha }));
      const updatedAttacks: SaboteurAttackScenario[] = run.saboteur.attacks.map(a =>
        protectedFiles.includes(a.file) && a.outcome === 'failed' ? { ...a, outcome: 'fixed', greenSha: sha } : a,
      );
      stageSaboteurState = { ...run.saboteur, protectedTests: updatedProtected, attacks: updatedAttacks, verifiedSha: sha };
      const reportMd = formatSaboteurReportMarkdown(updatedAttacks);
      if (reportMd && !outcome.summary.includes('Отчёт Диверсанта')) {
        outcome = { ...outcome, summary: `${outcome.summary}\n\n${reportMd}`.trim() };
      }
    }
  } finally {
    await fs.rm(verifyRuntimeDir, { recursive: true, force: true }).catch(() => undefined);
  }
  return { outcome, stageSaboteurState };
}
