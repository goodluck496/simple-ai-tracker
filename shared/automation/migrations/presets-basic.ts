import { AgentRole } from '../contracts.js';
import {
  WorkflowConditionField,
  WorkflowConditionOp,
  WorkflowEdgeTrigger,
  WorkflowExhaustedAction,
  WorkflowHumanKind,
  WorkflowNodeKind,
  type WorkflowEdge,
  type WorkflowNode,
} from '../workflow-graph.js';
import { BASE_Y, ROW_Y, STEP_X, agentNode, findProfile, gridPos, type WorkflowPresetDescriptor } from './preset-helpers.js';

export const clarifyTaskPreset: WorkflowPresetDescriptor = {
  id: 'clarify-task',
  name: 'Уточнение задачи',
  description: 'Собирает критерии и проверяет план. При нехватке данных ждёт ответов в карточке.',
  build: ({ agents, maxRevisions }) => {
    const analyst = agents.find(agent => agent.role === AgentRole.Analyst);
    const reviewer = agents.find(agent => agent.role === AgentRole.Reviewer);
    if (!analyst || !reviewer) throw new Error('Для уточнения задачи добавьте в команду Аналитика и Ревьюера.');
    return {
      version: 1, id: 'preset-clarify-task', name: 'Уточнение задачи', entryNodeId: 'has-plan',
      nodes: [
        { id: 'has-plan', kind: WorkflowNodeKind.Condition, label: 'Есть план?',
          condition: { field: WorkflowConditionField.HasPlan, op: WorkflowConditionOp.Truthy }, position: gridPos(0) },
        { ...agentNode('clarify', analyst, AgentRole.Analyst, 'Уточнение', 410, BASE_Y),
          description: 'Уточни требования. Если для плана нужны ответы пользователя, верни вопросы. Иначе составь план и измеримые критерии приёмки.' },
        { ...agentNode('plan-review', reviewer, AgentRole.Reviewer, 'Ревью плана', 750, BASE_Y),
          description: 'Проверь план и критерии приёмки. Верни changes_requested, если разработчик не сможет однозначно выполнить или проверить задачу.' },
        { id: 'accept-plan', kind: WorkflowNodeKind.Human, label: 'Приёмка плана',
          humanKind: WorkflowHumanKind.Review, position: gridPos(3) },
      ],
      edges: [
        { id: 'has-plan-yes', from: 'has-plan', to: 'plan-review', on: WorkflowEdgeTrigger.True },
        { id: 'has-plan-no', from: 'has-plan', to: 'clarify', on: WorkflowEdgeTrigger.False },
        { id: 'clarify-review', from: 'clarify', to: 'plan-review', on: WorkflowEdgeTrigger.Pass },
        { id: 'review-retry', from: 'plan-review', to: 'clarify', on: WorkflowEdgeTrigger.ChangesRequested,
          maxTraversals: Math.max(1, maxRevisions), onExhausted: WorkflowExhaustedAction.Stop },
        { id: 'review-accept', from: 'plan-review', to: 'accept-plan', on: WorkflowEdgeTrigger.Pass },
      ],
    };
  },
};

