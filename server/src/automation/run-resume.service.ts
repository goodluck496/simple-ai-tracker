import { asyncList } from '../core/async-list.js';
import { randomUUID } from 'node:crypto';
import {
  AgentRole,
  EVIDENCE_AGENT_ROLES,
  MergePolicy,
  RESUMABLE_RUN_STATUSES,
  RunStatus,
  type AgentRun,
  type AutomationSettings,
} from '../../../shared/automation/contracts.js';
import { RUN_BUDGET_FIELDS, RunBudget } from '../../../shared/automation/budget.js';
import { Decomposition, type TaskDagNode } from '../../../shared/automation/decomposition.js';
import { McpSelection } from '../../../shared/automation/mcp-selection.js';
import { PipelinePolicy } from '../../../shared/automation/pipeline-policy.js';
import { RunPhase } from '../../../shared/automation/queue.js';
import { WorkflowEngine } from '../../../shared/automation/workflow-engine.js';
import { WorkflowNodeKind, WorkflowNodeStatus } from '../../../shared/automation/workflow-graph.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import { TrackerError } from '../core/errors.js';
import type { Clock, TaskService } from '../services/task-service.js';
import { doctorRepairStage, isAwaitingPlanApproval, publicRun, requireRun } from './automation-shared.js';
import type { ProjectRequests } from './project-requests.js';
import { RunDagService } from './run-dag.service.js';
import type { AgentRunRepository } from './run-repository.js';
import { AutomationSettingsValidator } from './settings.js';

export interface RunResumeDeps {
  readonly runs: AgentRunRepository;
  readonly tasks: TaskService;
  readonly clock: Clock;
  readonly projects: () => ProjectRequests;
  readonly settings: () => Promise<AutomationSettings>;
  readonly syncDagNodeState: (parentRunId: string, nodeKey: string, patch: Partial<TaskDagNode>, now: string) => Promise<void>;
}

export class RunResumeService {
  public constructor(private readonly deps: RunResumeDeps) {}

  public async handleQuestionsAnswered(taskId: string): Promise<AgentRun | undefined> {
    if (!(await this.deps.settings()).autoResumeOnAnswer) return undefined;
    const waiting = (await this.deps.runs.list(taskId)).find(r => r.status === RunStatus.Waiting && !r.cleanup);
    if (!waiting) return undefined;
    try {
      const resumed = await this.resume(waiting.id);
      await this.deps.runs.event(waiting.id, 'resumed', 'Автоматическое возобновление после ответа на все открытые вопросы.', this.deps.clock.now());
      return resumed;
    } catch {
      return undefined;
    }
  }

  public async changeStageProfile(id: string, stage: unknown, profileId: unknown, model?: unknown, expectedProfileId?: unknown): Promise<AgentRun> {
    return await this.deps.runs.db.transaction(async () => {
      const projects = this.deps.projects();
      const run = await requireRun(this.deps.runs, projects, id);
      if (!Number.isSafeInteger(stage) || typeof stage !== 'number' || stage < run.stage || stage >= run.settings.pipeline.length) {
        throw new TrackerError('CONFLICT', 'Можно менять только текущий или будущий этап. Обновите сведения о запуске.');
      }
      if (run.cleanup || run.feature || (await projects.hasPreviewPatch(run.id)) || ![RunStatus.Queued, RunStatus.Running, ...RESUMABLE_RUN_STATUSES].includes(run.status)) {
        throw new TrackerError('CONFLICT', 'Для этого состояния смена профиля недоступна.');
      }
      if (run.status === RunStatus.Running && stage === run.stage) {
        throw new TrackerError('CONFLICT', 'Сначала остановите текущий этап. Будущие этапы можно менять во время работы.');
      }
      const original = run.settings.agents.find(a => a.id === run.settings.pipeline[stage])!;
      if (expectedProfileId !== undefined && expectedProfileId !== original.id) {
        throw new TrackerError('CONFLICT', 'Профиль этапа уже изменился. Обновите запуск.');
      }
      const configured = await this.deps.settings();
      const replacement = configured.agents.find(a => a.id === profileId && a.role === original.role);
      const connection = configured.connections.find(c => c.id === replacement?.connectionId);
      if (!replacement || !connection) throw new TrackerError('VALIDATION_FAILED', 'Выберите профиль той же роли из настроек проекта.');
      const selectedModel = model ?? replacement.model;
      if (typeof selectedModel !== 'string' || !selectedModel.trim() || selectedModel.length > 300 || /[\x00-\x1f]/.test(selectedModel)) {
        throw new TrackerError('VALIDATION_FAILED', 'Invalid replacement model.');
      }
      const newId = randomUUID(), connectionId = randomUUID();
      const settings = new AutomationSettingsValidator().validate({
        ...run.settings,
        agents: [...run.settings.agents, { ...replacement, id: newId, connectionId, model: selectedModel }],
        connections: [...run.settings.connections, { ...connection, id: connectionId }],
        pipeline: run.settings.pipeline.map((value, index) => index === stage ? newId : value),
      });
      const now = this.deps.clock.now();
      const updated: AgentRun = {
        ...run,
        settings,
        updatedAt: now,
        profileOverrides: [...new Set([...(run.profileOverrides ?? []), stage])],
        routing: run.routing ? { ...run.routing, decision: { ...run.routing.decision, assignments: run.routing.decision.assignments.filter(a => a.stage !== stage) } } : undefined,
      };
      if (stage === run.stage) {
        updated.revision++;
        updated.stageMemory = undefined;
        updated.workPlan = undefined;
        updated.acceptance = undefined;
        updated.manualAcceptance = undefined;
        updated.doctorRepair = undefined;
      }
      await this.deps.runs.save(updated);
      await this.deps.runs.event(id, 'profile', `Профиль этапа ${stage + 1} (${original.role}) изменён пользователем: ${replacement.runner} · ${selectedModel}. Рабочая ветка и потраченный бюджет сохранены.`, now);
      return publicRun(updated);
    });
  }

