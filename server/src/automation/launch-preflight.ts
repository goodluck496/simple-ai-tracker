import { createHash } from 'node:crypto';
import type { AgentProfile, AutomationSettings, ModelConnection } from '../../../shared/automation/contracts.js';
import { ProviderKind, RunnerId } from '../../../shared/automation/contracts.js';
import type {
  LaunchPreflightIssue,
  LaunchPreflightMcp,
  LaunchPreflightNode,
  LaunchPreflightProfile,
  LaunchPreflightReport,
} from '../../../shared/automation/launch-preflight.js';
import { PipelinePolicy } from '../../../shared/automation/pipeline-policy.js';
import { ProjectAction, ProjectRequestStatus, type ProjectInput, type ProjectRequest } from '../../../shared/automation/project.js';
import { supportsProjectMcp, type ProjectMcp } from '../../../shared/automation/project-mcp.js';
import { WorkflowEngine } from '../../../shared/automation/workflow-engine.js';
import { isExecutableWorkflowNode } from '../../../shared/automation/workflow-execution.js';
import { WorkflowNodeKind, type WorkflowGraph, type WorkflowNode } from '../../../shared/automation/workflow-graph.js';
import { WorkflowNodeContext } from '../../../shared/automation/workflow-prompt.js';
import type { TaskCard } from '../domain/entities.js';
import { isTerminalPlanGate } from './automation-shared.js';
import { PreflightChecker } from './preflight.js';
import type { ProjectRequests } from './project-requests.js';

export interface LaunchPreflightOptions {
  task: TaskCard;
  settings: AutomationSettings;
  now: string;
  projects?: ProjectRequests;
  workspaceId?: string;
  probeTimeoutMs?: number;
  pollIntervalMs?: number;
  maxConcurrency?: number;
  /** Skip worker probes even if worker is online (e.g. for fast static checks). */
  skipWorkerProbes?: boolean;
}

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_MAX_CONCURRENCY = 2;

function sanitizeConnectionForHash(conn: ModelConnection) {
  return {
    id: conn.id,
    kind: conn.kind,
    baseUrl: conn.baseUrl,
    isLocal: conn.isLocal,
    // The launched executable is part of the launch snapshot: switching it must invalidate the old one.
    nativeCommand: conn.nativeCommand,
    authMode: (conn as unknown as Record<string, unknown>)['authMode'],
    nativeProfile: (conn as unknown as Record<string, unknown>)['nativeProfile'],
  };
}

function sanitizeMcpForHash(mcp: ProjectMcp) {
  return {
    name: mcp.name,
    url: mcp.url,
    command: mcp.command,
    args: 'args' in mcp ? mcp.args : undefined,
    required: mcp.required,
    roles: mcp.roles,
    tools: mcp.tools,
  };
}

