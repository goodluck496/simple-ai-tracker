import path from 'node:path';
import {
  AgentVerdict,
  WRITABLE_AGENT_ROLES,
  type AgentOutcome,
  type AgentRun,
  type AgentThread,
} from '../../../../shared/automation/contracts.js';
import { MEMORY_FILE, PROMPT_PREVIEW_LIMIT } from '../../../../shared/automation/agent-context.js';
import { developerSkills } from '../../../../shared/automation/code-map.js';
import { buildContextPack, formatContextPack, type ContextPack } from '../../../../shared/automation/context-pack.js';
import { checkSourceDrift, verifySources } from './code-map.js';
import { RunBudget } from '../../../../shared/automation/budget.js';
import { StageBudget } from '../../../../shared/automation/stage-budget.js';
import { Milestones, type Milestone } from '../../../../shared/automation/milestones.js';
import { OBSERVER_LIMITS, ObserverProtocol } from '../../../../shared/automation/observer.js';
import { AutomationTool } from '../../../../shared/automation/protocol.js';
import { RunPhase } from '../../../../shared/automation/queue.js';
import type { LibrarySkill } from '../../../../shared/automation/skills.js';
import type { StageMemory } from '../../../../shared/automation/stage-note.js';
import type { StageEvidence, WorkProgress, WorkStep } from '../../../../shared/automation/work-order.js';
import { TaskRouting } from '../../../../shared/automation/task-routing.js';
import { TokenMeter, type TokenUsage } from '../../../../shared/automation/token-usage.js';
import type { AgentRunnerRegistry } from '../runners/registry.js';
import { TerminalAgentError } from '../runners/terminal-agent-error.js';
import { GitIntegrityError } from './git-integrity.js';
import type { TrackerChannel } from './mcp-client.js';
import { RunWorkspace } from './run-workspace.js';
import type { StageCheckpoint, StageResult } from './stage-checkpoint.js';
import { continuingThread, supportsSession } from '../agent-thread.js';
import { activeAgent, isPlanner, planSteps } from '../plan-gate.js';
import { StageJournal } from './stage-journal.js';
import { StageMilestones } from './stage-milestones.js';
import { StageObserver, type ObserverAssessor } from './stage-observer.js';
import { parseAgentOutcome } from './stage-prompt.js';

/** The checklist list is bounded, so the returned verdict text is bounded too. */
const MILESTONE_SUMMARY_LIMIT = 4000;

/** Work-order steps travel inside the handoff packet, so the worker reads them without re-reading the card. */
function workOrderMilestones(packet: string): Milestone[] {
  try {
    const value = JSON.parse(packet) as { workOrder?: { steps?: WorkStep[] } };
    return Milestones.fromSteps(value.workOrder?.steps ?? []);
  } catch {
    return [];
  }
}

function observerTaskSummary(packet: string): string {
  try {
    const parsed = JSON.parse(packet) as { task?: { id?: string; title?: string; description?: string; questions?: unknown } };
    const task = parsed.task;
    if (!task) return '';
    return JSON.stringify({
      id: task.id,
      title: task.title,
      description: typeof task.description === 'string' ? task.description.slice(0, 2500) : '',
      questions: task.questions,
    }).slice(0, 4000);
  } catch {
    return '';
  }
}

