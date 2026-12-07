import { AgentRole } from './contracts.js';
import {
  WorkflowActionKind,
  WorkflowConditionField,
  WorkflowConditionOp,
  WorkflowEdgeTrigger,
  WorkflowHumanKind,
  WorkflowNodeKind,
  WorkflowNodeStatus,
  type WorkflowEdge,
  type WorkflowGraph,
  type WorkflowNode,
  type WorkflowRunState,
} from './workflow-graph.js';
import { WorkOrder } from './work-order.js';

const STEP_X = 330;
const ROW_Y = 220;
const PER_ROW = 3;

function pos(slot: number): { x: number; y: number } {
  const row = Math.floor(slot / PER_ROW);
  const col = slot % PER_ROW;
  const visualCol = row % 2 === 0 ? col : (PER_ROW - 1 - col);
  return { x: 60 + visualCol * STEP_X, y: 80 + row * ROW_Y };
}

function makeChain(id: string, name: string, items: WorkflowNode[]): WorkflowGraph {
  const nodes: WorkflowNode[] = items.map((item, idx) => ({ ...item, position: pos(idx) }));
  const edges: WorkflowEdge[] = [];
  for (let i = 0; i < nodes.length - 1; i++) {
    edges.push({
      id: `${id}-e${i + 1}`,
      from: nodes[i].id,
      to: nodes[i + 1].id,
      on: WorkflowEdgeTrigger.Pass,
      label: 'Далее',
    });
  }
  return {
    version: 1,
    id,
    name,
    entryNodeId: nodes[0]?.id ?? 'start',
    nodes,
    edges,
    policies: { requireCheckAfterWrite: false, requireCycleLimits: true },
  };
}

export interface ExpandedPlaybook {
  graph: WorkflowGraph;
  state?: WorkflowRunState;
  planStepCount: number;
  completedStepCount: number;
}

/**
 * Default internal step-by-step playbooks (micro-graphs) per agent role
 * and dynamic WorkOrder plan-step expansion for live drill-down visualization.
 */
export class AgentPlaybooks {
  public static readonly PLAN_EXECUTION_NODE_ID = 'step-execute-plan';