export const branchAcceptancePreset: WorkflowPresetDescriptor = {
  id: 'branch-acceptance',
  name: 'Приёмка готовой ветки',
  description: 'Выберите проверяемую Git-ветку в поле «Базовая ветка» запуска. Укажите в карточке ветку для сравнения и критерии приёмки.',
  build: ({ agents, checks }) => {
    const reviewer = agents.find(agent => agent.role === AgentRole.Reviewer);
    if (!reviewer) throw new Error('Для приёмки ветки добавьте в команду Ревьюера.');
    if (!checks.length) throw new Error('Настройте хотя бы одну команду проверки ветки.');
    return {
      version: 1, id: 'preset-branch-acceptance', name: 'Приёмка готовой ветки', entryNodeId: 'branch-context',
      nodes: [
        { ...agentNode('branch-context', reviewer, AgentRole.Reviewer, 'Контекст ветки', 70, BASE_Y),
          description: 'Проверь текущий SHA и указанную в карточке ветку сравнения. Если сравнение невозможно или не указано, задай вопрос. Зафиксируй SHA базы для этапа ревью.' },
        { id: 'branch-checks', kind: WorkflowNodeKind.Check, label: 'Проверки ветки', position: gridPos(1) },
        { ...agentNode('branch-diff', reviewer, AgentRole.Reviewer, 'Ревью изменений', 750, BASE_Y),
          description: 'Сравни текущий HEAD с согласованной базой, учитывая результаты проверок. Составь итог с найденными проблемами и критериями приёмки.' },
        { ...agentNode('branch-check-report', reviewer, AgentRole.Reviewer, 'Отчёт об отказе', 750, BASE_Y + ROW_Y),
          description: 'Зафиксируй SHA, первую неуспешную проверку и шаги воспроизведения. Возвращай blocked с отчётом, поскольку ветка не прошла проверки.' },
        { id: 'branch-manual', kind: WorkflowNodeKind.Condition, label: 'Нужна ручная проверка?',
          condition: { field: WorkflowConditionField.RequiresManualTest, op: WorkflowConditionOp.Truthy }, position: gridPos(4) },
        { id: 'branch-manual-review', kind: WorkflowNodeKind.Human, label: 'Ручная проверка ветки',
          humanKind: WorkflowHumanKind.Review, position: gridPos(5) },
        { id: 'branch-report', kind: WorkflowNodeKind.Human, label: 'Итоговый отчёт',
          humanKind: WorkflowHumanKind.Review, position: gridPos(7) },
      ],
      edges: [
        { id: 'branch-start', from: 'branch-context', to: 'branch-checks', on: WorkflowEdgeTrigger.Pass },
        { id: 'branch-checks-pass', from: 'branch-checks', to: 'branch-diff', on: WorkflowEdgeTrigger.Pass },
        { id: 'branch-checks-failed', from: 'branch-checks', to: 'branch-check-report', on: WorkflowEdgeTrigger.CheckFailed },
        { id: 'branch-review-pass', from: 'branch-diff', to: 'branch-manual', on: WorkflowEdgeTrigger.Pass },
        { id: 'branch-manual-yes', from: 'branch-manual', to: 'branch-manual-review', on: WorkflowEdgeTrigger.True },
        { id: 'branch-manual-no', from: 'branch-manual', to: 'branch-report', on: WorkflowEdgeTrigger.False },
      ],
    };
  },
};

export const quickFixPreset: WorkflowPresetDescriptor = {
  id: 'quick-fix',
  name: 'Быстрый фикс',
  description: 'Короткий маршрут для понятных задач и багов: Роутер → Разработчик → Проверки → Ручная приёмка.',
  build(settings) {
    const router = findProfile(settings.agents, AgentRole.Router);
    const dev = findProfile(settings.agents, AgentRole.Developer);
    const nodes: WorkflowNode[] = [];
    const edges: WorkflowEdge[] = [];
    let x = 80;

    if (router) {
      nodes.push(agentNode('node-router', router, AgentRole.Router, 'Роутер', x, BASE_Y));
      x += STEP_X;
    }
    nodes.push(agentNode('node-dev', dev, AgentRole.Developer, 'Разработчик', x, BASE_Y));
    x += STEP_X;
    nodes.push({
      id: 'node-check',
      kind: WorkflowNodeKind.Check,
      label: 'Сборка и тесты',
      requireCleanTree: true,
      position: { x, y: BASE_Y },
    });
    x += STEP_X;
    nodes.push({
      id: 'node-review',
      kind: WorkflowNodeKind.Human,
      label: 'Ручная приёмка',
      humanKind: WorkflowHumanKind.Review,
      position: { x, y: BASE_Y },
    });

    if (router) {
      edges.push({ id: 'e-router-dev', from: 'node-router', to: 'node-dev', on: WorkflowEdgeTrigger.Pass, label: 'Критерии готовы' });
    }
    edges.push(
      { id: 'e-dev-check', from: 'node-dev', to: 'node-check', on: WorkflowEdgeTrigger.Pass, label: 'Проверить код' },
      { id: 'e-check-review', from: 'node-check', to: 'node-review', on: WorkflowEdgeTrigger.Pass, label: 'Зелёные тесты' },
      {
        id: 'e-check-retry',
        from: 'node-check',
        to: 'node-dev',
        on: WorkflowEdgeTrigger.CheckFailed,
        label: 'Исправить сбой',
        maxTraversals: Math.max(1, settings.maxRevisions),
        onExhausted: WorkflowExhaustedAction.Stop,
      },
    );

    return {
      version: 1,
      id: 'preset-quick-fix',
      name: 'Быстрый фикс',
      entryNodeId: router ? 'node-router' : 'node-dev',
      nodes,
      edges,
      policies: { requireCheckAfterWrite: true, requireCycleLimits: true },
    };
  },
};
