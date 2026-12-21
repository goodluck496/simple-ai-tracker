import { AGENT_ROLES, RUNNER_IDS, RunnerId, ProviderKind, PROVIDER_KINDS, REASONING_EFFORTS, MERGE_POLICIES, AUTOMATION_LIMITS, NATIVE_COMMAND_LIMIT, type AutomationSettings } from '../../../shared/automation/contracts.js';
import { TrackerError } from '../core/errors.js';
import { PipelinePolicy } from '../../../shared/automation/pipeline-policy.js';
import { WorkflowGraphValidator } from '../../../shared/automation/workflow-validator.js';
import { validMcp } from '../../../shared/automation/project-mcp.js';
import { AGENT_PROFILE_NAME_LIMIT } from '../../../shared/automation/team-profiles.js';
import { PROVIDER_PRESET_LIMITS, ProviderPresets, type ProviderPreset } from '../../../shared/automation/provider-presets.js';
import { stageAuditRunner } from '../../../shared/automation/stage-audit.js';
import { OBSERVER_LIMITS } from '../../../shared/automation/observer.js';
import { WORKFLOW_LIBRARY_LIMITS } from '../../../shared/automation/workflow-graph.js';
import { DshCli } from './runners/dsh-cli.js';
const PROVIDER_URL_PROTOCOLS = new Set(['http:', 'https:']);