  public async resume(
    id: string,
    replacementProfileId?: unknown,
    replacementModel?: unknown,
    repair = false,
    refreshChecks = false,
    retryCurrent = false,
  ): Promise<AgentRun> {
    return await this.deps.runs.db.transaction(async () => {
      const projects = this.deps.projects();
      const run = await requireRun(this.deps.runs, projects, id);
      if (run.cleanup) throw new TrackerError('CONFLICT', 'Рабочая копия очищается или уже очищена. Создайте новый запуск.');
      const acceptedMerge = run.status === RunStatus.Review && !!run.acceptedSha && run.acceptedSha === run.commitSha
        && run.stage >= run.settings.pipeline.length && run.settings.mergePolicy === MergePolicy.Local;
      if (isAwaitingPlanApproval(run)) throw new TrackerError('CONFLICT', 'Согласуйте план через ручную приёмку.');
      if (run.dag?.phase === 'draft') throw new TrackerError('CONFLICT', 'Подтвердите граф подзадач (Task DAG) в карточке задачи перед запуском.');
      if (run.dag && run.dag.phase !== 'completed') {
        if (run.status === RunStatus.Waiting) {
          throw new TrackerError('CONFLICT', 'Родительский запуск уже ожидает выполнения подзадач DAG.');
        }
        if (!RESUMABLE_RUN_STATUSES.includes(run.status)) {
          throw new TrackerError('CONFLICT', 'Run cannot be resumed.');
        }
        const now = this.deps.clock.now();
        const recovered: AgentRun = {
          ...run,
          status: RunStatus.Waiting,
          leaseToken: null,
          workerId: null,
          leaseUntil: null,
          finishedAt: undefined,
          updatedAt: now,
          summary: 'Возобновлено ожидание выполнения подзадач DAG.',
        };
        await this.deps.runs.save(recovered);
        await this.deps.runs.event(id, 'resumed', recovered.summary, now);
        return publicRun(recovered);
      }
      if (!RESUMABLE_RUN_STATUSES.includes(run.status) && !acceptedMerge) throw new TrackerError('CONFLICT', 'Run cannot be resumed.');
      if ((await projects.hasPreviewPatch(run.id))) throw new TrackerError('CONFLICT', 'Сначала откатите патч проверки.');
      const mergeOnly = run.stage >= run.settings.pipeline.length && run.settings.mergePolicy === MergePolicy.Local;
      const budgetReason = RunBudget.reason(run, Date.parse(this.deps.clock.now()));
      if (budgetReason && !mergeOnly) throw new TrackerError('CONFLICT', `${budgetReason} Increase this run budget explicitly, then resume. Spent usage is retained.`);
      if (run.stage >= run.settings.pipeline.length && !mergeOnly) throw new TrackerError('CONFLICT', 'All stages finished; resolve the merge manually.');
      const task = await this.deps.tasks.getTaskCard(Decomposition.child(run)?.taskId ?? run.taskId);
      if (task.openQuestionsCount) throw new TrackerError('CONFLICT', 'Answer task questions first.');
      if (task.status === TaskStatus.Done || (task.status === TaskStatus.Review && !mergeOnly)) throw new TrackerError('CONFLICT', 'Task is already complete or in review.');
      if ((await this.deps.runs.hasActive(run.taskId)) && run.status !== RunStatus.Waiting) throw new TrackerError('CONFLICT', 'Task already has another active run.');
      if ((await asyncList.some(run.feature?.children, async c => await this.deps.runs.hasActive(c.taskId)))) throw new TrackerError('CONFLICT', 'A child has an independent active run; stop it before resuming the feature.');
      const reroute = !!run.routing && run.routing.sourceDescription !== (task.description ?? '');
      const resumeGraph = WorkflowEngine.resolveGraph(run.settings);
      const currentMcpReqKey = McpSelection.requirementsKey({
        description: task.description ?? '',
        type: task.type,
        requiresManualTest: task.requiresManualTest,
        tags: task.tags,
      });
      const currentMcpGraphVersion = WorkflowEngine.version(resumeGraph);
      const mcpDrift = !!run.mcpSelection && (
        run.mcpSelection.requirementsKey !== currentMcpReqKey
        || run.mcpSelection.graphVersion !== currentMcpGraphVersion
      );
      const reselectMcp = !reroute && mcpDrift;
      const mcpOwner = McpSelection.ownerStage(run.settings, resumeGraph, [resumeGraph.entryNodeId]);
      if (reroute && run.feature) throw new TrackerError('CONFLICT', 'Изменились требования декомпозированной фичи: перепроверьте дочерние планы перед продолжением. Рабочие копии сохранены.');
      if (reroute && (replacementProfileId !== undefined || replacementModel !== undefined || retryCurrent)) {
        throw new TrackerError('CONFLICT', 'Изменились требования. Сначала используйте обычное продолжение для повторной маршрутизации.');
      }
      const role = run.settings.agents.find((agent) => agent.id === run.settings.pipeline[run.stage])?.role;
      if (retryCurrent && (!role || !EVIDENCE_AGENT_ROLES.includes(role) || repair || refreshChecks
        || replacementProfileId !== undefined || replacementModel !== undefined)) {
        throw new TrackerError('CONFLICT', 'Повтор доступен только для текущего этапа проверки.');
      }
      const repairStage = repair && !reroute ? doctorRepairStage(run) : undefined;
      if (repair && !reroute && (repairStage === undefined || run.proposedFix?.action !== 'repair_stage')) {
        throw new TrackerError('CONFLICT', 'Нет доступного этапа для исправления.');
      }
      if (repair && !reroute) {
        const reason = RunBudget.reason(run, Date.parse(this.deps.clock.now()), true);
        if (reason) throw new TrackerError('CONFLICT', reason);
      }
      const waitingDeveloper = run.status === RunStatus.Waiting && role && EVIDENCE_AGENT_ROLES.includes(role)
        ? Decomposition.child(run)?.developerStage ?? run.feature?.finalDeveloperStage ?? run.settings.pipeline.findIndex((aid) => run.settings.agents.find((agent) => agent.id === aid)?.role === AgentRole.Developer)
        : -1;
      const stage = reroute
        ? run.settings.pipeline.findIndex(aid => run.settings.agents.find(a => a.id === aid)?.role === AgentRole.Router)
        : reselectMcp && mcpOwner ? mcpOwner.stage
        : retryCurrent ? run.stage
        : repairStage ?? (waitingDeveloper >= 0 ? waitingDeveloper : run.stage);
      if (stage < 0) throw new TrackerError('CONFLICT', 'Для обновления требований нужен этап роутера. Рабочая копия сохранена.');
      let settings = run.settings;
      const repository = (value: string) => value.trim().replace(/\\/g, '/').replace(/\/$/, '');
      if (refreshChecks) {
        const project = new AutomationSettingsValidator().validate((await this.deps.settings()));
        if (repository(project.repositoryPath) !== repository(settings.repositoryPath) || !project.checks.length) {
          throw new TrackerError('CONFLICT', 'Сохраните обязательные проверки в настройках того же проекта, что и у этого запуска.');
        }
        settings = { ...settings, checks: project.checks, postOperations: project.postOperations, maxStageToolCalls: project.maxStageToolCalls };
      } else if (run.status === RunStatus.Interrupted || run.phase === RunPhase.PostOp) {
        try {
          const project = new AutomationSettingsValidator().validate((await this.deps.settings()));
          if (repository(project.repositoryPath) === repository(settings.repositoryPath)) {
            settings = { ...settings, postOperations: project.postOperations };
          }
        } catch { /* Keep snapshot settings if project settings are temporarily incomplete. */ }
      }
      if (replacementProfileId !== undefined || replacementModel !== undefined) {
        if (run.status !== RunStatus.Failed || mergeOnly || !role) throw new TrackerError('CONFLICT', 'Only a failed agent stage can switch profiles.');
        const configured = await this.deps.settings();
        const replacement = configured.agents.find(agent => agent.id === replacementProfileId && agent.role === role);
        const connection = configured.connections.find(entry => entry.id === replacement?.connectionId);
        if (!replacement || !connection) throw new TrackerError('VALIDATION_FAILED', 'Choose a configured profile for the same role.');
        if (replacementModel !== undefined && (typeof replacementModel !== 'string' || !replacementModel.trim()
          || replacementModel.length > 300 || /[\x00-\x1f]/.test(replacementModel))) {
          throw new TrackerError('VALIDATION_FAILED', 'Invalid replacement model.');
        }
        const current = settings.agents.find(agent => agent.id === settings.pipeline[stage])!;
        const profileId = randomUUID();
        const connectionId = randomUUID();
        settings = new AutomationSettingsValidator().validate({
          ...settings,
          connections: [...settings.connections, { ...connection, id: connectionId }],
          agents: [...settings.agents, { ...replacement, model: replacementModel ?? replacement.model, id: profileId, connectionId, instructions: current.instructions }],
          pipeline: settings.pipeline.map((agentId, index) => index === stage ? profileId : agentId),
        });
      }
      const updated: AgentRun = {
        ...run, settings, stage, status: RunStatus.Queued, proposedFix: null, leaseToken: null,
        workerId: null, leaseUntil: null, updatedAt: this.deps.clock.now(), finishedAt: undefined,
      };
      // Recover post-DAG parent runs whose workflowState.activeNodeId was left on an earlier node.
      if (!reroute && updated.dag?.phase === 'completed' && updated.settings.workflowGraph && updated.workflowState) {
        const activeNode = updated.settings.workflowGraph.nodes.find(n => n.id === updated.workflowState!.activeNodeId);
        const expectedProfileId = updated.settings.pipeline[updated.stage];
        if (!activeNode || activeNode.kind !== WorkflowNodeKind.Agent || activeNode.profileId !== expectedProfileId) {
          const target = RunDagService.resolveDagFinalTarget(updated.settings, updated.stage);
          if (target.activeNodeId) {
            updated.stage = target.stage;
            updated.workflowState = {
              ...updated.workflowState,
              activeNodeId: target.activeNodeId,
              activeEdgeId: null,
              nodeStatus: WorkflowNodeStatus.Idle,
              nodeProgressPercent: 0,
              activeSubNodeId: undefined,
              subNodeStatus: undefined,
              subNodeProgressPercent: undefined,
              subTrace: [],
            };
          }
        }
      }
      if (updated.dagParentRunId && updated.dagNodeKey) {
        await this.deps.syncDagNodeState(updated.dagParentRunId, updated.dagNodeKey, { status: 'backlog', error: undefined }, updated.updatedAt);
      }
      if (reroute) {
        updated.revision++;
        updated.routing = undefined;
        updated.mcpSelection = undefined;
        updated.acceptance = undefined;
        updated.manualAcceptance = undefined;
        updated.stageMemory = undefined;
        updated.workPlan = undefined;
        updated.doctorRepair = undefined;
        updated.routeRetries = undefined;
        updated.planProposal = undefined;
        updated.planGate = undefined;
        updated.codeMap = undefined;
        updated.agentThreads = undefined;
        updated.planAttempt = undefined;
        updated.lastRoute = undefined;
        updated.acceptedSha = undefined;
        updated.summary = 'Требования изменились: повторная маршрутизация и анализ в сохранённой рабочей ветке.';
      } else if (reselectMcp) {
        updated.mcpSelection = undefined;
        if (mcpOwner && updated.workflowState) {
          updated.workflowState = {
            ...updated.workflowState,
            activeNodeId: mcpOwner.nodeId,
            activeEdgeId: null,
            nodeStatus: WorkflowNodeStatus.Idle,
            nodeProgressPercent: 0,
          };
        }
      }
      updated.retryCurrentStage = retryCurrent ? stage : undefined;
      if (retryCurrent) {
        updated.revision++;
        updated.stageMemory = undefined;
      }
      if (repairStage !== undefined) {
        updated.revision++;
        updated.doctorRepair = {
          stage,
          failedStage: run.stage,
          revision: updated.revision,
          diagnostic: [run.proposedFix!.title, run.summary.slice(-2400), run.proposedFix!.explanation.slice(0, 1800)].join('\n').slice(0, 4500),
        };
      }
      await this.deps.runs.restore(id);
      await this.deps.runs.save(updated);
      await this.deps.runs.event(
        id,
        'resumed',
        reroute ? 'Требования изменились: запуск возвращён к роутеру (выбор MCP будет пересчитан). Коммиты, рабочая копия и израсходованный бюджет сохранены; прежняя приёмка сброшена.'
          : reselectMcp ? (mcpOwner
            ? `Требования или граф изменились: выбор MCP сброшен для пересчёта на этапе ${mcpOwner.stage + 1} (${mcpOwner.role}).`
            : 'Требования или граф изменились: сохранённый выбор MCP сброшен, будут применены базовые правила.')
          : retryCurrent ? `Повтор только текущей проверки: этап ${stage + 1}. При замечаниях запуск остановится для решения пользователя.`
          : refreshChecks ? 'Продолжение в прежней рабочей ветке с обновлёнными проверками проекта.'
          : repair ? 'Исправление по диагнозу Pipeline Doctor поставлено в очередь.'
          : replacementProfileId === undefined ? 'Продолжение с сохранёнными настройками и checkpoint. Ожидает worker.'
          : 'Текущий этап поставлен в очередь с другим профилем агента. Рабочая ветка сохранена.',
        this.deps.clock.now(),
      );
      return publicRun(updated);
    });
  }

