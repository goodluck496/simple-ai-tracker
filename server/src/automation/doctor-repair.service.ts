import { asyncList } from '../core/async-list.js';
import {
  AgentRole,
  RESUMABLE_RUN_STATUSES,
  type AgentRun,
  type AutomationSettings,
  type ProposedFix,
} from '../../../shared/automation/contracts.js';
import { WORKFLOW_PRESETS } from '../../../shared/automation/workflow-migration.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import { TrackerError } from '../core/errors.js';
import type { Repositories } from '../domain/ports.js';
import type { Clock, TaskService } from '../services/task-service.js';
import { doctorRepairStage, publicRun, requireRun } from './automation-shared.js';
import { ImprovementService } from './improvement-service.js';
import { PipelineDoctor } from './pipeline-doctor.js';
import type { ProjectRequests } from './project-requests.js';
import type { AgentRunRepository } from './run-repository.js';

export interface DoctorRepairDeps {
  readonly runs: AgentRunRepository;
  readonly repos: Repositories;
  readonly tasks: TaskService;
  readonly clock: Clock;
  readonly workspace: string;
  readonly improvements: ImprovementService;
  readonly projects: () => ProjectRequests;
  readonly settings: () => Promise<AutomationSettings>;
  readonly activeTaskIds: () => Promise<string[]>;
  readonly enqueue: (taskId: string, draft?: unknown, persistSettings?: boolean) => Promise<AgentRun | undefined>;
  readonly enqueueWithPreflight?: (
    taskId: string,
    draft?: unknown,
    persistSettings?: boolean,
    options?: { probeTimeoutMs?: number; pollIntervalMs?: number },
  ) => Promise<AgentRun>;
  readonly resume: (id: string, replacementProfileId?: unknown, replacementModel?: unknown, repair?: boolean) => Promise<AgentRun>;
}

export class DoctorRepairService {
  private readonly doctor = new PipelineDoctor();

  public constructor(private readonly deps: DoctorRepairDeps) {}

  public async diagnoseFix(id: string): Promise<ProposedFix> {
    const run = await requireRun(this.deps.runs, this.deps.projects(), id);
    if (!RESUMABLE_RUN_STATUSES.includes(run.status)) throw new TrackerError('CONFLICT', 'Анализ доступен после остановки запуска.');
    const occurrence = await this.deps.runs.latestOccurrence(id);
    const origin = occurrence && (await this.deps.runs.eventById(id, occurrence.eventId));
    const events = (await this.deps.runs.events(id)).map(e => e.text);
    if (origin && !events.includes(origin.text)) events.unshift(origin.text);
    const fix = await this.doctor.diagnose(run, events);
    if (fix.diagnosis?.confidence !== 'unknown' && fix.action === 'advice_only' && doctorRepairStage(run) !== undefined) {
      fix.action = 'repair_stage';
    }
    return await this.deps.runs.db.transaction(async () => {
      const current = await requireRun(this.deps.runs, this.deps.projects(), id);
      if (
        current.status !== run.status
        || current.updatedAt !== run.updatedAt
        || current.revision !== run.revision
        || (await this.deps.runs.latestOccurrence(id))?.eventId !== occurrence?.eventId
      ) {
        throw new TrackerError('CONFLICT', 'Запуск изменился во время диагностики.');
      }
      if (occurrence) {
        fix.occurrenceEventId = occurrence.eventId;
        await this.deps.improvements.recommend(occurrence, `${fix.title}. ${fix.explanation}`);
      }
      await this.deps.runs.save({ ...current, proposedFix: fix });
      return fix;
    });
  }