  public static defaultForRole(role: AgentRole, profileId: string = role): WorkflowGraph {
    switch (role) {
      case AgentRole.Developer:
        return makeChain(`playbook-${role}`, `Микро-граф: ${role}`, [
          { id: 'step-context', kind: WorkflowNodeKind.Agent, label: 'Контекст и CodeGraph', description: 'Чтение задачи, связей и целевых символов', profileId, role, accessMode: 'read-only' },
          { id: 'step-plan-check', kind: WorkflowNodeKind.Condition, label: 'Есть план?', condition: { field: WorkflowConditionField.HasPlan, op: WorkflowConditionOp.Truthy } },
          { id: this.PLAN_EXECUTION_NODE_ID, kind: WorkflowNodeKind.Agent, label: 'Выполнение шагов плана', description: 'Пошаговая реализация по WorkOrder', profileId, role, accessMode: 'write' },
          { id: 'step-unit-tests', kind: WorkflowNodeKind.Check, label: 'Локальные unit-тесты', description: 'Точечная проверка изменений' },
          { id: 'step-commit', kind: WorkflowNodeKind.Action, label: 'Формирование коммита', action: WorkflowActionKind.Commit },
        ]);

      case AgentRole.Designer:
        return makeChain('playbook-designer', 'Микро-граф: Дизайнер (макеты)', [
          {
            id: 'step-design-brief',
            kind: WorkflowNodeKind.Agent,
            label: 'Изучение задачи и референсов',
            description: 'Прочитать описание, план, вложения и текущие скриншоты экрана без глубокого копания в коде',
            profileId,
            role,
            accessMode: 'read-only',
            contextInputs: ['description', 'plan', 'attachments', 'screenshots'],
          },
          {
            id: 'step-design-mockup',
            kind: WorkflowNodeKind.Agent,
            label: 'Создание макета (Penpot / UI-спек)',
            description: 'Спроектировать макет экрана в Penpot (через MCP) или составить компактную UI-спецификацию без правки исходного кода',
            profileId,
            role,
            accessMode: 'read-only',
            contextInputs: ['description', 'plan', 'screenshots', 'design_mockup'],
          },
          {
            id: 'step-design-export',
            kind: WorkflowNodeKind.Agent,
            label: 'Экспорт превью макета',
            description: 'Экспортировать PNG-превью макета в .sat/screenshots/ и приложить путь в outcome.screenshots для ревьюера и разработчика',
            profileId,
            role,
            accessMode: 'read-only',
            contextInputs: ['design_mockup', 'screenshots'],
          },
        ]);

      case AgentRole.Analyst:
        return makeChain('playbook-analyst', 'Микро-граф: Аналитик', [
          { id: 'step-read-card', kind: WorkflowNodeKind.Agent, label: 'Изучение карточки и связей', profileId, role, accessMode: 'read-only' },
          { id: 'step-explore-code', kind: WorkflowNodeKind.Agent, label: 'Исследование кода', profileId, role, accessMode: 'read-only' },
          { id: 'step-questions-check', kind: WorkflowNodeKind.Condition, label: 'Нужны ответы?', condition: { field: WorkflowConditionField.Uncertainty, op: WorkflowConditionOp.Eq, value: 'high' } },
          { id: 'step-write-plan', kind: WorkflowNodeKind.Agent, label: 'Сборка плана и критериев', profileId, role, accessMode: 'read-only' },
        ]);

      case AgentRole.Saboteur:
        return makeChain('playbook-saboteur', 'Микро-граф: Диверсант', [
          {
            id: 'step-blind-intake',
            kind: WorkflowNodeKind.Agent,
            label: 'Слепой анализ ТЗ и AC-*',
            description: 'Изучить только описание карточки, ответы пользователя, критерии AC-* и код в worktree без отчётов разработчика',
            profileId,
            role,
            accessMode: 'read-only',
          },
          {
            id: 'step-write-attacks',
            kind: WorkflowNodeKind.Agent,
            label: 'Написание атакующих тестов',
            description: 'Создать компилируемые тесты на граничные случаи строго в **/*.spec.ts, **/*.test.ts или e2e/**',
            profileId,
            role,
            accessMode: 'test-write',
          },
          {
            id: 'step-worker-protocol',
            kind: WorkflowNodeKind.Check,
            label: 'Трёхходовой протокол воркера',
            description: 'Проверка типов, исполнение новых тестов и классификация исхода (red/green/questions)',
          },
        ]);

      case AgentRole.Tester:
        return makeChain('playbook-tester', 'Микро-граф: Тестировщик', [
          { id: 'step-review-ac', kind: WorkflowNodeKind.Agent, label: 'Сверка с критериями приёмки', profileId, role, accessMode: 'read-only' },
          { id: 'step-run-checks', kind: WorkflowNodeKind.Check, label: 'Прогон сборки и e2e', requireCleanTree: true },
          { id: 'step-report', kind: WorkflowNodeKind.Agent, label: 'Отчёт и скриншоты', profileId, role, accessMode: 'read-only' },
        ]);

      case AgentRole.Reviewer:
        return makeChain('playbook-reviewer', 'Микро-граф: Ревьюер', [
          { id: 'step-diff', kind: WorkflowNodeKind.Agent, label: 'Анализ git diff и плана', profileId, role, accessMode: 'read-only' },
          { id: 'step-quality', kind: WorkflowNodeKind.Agent, label: 'Проверка SOLID/DRY и тестов', profileId, role, accessMode: 'read-only' },
          { id: 'step-verdict', kind: WorkflowNodeKind.Human, label: 'Вердикт ревью', humanKind: WorkflowHumanKind.Review },
        ]);

      default:
        return makeChain(`playbook-${role}`, `Микро-граф: ${role}`, [
          { id: 'step-intake', kind: WorkflowNodeKind.Agent, label: 'Сбор входных данных', profileId, role, accessMode: 'read-only' },
          { id: 'step-execute', kind: WorkflowNodeKind.Agent, label: 'Анализ и выполнение', profileId, role, accessMode: 'read-only' },
          { id: 'step-finish', kind: WorkflowNodeKind.Agent, label: 'Формирование итога', profileId, role, accessMode: 'read-only' },
        ]);
    }
  }