export class AutomationSettingsValidator {
  public validate(input: unknown): AutomationSettings {
    const fail = (message: string): never => { throw new TrackerError('VALIDATION_FAILED', message); };
    if (!input || typeof input !== 'object') return fail('Automation settings must be an object.');
    const settings = input as AutomationSettings;
    const text = (value: unknown) => typeof value === 'string';
    if (!text(settings.repositoryPath) || !text(settings.baseBranch)) return fail('Repository path and base branch are required.');
    if (!/^[a-zA-Z0-9][\w./-]*$/.test(settings.baseBranch) || settings.baseBranch.includes('..')) return fail('Invalid base branch.');
    if (!Array.isArray(settings.connections) || !Array.isArray(settings.agents) || !Array.isArray(settings.pipeline)
      || !Array.isArray(settings.checks) || !Array.isArray(settings.setup) || !Array.isArray(settings.artifactPaths)) return fail('Connections, agents, pipeline, setup, checks and artifacts must be arrays.');
    const ids = new Set<string>();
    if (settings.mcpServers !== undefined && (!Array.isArray(settings.mcpServers) || settings.mcpServers.length > 12
      || settings.mcpServers.some(server => !validMcp(server) || !Array.isArray(server.roles) || (server.roles.length > 0 && !server.tools.length))
      || new Set(settings.mcpServers.map(server => server.name)).size !== settings.mcpServers.length)) {
      return fail('Проверьте имена MCP, параметры подключения и список инструментов.');
    }
    if (settings.skillBindings !== undefined) {
      const bindings = settings.skillBindings;
      if (!Array.isArray(bindings) || bindings.length > 32 || bindings.some(b => !b || typeof b.skillId !== 'string'
        || !/^[\w-]{1,80}$/.test(b.skillId) || !Array.isArray(b.roles) || b.roles.some(role => !AGENT_ROLES.includes(role))
        || new Set(b.roles).size !== b.roles.length) || new Set(bindings.map(b => b.skillId)).size !== bindings.length) {
        return fail('Проверьте выбранные навыки и назначения ролям.');
      }
    }
    for (const connection of settings.connections) {
      if (!connection || !text(connection.id) || !/^[\w-]+$/.test(connection.id) || ids.has(connection.id)) return fail('Connection IDs must be unique.');
      ids.add(connection.id);
      if (!text(connection.label) || !PROVIDER_KINDS.includes(connection.kind)
        || typeof connection.supportsImages !== 'boolean') return fail('Invalid connection.');
      if (connection.credentialEnv && !/^[A-Z_][A-Z0-9_]*$/.test(connection.credentialEnv)) return fail('Credential must be an environment variable name.');
      if (connection.reasoningEffort && !REASONING_EFFORTS.includes(connection.reasoningEffort)) return fail('Invalid reasoning effort.');
      if (connection.isLocal !== undefined && typeof connection.isLocal !== 'boolean') return fail('isLocal must be boolean.');
      if (Object.keys(connection).some((key) => /apiKey|password|secret|token/i.test(key))) return fail('Store credentials on the worker, not in tracker settings.');
      if (connection.kind !== ProviderKind.Native) {
        try {
          const url = new URL(connection.baseUrl ?? '');
          if (!PROVIDER_URL_PROTOCOLS.has(url.protocol) || url.username || url.password || url.search || url.hash) return fail('Invalid provider URL.');
        } catch { return fail('Provider URL is required.'); }
      }
    }
    const profiles = new Map<string, typeof settings.agents[number]>();
    let providerPresets: ProviderPreset[] | undefined;
    if (settings.providerPresets !== undefined) {
      if (!Array.isArray(settings.providerPresets) || settings.providerPresets.length > PROVIDER_PRESET_LIMITS.maxPresets) {
        return fail(`Пресетов провайдеров может быть не больше ${PROVIDER_PRESET_LIMITS.maxPresets}.`);
      }
      providerPresets = [];
      for (const entry of settings.providerPresets) {
        const preset = ProviderPresets.normalize(entry);
        if (!preset) return fail('Проверьте пресеты: нужны имя, подключение и модель, ID — латиница, цифры, «-» или «_».');
        if (providerPresets.some(known => known.id === preset.id)) return fail('ID пресетов провайдеров должны быть уникальны.');
        const connection = settings.connections.find(candidate => candidate.id === preset.connectionId);
        if (!connection) return fail('Пресет ссылается на неизвестное подключение.');
        if (preset.runner === RunnerId.ModelApi && connection.kind === ProviderKind.Native) {
          return fail('Пресет: API-раннер требует Ollama или совместимый endpoint.');
        }
        if (preset.runner !== RunnerId.ModelApi && connection.kind !== ProviderKind.Native) {
          return fail('Пресет: нативный раннер работает только с нативным подключением.');
        }
        if (preset.runner === RunnerId.DeepSeekHarness && !DshCli.isProfileName(preset.nativeProfile)) {
          return fail('Пресет: укажите имя профиля dsh на worker (латиница, цифры, «.», «_», «-»).');
        }
        if (preset.runner === RunnerId.Custom) return fail('Пресет не поддерживает свой CLI: команду задаёт профиль роли.');
        providerPresets.push(preset);
      }
      if (settings.activePresetId !== undefined && !providerPresets.some(preset => preset.id === settings.activePresetId)) {
        return fail('Активный пресет провайдера не найден среди сохранённых.');
      }
    }
    for (const connection of settings.connections) if (connection.nativeRunner !== undefined
      && (!RUNNER_IDS.includes(connection.nativeRunner) || connection.nativeRunner === RunnerId.ModelApi)) return fail('Invalid native runner.');
    // A CLI override replaces the default executable of a native connection on the worker, so an
    // endpoint connection has nothing it could replace. A blank value means "use the default CLI".
    for (const connection of settings.connections) if (connection.nativeCommand !== undefined) {
      if (connection.kind !== ProviderKind.Native) return fail('Команду CLI можно указать только для нативного подключения.');
      if (typeof connection.nativeCommand !== 'string' || connection.nativeCommand.trim().length > NATIVE_COMMAND_LIMIT
        || /[\u0000-\u001f\u007f]/.test(connection.nativeCommand)) {
        return fail(`Команда CLI: одна строка до ${NATIVE_COMMAND_LIMIT} символов, например subcodex или /usr/local/bin/subcodex.`);
      }
    }
    for (const agent of settings.agents) {
      if (!agent || !text(agent.id) || !/^[\w-]+$/.test(agent.id) || profiles.has(agent.id)) return fail('Agent IDs must be unique.');
      if (agent.name !== undefined && (typeof agent.name !== 'string' || agent.name.trim().length > AGENT_PROFILE_NAME_LIMIT)) {
        return fail(`Название профиля должно быть не длиннее ${AGENT_PROFILE_NAME_LIMIT} символов.`);
      }
      profiles.set(agent.id, agent);
      if (!AGENT_ROLES.includes(agent.role) || !RUNNER_IDS.includes(agent.runner) || !text(agent.instructions)
        || !text(agent.model) || !agent.model.trim() || !ids.has(agent.connectionId)) return fail('Invalid agent profile, model or connection.');
      const connection = settings.connections.find((entry) => entry.id === agent.connectionId)!;
      if (agent.runner === RunnerId.ModelApi && connection.kind === ProviderKind.Native) return fail('Model API runner requires Ollama or an OpenAI-compatible endpoint.');
      if (agent.runner !== RunnerId.ModelApi && connection.kind !== ProviderKind.Native) return fail('Native runners use their own provider configuration. Use model-api for endpoint connections.');
      if (agent.runner === RunnerId.DeepSeekHarness && !DshCli.isProfileName(agent.nativeProfile)) {
        return fail('DeepSeek Harness требует имя профиля dsh на worker (латиница, цифры, «.», «_», «-», до 64 символов). Укажите провайдера dsh и модель, чтобы закрепить модель оверлеем профиля.');
      }
      if (agent.nativeProvider !== undefined && (typeof agent.nativeProvider !== 'string'
        || (agent.nativeProvider.trim().length > 0 && !/^[A-Za-z0-9][\w.-]{0,63}$/.test(agent.nativeProvider.trim())))) {
        return fail('Провайдер dsh: латиница, цифры, «.», «_», «-», до 64 символов.');
      }
      if (agent.runner === RunnerId.Custom && (!text(agent.command) || !agent.command || !Array.isArray(agent.args))) return fail('Custom runner requires an executable and argv.');
      if (agent.args && !agent.args.every(text)) return fail('Runner args must be strings.');
    }

    let doctorAgent: typeof settings.agents[number] | undefined;
    if (settings.doctorAgent) {
      const da = settings.doctorAgent;
      if (text(da.id) && AGENT_ROLES.includes(da.role) && RUNNER_IDS.includes(da.runner)
        && (!da.connectionId || ids.has(da.connectionId))) {
        doctorAgent = {
          id: da.id,
          role: da.role,
          runner: da.runner,
          connectionId: da.connectionId || '',
          model: typeof da.model === 'string' ? da.model : '',
          instructions: typeof da.instructions === 'string' ? da.instructions : '',
          ...(da.command ? { command: da.command } : {}),
          ...(Array.isArray(da.args) && da.args.every(text) ? { args: da.args } : {}),
          ...(da.nativeProfile ? { nativeProfile: da.nativeProfile } : {}),
        };
      }
    }
    if (!settings.pipeline.every((id) => text(id) && profiles.has(id))) return fail('Pipeline references an unknown agent.');
    if (!settings.checks.every((check) => check && text(check.command) && check.command && Array.isArray(check.args) && check.args.every(text))) return fail('Invalid check command.');
    const validateSaboteurCmd = (cmd: unknown, fieldName: string): { command: string; args: string[] } | undefined => {
      if (cmd === undefined || cmd === null) return undefined;
      if (typeof cmd !== 'object') return fail(`Некорректная команда ${fieldName}.`);
      const c = cmd as { command?: unknown; args?: unknown };
      if (!text(c.command) || !c.command.trim() || !Array.isArray(c.args) || !c.args.every(text)) {
        return fail(`Укажите непустую команду и массив аргументов для ${fieldName}.`);
      }
      if (!c.args.includes('{files}')) {
        return fail(`Команда ${fieldName} должна содержать отдельный аргумент {files} для передачи выбранных тестовых файлов.`);
      }
      return { command: c.command.trim(), args: [...c.args] };
    };
    const saboteurTypecheck = validateSaboteurCmd(settings.saboteurTypecheck, 'saboteurTypecheck');
    const saboteurTestRun = validateSaboteurCmd(settings.saboteurTestRun, 'saboteurTestRun');
    if (settings.browser && (!text(settings.browser.command) || !settings.browser.command.trim() || !Array.isArray(settings.browser.args)
      || !settings.browser.args.every(text) || !/^\/(?!\/)[^\s\\]*$/.test(settings.browser.readyPath))) return fail('Invalid browser server command or readiness path.');
    const routerProblem = PipelinePolicy.routerProblem(settings);
    if (routerProblem) return fail(routerProblem);
    let workflowGraph = settings.workflowGraph;
    if (workflowGraph !== undefined) {
      const graphIssues = WorkflowGraphValidator.validate(workflowGraph, settings).filter(issue => issue.severity === 'error');
      if (graphIssues.length) return fail(graphIssues[0].message);
      workflowGraph = WorkflowGraphValidator.sanitize(workflowGraph);
    }
    const workflowGraphHistory = Array.isArray(settings.workflowGraphHistory)
      ? settings.workflowGraphHistory
        .filter(entry => entry && typeof entry.id === 'string' && typeof entry.savedAt === 'string' && entry.graph && Array.isArray(entry.graph.nodes) && Array.isArray(entry.graph.edges))
        .slice(0, 15)
        .map(entry => {
          const clean = WorkflowGraphValidator.sanitize(entry.graph);
          return {
            id: entry.id.slice(0, 64),
            savedAt: entry.savedAt.slice(0, 64),
            version: typeof entry.version === 'string' ? entry.version.slice(0, 40) : '',
            name: (typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : clean.name).slice(0, 120),
            nodeCount: clean.nodes.length,
            edgeCount: clean.edges.length,
            graph: clean,
          };
        })
      : undefined;
    // Named graph library: defensive copy, no structural validation here because saved graphs may
    // reference profiles removed later — the editor reports those references as issues.
    const workflowGraphs = Array.isArray(settings.workflowGraphs)
      ? settings.workflowGraphs
        .filter(entry => entry && typeof entry.id === 'string' && entry.graph && Array.isArray(entry.graph.nodes) && Array.isArray(entry.graph.edges))
        .slice(0, WORKFLOW_LIBRARY_LIMITS.maxGraphs)
        .map(entry => {
          const clean = WorkflowGraphValidator.sanitize(entry.graph);
          return {
            id: entry.id.slice(0, WORKFLOW_LIBRARY_LIMITS.maxIdLength),
            name: (typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : clean.name)
              .slice(0, WORKFLOW_LIBRARY_LIMITS.maxNameLength),
            savedAt: typeof entry.savedAt === 'string' ? entry.savedAt.slice(0, 64) : new Date(0).toISOString(),
            graph: clean,
          };
        })
        .filter((entry, index, all) => all.findIndex(other => other.id === entry.id) === index)
      : undefined;
    if (!settings.setup.every((check) => check && text(check.command) && check.command && Array.isArray(check.args) && check.args.every(text))) return fail('Invalid setup command.');    const postOperations = Array.isArray(settings.postOperations) ? settings.postOperations : [];
    if (!postOperations.every((op) => op && text(op.command) && op.command && Array.isArray(op.args) && op.args.every(text) && (op.background === undefined || typeof op.background === 'boolean'))) return fail('Invalid post-operation command.');
    if (!settings.artifactPaths.every((entry) => text(entry) && !entry.includes('..') && !/^(?:[a-z]:|[\/\\])/i.test(entry))) return fail('Artifacts must be relative paths inside the worktree.');
    if (!Number.isInteger(settings.timeoutMinutes) || settings.timeoutMinutes < AUTOMATION_LIMITS.timeoutMinutes.min || settings.timeoutMinutes > AUTOMATION_LIMITS.timeoutMinutes.max
      || !Number.isInteger(settings.maxRevisions) || settings.maxRevisions < AUTOMATION_LIMITS.revisions.min || settings.maxRevisions > AUTOMATION_LIMITS.revisions.max) return fail('Invalid run limits.');
    if (!MERGE_POLICIES.includes(settings.mergePolicy)) return fail('Invalid merge policy.');
    const maxAgentCalls = settings.maxAgentCalls ?? 20;
    const maxStageToolCalls = settings.maxStageToolCalls ?? 60;
    const maxInputTokens = settings.maxInputTokens ?? 5000000;
    const maxRunMinutes = settings.maxRunMinutes ?? 60;
    const execution = { maxParallelRuns: settings.maxParallelRuns ?? 2, dependencyMode: settings.dependencyMode ?? 'isolated',
      maxMergeAttempts: settings.maxMergeAttempts ?? 2, resolveConflicts: settings.resolveConflicts ?? true,
      maxResolverCalls: settings.maxResolverCalls ?? 1, resolverTimeoutMinutes: settings.resolverTimeoutMinutes ?? 3,
      maxResolverToolCalls: settings.maxResolverToolCalls ?? 16 };
    const integer = (n: number, min: number, max: number) => Number.isSafeInteger(n) && n >= min && n <= max;
    if (!integer(execution.maxParallelRuns, 1, 8) || !integer(execution.maxMergeAttempts, 1, 3)
      || !integer(execution.maxResolverCalls, 0, 3) || !integer(execution.resolverTimeoutMinutes, 1, 10)
      || !integer(execution.maxResolverToolCalls, 1, 40) || typeof execution.resolveConflicts !== 'boolean'
      || !['isolated', 'linked'].includes(execution.dependencyMode)) return fail('Invalid parallel execution or integration settings.');
    if (!Number.isSafeInteger(maxStageToolCalls) || maxStageToolCalls < 1 || maxStageToolCalls > 200
      || !Number.isSafeInteger(maxAgentCalls) || maxAgentCalls < 1 || maxAgentCalls > 100
      || !Number.isSafeInteger(maxInputTokens) || maxInputTokens < 1 || maxInputTokens > 100000000
      || !Number.isSafeInteger(maxRunMinutes) || maxRunMinutes < 1 || maxRunMinutes > 240) return fail('Invalid run budget.');
    const audit = settings.auditAgent;
    const auditConnection = settings.connections.find(connection => connection.id === audit?.connectionId);
    const auditRunner = stageAuditRunner(auditConnection);
    const auditProfile = typeof audit?.nativeProfile === 'string' ? audit.nativeProfile.trim() : '';
    const auditCommand = typeof audit?.command === 'string' ? audit.command.trim() : '';
    const auditArgs = Array.isArray(audit?.args) && audit.args.every(text) ? audit.args : undefined;
    const auditModel = typeof audit?.model === 'string' ? audit.model.trim() : '';
    if (audit?.enabled !== undefined && typeof audit.enabled !== 'boolean') return fail('Некорректное состояние аудитора этапов.');
    if (audit?.enabled ?? !!audit?.connectionId) {
      if (!auditConnection || !auditModel) return fail('Чтобы включить аудитора, выберите подключение и модель.');
      if (auditRunner === RunnerId.DeepSeekHarness && !DshCli.isProfileName(auditProfile)) {
        return fail('Укажите имя профиля dsh на worker для аудитора (латиница, цифры, «.», «_», «-»).');
      }
      if (auditRunner === RunnerId.Custom && (!auditCommand || !auditArgs)) return fail('Укажите исполняемый файл и аргументы CLI аудитора.');
    }
    const observer = settings.observerAgent;
    const observerConnection = settings.connections.find(connection => connection.id === observer?.connectionId);
    const observerRunner = stageAuditRunner(observerConnection);
    const observerProfile = typeof observer?.nativeProfile === 'string' ? observer.nativeProfile.trim() : '';
    const observerCommand = typeof observer?.command === 'string' ? observer.command.trim() : '';
    const observerArgs = Array.isArray(observer?.args) && observer.args.every(text) ? observer.args : undefined;
    const observerModel = typeof observer?.model === 'string' ? observer.model.trim() : '';
    if (observer?.enabled !== undefined && typeof observer.enabled !== 'boolean') return fail('Некорректное состояние параллельного наблюдателя.');
    if (observer?.autoEscalateYellow !== undefined && typeof observer.autoEscalateYellow !== 'boolean') return fail('Некорректный флаг эскалации наблюдателя.');
    if (observer?.fallbackIntervalMs !== undefined && !integer(observer.fallbackIntervalMs, OBSERVER_LIMITS.fallbackIntervalMs.min, OBSERVER_LIMITS.fallbackIntervalMs.max)) {
      return fail(`Интервал наблюдателя должен быть от ${OBSERVER_LIMITS.fallbackIntervalMs.min / 1000} до ${OBSERVER_LIMITS.fallbackIntervalMs.max / 1000} сек.`);
    }
    if (observer?.maxChecksPerStage !== undefined && !integer(observer.maxChecksPerStage, OBSERVER_LIMITS.maxChecksPerStage.min, OBSERVER_LIMITS.maxChecksPerStage.max)) {
      return fail(`Лимит проверок наблюдателя за этап: от ${OBSERVER_LIMITS.maxChecksPerStage.min} до ${OBSERVER_LIMITS.maxChecksPerStage.max}.`);
    }
    if (observer?.maxRedInterrupts !== undefined && !integer(observer.maxRedInterrupts, OBSERVER_LIMITS.maxRedInterrupts.min, OBSERVER_LIMITS.maxRedInterrupts.max)) {
      return fail(`Лимит red-прерываний наблюдателя: от ${OBSERVER_LIMITS.maxRedInterrupts.min} до ${OBSERVER_LIMITS.maxRedInterrupts.max}.`);
    }
    if (observer?.diffLimitChars !== undefined && !integer(observer.diffLimitChars, OBSERVER_LIMITS.diffLimitChars.min, OBSERVER_LIMITS.diffLimitChars.max)) {
      return fail(`Лимит diff наблюдателя: от ${OBSERVER_LIMITS.diffLimitChars.min} до ${OBSERVER_LIMITS.diffLimitChars.max} символов.`);
    }
    if (observer?.enabled) {
      if (!observerConnection || !observerModel) return fail('Чтобы включить параллельного наблюдателя, выберите подключение и модель.');
      if (observerRunner === RunnerId.DeepSeekHarness && !DshCli.isProfileName(observerProfile)) {
        return fail('Укажите имя профиля dsh на worker для наблюдателя (латиница, цифры, «.», «_», «-»).');
      }
      if (observerRunner === RunnerId.Custom && (!observerCommand || !observerArgs)) return fail('Укажите исполняемый файл и аргументы CLI наблюдателя.');
    }
    // Reconstruct persisted objects so unknown fields cannot carry credentials.
    return {
      repositoryPath: settings.repositoryPath, baseBranch: settings.baseBranch,
      ...(settings.mcpServers?.length ? { mcpServers: structuredClone(settings.mcpServers) } : {}),
      ...(settings.skillBindings?.length ? { skillBindings: settings.skillBindings.map(({ skillId, roles }) => ({skillId, roles: [...roles]})) } : {}),
      connections: settings.connections.map(({ id, label, kind, baseUrl, credentialEnv, supportsImages, reasoningEffort, nativeRunner, nativeCommand, isLocal }) => ({ id, label, kind, baseUrl, credentialEnv, supportsImages, reasoningEffort, ...(isLocal !== undefined ? { isLocal } : (kind === ProviderKind.Ollama ? { isLocal: true } : {})), ...(kind === ProviderKind.Native && nativeRunner ? { nativeRunner } : {}), ...(kind === ProviderKind.Native && nativeCommand?.trim() ? { nativeCommand: nativeCommand.trim() } : {}) })),
      agents: settings.agents.map(({ id, name, role, runner, connectionId, model, instructions, nativeProfile, nativeProvider, command, args }) => ({
        id, ...(name?.trim() ? { name: name.trim() } : {}), role, runner, connectionId, model, instructions, nativeProfile,
        ...(nativeProvider?.trim() ? { nativeProvider: nativeProvider.trim() } : {}), command, args,
      })),
      ...(providerPresets?.length ? { providerPresets } : {}),
      ...(settings.activePresetId && providerPresets?.some(preset => preset.id === settings.activePresetId)
        ? { activePresetId: settings.activePresetId } : {}),
      ...(settings.browser ? { browser: { command: settings.browser.command, args: [...settings.browser.args], readyPath: settings.browser.readyPath } } : {}),
      ...(settings.routingProfileIds !== undefined ? {routingProfileIds: [...settings.routingProfileIds]} : {}),
      pipeline: settings.pipeline, checks: settings.checks.map(({ command, args }) => ({ command, args })),
      ...(saboteurTypecheck ? { saboteurTypecheck } : {}),
      ...(saboteurTestRun ? { saboteurTestRun } : {}),
      setup: settings.setup.map(({ command, args }) => ({ command, args })), postOperations: postOperations.map(({ command, args, background }) => ({ command, args, ...(background ? { background } : {}) })), artifactPaths: settings.artifactPaths,
      ...(workflowGraph ? { workflowGraph } : {}),
      ...(workflowGraphHistory?.length ? { workflowGraphHistory } : {}),
      ...(workflowGraphs?.length ? { workflowGraphs } : {}),
      timeoutMinutes: settings.timeoutMinutes, maxRevisions: settings.maxRevisions, mergePolicy: settings.mergePolicy,
      maxAgentCalls, maxStageToolCalls, maxInputTokens, maxRunMinutes,
      ...(doctorAgent ? { doctorAgent } : {}),
      ...(audit ? { auditAgent: { id: 'stage-audit', role: 'stage-audit', runner: auditRunner,
        connectionId: auditConnection?.id ?? '', model: auditModel,
        ...(auditRunner === RunnerId.DeepSeekHarness && auditProfile ? { nativeProfile: auditProfile } : {}),
        ...(auditRunner === RunnerId.Custom ? { command: auditCommand, args: auditArgs } : {}),
        ...(audit.enabled !== undefined ? { enabled: audit.enabled } : {}),
        instructions: typeof audit.instructions === 'string' ? audit.instructions.trim().slice(0, 1500) : '' } } : {}),
      ...(observer ? { observerAgent: { id: 'stage-observer', role: 'stage-observer', runner: observerRunner,
        connectionId: observerConnection?.id ?? '', model: observerModel,
        ...(observerRunner === RunnerId.DeepSeekHarness && observerProfile ? { nativeProfile: observerProfile } : {}),
        ...(observerRunner === RunnerId.Custom ? { command: observerCommand, args: observerArgs } : {}),
        ...(observer.enabled !== undefined ? { enabled: observer.enabled } : {}),
        ...(observer.fallbackIntervalMs !== undefined ? { fallbackIntervalMs: observer.fallbackIntervalMs } : {}),
        ...(observer.maxChecksPerStage !== undefined ? { maxChecksPerStage: observer.maxChecksPerStage } : {}),
        ...(observer.maxRedInterrupts !== undefined ? { maxRedInterrupts: observer.maxRedInterrupts } : {}),
        ...(observer.diffLimitChars !== undefined ? { diffLimitChars: observer.diffLimitChars } : {}),
        ...(observer.autoEscalateYellow !== undefined ? { autoEscalateYellow: observer.autoEscalateYellow } : {}),
        instructions: typeof observer.instructions === 'string' ? observer.instructions.trim().slice(0, 1500) : '' } } : {}),
      ...(typeof settings.doctorConnectionId === 'string' ? { doctorConnectionId: settings.doctorConnectionId } : {}),
      ...(typeof settings.doctorModel === 'string' ? { doctorModel: settings.doctorModel } : {}),
      ...(typeof settings.autoResumeOnAnswer === 'boolean' ? { autoResumeOnAnswer: settings.autoResumeOnAnswer } : {}),
      ...(typeof settings.improvementFeatureId === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,30}$/.test(settings.improvementFeatureId.trim())
        ? { improvementFeatureId: settings.improvementFeatureId.trim() } : {}),
      ...(settings.autoEnqueue && typeof settings.autoEnqueue === 'object' && typeof settings.autoEnqueue.enabled === 'boolean' ? {
        autoEnqueue: {
          enabled: settings.autoEnqueue.enabled,
          ...(typeof settings.autoEnqueue.onReady === 'boolean' ? { onReady: settings.autoEnqueue.onReady } : {}),
          ...(typeof settings.autoEnqueue.onUnblocked === 'boolean' ? { onUnblocked: settings.autoEnqueue.onUnblocked } : {}),
          ...(typeof settings.autoEnqueue.triggerTag === 'string' && settings.autoEnqueue.triggerTag.trim()
            ? { triggerTag: settings.autoEnqueue.triggerTag.trim().slice(0, 60) } : {}),
        },
      } : {}),
      ...(typeof settings.autoMergeTrusted === 'boolean' ? { autoMergeTrusted: settings.autoMergeTrusted } : {}),
      ...(settings.selfImprovement && typeof settings.selfImprovement === 'object' && typeof settings.selfImprovement.enabled === 'boolean' ? {
        selfImprovement: {
          enabled: settings.selfImprovement.enabled,
          ...(typeof settings.selfImprovement.minRepeats === 'number' && Number.isSafeInteger(settings.selfImprovement.minRepeats)
            && settings.selfImprovement.minRepeats >= 2 && settings.selfImprovement.minRepeats <= 20
            ? { minRepeats: settings.selfImprovement.minRepeats } : {}),
          ...(typeof settings.selfImprovement.autoEnqueueMeta === 'boolean' ? { autoEnqueueMeta: settings.selfImprovement.autoEnqueueMeta } : {}),
        },
      } : {}),
      ...(settings.autonomySafety && typeof settings.autonomySafety === 'object' ? {
        autonomySafety: {
          ...(typeof settings.autonomySafety.circuitBreakerMaxConsecutiveFailures === 'number'
            && Number.isSafeInteger(settings.autonomySafety.circuitBreakerMaxConsecutiveFailures)
            && settings.autonomySafety.circuitBreakerMaxConsecutiveFailures >= 0
            && settings.autonomySafety.circuitBreakerMaxConsecutiveFailures <= 50
            ? { circuitBreakerMaxConsecutiveFailures: settings.autonomySafety.circuitBreakerMaxConsecutiveFailures } : {}),
          ...(typeof settings.autonomySafety.maxDailyAutoRuns === 'number'
            && Number.isSafeInteger(settings.autonomySafety.maxDailyAutoRuns)
            && settings.autonomySafety.maxDailyAutoRuns >= 0
            && settings.autonomySafety.maxDailyAutoRuns <= 500
            ? { maxDailyAutoRuns: settings.autonomySafety.maxDailyAutoRuns } : {}),
          ...(typeof settings.autonomySafety.maxDailyInputTokens === 'number'
            && Number.isSafeInteger(settings.autonomySafety.maxDailyInputTokens)
            && settings.autonomySafety.maxDailyInputTokens >= 0
            && settings.autonomySafety.maxDailyInputTokens <= 500_000_000
            ? { maxDailyInputTokens: settings.autonomySafety.maxDailyInputTokens } : {}),
          ...(typeof settings.autonomySafety.watchdogStaleMinutes === 'number'
            && Number.isSafeInteger(settings.autonomySafety.watchdogStaleMinutes)
            && settings.autonomySafety.watchdogStaleMinutes >= 0
            && settings.autonomySafety.watchdogStaleMinutes <= 240
            ? { watchdogStaleMinutes: settings.autonomySafety.watchdogStaleMinutes } : {}),
          ...(typeof settings.autonomySafety.watchdogMaxRecoveries === 'number'
            && Number.isSafeInteger(settings.autonomySafety.watchdogMaxRecoveries)
            && settings.autonomySafety.watchdogMaxRecoveries >= 0
            && settings.autonomySafety.watchdogMaxRecoveries <= 5
            ? { watchdogMaxRecoveries: settings.autonomySafety.watchdogMaxRecoveries } : {}),
          ...(typeof settings.autonomySafety.paused === 'boolean' ? { paused: settings.autonomySafety.paused } : {}),
          ...(typeof settings.autonomySafety.pauseReason === 'string' && settings.autonomySafety.pauseReason.trim()
            ? { pauseReason: settings.autonomySafety.pauseReason.trim().slice(0, 300) } : {}),
        },
      } : {}),
      ...execution,
    };
  }
}