  public async applyFix(id: string): Promise<AgentRun> {
    const run = await requireRun(this.deps.runs, this.deps.projects(), id);
    if (!run.proposedFix) throw new TrackerError('CONFLICT', 'Нет предложенного исправления.');
    if (!RESUMABLE_RUN_STATUSES.includes(run.status)) throw new TrackerError('CONFLICT', 'Сначала остановите запуск.');
    if (run.proposedFix.action === 'repair_stage') return await this.deps.resume(id, undefined, undefined, true);
    if (run.proposedFix.action === 'retry_stage') return await this.deps.resume(id);
    if (run.proposedFix.action === 'accept_risk') {
      await this.doctor.apply(run, run.proposedFix);
      return await this.deps.resume(id);
    }
    await this.doctor.apply(run, run.proposedFix);
    const now = this.deps.clock.now();
    const updated: AgentRun = { ...run, proposedFix: null, updatedAt: now, summary: `Применено авто-исправление: ${run.proposedFix.title}` };
    await this.deps.runs.save(updated);
    await this.deps.runs.event(id, 'resumed', `Применено авто-исправление: ${run.proposedFix.title}. Запуск готов к продолжению.`, now);
    return publicRun(updated);
  }

  public async discardFix(id: string): Promise<AgentRun> {
    const run = await requireRun(this.deps.runs, this.deps.projects(), id);
    const now = this.deps.clock.now();
    const updated: AgentRun = { ...run, proposedFix: null, updatedAt: now };
    await this.deps.runs.save(updated);
    await this.deps.runs.event(id, 'cancelled', 'Предложение диагностики отклонено.', now);
    return publicRun(updated);
  }

  private async resolveOrCreateImprovementTask(
    settings: AutomationSettings,
    input: { kind: string; causeKey?: string; title: string; rationale: string; targetId?: string },
  ): Promise<string> {
    const featureId = settings.improvementFeatureId?.trim() || (this.deps.workspace === 'simple-ai-tracker' ? 'SAT-55' : undefined);
    let taskId = input.targetId?.trim() || '';
    if (taskId) {
      try { await this.deps.tasks.getTaskCard(taskId); } catch { taskId = ''; }
    }
    if (!taskId) {
      const parentId = featureId && (await this.deps.repos.tasks.findById(featureId))?.type === 'feature' ? featureId : undefined;
      const created = await this.deps.tasks.createTask({
        title: input.title.trim().slice(0, 200) || 'Улучшение процесса автоматизации',
        description: `## Тип улучшения: ${input.kind}\n\n${input.rationale.trim()}\n\nКлюч кластера: \`${input.causeKey ?? 'manual'}\``,
        parentId,
        status: TaskStatus.Backlog,
        actor: 'agent',
      });
      taskId = created.id;
    }
    return taskId;
  }

  private buildMetaRunSettings(settings: AutomationSettings): AutomationSettings {
    const metaPreset = WORKFLOW_PRESETS.find(p => p.id === 'self-improvement');
    const metaGraph = metaPreset ? metaPreset.build(settings) : undefined;
    const hasAnalyst = settings.agents.some(a => a.role === AgentRole.Analyst);
    const hasDev = settings.agents.some(a => a.role === AgentRole.Developer);
    const metaPipeline = [
      ...(hasAnalyst ? [settings.agents.find(a => a.role === AgentRole.Analyst)!.id] : []),
      ...(hasDev ? [settings.agents.find(a => a.role === AgentRole.Developer)!.id] : []),
    ];
    return {
      ...settings,
      ...(metaPipeline.length ? { pipeline: metaPipeline, pipelineRoutes: [] } : {}),
      ...(metaGraph ? { workflowGraph: metaGraph } : {}),
    };
  }

  public async applyImprovementProposal(input: {
    kind: string;
    causeKey?: string;
    title: string;
    rationale: string;
    targetId?: string;
    enqueueMeta?: boolean;
  }): Promise<{ taskId: string; run?: AgentRun }> {
    const settings = await this.deps.settings();
    const taskId = await this.resolveOrCreateImprovementTask(settings, input);

    if (!input.enqueueMeta) return { taskId };
    if ((await this.deps.activeTaskIds()).includes(taskId)) return { taskId };

    const runSettings = this.buildMetaRunSettings(settings);
    const run = await this.deps.enqueue(taskId, runSettings, false);
    return run ? { taskId, run } : { taskId };
  }