  /**
   * Dynamically expands the placeholder node `step-execute-plan` into individual WorkOrder step nodes
   * and computes live impulse state from `completedSteps`.
   */
  public static expandPlanSteps(
    baseGraph: WorkflowGraph,
    planContent: string | undefined,
    completedSteps: string[] = [],
    active = false,
  ): ExpandedPlaybook {
    const parsed = planContent?.trim() ? WorkOrder.from(planContent) : undefined;
    const planSteps = parsed?.steps.filter(s => s.kind === 'step') ?? [];
    if (!planSteps.length) {
      return { graph: baseGraph, planStepCount: 0, completedStepCount: 0 };
    }

    const placeholderIdx = baseGraph.nodes.findIndex(n => n.id === this.PLAN_EXECUTION_NODE_ID);
    if (placeholderIdx < 0) {
      return { graph: baseGraph, planStepCount: planSteps.length, completedStepCount: completedSteps.length };
    }

    const placeholder = baseGraph.nodes[placeholderIdx];
    const doneSet = new Set(completedSteps);
    const expandedNodes: WorkflowNode[] = planSteps.slice(0, 12).map((step, i) => {
      const headline = step.text.replace(/^\s*\d+[.)]\s+/, '').split('\n')[0].trim().slice(0, 48) || `Шаг ${i + 1}`;
      return {
        ...placeholder,
        id: `plan-${step.id.toLowerCase()}`,
        label: `${step.id}: ${headline}`,
        description: step.text.trim().slice(0, 450),
      };
    });

    const firstExpanded = expandedNodes[0].id;
    const lastExpanded = expandedNodes[expandedNodes.length - 1].id;

    const mergedNodes: WorkflowNode[] = [
      ...baseGraph.nodes.slice(0, placeholderIdx),
      ...expandedNodes,
      ...baseGraph.nodes.slice(placeholderIdx + 1),
    ].map((node, index) => ({ ...node, position: pos(index) }));

    const mergedEdges: WorkflowEdge[] = baseGraph.edges.map(edge => ({
      ...edge,
      from: edge.from === this.PLAN_EXECUTION_NODE_ID ? lastExpanded : edge.from,
      to: edge.to === this.PLAN_EXECUTION_NODE_ID ? firstExpanded : edge.to,
    }));

    for (let i = 0; i < expandedNodes.length - 1; i++) {
      mergedEdges.push({
        id: `plan-edge-${i + 1}`,
        from: expandedNodes[i].id,
        to: expandedNodes[i + 1].id,
        on: WorkflowEdgeTrigger.Pass,
        label: 'Шаг выполнен',
      });
    }

    const completedCount = planSteps.filter(s => doneSet.has(s.id)).length;
    const firstPending = planSteps.find(s => !doneSet.has(s.id));
    const activeNodeId = firstPending ? `plan-${firstPending.id.toLowerCase()}` : lastExpanded;
    const now = new Date().toISOString();

    const trace = mergedNodes
      .filter((n, idx) => idx < placeholderIdx || (n.id.startsWith('plan-') && doneSet.has(n.id.slice(5).toUpperCase())))
      .map(n => ({ nodeId: n.id, status: WorkflowNodeStatus.Passed, startedAt: now, finishedAt: now }));

    const state: WorkflowRunState = {
      activeNodeId: active ? activeNodeId : null,
      activeEdgeId: null,
      nodeProgressPercent: active ? Math.min(95, Math.max(25, Math.round((completedCount / planSteps.length) * 100))) : (completedCount === planSteps.length ? 100 : 0),
      nodeStatus: active ? WorkflowNodeStatus.Pulsing : (completedCount === planSteps.length ? WorkflowNodeStatus.Passed : WorkflowNodeStatus.Idle),
      edgeTraversals: {},
      trace,
    };

    return {
      graph: { ...baseGraph, nodes: mergedNodes, edges: mergedEdges },
      state,
      planStepCount: planSteps.length,
      completedStepCount: completedCount,
    };
  }
}