export function computeLaunchSnapshotId(input: {
  workspaceId?: string;
  task: TaskCard;
  settings: AutomationSettings;
  workerId?: string;
  workerOnline?: boolean;
}): string {
  const { workspaceId, task, settings, workerId, workerOnline } = input;
  const payload = {
    workspaceId: workspaceId ?? '',
    taskId: task.id,
    taskType: task.type,
    hasPlan: !!task.plan,
    requiresManualTest: task.requiresManualTest,
    openQuestionsCount: task.openQuestionsCount,
    touchesUi: WorkflowEngine.detectTouchesUi({ tags: task.tags, planContent: task.plan?.content }),
    repositoryPath: settings.repositoryPath,
    baseBranch: settings.baseBranch,
    workflowGraph: settings.workflowGraph ?? null,
    pipeline: settings.pipeline,
    agents: settings.agents.map(a => ({ id: a.id, role: a.role, runner: a.runner, model: a.model, connectionId: a.connectionId })),
    connections: settings.connections.map(sanitizeConnectionForHash),
    mcpServers: (settings.mcpServers ?? []).map(sanitizeMcpForHash),
    workerId: workerId ?? '',
    workerOnline: !!workerOnline,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

/** Collect all potentially reachable node IDs from graph.entryNodeId and initial state. */
export function collectPotentialReachableNodeIds(graph: WorkflowGraph, seedIds: string[]): Set<string> {
  const nodeMap = new Map(graph.nodes.map(n => [n.id, n]));
  const edgesByFrom = new Map<string, WorkflowGraph['edges']>();
  for (const edge of graph.edges) {
    const list = edgesByFrom.get(edge.from) ?? [];
    list.push(edge);
    edgesByFrom.set(edge.from, list);
  }

  const reachable = new Set<string>();
  const queue: string[] = [];
  const enqueue = (id?: string) => {
    if (id && !reachable.has(id) && nodeMap.has(id)) {
      reachable.add(id);
      queue.push(id);
    }
  };

  enqueue(graph.entryNodeId);
  for (const id of seedIds) enqueue(id);

  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    const node = nodeMap.get(id);
    if (!node) continue;
    if (node.kind === WorkflowNodeKind.Parallel) {
      for (const branchId of node.branchNodeIds) enqueue(branchId);
      if (node.joinNodeId) enqueue(node.joinNodeId);
    }
    for (const edge of edgesByFrom.get(id) ?? []) {
      enqueue(edge.to);
      if (edge.fallbackNodeId) enqueue(edge.fallbackNodeId);
    }
  }
  return reachable;
}

const DEPRECATED_AGY_MODELS: Record<string, string> = {
  'gemini-3.8-flash-low': 'gemini-4-hydrogen-low',
  'gemini-3.8-flash-medium': 'gemini-4-hydrogen-medium',
  'gemini-3.8-flash-high': 'gemini-4-hydrogen-high',
  'gemini-4-argon-low': 'gemini-4-carbon-low',
  'gemini-4-argon-medium': 'gemini-4-carbon-medium',
  'gemini-4-argon-high': 'gemini-4-carbon-high',
};

const NATIVE_CATALOG_RUNNERS = new Set<RunnerId>([
  RunnerId.Codex,
  RunnerId.OpenCode,
  RunnerId.Antigravity,
]);

function isNativeCliWithoutCatalog(profile: AgentProfile, connection?: ModelConnection): boolean {
  return !!connection
    && connection.kind === ProviderKind.Native
    && profile.runner !== RunnerId.ModelApi
    && !NATIVE_CATALOG_RUNNERS.has(profile.runner);
}

function canProbeModelCatalog(profile: AgentProfile, connection?: ModelConnection): boolean {
  if (!connection) return false;
  if ((connection.kind === ProviderKind.Native) === (profile.runner === RunnerId.ModelApi)) return false;
  if (connection.kind === ProviderKind.Native && !NATIVE_CATALOG_RUNNERS.has(profile.runner)) return false;
  return true;
}

function isDeepSeekCodexIncompatible(profile: AgentProfile, connection?: ModelConnection): boolean {
  if (profile.runner !== RunnerId.Codex) return false;
  if (!/deepseek/i.test(profile.model ?? '')) return false;
  if (!connection) return true;
  if (connection.kind === ProviderKind.Native) return true;
  const authMode = (connection as unknown as Record<string, unknown>)['authMode'];
  if (typeof authMode === 'string' && /chatgpt/i.test(authMode)) return true;
  return false;
}

/** Synchronous static preflight validation used by RunQueueLeaseService.createRun(). */
export function validateStaticLaunchGraph(
  settings: AutomationSettings,
  graph: WorkflowGraph,
  initial: { activeNodeId?: string | null; parallelBranches?: Record<string, { branchNodeIds: string[] }> },
): LaunchPreflightIssue[] {
  const seedIds: string[] = [];
  if (initial.activeNodeId) seedIds.push(initial.activeNodeId);
  for (const fork of Object.values(initial.parallelBranches ?? {})) seedIds.push(...fork.branchNodeIds);
  const reachableIds = collectPotentialReachableNodeIds(graph, seedIds);
  const agentNodes = graph.nodes.filter(
    (node): node is Extract<WorkflowNode, { kind: typeof WorkflowNodeKind.Agent }> =>
      node.kind === WorkflowNodeKind.Agent && reachableIds.has(node.id),
  );
  const issues: LaunchPreflightIssue[] = [];
  const profileNodesMap = new Map<string, Extract<WorkflowNode, { kind: typeof WorkflowNodeKind.Agent }>[]>();
  for (const node of agentNodes) {
    const list = profileNodesMap.get(node.profileId) ?? [];
    list.push(node);
    profileNodesMap.set(node.profileId, list);
  }
  for (const [profileId, nodes] of profileNodesMap.entries()) {
    const nodeIds = nodes.map(n => n.id);
    const nodeLabels = nodes.map(n => n.label);
    const profile = settings.agents.find(a => a.id === profileId);
    if (!profile) {
      issues.push({
        severity: 'error',
        code: 'PROFILE_MISSING',
        message: `Узлы (${nodeLabels.join(', ')}) ссылаются на отсутствующий профиль «${profileId}».`,
        action: 'Выберите существующий профиль агента в настройках узла.',
        nodeIds,
        nodeLabels,
        profileId,
      });
      continue;
    }
    const connection = profile.connectionId ? settings.connections.find(c => c.id === profile.connectionId) : undefined;
    if (profile.connectionId && !connection) {
      issues.push({
        severity: 'error',
        code: 'CONNECTION_MISSING',
        message: `Профиль «${profile.id}» (${nodeLabels.join(', ')}): подключение «${profile.connectionId}» не найдено.`,
        action: 'Выберите корректное подключение модели для профиля.',
        nodeIds,
        nodeLabels,
        profileId: profile.id,
      });
    } else if (isDeepSeekCodexIncompatible(profile, connection)) {
      issues.push({
        severity: 'error',
        code: 'MODEL_INCOMPATIBLE',
        message: `Профиль «${profile.id}» (${nodeLabels.join(', ')}): модель «${profile.model}» несовместима с исполнителем Codex.`,
        action: 'Выберите совместимую модель для Codex или смените исполнителя.',
        nodeIds,
        nodeLabels,
        profileId: profile.id,
      });
    }
    if (profile.runner === RunnerId.Antigravity && DEPRECATED_AGY_MODELS[(profile.model ?? '').trim()]) {
      const replacement = DEPRECATED_AGY_MODELS[(profile.model ?? '').trim()];
      issues.push({
        severity: 'error',
        code: 'MODEL_DEPRECATED',
        message: `Роль «${profile.role}»: устаревшая модель agy.exe «${profile.model}» → замените на «${replacement}».`,
        action: 'Замените модель на актуальную в настройках профиля.',
        nodeIds,
        nodeLabels,
        profileId: profile.id,
      });
    }
  }
  for (const node of agentNodes) {
    const profile = settings.agents.find(a => a.id === node.profileId);
    if (!profile) continue;
    const required = (WorkflowNodeContext.filterMcp(settings.mcpServers, node.mcpServers) ?? [])
      .filter(server => server.required !== false && (!server.roles || server.roles.includes(node.role)));
    if (required.length && !supportsProjectMcp(profile.runner)) {
      issues.push({
        severity: 'error',
        code: 'MCP_UNSUPPORTED_RUNNER',
        message: `«${node.label}»: исполнитель ${profile.runner} не поддерживает обязательные MCP (${required.map(s => s.name).join(', ')}).`,
        action: 'Смените исполнителя или отключите обязательный MCP для этого узла.',
        nodeIds: [node.id],
        nodeLabels: [node.label],
        profileId: profile.id,
      });
    }
  }
  return issues;
}

async function runWithConcurrency<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (nextIndex < tasks.length) {
      const current = nextIndex++;
      results[current] = await tasks[current]();
    }
  });
  await Promise.all(workers);
  return results;
}