  public async applyImprovementProposalWithPreflight(
    input: {
      kind: string;
      causeKey?: string;
      title: string;
      rationale: string;
      targetId?: string;
      enqueueMeta?: boolean;
    },
    options?: { probeTimeoutMs?: number; pollIntervalMs?: number },
  ): Promise<{ taskId: string; run?: AgentRun }> {
    const settings = await this.deps.settings();
    const taskId = await this.resolveOrCreateImprovementTask(settings, input);

    if (!input.enqueueMeta) return { taskId };
    if ((await this.deps.activeTaskIds()).includes(taskId)) return { taskId };

    const runSettings = this.buildMetaRunSettings(settings);
    if (this.deps.enqueueWithPreflight) {
      const run = await this.deps.enqueueWithPreflight(taskId, runSettings, false, options);
      return { taskId, run };
    }
    const run = await this.deps.enqueue(taskId, runSettings, false);
    return run ? { taskId, run } : { taskId };
  }

  private async collectImprovementProposals(sourceTaskId?: string) {
    const settings = await this.deps.settings();
    const policy = settings.selfImprovement;
    if (!policy?.enabled) return null;
    // SAT-99: карточка-эксперимент исследования рынка не запускает мета-улучшение сама по себе.
    if (sourceTaskId && (await this.deps.improvements.isMarketExperiment(sourceTaskId))) return null;
    const featureId = settings.improvementFeatureId?.trim() || (this.deps.workspace === 'simple-ai-tracker' ? 'SAT-55' : undefined);
    if (sourceTaskId && featureId) {
      const source = await this.deps.repos.tasks.findById(sourceTaskId);
      if (sourceTaskId === featureId || source?.parentId === featureId) return null;
    }
    const minRepeats = policy.minRepeats ?? 3;
    const now = this.deps.clock.now();
    const from = new Date(Date.parse(now) - 30 * 86400000).toISOString();
    const cohort = await this.deps.runs.cohort({ from, to: now });
    const occurrences = (await asyncList.flatMap(cohort, async r => await this.deps.runs.occurrences(r.id)));
    const audits = await this.deps.runs.stageAudits({ from, to: now });
    const proposals = ImprovementService.generateProposals(occurrences, audits, minRepeats);
    return { policy, proposals };
  }

  public async evaluateSelfImprovement(sourceTaskId?: string): Promise<{ triggered: { taskId: string; runId?: string }[] }> {
    const collected = await this.collectImprovementProposals(sourceTaskId);
    if (!collected) return { triggered: [] };
    const { policy, proposals } = collected;
    const triggered: { taskId: string; runId?: string }[] = [];

    for (const proposal of proposals) {
      const targetId = proposal.targetId;
      if (targetId && (await this.deps.activeTaskIds()).includes(targetId)) continue;
      if (targetId && (await this.deps.runs.list(targetId)).length > 0) continue;
      try {
        const applied = await this.applyImprovementProposal({
          ...proposal,
          enqueueMeta: policy.autoEnqueueMeta === true,
        });
        triggered.push({ taskId: applied.taskId, runId: applied.run?.id });
      } catch {
        // Never break normal pipeline failure recording if meta-enqueue is blocked.
      }
    }
    return { triggered };
  }

  public async evaluateSelfImprovementWithPreflight(
    sourceTaskId?: string,
    options?: { probeTimeoutMs?: number; pollIntervalMs?: number },
  ): Promise<{ triggered: { taskId: string; runId?: string }[] }> {
    const collected = await this.collectImprovementProposals(sourceTaskId);
    if (!collected) return { triggered: [] };
    const { policy, proposals } = collected;
    const triggered: { taskId: string; runId?: string }[] = [];

    for (const proposal of proposals) {
      const targetId = proposal.targetId;
      if (targetId && (await this.deps.activeTaskIds()).includes(targetId)) continue;
      if (targetId && (await this.deps.runs.list(targetId)).length > 0) continue;
      try {
        const applied = await this.applyImprovementProposalWithPreflight(
          {
            ...proposal,
            enqueueMeta: policy.autoEnqueueMeta === true,
          },
          options,
        );
        triggered.push({ taskId: applied.taskId, runId: applied.run?.id });
      } catch {
        // Never break evaluation or trigger recursive diagnostics if preflight blocks meta-enqueue.
      }
    }
    return { triggered };
  }
}
