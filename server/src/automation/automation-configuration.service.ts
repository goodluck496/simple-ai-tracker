import type { AutomationSettings } from '../../../shared/automation/contracts.js';
import type { LaunchPreflightReport } from '../../../shared/automation/launch-preflight.js';
import { isProjectScript, ProjectAction } from '../../../shared/automation/project.js';
import { McpSelection } from '../../../shared/automation/mcp-selection.js';
import { WorkflowNodeContext } from '../../../shared/automation/workflow-prompt.js';
import { TrackerError } from '../core/errors.js';
import type { Repositories } from '../domain/ports.js';
import type { Clock, TaskService } from '../services/task-service.js';
import { requireRun } from './automation-shared.js';
import type { ProjectTeamSettings } from './base-team.js';
import { runLaunchPreflight } from './launch-preflight.js';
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
  readonly workspace: string;
  readonly skillLibrary: SkillLibrary;
  readonly projectTeam: ProjectTeamSettings;
  readonly projects: () => ProjectRequests;
}

export class AutomationConfigurationService {
  public constructor(private readonly deps: AutomationConfigurationDeps) {}

  public async settings(): Promise<AutomationSettings> {
    return (await this.deps.projectTeam.read()).settings;
  }

  private async validateSettings(input: unknown): Promise<AutomationSettings> {
    const settings = new AutomationSettingsValidator().validate(input);
    if (settings.skillBindings?.length) await this.deps.skillLibrary.versions(settings.skillBindings);
    return settings;
  }

  public async configure(input: unknown, revision?: unknown, adopt = false): Promise<AutomationSettings> {
    const settings = await this.validateSettings(input);
    await this.deps.projectTeam.save(settings, revision, adopt);
    return settings;
  }

  public async publishTeam(input: unknown, revision: unknown) {
    return await this.deps.projectTeam.publish((await this.validateSettings(input)), revision);
  }

  public async taskTeam(id: string, input?: unknown) {
    await this.deps.tasks.getTaskCard(id);
    const key = `automation_task_team_v1:${id}`;
    if (input !== undefined) {
      if (input === null) await this.deps.repos.meta.set(key, 'null');
      else {
        const value = input as Partial<AutomationSettings>;
        const checked = new AutomationSettingsValidator().validate({
          ...(await this.settings()),
          ...(value.agents ? { agents: value.agents } : {}),
          ...(value.pipeline ? { pipeline: value.pipeline } : {}),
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
          ...(value.maxStageToolCalls !== undefined ? { maxStageToolCalls: checked.maxStageToolCalls } : {}),
          ...(value.maxAgentCalls !== undefined ? { maxAgentCalls: checked.maxAgentCalls } : {}),
          ...(value.maxInputTokens !== undefined ? { maxInputTokens: checked.maxInputTokens } : {}),
          ...(value.maxRunMinutes !== undefined ? { maxRunMinutes: checked.maxRunMinutes } : {}),
          ...(value.timeoutMinutes !== undefined ? { timeoutMinutes: checked.timeoutMinutes } : {}),
          ...(value.maxRevisions !== undefined ? { maxRevisions: checked.maxRevisions } : {}),
        };
        await this.deps.repos.meta.set(key, JSON.stringify(teamPayload));
      }
    }
    const override = JSON.parse((await this.deps.repos.meta.get(key)) ?? 'null') as Partial<AutomationSettings> | null;
    return {
      overridden: !!override,
      settings: new AutomationSettingsValidator().validate({
        ...(await this.settings()),
        ...override,
      }),
    };
  }

  public async requestProjectScript(path: unknown, script: unknown) {
    const repositoryPath = (await this.settings()).repositoryPath;
    if (!repositoryPath.trim() || path !== repositoryPath) {
      throw new TrackerError('VALIDATION_FAILED', 'Сохраните путь к проекту перед запуском команды.');
    }
    if (!isProjectScript(script)) throw new TrackerError('VALIDATION_FAILED', 'Выберите скрипт build или deploy.');
    return await this.deps.projects().enqueue({ action: ProjectAction.RunScript, path: repositoryPath, script }, true);
  }

  public async preflight(runId?: string): Promise<PreflightReport> {
    if (runId) {
      const run = await requireRun(this.deps.runs, this.deps.projects(), runId);
      const wfNode = WorkflowNodeContext.resolveForStage(run);
      const role = run.settings.agents.find(a => a.id === run.settings.pipeline[run.stage])?.role;
      const { servers: effective, reasons } = McpSelection.effective(
        run.settings.mcpServers,
        run.mcpSelection,
        run.stage,
        wfNode,
        role,
      );
      const mcpServers = effective ?? run.settings.mcpServers;
      const report = await PreflightChecker.check({
        mcpServers,
        role,
        repositoryPath: run.settings.repositoryPath,
        includeOptional: Boolean(run.mcpSelection),
      });
      if (run.mcpSelection && role) {
        report.mcpSelection = {
          stage: run.stage,
          role,
          modelResult: run.mcpSelection.modelResult,
          servers: (effective ?? []).map(server => ({
            name: server.name,
            tools: [...server.tools],
            reason: reasons[server.name] ?? 'Выбран для этапа',
            ...(server.required === true ? { mandatory: true } : {}),
          })),
        };
      }
      return report;
    }
    const settings = await this.settings();
    return PreflightChecker.check({
      mcpServers: settings.mcpServers,
      repositoryPath: settings.repositoryPath,
      agents: settings.agents,
      doctorAgent: settings.doctorAgent,
      maxStageToolCalls: settings.maxStageToolCalls,
      postOperations: settings.postOperations,
    });
  }

  public async launchPreflight(taskId: string, draft: unknown, options?: { probeTimeoutMs?: number; pollIntervalMs?: number; skipWorkerProbes?: boolean }): Promise<LaunchPreflightReport> {
    if (typeof taskId !== 'string' || !taskId.trim()) throw new TrackerError('VALIDATION_FAILED', 'Выберите задачу.');
    const task = await this.deps.tasks.getTaskCard(taskId);
    const settings = new AutomationSettingsValidator().validate(draft ?? (await this.taskTeam(taskId)).settings);
    return runLaunchPreflight({
      task,
      settings,
      now: this.deps.clock.now(),
      projects: this.deps.projects(),
      workspaceId: this.deps.workspace,
      probeTimeoutMs: options?.probeTimeoutMs,
      pollIntervalMs: options?.pollIntervalMs,
      skipWorkerProbes: options?.skipWorkerProbes,
    });
  }
}