export interface GuardedAgentAttemptInput {
  readonly channel: TrackerChannel;
  readonly registry: AgentRunnerRegistry;
  readonly run: AgentRun;
  readonly token: string;
  readonly profile: AgentRun['settings']['agents'][number];
  /** Read-only stages never write, so a milestone checklist does not apply to them. */
  readonly isReadOnlyStage?: boolean;
  readonly connection: AgentRun['settings']['connections'][number];
  readonly stageSettings: AgentRun['settings'];
  readonly stageTaskId: string;
  readonly worktree: string;
  readonly cwd: string;
  readonly prompt: string;
  readonly packet: string;
  readonly requirementsKey: string;
  readonly baseline: string;
  readonly key: string;
  readonly sessionKey: string;
  readonly memory?: StageMemory;
  readonly priorSha: string;
  readonly priorStatus: string;
  readonly priorFingerprint?: string;
  readonly checkpoint: StageCheckpoint;
  readonly needsPreparation: boolean;
  readonly overlapPreparation: boolean;
  readonly writerReportsAcceptance: boolean;
  readonly effectiveMaxToolCalls: number;
  readonly reviewImageData: string[];
  readonly visualArtifactData?: string[];
  readonly hasDoctorRepair: boolean;
  readonly hasRecovery: boolean;
  readonly observerRedInterrupts?: number;
  readonly observerAssessor?: ObserverAssessor;
  readonly hasChannelError: () => boolean;
  readonly controller: AbortController;
  readonly phase: (value: RunPhase, text: string) => Promise<void>;
  readonly progress: (text: string) => void;
  readonly redact: (value: string) => string;
  readonly armBudget: () => void;
  readonly clearBudget: () => void;
  readonly setBudgetError: (message: string) => void;
  readonly setPreparationError: (error: unknown) => void;
  readonly setRun: (run: AgentRun) => void;
  readonly setMetering: (sample: { attemptId: string; usage?: TokenUsage; terminal?: boolean } | undefined) => void;
  readonly getMetering: () => { attemptId: string; usage?: TokenUsage; terminal?: boolean } | undefined;
  readonly reportUsage: (sample: { attemptId: string; usage?: TokenUsage }, finished?: boolean) => Promise<void>;
  readonly prepareStage: (guarded?: boolean) => Promise<void>;
  readonly guardGit: <T>(worktreePath: string, stageLabel: string, fn: () => Promise<T>) => Promise<T>;
  readonly git: (args: string[], dir?: string) => Promise<string>;
}

export type GuardedAgentAttemptResult =
  | { readonly recovered: true; readonly recoveryError: string; readonly observerRedInterrupt?: boolean }
  | { readonly recovered: false; readonly outcome: AgentOutcome; readonly saved: StageResult; readonly priorStatus: string };

