import {
  AGENT_ROLES,
  AUTOMATION_LIMITS,
  TEST_WRITABLE_AGENT_ROLES,
  WRITABLE_AGENT_ROLES,
  type AutomationSettings,
} from './contracts.js';
import {
  AGENT_CONTEXT_MODES,
  WORKFLOW_ACTION_KINDS,
  WORKFLOW_CONDITION_FIELDS,
  WORKFLOW_CONDITION_OPS,
  WORKFLOW_CONTEXT_INPUTS,
  WORKFLOW_EDGE_TRIGGERS,
  WORKFLOW_EXHAUSTED_ACTIONS,
  WORKFLOW_GRAPH_LIMITS,
  WORKFLOW_HUMAN_KINDS,
  WORKFLOW_NODE_KINDS,
  WorkflowActionKind,
  WorkflowEdgeTrigger,
  WorkflowExhaustedAction,
  WorkflowHumanKind,
  WorkflowNodeKind,
  type WorkflowConditionSpec,
  type WorkflowContextInput,
  type WorkflowEdge,
  type WorkflowGraph,
  type WorkflowNode,
} from './workflow-graph.js';

export interface WorkflowValidationIssue {
  code: string;
  message: string;
  severity: 'error' | 'warning';
  nodeId?: string;
  edgeId?: string;
}

const FORWARD_TRIGGERS = new Set<WorkflowEdgeTrigger>([
  WorkflowEdgeTrigger.Pass,
  WorkflowEdgeTrigger.True,
  WorkflowEdgeTrigger.False,
  WorkflowEdgeTrigger.Default,
  WorkflowEdgeTrigger.Expr,
]);

