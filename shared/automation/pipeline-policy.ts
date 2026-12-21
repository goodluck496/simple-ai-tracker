import { AgentRole, EVIDENCE_AGENT_ROLES, TEST_WRITABLE_AGENT_ROLES, WRITABLE_AGENT_ROLES, type AutomationSettings } from './contracts.js';
import { WorkflowNodeKind } from './workflow-graph.js';
import type { FeatureExecution } from './decomposition.js';
import type { RoutingSnapshot } from './task-routing.js';

export type DecompositionTaskType = 'feature' | 'task' | 'bug';
export interface DecompositionPolicyInput {
  settings: AutomationSettings;
  taskType: DecompositionTaskType;
  routing?: RoutingSnapshot;
  isChildRun?: boolean;
  /** Deterministic size estimate of the card itself; makes decomposition independent of the Router. */
  size?: { large: boolean; reasons?: string[] };
}
export interface DecompositionPolicyResult {
  allowed: boolean;
  required: boolean;
  reason?: string;
}

/** Execution is derived from selected stages, never from a named team preset. */
export class PipelinePolicy {
  public static configurationProblems(settings: AutomationSettings): string[] {
    const problems: string[] = [];
    const router = this.routerProblem(settings);
    if (router) problems.push(router);
    if (!settings.repositoryPath.trim()) problems.push('Не указана папка Git-проекта. Выберите её в настройках проекта.');
    if (!settings.workflowGraph && !settings.pipeline.length) problems.push('Не настроен граф запуска. Откройте вкладку «Маршрут запуска» и выберите или настройте граф.');
    if (this.writes(settings) && !settings.checks.length) problems.push('Для изменения кода нужны команды проверок. Настройте их в проекте; для запуска только аналитика они не требуются.');
    problems.push(...this.saboteurConfigurationProblems(settings));
    return problems;
  }
  public static routerProblem(settings: AutomationSettings): string | undefined {
    if (settings.routingProfileIds !== undefined && (!Array.isArray(settings.routingProfileIds) || settings.routingProfileIds.some(id => !settings.agents.some(a => a.id === id)))) return 'Разрешённые профили роутера должны существовать в команде.';
    return;
  }
  public static isGate(settings: AutomationSettings, stage: number): boolean {
    const role = this.roles(settings)[stage];
    return EVIDENCE_AGENT_ROLES.includes(role) || TEST_WRITABLE_AGENT_ROLES.includes(role) || (settings.checks.length > 0 && this.checkAt(settings, stage));
  }
  public static roles(settings: AutomationSettings): AgentRole[] { return settings.pipeline.flatMap(id => { const agent = settings.agents.find(agent => agent.id === id); return agent ? [agent.role] : []; }); }
  public static hasSaboteur(settings: AutomationSettings): boolean {
    if (settings.workflowGraph) {
      return settings.workflowGraph.nodes.some(node => node.kind === WorkflowNodeKind.Agent && node.role === AgentRole.Saboteur);
    }
    return this.roles(settings).includes(AgentRole.Saboteur);
  }
  public static saboteurConfigurationProblems(settings: AutomationSettings): string[] {
    if (!this.hasSaboteur(settings)) return [];
    const problems: string[] = [];
    if (!settings.saboteurTypecheck?.command?.trim()) {
      problems.push('Для графа с Диверсантом укажите команду проверки типов тестов (saboteurTypecheck) с аргументом {files}.');
    }
    if (!settings.saboteurTestRun?.command?.trim()) {
      problems.push('Для графа с Диверсантом укажите команду запуска выбранных тестов (saboteurTestRun) с аргументом {files}.');
    }
    return problems;
  }
  public static writes(settings: AutomationSettings): boolean {
    if (settings.workflowGraph) {
      return settings.workflowGraph.nodes.some(node => node.kind === WorkflowNodeKind.Agent && node.accessMode === 'write');
    }
    return this.roles(settings).some(role => WRITABLE_AGENT_ROLES.includes(role));
  }
  public static revisionStage(settings: AutomationSettings, stage: number, retryWriterCheck: boolean, feature?: FeatureExecution): number {
    if (retryWriterCheck) return stage;
    return feature?.children.find(child => child.developerStage === stage || child.reviewerStage === stage)?.developerStage
      ?? feature?.finalDeveloperStage
      ?? settings.pipeline.findIndex(id => settings.agents.some(agent => agent.id === id && WRITABLE_AGENT_ROLES.includes(agent.role)));
  }
  public static checkAt(
    settings: AutomationSettings,
    stage: number,
    feature?: FeatureExecution,
    hasDag = false,
    accessMode?: 'read-only' | 'test-write' | 'write',
  ): boolean {
    const roles = this.roles(settings);
    // The aggregate developer is reserved for repairs and skipped on the initial delivery.
    if ((feature || hasDag) && !roles.includes(AgentRole.Tester)) return stage === roles.length - 1 && roles[stage] === AgentRole.Reviewer;
    if (roles[stage] === AgentRole.Tester) return true;
    if (accessMode === 'read-only') return false;
    return WRITABLE_AGENT_ROLES.includes(roles[stage]) && !roles.slice(stage + 1).some(role => WRITABLE_AGENT_ROLES.includes(role) || role === AgentRole.Tester);
  }
  public static reportsAcceptance(settings: AutomationSettings, stage: number, feature?: FeatureExecution, hasDag = false): boolean {
    const roles = this.roles(settings);
    if (roles.includes(AgentRole.Tester)) return roles[stage] === AgentRole.Tester;
    return this.checkAt(settings, stage, feature, hasDag);
  }
  public static canDecompose(settings: AutomationSettings, allowWithoutTester = false): boolean {
    if (settings.workflowGraph && !this.writes(settings)) return false;
    const roles = this.roles(settings).filter(role => role !== AgentRole.PlanReviewer).join(',');
    return roles === 'analyst,developer,tester,reviewer' || (allowWithoutTester && roles === 'analyst,developer,reviewer');
  }
  /**
   * A planning role may split the task: the analyst when it leads the route, otherwise the developer
   * that writes the executable plan itself. Both need a reviewer after them to verify the split.
   */
  public static canDecomposeRoute(settings: AutomationSettings): boolean {
    if (!this.writes(settings)) return false;
    if (settings.workflowGraph) {
      const roles = new Set(settings.workflowGraph.nodes
        .flatMap(node => node.kind === WorkflowNodeKind.Agent && node.role ? [node.role] : []));
      // A graph gives no order here, so require the full reviewed shape: a planner, a writer
      // and a reviewer. The relaxed planner rule applies to explicit pipelines below.
      return (roles.has(AgentRole.Analyst) || roles.has(AgentRole.PlanReviewer))
        && roles.has(AgentRole.Developer) && roles.has(AgentRole.Reviewer);
    }
    const roles = this.roles(settings);
    const analystIdx = roles.indexOf(AgentRole.Analyst);
    const developerIdx = roles.indexOf(AgentRole.Developer);
    const reviewerIdx = roles.lastIndexOf(AgentRole.Reviewer);
    const plannerIdx = analystIdx >= 0 ? analystIdx : developerIdx;
    return plannerIdx >= 0 && developerIdx >= plannerIdx && reviewerIdx > developerIdx;
  }
  public static decompositionMode(input: DecompositionPolicyInput): DecompositionPolicyResult {
    if (input.isChildRun) {
      return { allowed: false, required: false, reason: 'Дочерний запуск DAG не может декомпозироваться повторно.' };
    }
    if (input.taskType === 'bug') {
      return { allowed: false, required: false, reason: 'Авто-декомпозиция не применяется к задачам типа bug.' };
    }
    if (!this.canDecomposeRoute(input.settings)) {
      return { allowed: false, required: false, reason: 'Выбранный маршрут не поддерживает декомпозицию.' };
    }
    const decision = input.routing?.decision;
    const isComplex = decision?.complexity === 'complex'
      || (decision?.estimatedFileCount !== undefined && decision.estimatedFileCount > 5);
    const sizeReasons = input.size?.large ? (input.size.reasons?.length ? ` (${input.size.reasons.join('; ')})` : '') : '';
    if (input.taskType === 'task') {
      if (isComplex) return { allowed: true, required: true };
      return input.size?.large
        ? { allowed: true, required: true, reason: `Задача признана большой по размеру${sizeReasons}, декомпозиция обязательна.` }
        : { allowed: false, required: false, reason: 'Для обычной задачи декомпозиция включается при complexity="complex", estimatedFileCount > 5 или оценке размера задачи как большой.' };
    }
    if (input.size?.large) return { allowed: true, required: true, reason: `Задача признана большой по размеру${sizeReasons}, декомпозиция обязательна.` };
    return { allowed: true, required: false };
  }
  public static needsPlan(settings: AutomationSettings, hasPlan: boolean): boolean {
    const roles = this.roles(settings); const writer = roles.findIndex(role => WRITABLE_AGENT_ROLES.includes(role));
    return !hasPlan && writer >= 0 && roles[writer] !== AgentRole.Developer && !roles.slice(0, writer).includes(AgentRole.Analyst);
  }
}