  public async extendBudget(id: string, input: unknown): Promise<AgentRun> {
    return await this.deps.runs.db.transaction(async () => {
      const run = await requireRun(this.deps.runs, this.deps.projects(), id);
      if (!RESUMABLE_RUN_STATUSES.includes(run.status)) throw new TrackerError('CONFLICT', 'Stop the run before changing its budget.');
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TrackerError('VALIDATION_FAILED', 'Only run budget limits can be changed.');
      const settings = { ...run.settings };
      const changes: string[] = [];
      for (const [key, value] of Object.entries(input)) {
        const field = RUN_BUDGET_FIELDS.find(entry => entry.key === key);
        if (!field) throw new TrackerError('VALIDATION_FAILED', 'Only run budget limits can be changed.');
        const previous = RunBudget.value(run, field);
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < field.min || value > field.max) {
          throw new TrackerError('VALIDATION_FAILED', `${field.label} — введите целое число от ${field.min} до ${field.max}.`);
        }
        if (value === previous) continue;
        if (RunBudget.calculated(run, field.key)) throw new TrackerError('VALIDATION_FAILED', 'Число вызовов и резерв доработок этой фичи определены планом.');
        if (value < previous) throw new TrackerError('VALIDATION_FAILED', 'Existing run limits can only increase.');
        settings[field.key] = value;
        changes.push(`${field.label}: ${previous} → ${value}`);
      }
      if (!changes.length) return publicRun(run);
      const { maxAgentCalls, maxInputTokens, maxRunMinutes, maxStageToolCalls, timeoutMinutes, maxRevisions } = run.settings;
      const checkpointBudgets = { maxRevisions, ...(run.checkpointBudgets ?? { maxAgentCalls, maxInputTokens, maxRunMinutes, maxStageToolCalls, timeoutMinutes }) };
      const updated = { ...run, settings, checkpointBudgets, updatedAt: this.deps.clock.now() };
      await this.deps.runs.save(updated);
      await this.deps.runs.event(id, 'budget', changes.join(', '), updated.updatedAt);
      return publicRun(updated);
    });
  }
}
