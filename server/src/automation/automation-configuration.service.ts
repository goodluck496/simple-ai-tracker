import type { AutomationSettings } from '../../../shared/automation/contracts.js';
import { PipelinePolicy } from '../../../shared/automation/pipeline-policy.js';
import { isProjectScript, ProjectAction } from '../../../shared/automation/project.js';
import { supportsProjectMcp } from '../../../shared/automation/project-mcp.js';
import { WorkflowEngine } from '../../../shared/automation/workflow-engine.js';
import { isExecutableWorkflowNode } from '../../../shared/automation/workflow-execution.js';
import { WorkflowNodeKind } from '../../../shared/automation/workflow-graph.js';
import { WorkflowNodeContext } from '../../../shared/automation/workflow-prompt.js';
import { TrackerError } from '../core/errors.js';
import type { Repositories } from '../domain/ports.js';
import type { Clock, TaskService } from '../services/task-service.js';
import { isTerminalPlanGate, requireRun } from './automation-shared.js';
import type { ProjectTeamSettings } from './base-team.js';
import { PreflightChecker, type PreflightReport } from './preflight.js';
import type { ProjectRequests } from './project-requests.js';
import type { AgentRunRepository } from './run-repository.js';
import { AutomationSettingsValidator } from './settings.js';
import type { SkillLibrary } from './skill-library.js';

export interface AutomationConfigurationDeps {
  readonly runs: AgentRunRepository;
  readonly repos: Repositories;
  readonly tasks: TaskService;
  readonly clock: Clock;
  readonly skillLibrary: SkillLibrary;
  readonly projectTeam: ProjectTeamSettings;
  readonly projects: () => ProjectRequests;
}

export class AutomationConfigurationService {
  public constructor(private readonly deps: AutomationConfigurationDeps) {}

  public settings(): AutomationSettings {
    return this.deps.projectTeam.read().settings;
  }

  private validateSettings(input: unknown): AutomationSettings {
    const settings = new AutomationSettingsValidator().validate(input);
    if (settings.skillBindings?.length) this.deps.skillLibrary.versions(settings.skillBindings);
    return settings;
  }

  public configure(input: unknown, revision?: unknown, adopt = false): AutomationSettings {
    const settings = this.validateSettings(input);
    this.deps.projectTeam.save(settings, revision, adopt);
    return settings;
  }

  public publishTeam(input: unknown, revision: unknown) {
    return this.deps.projectTeam.publish(this.validateSettings(input), revision);
  }

  public taskTeam(id: string, input?: unknown) {
    this.deps.tasks.getTaskCard(id);
    const key = `automation_task_team_v1:${id}`;
    if (input !== undefined) {
      if (input === null) this.deps.repos.meta.set(key, 'null');
      else {
        const value = input as Partial<AutomationSettings>;
        const checked = new AutomationSettingsValidator().validate({
          ...this.settings(),
          ...(value.agents ? { agents: value.agents } : {}),
          ...(value.pipeline ? { pipeline: value.pipeline } : {}),
          pipelineRoutes: value.pipelineRoutes ?? [],
          ...(value.routingProfileIds !== undefined ? { routingProfileIds: value.routingProfileIds } : {}),
          ...(value.providerPresets !== undefined ? { providerPresets: value.providerPresets } : {}),
          ...(value.activePresetId !== undefined ? { activePresetId: value.activePresetId } : {}),
          ...(value.maxStageToolCalls !== undefined ? { maxStageToolCalls: value.maxStageToolCalls } : {}),
          ...(value.maxAgentCalls !== undefined ? { maxAgentCalls: value.maxAgentCalls } : {}),
          ...(value.maxInputTokens !== undefined ? { maxInputTokens: value.maxInputTokens } : {}),
          ...(value.maxRunMinutes !== undefined ? { maxRunMinutes: value.maxRunMinutes } : {}),
          ...(value.timeoutMinutes !== undefined ? { timeoutMinutes: value.timeoutMinutes } : {}),
          ...(value.maxRevisions !== undefined ? { maxRevisions: value.maxRevisions } : {}),
        });
        const teamPayload: Partial<AutomationSettings> = {
          agents: checked.agents,
          routingProfileIds: checked.routingProfileIds,
          ...(checked.providerPresets ? { providerPresets: checked.providerPresets } : {}),
          ...(checked.activePresetId ? { activePresetId: checked.activePresetId } : {}),
          pipeline: checked.pipeline,
          pipelineRoutes: checked.pipelineRoutes ?? [],
          ...(value.maxStageToolCalls !== undefined ? { maxStageToolCalls: checked.maxStageToolCalls } : {}),
          ...(value.maxAgentCalls !== undefined ? { maxAgentCalls: checked.maxAgentCalls } : {}),
          ...(value.maxInputTokens !== undefined ? { maxInputTokens: checked.maxInputTokens } : {}),
          ...(value.maxRunMinutes !== undefined ? { maxRunMinutes: checked.maxRunMinutes } : {}),
          ...(value.timeoutMinutes !== undefined ? { timeoutMinutes: checked.timeoutMinutes } : {}),
          ...(value.maxRevisions !== undefined ? { maxRevisions: checked.maxRevisions } : {}),
        };
        this.deps.repos.meta.set(key, JSON.stringify(teamPayload));
      }
    }
    const override = JSON.parse(this.deps.repos.meta.get(key) ?? 'null') as Partial<AutomationSettings> | null;
    return {
      overridden: !!override,
      settings: new AutomationSettingsValidator().validate({
        ...this.settings(),
        ...override,
        ...(override ? { pipelineRoutes: override.pipelineRoutes ?? [] } : {}),
      }),
    };
  }