export class WorkflowGraphValidator {
  public static validate(
    graph: WorkflowGraph,
    settings?: Pick<AutomationSettings, 'agents' | 'checks'>,
  ): WorkflowValidationIssue[] {
    const issues: WorkflowValidationIssue[] = [];
    const error = (code: string, message: string, nodeId?: string, edgeId?: string) => {
      issues.push({ code, message, severity: 'error', ...(nodeId ? { nodeId } : {}), ...(edgeId ? { edgeId } : {}) });
    };

    if (!graph || typeof graph !== 'object') {
      error('INVALID_GRAPH', 'Граф процесса должен быть объектом.');
      return issues;
    }
    if (graph.version !== 1) {
      error('UNSUPPORTED_VERSION', 'Поддерживается только версия схемы WorkflowGraph 1.');
    }
    if (typeof graph.id !== 'string' || !WORKFLOW_GRAPH_LIMITS.idPattern.test(graph.id)) {
      error('INVALID_GRAPH_ID', 'Укажите корректный идентификатор графа.');
    }
    if (typeof graph.name !== 'string' || !graph.name.trim() || graph.name.length > WORKFLOW_GRAPH_LIMITS.maxLabelLength) {
      error('INVALID_GRAPH_NAME', 'Укажите название графа (до 120 символов).');
    }
    if (!Array.isArray(graph.nodes) || !graph.nodes.length || graph.nodes.length > WORKFLOW_GRAPH_LIMITS.maxNodes) {
      error('INVALID_NODES', `Граф должен содержать от 1 до ${WORKFLOW_GRAPH_LIMITS.maxNodes} узлов.`);
      return issues;
    }
    if (!Array.isArray(graph.edges) || graph.edges.length > WORKFLOW_GRAPH_LIMITS.maxEdges) {
      error('INVALID_EDGES', `Число переходов не должно превышать ${WORKFLOW_GRAPH_LIMITS.maxEdges}.`);
      return issues;
    }

    const nodeMap = new Map<string, WorkflowNode>();
    for (const node of graph.nodes) {
      if (!node || typeof node !== 'object' || typeof node.id !== 'string' || !WORKFLOW_GRAPH_LIMITS.idPattern.test(node.id)) {
        error('INVALID_NODE_ID', 'Каждый узел должен иметь корректный идентификатор.');
        continue;
      }
      if (nodeMap.has(node.id)) {
        error('DUPLICATE_NODE_ID', `Дублирующийся идентификатор узла: ${node.id}.`, node.id);
        continue;
      }
      nodeMap.set(node.id, node);
      if (!WORKFLOW_NODE_KINDS.includes(node.kind)) {
        error('INVALID_NODE_KIND', `Неизвестный тип узла: ${String(node.kind)}.`, node.id);
        continue;
      }
      if (typeof node.label !== 'string' || !node.label.trim() || node.label.length > WORKFLOW_GRAPH_LIMITS.maxLabelLength) {
        error('INVALID_NODE_LABEL', `Укажите название узла ${node.id}.`, node.id);
      }
      if (node.description !== undefined && (typeof node.description !== 'string' || node.description.length > WORKFLOW_GRAPH_LIMITS.maxDescriptionLength)) {
        error('INVALID_NODE_DESCRIPTION', `Описание узла ${node.id} слишком длинное.`, node.id);
      }
      if (node.position !== undefined && (!node.position || !Number.isFinite(node.position.x) || !Number.isFinite(node.position.y))) {
        error('INVALID_NODE_POSITION', `Некорректные координаты узла ${node.id}.`, node.id);
      }
      this.validateNodeSpecific(node, settings, error);
    }

    if (!nodeMap.has(graph.entryNodeId)) {
      error('MISSING_ENTRY_NODE', 'Стартовый узел графа (entryNodeId) не найден среди узлов.', graph.entryNodeId);
    }

    const edgeMap = new Map<string, WorkflowEdge>();
    const outgoing = new Map<string, WorkflowEdge[]>();
    for (const edge of graph.edges) {
      if (!edge || typeof edge !== 'object' || typeof edge.id !== 'string' || !WORKFLOW_GRAPH_LIMITS.idPattern.test(edge.id)) {
        error('INVALID_EDGE_ID', 'Каждый переход должен иметь корректный идентификатор.');
        continue;
      }
      if (edgeMap.has(edge.id)) {
        error('DUPLICATE_EDGE_ID', `Дублирующийся идентификатор перехода: ${edge.id}.`, undefined, edge.id);
        continue;
      }
      edgeMap.set(edge.id, edge);
      if (!nodeMap.has(edge.from)) {
        error('UNKNOWN_EDGE_SOURCE', `Переход ${edge.id} ссылается на несуществующий исходный узел ${edge.from}.`, undefined, edge.id);
      }
      if (!nodeMap.has(edge.to)) {
        error('UNKNOWN_EDGE_TARGET', `Переход ${edge.id} ссылается на несуществующий целевой узел ${edge.to}.`, edge.from, edge.id);
      }
      if (!WORKFLOW_EDGE_TRIGGERS.includes(edge.on)) {
        error('INVALID_EDGE_TRIGGER', `Неизвестный триггер перехода: ${String(edge.on)}.`, edge.from, edge.id);
      }
      if (edge.conditionExpr !== undefined && !this.validCondition(edge.conditionExpr)) {
        error('INVALID_EDGE_CONDITION', `Некорректное условие на переходе ${edge.id}.`, edge.from, edge.id);
      }
      if (edge.maxTraversals !== undefined && (!Number.isSafeInteger(edge.maxTraversals)
        || edge.maxTraversals < 0 || edge.maxTraversals > AUTOMATION_LIMITS.revisions.max)) {
        error('INVALID_MAX_TRAVERSALS', `Лимит проходов перехода должен быть от 0 до ${AUTOMATION_LIMITS.revisions.max}.`, edge.from, edge.id);
      }
      if (edge.onExhausted !== undefined && !WORKFLOW_EXHAUSTED_ACTIONS.includes(edge.onExhausted)) {
        error('INVALID_EXHAUSTED_ACTION', `Некорректное действие при исчерпании лимита на переходе ${edge.id}.`, edge.from, edge.id);
      }
      if (edge.onExhausted === WorkflowExhaustedAction.FallbackNode) {
        if (!edge.fallbackNodeId || !nodeMap.has(edge.fallbackNodeId)) {
          error('MISSING_FALLBACK_NODE', `Для эскалации fallback_node укажите существующий целевой узел.`, edge.from, edge.id);
        }
      }
      if (nodeMap.has(edge.from)) {
        const list = outgoing.get(edge.from) ?? [];
        list.push(edge);
        outgoing.set(edge.from, list);
      }
    }

    // Parallel branch references & condition outgoing edges
    for (const node of nodeMap.values()) {
      if (node.kind === WorkflowNodeKind.Check && node.baselineCheckId !== undefined) {
        const baseline = nodeMap.get(node.baselineCheckId);
        if (baseline?.kind !== WorkflowNodeKind.Check || !baseline.requireReproducedFailure || baseline.id === node.id
          || !node.commands?.length || JSON.stringify(node.commands) !== JSON.stringify(baseline.commands)) {
          error('INVALID_CHECK_BASELINE', `Узел «${node.label}» должен повторять команды узла воспроизведения.`, node.id);
        }
      }
      if (node.kind === WorkflowNodeKind.Parallel) {
        for (const branchId of node.branchNodeIds) {
          if (!nodeMap.has(branchId)) {
            error('UNKNOWN_PARALLEL_BRANCH', `Параллельный узел ${node.id} ссылается на несуществующую ветку ${branchId}.`, node.id);
          }
        }
        if (node.joinNodeId && !nodeMap.has(node.joinNodeId)) {
          error('UNKNOWN_JOIN_NODE', `Параллельный узел ${node.id} ссылается на несуществующий узел синхронизации ${node.joinNodeId}.`, node.id);
        } else if (node.joinNodeId && nodeMap.get(node.joinNodeId)?.kind !== WorkflowNodeKind.Join) {
          error('INVALID_JOIN_NODE', `Для параллельного узла «${node.label}» выберите узел типа «Слияние».`, node.id);
        }
      }
      if (node.kind === WorkflowNodeKind.Condition) {
        const edges = outgoing.get(node.id) ?? [];
        if (!edges.length) {
          error('CONDITION_WITHOUT_BRANCHES', `Узел условия «${node.label}» должен иметь хотя бы один исходящий переход.`, node.id);
        }
      }
    }

    if (issues.length > 0) return issues;

    // 1. Reachability from entryNodeId
    this.checkReachability(graph.entryNodeId, nodeMap, outgoing, error);

    // 2. Cycle limits guardrail
    if (graph.policies?.requireCycleLimits !== false) {
      this.checkCycleLimits(nodeMap, outgoing, error);
    }

    // 3. Write-to-terminal check guardrail
    if (graph.policies?.requireCheckAfterWrite !== false) {
      this.checkWriteGuardrails(nodeMap, outgoing, error);
    }

    return issues;
  }

