import { asyncList } from '../core/async-list.js';
import { randomUUID } from 'node:crypto';
import { AgentRole, RunStatus, type AgentRun, type AutomationSettings } from '../../../shared/automation/contracts.js';
import { Decomposition, type TaskDagNode, type TaskDagState } from '../../../shared/automation/decomposition.js';
import { PipelinePolicy } from '../../../shared/automation/pipeline-policy.js';
import { RunPhase } from '../../../shared/automation/queue.js';
import { WorkflowEdgeTrigger, WorkflowNodeKind, WorkflowNodeStatus } from '../../../shared/automation/workflow-graph.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import { TrackerError } from '../core/errors.js';
import type { Clock, TaskService } from '../services/task-service.js';
import { LEASE_MS, requireRun } from './automation-shared.js';
import { FeaturePlanning } from './feature-planning.js';
import type { ProjectRequests } from './project-requests.js';
import type { AgentRunRepository } from './run-repository.js';

export interface RunDagDeps {
  readonly runs: AgentRunRepository;
  readonly tasks: TaskService;
  readonly clock: Clock;
  readonly projects: () => ProjectRequests;
}

export class RunDagService {
  public constructor(private readonly deps: RunDagDeps) {}

  public async getTaskDag(taskId: string) {
    await this.deps.tasks.getTaskCard(taskId);
    const run = await this.deps.runs.latestTaskDagRun(taskId);
    if (!run?.dag) return null;
    return await this.dagResponse(run);
  }

  public async getRunDag(runId: string) {
    const run = await requireRun(this.deps.runs, this.deps.projects(), runId);
    if (!run.dag) throw new TrackerError('TASK_NOT_FOUND', 'У запуска нет графа декомпозиции (Task DAG).');
    return await this.dagResponse(run);
  }