  public requestProjectScript(path: unknown, script: unknown) {
    const repositoryPath = this.settings().repositoryPath;
    if (!repositoryPath.trim() || path !== repositoryPath) {
      throw new TrackerError('VALIDATION_FAILED', 'Сохраните путь к проекту перед запуском команды.');
    }
    if (!isProjectScript(script)) throw new TrackerError('VALIDATION_FAILED', 'Выберите скрипт build или deploy.');
    return this.deps.projects().enqueue({ action: ProjectAction.RunScript, path: repositoryPath, script }, true);
  }

  public async preflight(runId?: string): Promise<PreflightReport> {
    if (runId) {
      const run = requireRun(this.deps.runs, this.deps.projects(), runId);
      const wfNode = WorkflowNodeContext.resolveForStage(run);
      const mcpServers = WorkflowNodeContext.filterMcp(run.settings.mcpServers, wfNode?.mcpServers) ?? run.settings.mcpServers;
      const role = run.settings.agents.find(a => a.id === run.settings.pipeline[run.stage])?.role;
      return PreflightChecker.check({ mcpServers, role, repositoryPath: run.settings.repositoryPath });
    }
    const settings = this.settings();
    return PreflightChecker.check({
      mcpServers: settings.mcpServers,
      repositoryPath: settings.repositoryPath,
      agents: settings.agents,
      doctorAgent: settings.doctorAgent,
      maxStageToolCalls: settings.maxStageToolCalls,
      postOperations: settings.postOperations,
    });
  }

  public async launchPreflight(taskId: string, draft: unknown) {
    if (typeof taskId !== 'string' || !taskId.trim()) throw new TrackerError('VALIDATION_FAILED', 'Выберите задачу.');
    const task = this.deps.tasks.getTaskCard(taskId);
    const settings = new AutomationSettingsValidator().validate(draft ?? this.taskTeam(taskId).settings);
    const graph = WorkflowEngine.resolveGraph(settings);
    const initial = WorkflowEngine.start(graph, this.deps.clock.now(), {
      taskType: task.type,
      hasPlan: !!task.plan,
      requiresManualTest: task.requiresManualTest,
      touchesUi: WorkflowEngine.detectTouchesUi({ tags: task.tags, planContent: task.plan?.content }),
    });
    const pending = initial.activeNodeId ? [initial.activeNodeId] : [];
    for (const fork of Object.values(initial.parallelBranches ?? {})) pending.push(...fork.branchNodeIds);
    const reachable = new Set<string>();
    for (const id of pending) {
      if (reachable.has(id)) continue;
      reachable.add(id);
      const node = graph.nodes.find(item => item.id === id);
      if (node?.kind === WorkflowNodeKind.Parallel) pending.push(...node.branchNodeIds, ...(node.joinNodeId ? [node.joinNodeId] : []));
      for (const edge of graph.edges.filter(item => item.from === id)) {
        pending.push(edge.to);
        if (edge.fallbackNodeId) pending.push(edge.fallbackNodeId);
      }
    }
    const problems = PipelinePolicy.configurationProblems(settings);
    if (task.openQuestionsCount) problems.push('В карточке есть открытые вопросы.');
    if (PipelinePolicy.needsPlan(settings, !!task.plan)) problems.push('Для выбранного маршрута нужен план.');
    const nodes = graph.nodes.filter(node => node.kind === WorkflowNodeKind.Agent && reachable.has(node.id));
    const entry = graph.nodes.find(node => node.id === initial.activeNodeId);
    if (
      settings.workflowGraph
      && entry?.kind !== WorkflowNodeKind.Agent
      && !isExecutableWorkflowNode(entry)
      && !isTerminalPlanGate(graph, entry)
    ) {
      problems.push('Стартовый узел должен быть агентом, проверкой, действием воркера или финальным согласованием плана.');
    }
    const profiles = settings.agents.filter(agent => nodes.some(node => node.kind === WorkflowNodeKind.Agent && agent.id === node.profileId));
    const report = await PreflightChecker.check({ agents: profiles });
    problems.push(...report.issues.map(issue => issue.message));
    for (const node of nodes) {
      if (node.kind !== WorkflowNodeKind.Agent) continue;
      const profile = profiles.find(agent => agent.id === node.profileId);
      if (!profile) continue;
      const required = (WorkflowNodeContext.filterMcp(settings.mcpServers, node.mcpServers) ?? [])
        .filter(server => server.required !== false && (!server.roles || server.roles.includes(node.role)));
      if (required.length && !supportsProjectMcp(profile.runner)) {
        problems.push(`«${node.label}»: исполнитель ${profile.runner} не поддерживает обязательные MCP (${required.map(server => server.name).join(', ')}).`);
      }
    }
    return {
      firstNode: graph.nodes.find(node => node.id === initial.activeNodeId)?.label ?? null,
      profiles: profiles.map(profile => ({ id: profile.id, role: profile.role, model: profile.model })),
      problems,
    };
  }
}