export async function executeGuardedAgentAttempt(input: GuardedAgentAttemptInput): Promise<GuardedAgentAttemptResult> {
  const {
    channel, registry, token, profile, connection, stageSettings, stageTaskId, worktree, cwd, prompt, packet, isReadOnlyStage = false,
    requirementsKey, baseline, key, sessionKey, memory, priorSha, priorFingerprint, checkpoint,
    needsPreparation, overlapPreparation, writerReportsAcceptance, effectiveMaxToolCalls,
    reviewImageData, visualArtifactData, hasDoctorRepair, hasRecovery, observerRedInterrupts = 0, observerAssessor, hasChannelError, controller,
    phase, progress, redact, armBudget, clearBudget, setBudgetError, setPreparationError,
    setRun, setMetering, getMetering, reportUsage, prepareStage, guardGit, git,
  } = input;
  let { run, priorStatus } = input;

  const reason = RunBudget.reason(run, Date.now(), true);
  if (reason) throw new Error(reason);
  const parsedPacket = JSON.parse(packet) as {
    previousTurns?: AgentThread['turns'];
    previousStage?: StageEvidence;
    workProgress?: WorkProgress;
  };
  await RunWorkspace.atomic(path.join(cwd, '.sat', 'work-order.json'), { workOrderKey: requirementsKey, ...parsedPacket });
  await phase(RunPhase.Preparing, `Роль ${profile.role}: выполнение текущего плана.`);
  const thread = continuingThread(run, stageTaskId, profile);
  const sessionId = supportsSession(profile.runner) && !run.summary?.startsWith('Execution blocked')
    ? memory?.conversationId : undefined;
  const mapNode = activeAgent(run);
  const blind = mapNode?.contextMode === 'blind';
  const captureMap = !!mapNode?.requireCodeMap;
  const map = !blind && profile.role === 'developer' && run.codeMap?.taskId === stageTaskId ? run.codeMap : undefined;
  let guidance = '';
  let contextPack: ContextPack | undefined;
  if (captureMap) {
    const catalog = developerSkills(run);
    guidance = '\nSOURCE DISCOVERY REQUIRED. Current source is authoritative. Use CodeGraph first when indexed, then verify exact references in this worktree. Trace entry points, callers, likely edits, tests and ONLY relevant existing implementation examples. Never use memory or docs as proof. '
      + 'In addition to the normal outcome, return top-level codeMap: {"references":[{"kind":"entry","file":"src/file.ts","symbol":"exact unique source fragment","reason":"what to inspect and why"}],"skills":[{"id":"approved id","reason":"why needed"}]}. '
      + 'Kinds: entry, change, caller, test, pattern. Include at least one entry or change. Use existing tracked source files, forward slashes, unique non-secret source fragments. For new code reference its integration point. Select only necessary skills or []. If evidence is insufficient return questions or blocked with empty arrays. Developer skill catalog: '
      + JSON.stringify(catalog);
  } else if (map) {
    const changed = await checkSourceDrift(map, cwd);
    const changedSet = new Set(changed);
    const fresh = map.references
      .filter(ref => !changedSet.has(ref.file))
      .map(({ file, symbol, line, kind, reason }) => ({ file, symbol, line, kind, reason }));
    const omitted = map.references
      .filter(ref => changedSet.has(ref.file))
      .map(ref => `${ref.file}#${ref.symbol}`);
    if (!fresh.length && !run.planGate?.completedSteps?.length) {
      throw new Error('Ссылки устарели. Повторите анализ исходников: ' + changed.join(', '));
    }
    const previousChecks = parsedPacket.previousStage?.current
      ? parsedPacket.previousStage.checks.map(check => `${[check.command, ...check.args].join(' ')} (exit ${check.exitCode})`)
      : undefined;
    contextPack = buildContextPack({
      sha: map.sha,
      references: fresh,
      skills: map.skills,
      decisions: run.stageMemory?.note?.findings,
      checks: previousChecks,
      nextStep: run.stageMemory?.note?.nextStep ?? parsedPacket.workProgress?.nextStep,
      omitted,
    });
    guidance = '\n' + formatContextPack(contextPack);
  }
  const stagePrompt = prompt + guidance;
  // Soft ceiling asks the agent to finalize; the hard ceiling (with grace) stops the runner.
  const toolCallLimits = StageBudget.toolCalls(effectiveMaxToolCalls);
  const preview = redact(stagePrompt);
  const turns = sessionId ? undefined : profile.runner === 'model-api' ? thread?.turns : parsedPacket.previousTurns;
  const started = await channel.call<{ attemptId?: string; memory?: string; instruction?: string }>(AutomationTool.BeginStage, {
    id: run.id, leaseToken: token, result: {
      prompt: preview.slice(0, PROMPT_PREVIEW_LIMIT), promptChars: preview.length,
      mode: blind ? 'blind' : sessionId ? 'session' : turns?.length ? 'history' : 'fresh',
      turns, images: reviewImageData.length + (visualArtifactData?.length ?? 0),
      ...(contextPack ? { contextPack } : {}),
    },
  });
  await RunWorkspace.atomicText(path.join(cwd, MEMORY_FILE), started.memory ?? '');
  if (!isReadOnlyStage && run.planGate?.approvedKey && !hasRecovery && !memory?.note) {
    await RunWorkspace.atomic(StageMilestones.file(cwd), { milestones: [] });
  }
  setMetering(started.attemptId ? { attemptId: started.attemptId } : undefined);
  let usageComplete = false;
  let recoveringAgentCall = false;
  let pendingPreparation: Promise<void> | undefined;
  const agentAbort = new AbortController();
  const forwardAbort = () => agentAbort.abort();
  if (controller.signal.aborted) agentAbort.abort();
  else controller.signal.addEventListener('abort', forwardAbort, { once: true });

  const observerConfig = !isReadOnlyStage && WRITABLE_AGENT_ROLES.includes(profile.role)
    ? stageSettings.observerAgent : undefined;
  const observerConnection = observerConfig?.enabled
    ? stageSettings.connections.find(c => c.id === observerConfig.connectionId) : undefined;
  const observer = observerConfig?.enabled && observerConnection
    ? new StageObserver({
      runId: run.id,
      cwd,
      settings: stageSettings,
      config: observerConfig,
      connection: observerConnection,
      taskSummary: observerTaskSummary(packet),
      milestones: workOrderMilestones(packet),
      runSignal: controller.signal,
      git,
      progress,
      redact,
      onRecord: async record => {
        await channel.call(AutomationTool.StageObserver, { id: run.id, leaseToken: token, record }).catch(() => {});
      },
      onRedInterrupt: () => {
        agentAbort.abort();
      },
      assessor: observerAssessor,
    })
    : undefined;

  const journal = new StageJournal(cwd, sessionKey, async update => {
    const result = JSON.parse(redact(JSON.stringify(update)));
    await channel.call(AutomationTool.Checkpoint, { id: run.id, leaseToken: token, attemptId: started.attemptId, result });
    if (update.note) observer?.notifyCheckpoint(update.note);
  }, progress, () => controller.abort());
  // Register a resumed conversation against this attempt too, even when the provider
  // repeats the same id and the journal correctly deduplicates session events.
  const carriedSession = memory?.conversationId && run.stageMemory?.key !== sessionKey;
  await journal.start(carriedSession ? undefined : memory);
  if (carriedSession && memory?.conversationId) journal.session(memory.conversationId);

  let outcome: AgentOutcome;
  try {
    let preparationReady = !overlapPreparation;
    const runGuardedAgent = async () => {
      if (overlapPreparation) {
        progress('Агент читает код и планирует параллельно подготовке зависимостей. Запись и проверки ждут готовности.\n');
        pendingPreparation = prepareStage(false).then(async () => {
          if ((await git(['rev-parse', 'HEAD'], cwd)).trim() !== priorSha) throw new Error('Preparation changed worktree HEAD.');
          priorStatus = await git(['status', '--porcelain', '--', '.', ':!.sat'], cwd);
          preparationReady = true;
        }).catch((error: unknown) => {
          setPreparationError(error);
          controller.abort();
          throw error;
        });
        void pendingPreparation.catch(() => {});
      }
      const waitForPreparation = async () => {
        controller.signal.throwIfAborted();
        if (preparationReady) return;
        clearBudget();
        await phase(RunPhase.Setup, 'Анализ выполнен; ожидание зависимостей перед записью или проверками.');
        await pendingPreparation;
        controller.signal.throwIfAborted();
        await phase(RunPhase.Agent, 'Зависимости готовы; агент продолжает тот же разговор.');
        run = await channel.call<AgentRun>(AutomationTool.Heartbeat, { id: run.id, leaseToken: token });
        setRun(run);
        armBudget();
      };
      run = await channel.call<AgentRun>(AutomationTool.Heartbeat, { id: run.id, leaseToken: token });
      setRun(run);
      armBudget();
      const librarySkills = run.skillVersions?.length && (mapNode?.skillIds?.length || run.settings.skillBindings?.some(binding => binding.roles.includes(profile.role)))
        ? await channel.call<LibrarySkill[]>(AutomationTool.StageSkills, { id: run.id, leaseToken: token })
        : undefined;
      recoveringAgentCall = true;

      if (sessionId) progress(`Контекст: продолжение сессии ${profile.runner} для профиля ${profile.id}.\n`);
      else if (turns?.length) progress(`Контекст: восстановлена история профиля ${profile.id}, этапов: ${turns.length}.\n`);
      const agentResult = await registry.get(profile.runner).run({
        runId: run.id,
        cwd,
        worktreeRoot: worktree,
        requireCodeMap: captureMap,
        prompt: stagePrompt + (started.instruction ?? ''),
        implementationMemory: started.memory,
        profile,
        connection,
        settings: stageSettings,
        readOnly: isReadOnlyStage,
        librarySkills,
        trustedExecution: run.trustedExecution,
        signal: agentAbort.signal,
        auditAttempt: started.attemptId ? {
          id: started.attemptId,
          workspace: channel.workspace ?? process.env.SAT_WORKSPACE ?? 'default',
          taskId: stageTaskId,
          stage: run.stage,
          revision: run.revision,
          handoffBytes: Buffer.byteLength(packet),
        } : undefined,
        onAudit: async record => { await channel.call(AutomationTool.StageAudit, { id: run.id, leaseToken: token, record }).catch(() => {}); },
        baseSha: baseline,
        onCheckpoint: async (note, marks) => {
          await journal.checkpoint(note);
          if (marks !== undefined && !isReadOnlyStage && WRITABLE_AGENT_ROLES.includes(profile.role)) {
            await RunWorkspace.atomic(StageMilestones.file(cwd), { milestones: Milestones.parse(marks) });
          }
        },
        waitForPreparation,
        reviewImageData,
        visualArtifactData,
        priorTurns: profile.runner === 'model-api' ? thread?.turns : undefined,
        sessionId,
        sessionUsage: memory?.conversationId && !run.summary?.startsWith('Execution blocked')
          ? (run.usageAttempts ?? [])
              .filter(attempt => attempt.nativeSessionId === memory.conversationId && attempt.usage?.source === 'antigravity-json')
              .reduce<TokenUsage | undefined>((total, attempt) => attempt.usage ? TokenMeter.add(total, attempt.usage) : total, undefined)
          : undefined,
        onSession: id => (run.summary?.startsWith('Execution blocked') && memory?.conversationId ? Promise.resolve() : journal.session(id)),
        maxToolCalls: toolCallLimits.hard,
        softMaxToolCalls: toolCallLimits.soft,
        onUsage: (usage, state) => {
          const currentMetering = getMetering();
          if (currentMetering) {
            const nextMetering = { ...currentMetering, usage, terminal: state?.terminal };
            setMetering(nextMetering);
            const previous = (run.usageAttempts ?? []).filter(a => a.id !== nextMetering.attemptId);
            const total = RunBudget.usedInput(previous) + RunBudget.chargeableInput(usage);
            if (!run.trustedExecution && total >= RunBudget.limits(run).input && !state?.terminal) {
              setBudgetError(`Run stopped: input token budget exhausted (${total}; reported cache reads excluded).`);
              controller.abort();
            }
          }
        },
      }, progress);
      recoveringAgentCall = false;
      if (needsPreparation && pendingPreparation) {
        await waitForPreparation();
        await pendingPreparation;
        pendingPreparation = undefined;
      }
      return { ...agentResult, offeredSkills: librarySkills?.map(skill => skill.id) ?? [] };
    };

    await observer?.start();
    const result = await guardGit(worktree, `agent:${profile.role}`, async () => {
      try {
        return await runGuardedAgent();
      } finally {
        await observer?.close();
        if (pendingPreparation) {
          controller.abort();
          await pendingPreparation.catch(() => {});
          pendingPreparation = undefined;
        }
      }
    });
    const currentMetering = getMetering();
    if (result.usage && currentMetering) setMetering({ ...currentMetering, usage: result.usage });
    usageComplete = true;
    if (observer?.redInterrupt && !controller.signal.aborted) {
      throw new Error('Observer red interrupt');
    }
    recoveringAgentCall = true;
    try {
      outcome = parseAgentOutcome(result.text);
    } catch {
      const detail = profile.runner === 'opencode'
        ? ' OpenCode must return verdict and summary in its final assistant message, even if worktree changes were saved.'
        : '';
      throw new Error('Agent returned an invalid JSON verdict.' + detail);
    }
    // Tool telemetry belongs to the runner, never to the model's JSON.
    // Antigravity and Codex already stream terminal MCP events into the durable journal.
    outcome.mcpCalls = ['antigravity', 'codex'].includes(profile.runner) ? undefined : result.mcpCalls;
    outcome.usedSkills = result.offeredSkills.filter(id => Array.isArray(outcome.usedSkills) && outcome.usedSkills.includes(id));
    delete outcome.verifiedPlan;
    delete outcome.verifiedMap;
    if (captureMap && outcome.verdict === AgentVerdict.Pass && !outcome.questions?.length) {
      const draft = JSON.parse(redact(JSON.stringify(outcome.codeMap ?? null)));
      outcome.verifiedMap = await verifySources(draft, run, cwd, priorSha, git, controller.signal);
    }
    delete outcome.codeMap;
    const active = activeAgent(run);
    if (isPlanner(active) && outcome.verdict === AgentVerdict.Pass && !outcome.questions?.length) {
      planSteps(outcome.plan ?? '', active?.minPlanSteps ?? 2);
    }
    if (writerReportsAcceptance && outcome.verdict === AgentVerdict.Pass && !outcome.questions?.length) {
      TaskRouting.acceptance(outcome.plan ?? '', run.routing!.decision.brief);
    }
    recoveringAgentCall = false;
    outcome.summary = redact(outcome.summary);
    if (typeof outcome.commitMessage === 'string') outcome.commitMessage = redact(outcome.commitMessage);
    if (outcome.plan) outcome.plan = redact(outcome.plan);
    if (outcome.questions) outcome.questions = outcome.questions.map(redact);
    if (outcome.decomposition) {
      outcome.decomposition = outcome.decomposition.map(c => ({
        ...c, title: redact(c.title), description: redact(c.description), plan: redact(c.plan),
      }));
    }
    // A read-only stage cannot change sources, so it has no checklist to close: the gate belongs
    // to stages that write, not to roles (a planner may be a read-only developer).
    if (outcome.verdict === AgentVerdict.Pass && !isReadOnlyStage && WRITABLE_AGENT_ROLES.includes(profile.role)) {
      const fromPacket = workOrderMilestones(packet);
      // A planner working without an approved card plan writes its own plan into the stage note;
      // the checklist must come from there, otherwise the gate silently has nothing to verify.
      const checklist = fromPacket.length >= 2 ? fromPacket : await StageMilestones.checklist(cwd, undefined);
      const milestones = await StageMilestones.verifyMarks(cwd, checklist, stageSettings.checks ?? []);
      if (run.planGate?.approvedKey && milestones.ok) {
        outcome.verifiedPlan = { key: run.planGate.approvedKey, steps: milestones.closed };
      }
      if (milestones.milestones.length && !milestones.ok) {
        const feedback = Milestones.feedback(milestones);
        if (!hasRecovery) {
          progress('Светофоры плана не закрыты, этап возвращается на починку:\n' + feedback + '\n');
          return { recovered: true, recoveryError: feedback };
        }
        progress('Светофоры плана не закрыты после повтора: этап не принимается.\n');
        outcome.verdict = AgentVerdict.ChangesRequested;
        outcome.summary = `${feedback}\n${outcome.summary}`.slice(0, MILESTONE_SUMMARY_LIMIT);
      }
    }
    if (outcome.verdict === AgentVerdict.Pass) {
      await checkpoint.save({ key, head: priorSha, fingerprint: '', priorHead: priorSha, priorStatus, priorFingerprint, outcome });
    }
  } catch (error) {
    if (error instanceof GitIntegrityError) throw error;
    if (observer?.redInterrupt && !controller.signal.aborted) {
      const red = observer.redInterrupt;
      const recoveryError = redact(ObserverProtocol.formatRecovery(red)).slice(0, MILESTONE_SUMMARY_LIMIT);
      const maxRed = observerConfig?.maxRedInterrupts ?? OBSERVER_LIMITS.maxRedInterrupts.default;
      if (observerRedInterrupts < maxRed) {
        progress('Параллельный наблюдатель прервал попытку (RED); запуск авто-корректировки.\n');
        return { recovered: true, recoveryError, observerRedInterrupt: true };
      }
      progress('Параллельный наблюдатель: лимит red-прерываний исчерпан; этап возвращается на доработку.\n');
      outcome = { verdict: AgentVerdict.ChangesRequested, summary: recoveryError };
      const exhaustedSaved: StageResult = {
        key, head: priorSha, fingerprint: '', priorHead: priorSha, priorStatus, priorFingerprint, outcome,
        checkAttempt: (run.usageAttempts?.length ?? 0) + 1,
      };
      return { recovered: false, outcome, saved: exhaustedSaved, priorStatus };
    }
    const message = `${profile.role}/${profile.runner}: ${error instanceof Error ? error.message : String(error)}`;
    if (recoveringAgentCall && !(error instanceof TerminalAgentError) && !hasDoctorRepair && !hasRecovery && !controller.signal.aborted && !hasChannelError()) {
      const recoveryError = redact(message).slice(0, 2000);
      progress('Автоматическое восстановление этапа: ' + recoveryError + '\n');
      return { recovered: true, recoveryError };
    }
    throw new Error(message);
  } finally {
    clearBudget();
    controller.signal.removeEventListener('abort', forwardAbort);
    await observer?.close();
    if (pendingPreparation) {
      controller.abort();
      await pendingPreparation.catch(() => {});
      pendingPreparation = undefined;
    }
    try {
      await journal.close();
    } finally {
      await phase(RunPhase.Preparing, 'Вызов агента завершён; сохранение результата worker.');
      const sample = getMetering();
      if (sample) {
        setMetering(undefined);
        await reportUsage(sample, usageComplete);
      }
    }
  }

  const saved: StageResult = {
    key, head: priorSha, fingerprint: '', priorHead: priorSha, priorStatus, priorFingerprint, outcome,
    checkAttempt: (run.usageAttempts?.length ?? 0) + 1,
  };
  if (outcome.verdict === AgentVerdict.Pass) await checkpoint.save(saved);
  return { recovered: false, outcome, saved, priorStatus };
}