  public async updateDagEdges(runId: string, expectedRevision: unknown, edges: unknown) {
    return await this.deps.runs.db.transaction(async () => {
      const run = await requireRun(this.deps.runs, this.deps.projects(), runId);
      if (!run.dag) throw new TrackerError('VALIDATION_FAILED', 'У запуска нет графа декомпозиции (Task DAG).');
      if (run.dag.phase !== 'draft') {
        throw new TrackerError('CONFLICT', 'Редактирование зависимостей недоступно после подтверждения запуска.', { dag: (await this.dagResponse(run)) });
      }
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== run.dag.revision) {
        throw new TrackerError('CONFLICT', `Граф был изменён в другой вкладке (актуальная ревизия: ${run.dag.revision}). Обновите связи и повторите действие.`, { dag: (await this.dagResponse(run)) });
      }
      if (!Array.isArray(edges)) {
        throw new TrackerError('VALIDATION_FAILED', 'Передайте массив зависимостей edges.');
      }
      let nextDag: TaskDagState;
      try {
        nextDag = Decomposition.applyDraftEdges(run.dag, edges as { from: string; to: string }[]);
      } catch (error) {
        throw new TrackerError('VALIDATION_FAILED', error instanceof Error ? error.message : String(error), { dag: (await this.dagResponse(run)) });
      }
      const now = this.deps.clock.now();
      const updated: AgentRun = { ...run, dag: nextDag, updatedAt: now };
      await this.deps.runs.save(updated);
      await this.deps.runs.event(run.id, 'dag_updated', JSON.stringify({ revision: nextDag.revision, edges: nextDag.edges.length }), now);
      return await this.dagResponse(updated);
    });
  }

  public async confirmDag(runId: string, expectedRevision?: unknown) {
    return await this.deps.runs.db.transaction(async () => {
      const run = await requireRun(this.deps.runs, this.deps.projects(), runId);
      if (!run.dag) throw new TrackerError('VALIDATION_FAILED', 'У запуска нет графа декомпозиции (Task DAG).');
      if (run.dag.phase !== 'draft') {
        if (expectedRevision === undefined || expectedRevision === run.dag.revision) {
          return await this.dagResponse(run);
        }
        throw new TrackerError('CONFLICT', `Граф уже подтверждён (ревизия ${run.dag.revision}).`, { dag: (await this.dagResponse(run)) });
      }
      if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision !== run.dag.revision)) {
        throw new TrackerError('CONFLICT', `Граф был изменён в другой вкладке (актуальная ревизия: ${run.dag.revision}). Проверьте актуальную версию перед подтверждением.`, { dag: (await this.dagResponse(run)) });
      }
      const parent = await this.deps.tasks.getTaskCard(run.taskId);
      const reqKey = FeaturePlanning.requirementsKey(parent);
      const planHash = FeaturePlanning.planHash(parent.plan?.content ?? '');
      if (reqKey !== run.dag.requirementsKey || planHash !== run.dag.planContentHash) {
        throw new TrackerError('CONFLICT', 'Описание или план задачи изменились после построения черновика. Перезапустите анализ для обновления графа.', {
          dag: (await this.dagResponse(run)),
          requirementsStale: true,
        });
      }
      const { keyToTaskId, callBudget } = await FeaturePlanning.materializeDagChildren(run, run.dag, this.deps.tasks);
      const now = this.deps.clock.now();
      const confirmedDag: TaskDagState = {
        ...run.dag,
        phase: 'confirmed',
        confirmedAt: now,
        callBudget,
        nodes: run.dag.nodes.map(node => ({
          ...node,
          taskId: keyToTaskId.get(node.key)!,
          status: 'backlog',
        })),
      };
      if (parent.status !== TaskStatus.InProgress && parent.status !== TaskStatus.Testing && parent.status !== TaskStatus.Review) {
        await this.deps.tasks.setStatus({ id: parent.id, status: TaskStatus.InProgress, actor: 'agent' });
      }
      const title = parent.title.replace(/\s+/g, ' ').slice(0, 120);
      const updated: AgentRun = {
        ...run,
        dag: confirmedDag,
        status: RunStatus.Waiting,
        leaseToken: null,
        workerId: null,
        leaseUntil: null,
        updatedAt: now,
        branch: run.branch ?? `sat/${run.id}`,
        mergeMessage: run.mergeMessage ?? `[#${run.taskId}] - Объединены изменения «${title}» для реализации декомпозированной задачи`,
        settings: { ...run.settings, maxAgentCalls: Math.max(run.settings.maxAgentCalls ?? 0, callBudget.limit) },
        summary: `Граф DAG подтверждён (${confirmedDag.nodes.length} подзадач). Ожидает исполнения узлов.`,
      };
      await this.deps.runs.save(updated);
      await this.deps.runs.event(run.id, 'dag_confirmed', JSON.stringify({ revision: confirmedDag.revision, nodes: confirmedDag.nodes.length }), now);
      return await this.dagResponse(updated);
    });
  }

  public static resolveDagFinalTarget(settings: AutomationSettings, analystStage: number): { stage: number; activeNodeId?: string } {
    const graph = settings.workflowGraph;
    if (graph) {
      const devNode = graph.nodes.find(n => n.kind === WorkflowNodeKind.Agent && n.role === AgentRole.Developer && n.accessMode !== 'read-only')
        ?? graph.nodes.find(n => n.kind === WorkflowNodeKind.Agent && n.role === AgentRole.Developer);
      if (devNode) {
        const visited = new Set<string>([devNode.id]);
        const queue: string[] = [devNode.id];
        while (queue.length) {
          const currentId = queue.shift()!;
          for (const edge of graph.edges) {
            if (edge.from !== currentId) continue;
            if (edge.on && edge.on !== WorkflowEdgeTrigger.Pass) continue;
            if (visited.has(edge.to)) continue;
            visited.add(edge.to);
            const next = graph.nodes.find(n => n.id === edge.to);
            if (!next) continue;
            if (next.kind === WorkflowNodeKind.Agent && next.id !== devNode.id) {
              const stage = settings.pipeline.indexOf(next.profileId);
              if (stage >= 0) return { stage, activeNodeId: next.id };
            }
            queue.push(next.id);
          }
        }
      }
      const fallbackNode = graph.nodes.find(n =>
        n.kind === WorkflowNodeKind.Agent
        && (n.role === AgentRole.Reviewer || n.role === AgentRole.Tester)
        && settings.pipeline.includes(n.profileId),
      );
      if (fallbackNode && fallbackNode.kind === WorkflowNodeKind.Agent) {
        return { stage: settings.pipeline.indexOf(fallbackNode.profileId), activeNodeId: fallbackNode.id };
      }
    }
    const roles = PipelinePolicy.roles(settings);
    const devIdx = roles.indexOf(AgentRole.Developer, analystStage + 1);
    if (devIdx >= 0 && devIdx + 1 < settings.pipeline.length) return { stage: devIdx + 1 };
    const next = PipelinePolicy.passStage(settings, analystStage);
    return { stage: Math.min(next, settings.pipeline.length) };
  }

  public dagFinalStage(settings: AutomationSettings, analystStage: number): number {
    return RunDagService.resolveDagFinalTarget(settings, analystStage).stage;
  }

  public async claimReadyDagNode(workerId: string, now: string): Promise<AgentRun | null> {
    const parents = await this.deps.runs.dagParentsActive();
    for (const parent of parents) {
      const dag = parent.dag;
      if (!dag) continue;
      const parentCard = await this.deps.tasks.getTaskCard(parent.taskId);
      if (parentCard.status === TaskStatus.Done || parentCard.openQuestionsCount) continue;
      const byKey = new Map(dag.nodes.map(n => [n.key, n]));
      const readyNode = (await asyncList.find(dag.nodes, async node => {
        if (node.status !== 'backlog' || !node.taskId) return false;
        if (!node.dependsOn.every(depKey => {
          const dep = byKey.get(depKey);
          return dep?.status === 'merged' && Boolean(dep.mergedSha);
        })) return false;
        const childCard = await this.deps.tasks.getTaskCard(node.taskId);
        if (childCard.status === TaskStatus.Done || childCard.openQuestionsCount) return false;
        if ((await this.deps.runs.hasActive(node.taskId))) return false;
        return true;
      }));
      if (!readyNode || !readyNode.taskId) continue;

      const devProfileId = parent.settings.pipeline.find(id => parent.settings.agents.find(a => a.id === id)?.role === AgentRole.Developer);
      const revProfileId = parent.settings.pipeline.find(id => parent.settings.agents.find(a => a.id === id)?.role === AgentRole.Reviewer);
      if (!devProfileId || !revProfileId) continue;

      const childPipeline = [devProfileId, revProfileId];
      const familyUsedCalls = (parent.usageAttempts?.length ?? 0)
        + (await this.deps.runs.dagChildren(parent.id)).reduce((sum, c) => sum + (c.usageAttempts?.length ?? 0), 0);
      const familyLimit = dag.callBudget?.limit ?? parent.settings.maxAgentCalls ?? 20;
      const remainingCalls = parent.trustedExecution ? familyLimit : Math.max(2, familyLimit - familyUsedCalls);
      const childSettings: AutomationSettings = {
        ...parent.settings,
        pipeline: childPipeline,
        pipelineRoutes: undefined,
        workflowGraph: undefined,
        maxAgentCalls: remainingCalls,
      };
      const childRun: AgentRun = {
        id: randomUUID(),
        taskId: readyNode.taskId,
        dagParentRunId: parent.id,
        dagNodeKey: readyNode.key,
        dagPredecessors: readyNode.dependsOn.map(depKey => {
          const dep = byKey.get(depKey)!;
          return { key: dep.key, title: dep.title, taskId: dep.taskId, mergedSha: dep.mergedSha };
        }),
        status: RunStatus.Running,
        stage: 0,
        revision: 0,
        workerId,
        leaseToken: randomUUID(),
        leaseUntil: new Date(new Date(now).getTime() + LEASE_MS).toISOString(),
        settings: childSettings,
        skillVersions: parent.skillVersions,
        trustedExecution: parent.trustedExecution,
        decompositionAllowed: false,
        createdAt: now,
        startedAt: now,
        updatedAt: now,
        heartbeatAt: now,
        phase: RunPhase.Preparing,
        phaseStartedAt: now,
        attemptStartedAt: now,
        budgetUpdatedAt: now,
        branch: `sat-child/${parent.id}/${readyNode.key}`,
        commitSha: null,
        summary: '',
        usageAttempts: [],
      };
      const updatedParent: AgentRun = {
        ...parent,
        updatedAt: now,
        dag: {
          ...dag,
          phase: 'running',
          nodes: dag.nodes.map(n => n.key === readyNode.key
            ? { ...n, status: 'running', childRunId: childRun.id, error: undefined }
            : n),
        },
      };
      await this.deps.runs.save(childRun);
      await this.deps.runs.save(updatedParent);
      await this.deps.runs.event(parent.id, 'dag_node_started', JSON.stringify({ key: readyNode.key, taskId: readyNode.taskId, childRunId: childRun.id }), now);
      await this.deps.runs.event(childRun.id, RunStatus.Running, `Запуск узла DAG «${readyNode.key}» (родитель ${parent.id}).`, now);
      return childRun;
    }
    return null;
  }

  public async syncDagNodeState(parentRunId: string, nodeKey: string, patch: Partial<TaskDagNode>, now: string): Promise<void> {
    const parent = await this.deps.runs.get(parentRunId);
    if (!parent?.dag) return;
    const nodes = parent.dag.nodes.map(n => n.key === nodeKey ? { ...n, ...patch } : n);
    const hasFailed = nodes.some(n => n.status === 'failed');
    const phase = parent.dag.phase === 'completed' ? 'completed' : hasFailed ? 'failed' : 'running';
    await this.deps.runs.save({
      ...parent,
      updatedAt: now,
      dag: { ...parent.dag, phase, nodes },
    });
  }

  public async completeDagNodeDelivery(parentRunId: string, nodeKey: string, sourceSha: string, mergedSha: string, now: string): Promise<void> {
    const parent = await this.deps.runs.get(parentRunId);
    if (!parent?.dag) return;
    const deliveryId = `${parentRunId}:${nodeKey}:${sourceSha}`;
    const nodes = parent.dag.nodes.map(n => n.key === nodeKey
      ? { ...n, status: 'merged' as const, sourceSha, mergedSha, deliveryId, error: undefined }
      : n);
    const allMerged = nodes.every(n => n.status === 'merged' && Boolean(n.mergedSha));
    let updatedParent: AgentRun = {
      ...parent,
      branch: parent.branch ?? `sat/${parent.id}`,
      commitSha: mergedSha,
      updatedAt: now,
      dag: {
        ...parent.dag,
        phase: allMerged ? 'completed' : nodes.some(n => n.status === 'failed') ? 'failed' : 'running',
        nodes,
      },
    };
    await this.deps.runs.event(parent.id, 'dag_node_merged', JSON.stringify({ key: nodeKey, sourceSha, mergedSha, deliveryId }), now);
    if (allMerged && !parent.dag.finalResumedAt) {
      const target = RunDagService.resolveDagFinalTarget(parent.settings, parent.stage);
      const finalStage = target.activeNodeId ? target.stage : (parent.dag.finalStage ?? target.stage);
      const nextWorkflowState = target.activeNodeId && updatedParent.workflowState
        ? {
          ...updatedParent.workflowState,
          activeNodeId: target.activeNodeId,
          activeEdgeId: null,
          nodeStatus: WorkflowNodeStatus.Idle,
          nodeProgressPercent: 0,
          activeSubNodeId: undefined,
          subNodeStatus: undefined,
          subNodeProgressPercent: undefined,
          subTrace: [],
        }
        : updatedParent.workflowState;
      updatedParent = {
        ...updatedParent,
        stage: finalStage,
        workflowState: nextWorkflowState,
        status: RunStatus.Queued,
        leaseToken: null,
        workerId: null,
        leaseUntil: null,
        summary: `Все ${nodes.length} подзадач DAG влиты в ветку ${updatedParent.branch}. Возобновлены финальные проверки.`,
        dag: {
          ...updatedParent.dag!,
          phase: 'completed',
          finalResumedAt: now,
        },
      };
      await this.deps.runs.event(parent.id, 'dag_completed', JSON.stringify({ nodes: nodes.length, finalStage, activeNodeId: target.activeNodeId, commitSha: mergedSha }), now);
    }
    await this.deps.runs.save(updatedParent);
  }

  private async dagResponse(run: AgentRun) {
    const parent = await this.deps.tasks.getTaskCard(run.taskId);
    const dag = run.dag!;
    const requirementsStale = dag.phase === 'draft' && (
      FeaturePlanning.requirementsKey(parent) !== dag.requirementsKey
      || FeaturePlanning.planHash(parent.plan?.content ?? '') !== dag.planContentHash
    );
    return {
      runId: run.id,
      taskId: run.taskId,
      runStatus: run.status,
      maxParallelRuns: run.settings.maxParallelRuns ?? 2,
      requirementsStale,
      dag,
    };
  }
}