  public static sanitize(graph: WorkflowGraph): WorkflowGraph {
    return {
      version: 1,
      id: graph.id,
      name: graph.name.trim(),
      entryNodeId: graph.entryNodeId,
      nodes: graph.nodes.map(node => this.sanitizeNode(node)),
      edges: graph.edges.map(edge => ({
        id: edge.id,
        from: edge.from,
        to: edge.to,
        on: edge.on,
        ...(edge.label?.trim() ? { label: edge.label.trim().slice(0, WORKFLOW_GRAPH_LIMITS.maxLabelLength) } : {}),
        ...(edge.conditionExpr ? { conditionExpr: structuredClone(edge.conditionExpr) } : {}),
        ...(edge.maxTraversals !== undefined ? { maxTraversals: edge.maxTraversals } : {}),
        ...(edge.onExhausted !== undefined ? { onExhausted: edge.onExhausted } : {}),
        ...(edge.fallbackNodeId ? { fallbackNodeId: edge.fallbackNodeId } : {}),
        ...(Array.isArray(edge.waypoints) && edge.waypoints.length ? {
          waypoints: edge.waypoints
            .filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y))
            .slice(0, 16)
            .map(p => ({ x: Math.round(p.x), y: Math.round(p.y) })),
        } : {}),
        ...(typeof edge.labelPosition === 'number' && Number.isFinite(edge.labelPosition) ? {
          labelPosition: Math.round(Math.min(0.88, Math.max(0.12, edge.labelPosition)) * 100) / 100,
        } : {}),
      })),
      ...(graph.policies ? {
        policies: {
          requireCheckAfterWrite: graph.policies.requireCheckAfterWrite !== false,
          requireCycleLimits: graph.policies.requireCycleLimits !== false,
        },
      } : {}),
    };
  }

  private static sanitizeNode(node: WorkflowNode): WorkflowNode {
    const base = {
      id: node.id,
      kind: node.kind,
      label: node.label.trim(),
      ...(node.description?.trim() ? { description: node.description.trim() } : {}),
      ...(node.position ? { position: { x: Math.round(node.position.x), y: Math.round(node.position.y) } } : {}),
    };
    switch (node.kind) {
      case WorkflowNodeKind.Agent:
        return {
          ...base,
          kind: WorkflowNodeKind.Agent,
          profileId: node.profileId,
          role: node.role,
          accessMode: node.accessMode,
          ...(node.requireCodeMap ? { requireCodeMap: true } : {}),
          ...(node.planRounds !== undefined ? { planRounds: node.planRounds } : {}),
          ...(node.minPlanReviews !== undefined ? { minPlanReviews: node.minPlanReviews } : {}),
          ...(node.minPlanSteps !== undefined ? { minPlanSteps: node.minPlanSteps } : {}),
          ...(node.skillIds?.length ? { skillIds: [...node.skillIds] } : {}),
          ...(node.mcpServers?.length ? { mcpServers: [...node.mcpServers] } : {}),
          ...(node.contextInputs?.length ? {
            contextInputs: [...new Set(node.contextInputs.filter((v): v is WorkflowContextInput => WORKFLOW_CONTEXT_INPUTS.includes(v)))],
          } : {}),
          ...(node.maxToolCalls !== undefined ? { maxToolCalls: node.maxToolCalls } : {}),
          ...(node.contextMode && AGENT_CONTEXT_MODES.includes(node.contextMode) ? { contextMode: node.contextMode } : {}),
          ...(node.subGraph ? { subGraph: this.sanitize(node.subGraph) } : {}),
        };
      case WorkflowNodeKind.Check:
        return {
          ...base,
          kind: WorkflowNodeKind.Check,
          ...(node.checkIndices?.length ? { checkIndices: [...node.checkIndices] } : {}),
          ...(node.commands?.length ? { commands: node.commands.map(({ command, args }) => ({ command, args: [...args] })) } : {}),
          ...(node.requireCleanTree !== undefined ? { requireCleanTree: node.requireCleanTree } : {}),
          ...(node.requireReproducedFailure === true ? { requireReproducedFailure: true } : {}),
          ...(node.baselineCheckId !== undefined ? { baselineCheckId: node.baselineCheckId } : {}),
        };
      case WorkflowNodeKind.Condition:
        return { ...base, kind: WorkflowNodeKind.Condition, condition: structuredClone(node.condition) };
      case WorkflowNodeKind.Action:
        return {
          ...base,
          kind: WorkflowNodeKind.Action,
          action: node.action,
          ...(node.config ? { config: structuredClone(node.config) } : {}),
        };
      case WorkflowNodeKind.Human:
        return { ...base, kind: WorkflowNodeKind.Human, humanKind: node.humanKind };
      case WorkflowNodeKind.Parallel:
        return {
          ...base,
          kind: WorkflowNodeKind.Parallel,
          branchNodeIds: [...node.branchNodeIds],
          ...(node.joinNodeId ? { joinNodeId: node.joinNodeId } : {}),
        };
      case WorkflowNodeKind.Join:
        return { ...base, kind: WorkflowNodeKind.Join, mode: node.mode };
    }
  }

  private static validateNodeSpecific(
    node: WorkflowNode,
    settings: Pick<AutomationSettings, 'agents' | 'checks'> | undefined,
    error: (code: string, message: string, nodeId?: string, edgeId?: string) => void,
  ): void {
    switch (node.kind) {
      case WorkflowNodeKind.Agent: {
        if (!AGENT_ROLES.includes(node.role)) {
          error('INVALID_AGENT_ROLE', `Некорректная роль агента в узле ${node.id}.`, node.id);
        }
        if (node.accessMode !== 'read-only' && node.accessMode !== 'test-write' && node.accessMode !== 'write') {
          error('INVALID_ACCESS_MODE', `Режим доступа узла ${node.id} должен быть read-only, test-write или write.`, node.id);
        }
        if (node.accessMode === 'write' && !WRITABLE_AGENT_ROLES.includes(node.role)) {
          error('READONLY_ROLE_WRITE_ACCESS', `Роль ${node.role} не может иметь полные права записи (write).`, node.id);
        }
        if (node.accessMode === 'test-write' && !TEST_WRITABLE_AGENT_ROLES.includes(node.role) && !WRITABLE_AGENT_ROLES.includes(node.role)) {
          error('READONLY_ROLE_WRITE_ACCESS', `Роль ${node.role} не может иметь права записи тестов (test-write).`, node.id);
        }
        if (typeof node.profileId !== 'string' || !node.profileId.trim()) {
          error('MISSING_PROFILE_ID', `Укажите профиль агента для узла ${node.id}.`, node.id);
        } else if (settings) {
          const profile = settings.agents.find(a => a.id === node.profileId);
          if (!profile) {
            error('UNKNOWN_AGENT_PROFILE', `Узел ${node.id} ссылается на неизвестный профиль агента ${node.profileId}.`, node.id);
          } else if (profile.role !== node.role) {
            error('PROFILE_ROLE_MISMATCH', `Роль узла ${node.id} (${node.role}) не совпадает с ролью профиля (${profile.role}).`, node.id);
          }
        }
        if (node.requireCodeMap !== undefined && (typeof node.requireCodeMap !== 'boolean'
          || (node.requireCodeMap && (!['router', 'analyst'].includes(node.role) || node.accessMode !== 'read-only')))) {
          error('INVALID_CODE_MAP', 'Карту кода может составлять аналитик или роутер в режиме чтения.', node.id);
        }
        if (node.maxToolCalls !== undefined && (!Number.isSafeInteger(node.maxToolCalls) || node.maxToolCalls < 1 || node.maxToolCalls > 200)) {
          error('INVALID_TOOL_LIMIT', `Лимит вызовов инструментов узла ${node.id} должен быть от 1 до 200.`, node.id);
        }
        if ((node.planRounds !== undefined || node.minPlanSteps !== undefined || node.minPlanReviews !== undefined)
          && (node.role !== 'developer' || node.accessMode !== 'read-only'
            || !Number.isInteger(node.planRounds ?? 2) || (node.planRounds ?? 2) < 2 || (node.planRounds ?? 2) > 6
            || !Number.isInteger(node.minPlanReviews ?? 0) || (node.minPlanReviews ?? 0) < 0 || (node.minPlanReviews ?? 0) > 6
            || !Number.isInteger(node.minPlanSteps ?? 2) || (node.minPlanSteps ?? 2) < 2 || (node.minPlanSteps ?? 2) > 12)) {
          error('INVALID_PLAN_GATE', 'Планирование доступно разработчику только для чтения. Нужно 2–6 проходов, 2–12 шагов и 0–6 ревью.', node.id);
        }
        if (node.contextMode !== undefined && !AGENT_CONTEXT_MODES.includes(node.contextMode)) {
          error('INVALID_CONTEXT_MODE', `Узел ${node.id}: режим контекста должен быть одним из ${AGENT_CONTEXT_MODES.join(', ')}.`, node.id);
        }
        break;
      }
      case WorkflowNodeKind.Check: {
        const hasCommands = Array.isArray(node.commands) && node.commands.length > 0;
        if (node.commands !== undefined && (!Array.isArray(node.commands)
          || node.commands.some(c => !c || typeof c.command !== 'string' || !c.command.trim() || !Array.isArray(c.args) || !c.args.every(a => typeof a === 'string')))) {
          error('INVALID_CHECK_COMMANDS', `Некорректные команды проверки в узле ${node.id}.`, node.id);
        }
        if (node.checkIndices !== undefined) {
          if (!Array.isArray(node.checkIndices) || node.checkIndices.some(i => !Number.isSafeInteger(i) || i < 0 || (settings && i >= settings.checks.length))) {
            error('INVALID_CHECK_INDICES', `Узел проверки ${node.id} ссылается на несуществующую команду checks.`, node.id);
          }
        }
        if (!hasCommands && settings && !settings.checks.length) {
          error('EMPTY_CHECK_NODE', `Узел проверки ${node.id} не содержит команд (настройте checks проекта или команды узла).`, node.id);
        }
        break;
      }
      case WorkflowNodeKind.Condition: {
        if (!this.validCondition(node.condition)) {
          error('INVALID_CONDITION', `Некорректное условие в узле ${node.id}.`, node.id);
        }
        break;
      }
      case WorkflowNodeKind.Action: {
        if (!WORKFLOW_ACTION_KINDS.includes(node.action)) {
          error('INVALID_ACTION_KIND', `Неизвестное системное действие в узле ${node.id}.`, node.id);
          break;
        }
        const cfg = node.config;
        if (cfg?.timeoutSec !== undefined && (!Number.isSafeInteger(cfg.timeoutSec) || cfg.timeoutSec < 1 || cfg.timeoutSec > 300)) {
          error('INVALID_ACTION_TIMEOUT', `Таймаут действия в узле ${node.id} должен быть от 1 до 300 сек.`, node.id);
        }
        if (cfg?.authTokenEnvVar && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(cfg.authTokenEnvVar)) {
          error('INVALID_ACTION_ENV', `Укажите имя env-переменной для токена в узле ${node.id} (без самого секрета).`, node.id);
        }
        if (node.action === 'shell_command') {
          if (!cfg?.command?.trim()) {
            error('MISSING_SHELL_COMMAND', `Укажите команду (command) для блока Shell-команды ${node.id}.`, node.id);
          }
          if (cfg?.args !== undefined && (!Array.isArray(cfg.args) || !cfg.args.every(a => typeof a === 'string'))) {
            error('INVALID_SHELL_ARGS', `Аргументы Shell-команды в узле ${node.id} должны быть массивом строк.`, node.id);
          }
        } else if (node.action === 'mcp_call') {
          if (!cfg?.mcpServer?.trim() || !cfg?.mcpTool?.trim()) {
            error('MISSING_MCP_TARGET', `Укажите MCP-сервер и инструмент (mcpServer, mcpTool) в узле ${node.id}.`, node.id);
          }
        } else if (node.action === 'http_request') {
          if (!cfg?.url?.trim()) {
            error('MISSING_HTTP_URL', `Укажите URL для блока HTTP-запроса ${node.id}.`, node.id);
          } else {
            const sampleUrl = cfg.url.replace(/\{\{[^}]+\}\}/g, 'placeholder');
            if (!URL.canParse(sampleUrl) || !/^https?:\/\//i.test(sampleUrl)) {
              error('INVALID_HTTP_URL', `Некорректный HTTP/HTTPS URL в узле ${node.id}.`, node.id);
            }
          }
          if (cfg?.method && !['GET', 'POST', 'PUT', 'PATCH'].includes(cfg.method)) {
            error('INVALID_HTTP_METHOD', `Неподдерживаемый HTTP-метод в узле ${node.id}.`, node.id);
          }
        }
        break;
      }
      case WorkflowNodeKind.Human: {
        if (!WORKFLOW_HUMAN_KINDS.includes(node.humanKind)) {
          error('INVALID_HUMAN_KIND', `Неизвестный тип ручного этапа в узле ${node.id}.`, node.id);
        }
        break;
      }
      case WorkflowNodeKind.Parallel: {
        if (!Array.isArray(node.branchNodeIds) || node.branchNodeIds.length < 2) {
          error('INVALID_PARALLEL_BRANCHES', `Параллельный узел ${node.id} должен запускать минимум 2 ветки.`, node.id);
        }
        break;
      }
      case WorkflowNodeKind.Join: {
        if (node.mode !== 'all' && node.mode !== 'any') {
          error('INVALID_JOIN_MODE', `Режим узла синхронизации ${node.id} должен быть all или any.`, node.id);
        }
        break;
      }
    }
  }

  private static validCondition(spec: WorkflowConditionSpec | undefined): boolean {
    if (!spec || typeof spec !== 'object') return false;
    if (!WORKFLOW_CONDITION_FIELDS.includes(spec.field) || !WORKFLOW_CONDITION_OPS.includes(spec.op)) return false;
    if (spec.op === 'truthy' || spec.op === 'falsy') return true;
    if (spec.op === 'in') return Array.isArray(spec.value) && spec.value.length > 0 && spec.value.every(v => typeof v === 'string');
    return typeof spec.value === 'string' || typeof spec.value === 'boolean';
  }

  private static checkReachability(
    entryNodeId: string,
    nodeMap: Map<string, WorkflowNode>,
    outgoing: Map<string, WorkflowEdge[]>,
    error: (code: string, message: string, nodeId?: string, edgeId?: string) => void,
  ): void {
    const visited = new Set<string>([entryNodeId]);
    const queue = [entryNodeId];
    while (queue.length) {
      const current = queue.shift()!;
      const node = nodeMap.get(current);
      if (node?.kind === WorkflowNodeKind.Parallel) {
        for (const target of [...node.branchNodeIds, ...(node.joinNodeId ? [node.joinNodeId] : [])]) {
          if (nodeMap.has(target) && !visited.has(target)) {
            visited.add(target);
            queue.push(target);
          }
        }
      }
      for (const edge of outgoing.get(current) ?? []) {
        for (const target of [edge.to, ...(edge.fallbackNodeId ? [edge.fallbackNodeId] : [])]) {
          if (nodeMap.has(target) && !visited.has(target)) {
            visited.add(target);
            queue.push(target);
          }
        }
      }
    }
    for (const node of nodeMap.values()) {
      if (!visited.has(node.id)) {
        error('UNREACHABLE_NODE', `Узел «${node.label}» недостижим из стартового узла.`, node.id);
      }
    }
  }

  /**
   * Every directed cycle must contain at least one edge with a finite maxTraversals limit.
   * Checking whether the subgraph of unlimited edges is a DAG guarantees no unbounded cycle exists.
   */
  private static checkCycleLimits(
    nodeMap: Map<string, WorkflowNode>,
    outgoing: Map<string, WorkflowEdge[]>,
    error: (code: string, message: string, nodeId?: string, edgeId?: string) => void,
  ): void {
    const state = new Map<string, 0 | 1 | 2>(); // 0 = unvisited, 1 = visiting, 2 = done
    const reported = new Set<string>();

    const dfs = (nodeId: string) => {
      state.set(nodeId, 1);
      for (const edge of outgoing.get(nodeId) ?? []) {
        if (edge.maxTraversals !== undefined) continue; // Bounded edge breaks infinite loops
        const targetState = state.get(edge.to) ?? 0;
        if (targetState === 1) {
          if (!reported.has(edge.id)) {
            reported.add(edge.id);
            error(
              'UNBOUNDED_CYCLE',
              `Цикл через переход «${edge.label ?? edge.id}» не имеет лимита проходов (maxTraversals).`,
              edge.from,
              edge.id,
            );
          }
        } else if (targetState === 0 && nodeMap.has(edge.to)) {
          dfs(edge.to);
        }
      }
      state.set(nodeId, 2);
    };

    for (const nodeId of nodeMap.keys()) {
      if ((state.get(nodeId) ?? 0) === 0) dfs(nodeId);
    }
  }

  /**
   * Any forward path from a write-capable agent node to review/squash_merge or a terminal sink
   * must pass through at least one Check node.
   */
  private static checkWriteGuardrails(
    nodeMap: Map<string, WorkflowNode>,
    outgoing: Map<string, WorkflowEdge[]>,
    error: (code: string, message: string, nodeId?: string, edgeId?: string) => void,
  ): void {
    const isTerminalDelivery = (node: WorkflowNode): boolean =>
      (node.kind === WorkflowNodeKind.Human && node.humanKind === WorkflowHumanKind.Review)
      || (node.kind === WorkflowNodeKind.Action && node.action === WorkflowActionKind.SquashMerge);

    for (const node of nodeMap.values()) {
      if (node.kind !== WorkflowNodeKind.Agent || (node.accessMode !== 'write' && node.accessMode !== 'test-write')) continue;
      // BFS over non-check nodes along forward edges to see if we can reach a delivery/sink node unchecked
      const visited = new Set<string>([node.id]);
      const queue = [node.id];
      let unchecked = false;

      while (queue.length && !unchecked) {
        const currentId = queue.shift()!;
        const current = nodeMap.get(currentId)!;
        const forwardEdges = (outgoing.get(currentId) ?? []).filter(e => FORWARD_TRIGGERS.has(e.on));
        const parallelTargets = current.kind === WorkflowNodeKind.Parallel ? current.branchNodeIds : [];
        const nextIds = [...forwardEdges.map(e => e.to), ...parallelTargets];

        if (currentId !== node.id && isTerminalDelivery(current)) {
          unchecked = true;
          break;
        }
        if (nextIds.length === 0) {
          unchecked = true;
          break;
        }
        for (const nextId of nextIds) {
          const next = nodeMap.get(nextId);
          if (!next || next.kind === WorkflowNodeKind.Check) continue; // Barrier satisfied on this path
          if (!visited.has(nextId)) {
            visited.add(nextId);
            queue.push(nextId);
          }
        }
      }

      if (unchecked) {
        error(
          'WRITE_WITHOUT_CHECK',
          `Узел записи «${node.label}» может дойти до завершения/приёмки без узла проверки (check).`,
          node.id,
        );
      }
    }
  }
}