async function awaitProjectRequest(
  projects: ProjectRequests,
  input: ProjectInput,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<{ ok: true; request: ProjectRequest } | { ok: false; timedOut: boolean; workerOffline?: boolean; error: string }> {
  let req: ProjectRequest;
  try {
    req = (await projects.enqueue(input, true));
  } catch (err) {
    return { ok: false, timedOut: false, error: err instanceof Error ? err.message : String(err) };
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = await projects.get(req.id);
    if (current.status === ProjectRequestStatus.Completed) {
      return { ok: true, request: current };
    }
    if (current.status === ProjectRequestStatus.Failed) {
      return { ok: false, timedOut: false, error: current.error || 'Запрос к воркеру завершился с ошибкой.' };
    }
    if (!(await projects.status()).online) {
      return {
        ok: false,
        timedOut: false,
        workerOffline: true,
        error: 'Воркер отключился во время выполнения проверки.',
      };
    }
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
  }
  return { ok: false, timedOut: true, error: `Превышено время ожидания ответа воркера (${Math.round(timeoutMs / 1000)}с).` };
}

export async function runLaunchPreflight(options: LaunchPreflightOptions): Promise<LaunchPreflightReport> {
  const { task, settings, now, projects, workspaceId } = options;
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;

  const hostStatus = await projects?.status();
  const workerOnline = !!hostStatus?.online;
  let effectiveWorkerOnline = workerOnline;
  const workerId = hostStatus?.workerId;

  const snapshotId = computeLaunchSnapshotId({ workspaceId, task, settings, workerId, workerOnline });
  const graph = WorkflowEngine.resolveGraph(settings);
  const initial = WorkflowEngine.start(graph, now, {
    taskType: task.type,
    hasPlan: !!task.plan,
    requiresManualTest: task.requiresManualTest,
    touchesUi: WorkflowEngine.detectTouchesUi({ tags: task.tags, planContent: task.plan?.content }),
  });

  const seedIds: string[] = [];
  if (initial.activeNodeId) seedIds.push(initial.activeNodeId);
  for (const fork of Object.values(initial.parallelBranches ?? {})) {
    seedIds.push(...fork.branchNodeIds);
  }

  const reachableIds = collectPotentialReachableNodeIds(graph, seedIds);
  const potentialNodes: LaunchPreflightNode[] = graph.nodes
    .filter(node => reachableIds.has(node.id))
    .map(node => ({
      id: node.id,
      label: node.label,
      kind: node.kind,
      isFirst: node.id === initial.activeNodeId,
    }));

  const issues: LaunchPreflightIssue[] = [];

  for (const msg of PipelinePolicy.configurationProblems(settings)) {
    issues.push({
      severity: 'error',
      code: 'CONFIG_INVALID',
      message: msg,
      action: 'Проверьте настройки проекта и графа.',
    });
  }
  if (task.openQuestionsCount) {
    issues.push({
      severity: 'error',
      code: 'OPEN_QUESTIONS',
      message: 'В карточке есть открытые вопросы.',
      action: 'Ответьте на открытые вопросы перед запуском.',
    });
  }
  if (PipelinePolicy.needsPlan(settings, !!task.plan)) {
    issues.push({
      severity: 'error',
      code: 'PLAN_REQUIRED',
      message: 'Для выбранного маршрута нужен план.',
      action: 'Добавьте аналитика в граф или прикрепите план к задаче.',
    });
  }

  const entry = graph.nodes.find(node => node.id === initial.activeNodeId);
  if (
    settings.workflowGraph
    && entry?.kind !== WorkflowNodeKind.Agent
    && !isExecutableWorkflowNode(entry)
    && !isTerminalPlanGate(graph, entry)
  ) {
    issues.push({
      severity: 'error',
      code: 'INVALID_ENTRY_NODE',
      message: 'Стартовый узел должен быть агентом, проверкой, действием воркера или финальным согласованием плана.',
      action: 'Измените стартовый узел графа.',
      nodeIds: entry ? [entry.id] : undefined,
      nodeLabels: entry ? [entry.label] : undefined,
    });
  }

  const agentNodes = graph.nodes.filter(
    (node): node is Extract<WorkflowNode, { kind: typeof WorkflowNodeKind.Agent }> =>
      node.kind === WorkflowNodeKind.Agent && reachableIds.has(node.id),
  );

  // Map profileId -> nodes referencing it
  const profileNodesMap = new Map<string, Extract<WorkflowNode, { kind: typeof WorkflowNodeKind.Agent }>[]>();
  for (const node of agentNodes) {
    const list = profileNodesMap.get(node.profileId) ?? [];
    list.push(node);
    profileNodesMap.set(node.profileId, list);
  }

  const resolvedProfiles: AgentProfile[] = [];
  const profileReports = new Map<string, LaunchPreflightProfile>();

  for (const [profileId, nodes] of profileNodesMap.entries()) {
    const nodeIds = nodes.map(n => n.id);
    const nodeLabels = nodes.map(n => n.label);
    const profile = settings.agents.find(a => a.id === profileId);
    if (!profile) {
      issues.push({
        severity: 'error',
        code: 'PROFILE_MISSING',
        message: `Узлы (${nodeLabels.join(', ')}) ссылаются на отсутствующий профиль «${profileId}».`,
        action: 'Выберите существующий профиль агента в настройках узла.',
        nodeIds,
        nodeLabels,
        profileId,
      });
      continue;
    }
    resolvedProfiles.push(profile);
    profileReports.set(profile.id, {
      id: profile.id,
      role: profile.role,
      model: profile.model,
      runner: profile.runner,
      nodeIds,
      nodeLabels,
      status: 'ok',
    });

    const connection = profile.connectionId
      ? settings.connections.find(c => c.id === profile.connectionId)
      : undefined;

    if (profile.connectionId && !connection) {
      const report = profileReports.get(profile.id)!;
      report.status = 'error';
      report.reason = `Подключение «${profile.connectionId}» не найдено.`;
      issues.push({
        severity: 'error',
        code: 'CONNECTION_MISSING',
        message: `Профиль «${profile.id}» (${nodeLabels.join(', ')}): подключение «${profile.connectionId}» не найдено.`,
        action: 'Выберите корректное подключение модели для профиля.',
        nodeIds,
        nodeLabels,
        profileId: profile.id,
      });
    } else if (isDeepSeekCodexIncompatible(profile, connection)) {
      const report = profileReports.get(profile.id)!;
      report.status = 'error';
      report.reason = `Модель «${profile.model}» несовместима с Codex (ChatGPT/native).`;
      issues.push({
        severity: 'error',
        code: 'MODEL_INCOMPATIBLE',
        message: `Профиль «${profile.id}» (${nodeLabels.join(', ')}): модель «${profile.model}» несовместима с исполнителем Codex.`,
        action: 'Выберите совместимую модель для Codex или смените исполнителя.',
        nodeIds,
        nodeLabels,
        profileId: profile.id,
      });
    }
  }

  // Run static PreflightChecker on resolved profiles (catches deprecated AGY models etc.)
  const staticCheck = await PreflightChecker.check({ agents: resolvedProfiles });
  for (const issue of staticCheck.issues) {
    const matchingProfile = resolvedProfiles.find(p => p.role === issue.target);
    const nodes = matchingProfile ? (profileNodesMap.get(matchingProfile.id) ?? []) : [];
    const mappedCode = issue.code === 'MODEL_DEPRECATED' ? 'MODEL_DEPRECATED' : 'PREFLIGHT_WARNING';
    if (matchingProfile && issue.severity === 'error') {
      const pr = profileReports.get(matchingProfile.id);
      if (pr) {
        pr.status = 'error';
        pr.reason = issue.message;
      }
    }
    issues.push({
      severity: issue.severity,
      code: mappedCode,
      message: issue.message,
      action: issue.code === 'MODEL_DEPRECATED' ? 'Замените модель на актуальную в настройках профиля.' : undefined,
      nodeIds: nodes.length ? nodes.map(n => n.id) : undefined,
      nodeLabels: nodes.length ? nodes.map(n => n.label) : undefined,
      profileId: matchingProfile?.id,
    });
  }

  // Collect required MCP servers across reachable agent nodes
  const mcpMap = new Map<string, { server: ProjectMcp; nodeIds: string[]; nodeLabels: string[]; requiredTools: Set<string> }>();
  for (const node of agentNodes) {
    const profile = settings.agents.find(a => a.id === node.profileId);
    if (!profile) continue;
    const required = (WorkflowNodeContext.filterMcp(settings.mcpServers, node.mcpServers) ?? [])
      .filter(server => server.required !== false && (!server.roles || server.roles.includes(node.role)));
    if (required.length && !supportsProjectMcp(profile.runner)) {
      issues.push({
        severity: 'error',
        code: 'MCP_UNSUPPORTED_RUNNER',
        message: `«${node.label}»: исполнитель ${profile.runner} не поддерживает обязательные MCP (${required.map(s => s.name).join(', ')}).`,
        action: 'Смените исполнителя или отключите обязательный MCP для этого узла.',
        nodeIds: [node.id],
        nodeLabels: [node.label],
        profileId: profile.id,
      });
    }
    for (const server of required) {
      const key = server.name.toLowerCase();
      let entryMcp = mcpMap.get(key);
      if (!entryMcp) {
        entryMcp = { server, nodeIds: [], nodeLabels: [], requiredTools: new Set<string>() };
        mcpMap.set(key, entryMcp);
      }
      if (!entryMcp.nodeIds.includes(node.id)) {
        entryMcp.nodeIds.push(node.id);
        entryMcp.nodeLabels.push(node.label);
      }
      if (Array.isArray(server.tools)) {
        for (const t of server.tools) {
          if (t && t !== '*') entryMcp.requiredTools.add(t);
        }
      }
    }
  }

  const requiredMcps: LaunchPreflightMcp[] = [];
  for (const entryMcp of mcpMap.values()) {
    requiredMcps.push({
      name: entryMcp.server.name,
      nodeIds: entryMcp.nodeIds,
      nodeLabels: entryMcp.nodeLabels,
      ...(entryMcp.requiredTools.size ? { requiredTools: [...entryMcp.requiredTools] } : {}),
      status: 'ok',
    });
  }

  // Native CLIs without a model catalog are immediately marked unverified instead of probing ProjectAction.Models
  if (!options.skipWorkerProbes) {
    for (const profile of resolvedProfiles) {
      const pr = profileReports.get(profile.id);
      if (!pr || pr.status === 'error') continue;
      const conn = profile.connectionId ? settings.connections.find(c => c.id === profile.connectionId) : undefined;
      if (!isNativeCliWithoutCatalog(profile, conn)) continue;
      const nodes = profileNodesMap.get(profile.id) ?? [];
      pr.status = 'unverified';
      pr.reason = 'Этот CLI не предоставляет каталог моделей — проверка модели пропущена.';
      issues.push({
        severity: 'warning',
        code: 'MODEL_UNVERIFIED',
        message: `Профиль «${profile.id}» (${nodes.map(n => n.label).join(', ')}): модель «${profile.model}» не подтверждена (исполнитель ${profile.runner} не предоставляет каталог моделей).`,
        nodeIds: nodes.map(n => n.id),
        nodeLabels: nodes.map(n => n.label),
        profileId: profile.id,
      });
    }
  }

  // Worker probes for models and required MCPs
  const needsModelProbe = resolvedProfiles.some(p => {
    const pr = profileReports.get(p.id);
    if (!pr || pr.status === 'error') return false;
    const conn = p.connectionId ? settings.connections.find(c => c.id === p.connectionId) : undefined;
    return canProbeModelCatalog(p, conn);
  });
  const needsMcpProbe = mcpMap.size > 0;

  if (!options.skipWorkerProbes && projects && (needsModelProbe || needsMcpProbe)) {
    if (!workerOnline) {
      issues.push({
        severity: 'warning',
        code: 'WORKER_OFFLINE',
        message: 'Воркер не подключён — каталоги моделей и обязательные MCP не проверены.',
        action: 'Подключите локальный воркер и повторите проверку.',
      });
      for (const pr of profileReports.values()) {
        if (pr.status === 'ok') {
          pr.status = 'unverified';
          pr.reason = 'Воркер не подключён.';
        }
      }
      for (const mcp of requiredMcps) {
        if (mcp.status === 'ok') {
          mcp.status = 'unverified';
          mcp.reason = 'Воркер не подключён.';
        }
      }
    } else {
      const probeTasks: (() => Promise<void>)[] = [];

      // Deduplicate model catalog probes by (runner, connectionId)
      const catalogGroups = new Map<string, { runner: RunnerId; connection: ModelConnection; profiles: AgentProfile[] }>();
      for (const profile of resolvedProfiles) {
        const pr = profileReports.get(profile.id);
        if (!pr || pr.status === 'error') continue;
        const conn = profile.connectionId ? settings.connections.find(c => c.id === profile.connectionId) : undefined;
        if (!canProbeModelCatalog(profile, conn)) continue;
        const key = `${profile.runner}:${conn!.id}`;
        const group = catalogGroups.get(key) ?? { runner: profile.runner, connection: conn!, profiles: [] };
        group.profiles.push(profile);
        catalogGroups.set(key, group);
      }

      for (const group of catalogGroups.values()) {
        probeTasks.push(async () => {
          const res = await awaitProjectRequest(
            projects,
            {
              action: ProjectAction.Models,
              path: settings.repositoryPath || '',
              catalog: { runner: group.runner, connection: group.connection },
            },
            probeTimeoutMs,
            pollIntervalMs,
          );
          if (!res.ok) {
            if (res.workerOffline) {
              effectiveWorkerOnline = false;
            }
            for (const p of group.profiles) {
              const pr = profileReports.get(p.id)!;
              const nodes = profileNodesMap.get(p.id) ?? [];
              if (res.workerOffline) {
                pr.status = 'unverified';
                pr.reason = res.error;
                issues.push({
                  severity: 'warning',
                  code: 'WORKER_OFFLINE',
                  message: `Профиль «${p.id}» (${nodes.map(n => n.label).join(', ')}): ${res.error}`,
                  action: 'Подключите локальный воркер и повторите проверку.',
                  nodeIds: nodes.map(n => n.id),
                  nodeLabels: nodes.map(n => n.label),
                  profileId: p.id,
                });
              } else {
                pr.status = 'error';
                pr.reason = res.error;
                issues.push({
                  severity: 'error',
                  code: res.timedOut ? 'MODEL_PROBE_TIMEOUT' : 'MODEL_PROBE_FAILED',
                  message: `Профиль «${p.id}» (${nodes.map(n => n.label).join(', ')}): не удалось проверить каталог моделей — ${res.error}`,
                  action: 'Проверьте подключение и доступность воркера, затем повторите проверку.',
                  nodeIds: nodes.map(n => n.id),
                  nodeLabels: nodes.map(n => n.label),
                  profileId: p.id,
                });
              }
            }
            return;
          }
          const models = res.request.result?.models ?? [];
          if (!models.length) {
            for (const p of group.profiles) {
              const pr = profileReports.get(p.id)!;
              const nodes = profileNodesMap.get(p.id) ?? [];
              pr.status = 'unverified';
              pr.reason = 'Каталог моделей пуст или не поддерживается этим CLI.';
              issues.push({
                severity: 'warning',
                code: 'MODEL_UNVERIFIED',
                message: `Профиль «${p.id}» (${nodes.map(n => n.label).join(', ')}): модель «${p.model}» не подтверждена (каталог пуст).`,
                nodeIds: nodes.map(n => n.id),
                nodeLabels: nodes.map(n => n.label),
                profileId: p.id,
              });
            }
            return;
          }
          const availableIds = new Set(models.map(m => m.id));
          for (const p of group.profiles) {
            const pr = profileReports.get(p.id)!;
            const nodes = profileNodesMap.get(p.id) ?? [];
            if (!availableIds.has(p.model)) {
              pr.status = 'error';
              pr.reason = `Модель «${p.model}» отсутствует в каталоге воркера.`;
              issues.push({
                severity: 'error',
                code: 'MODEL_NOT_FOUND',
                message: `Профиль «${p.id}» (${nodes.map(n => n.label).join(', ')}): модель «${p.model}» не найдена в каталоге исполнителя ${p.runner}.`,
                action: 'Выберите доступную модель из каталога в настройках профиля.',
                nodeIds: nodes.map(n => n.id),
                nodeLabels: nodes.map(n => n.label),
                profileId: p.id,
              });
            } else {
              pr.status = 'ok';
            }
          }
        });
      }

      // Deduplicated MCP probes
      for (const entryMcp of mcpMap.values()) {
        const mcpReport = requiredMcps.find(m => m.name.toLowerCase() === entryMcp.server.name.toLowerCase())!;
        probeTasks.push(async () => {
          const res = await awaitProjectRequest(
            projects,
            {
              action: ProjectAction.ProbeMcp,
              path: settings.repositoryPath || '',
              mcp: entryMcp.server,
            },
            probeTimeoutMs,
            pollIntervalMs,
          );
          if (!res.ok) {
            if (res.workerOffline) {
              effectiveWorkerOnline = false;
              mcpReport.status = 'unverified';
              mcpReport.reason = res.error;
              issues.push({
                severity: 'warning',
                code: 'WORKER_OFFLINE',
                message: `MCP «${entryMcp.server.name}» (${entryMcp.nodeLabels.join(', ')}): ${res.error}`,
                action: 'Подключите локальный воркер и повторите проверку.',
                nodeIds: entryMcp.nodeIds,
                nodeLabels: entryMcp.nodeLabels,
                mcpName: entryMcp.server.name,
              });
            } else {
              mcpReport.status = 'error';
              mcpReport.reason = res.error;
              issues.push({
                severity: 'error',
                code: res.timedOut ? 'MCP_PROBE_TIMEOUT' : 'MCP_PROBE_FAILED',
                message: `MCP «${entryMcp.server.name}» (${entryMcp.nodeLabels.join(', ')}): ${res.error}`,
                action: 'Проверьте настройки и доступность MCP-сервера на воркере.',
                nodeIds: entryMcp.nodeIds,
                nodeLabels: entryMcp.nodeLabels,
                mcpName: entryMcp.server.name,
              });
            }
            return;
          }
          const tools = res.request.result?.mcpTools ?? [];
          const missingTools = [...entryMcp.requiredTools].filter(t => !tools.includes(t));
          if (missingTools.length) {
            mcpReport.status = 'error';
            mcpReport.reason = `Отсутствуют обязательные инструменты: ${missingTools.join(', ')}.`;
            for (const toolName of missingTools) {
              issues.push({
                severity: 'error',
                code: 'MCP_TOOL_MISSING',
                message: `MCP «${entryMcp.server.name}» (${entryMcp.nodeLabels.join(', ')}): не найден обязательный инструмент «${toolName}».`,
                action: 'Проверьте конфигурацию MCP-сервера и список доступных инструментов.',
                nodeIds: entryMcp.nodeIds,
                nodeLabels: entryMcp.nodeLabels,
                mcpName: entryMcp.server.name,
                toolName,
              });
            }
          } else {
            mcpReport.status = 'ok';
          }
        });
      }

      await runWithConcurrency(probeTasks, maxConcurrency);
    }
  }

  const hasError = issues.some(i => i.severity === 'error');
  const hasWarning = issues.some(i => i.severity === 'warning');
  const status = hasError ? 'error' : hasWarning ? 'warning' : 'ok';

  return {
    ok: !hasError,
    status,
    checkedAt: now,
    snapshotId,
    graphName: graph.name,
    workerOnline: effectiveWorkerOnline,
    workerId,
    firstNode: graph.nodes.find(node => node.id === initial.activeNodeId)?.label ?? null,
    potentialNodes,
    profiles: [...profileReports.values()],
    requiredMcps,
    issues,
    problems: issues.filter(i => i.severity === 'error').map(i => i.message),
  };
}
