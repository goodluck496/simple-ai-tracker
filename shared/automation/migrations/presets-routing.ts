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
import { BASE_Y, agentNode, type WorkflowPresetDescriptor } from './preset-helpers.js';

/**
 * One route that branches on the router's complexity decision instead of duplicating agents:
 * a simple task goes straight to the developer, a complex one first earns a reviewed plan and an
 * adversarial check. Condition nodes create no sessions, so the branch costs nothing until taken.
 */
export const complexityRoutePreset: WorkflowPresetDescriptor = {
  id: 'complexity-route',
  name: 'Маршрут по сложности (router → ветка)',
  description: 'Роутер оценивает сложность: простая задача идёт прямо в разработку, сложная — через план, ревью плана и диверсанта. Одна сессия разработчика в каждой ветке.',
  build(settings) {
    // Strict role lookup: `findProfile` falls back to the first agent, which would silently turn
    // an analyst into a "router" and break the complexity branch.
    const byRole = (role: AgentRole) => settings.agents.find(agent => agent.role === role);
    const router = byRole(AgentRole.Router);
    const analyst = byRole(AgentRole.Analyst);
    const planReviewer = byRole(AgentRole.PlanReviewer);
    const developer = byRole(AgentRole.Developer);
    const saboteur = byRole(AgentRole.Saboteur);
    const reviewer = byRole(AgentRole.Reviewer);

    const retry = Math.max(1, settings.maxRevisions);
    const nodes: WorkflowNode[] = [];
    const edges: WorkflowEdge[] = [];
    const complexArm = Boolean(router && analyst);

    if (router) {
      nodes.push({ ...agentNode('cx-router', router, AgentRole.Router, 'Роутер', 60, BASE_Y), requireCodeMap: true });
    }
    nodes.push(
      agentNode('cx-dev', developer, AgentRole.Developer, 'Разработчик', complexArm ? 700 : 60, 520),
      { id: 'cx-check', kind: WorkflowNodeKind.Check, label: 'Проверки проекта', requireCleanTree: true, position: { x: 1040, y: 520 } },
      { id: 'cx-review', kind: WorkflowNodeKind.Human, label: 'Ручная приёмка', humanKind: WorkflowHumanKind.Review, position: { x: 1680, y: 520 } },
    );

    if (complexArm) {
      nodes.push(
        {
          id: 'cx-complex',
          kind: WorkflowNodeKind.Condition,
          label: 'Задача сложная?',
          description: 'complexity = complex из решения роутера; иначе ветка прямой разработки.',
          condition: { field: WorkflowConditionField.Complexity, op: WorkflowConditionOp.Eq, value: 'complex' },
          position: { x: 340, y: BASE_Y },
        },
        agentNode('cx-analyst', analyst, AgentRole.Analyst, 'Аналитик', 60, 240),
      );
      let previous = 'cx-analyst';
      if (planReviewer) {
        nodes.push(agentNode('cx-plan-review', planReviewer, AgentRole.PlanReviewer, 'Ревьюер плана', 340, 240));
        edges.push({ id: 'cx-e-plan-review', from: 'cx-analyst', to: 'cx-plan-review', on: WorkflowEdgeTrigger.Pass, label: 'План готов' });
        edges.push({
          id: 'cx-e-plan-rework', from: 'cx-plan-review', to: 'cx-analyst', on: WorkflowEdgeTrigger.ChangesRequested,
          label: 'Доработать план', maxTraversals: Math.max(2, retry), onExhausted: WorkflowExhaustedAction.Ask,
        });
        previous = 'cx-plan-review';
      }
      edges.push(
        { id: 'cx-e-router', from: 'cx-router', to: 'cx-complex', on: WorkflowEdgeTrigger.Pass, label: 'Оценка готова' },
        { id: 'cx-e-complex-yes', from: 'cx-complex', to: 'cx-analyst', on: WorkflowEdgeTrigger.True, label: 'Да (сложная)' },
        { id: 'cx-e-complex-no', from: 'cx-complex', to: 'cx-dev', on: WorkflowEdgeTrigger.False, label: 'Нет (простая)' },
        { id: 'cx-e-plan-dev', from: previous, to: 'cx-dev', on: WorkflowEdgeTrigger.Pass, label: 'К разработке' },
      );
    } else if (router) {
      edges.push({ id: 'cx-e-router-dev', from: 'cx-router', to: 'cx-dev', on: WorkflowEdgeTrigger.Pass, label: 'К разработке' });
    }

    edges.push(
      { id: 'cx-e-dev-next', from: 'cx-dev', to: saboteur && complexArm ? 'cx-saboteur' : 'cx-check', on: WorkflowEdgeTrigger.Pass, label: saboteur && complexArm ? 'Атака тестами' : 'Проверить' },
      { id: 'cx-e-check-retry', from: 'cx-check', to: 'cx-dev', on: WorkflowEdgeTrigger.CheckFailed, label: 'Исправить', maxTraversals: retry, onExhausted: WorkflowExhaustedAction.Stop },
    );

    if (saboteur && complexArm) {
      nodes.push(agentNode('cx-saboteur', saboteur, AgentRole.Saboteur, 'Диверсант', 1040, 240));
      edges.push(
        // The adversarial stage always hands its result to the configured checks: a write node
        // may never reach acceptance without a check node in between.
        { id: 'cx-e-saboteur-check', from: 'cx-saboteur', to: 'cx-check', on: WorkflowEdgeTrigger.Pass, label: 'Атаки в тестах' },
        { id: 'cx-e-saboteur-dev', from: 'cx-saboteur', to: 'cx-dev', on: WorkflowEdgeTrigger.ChangesRequested, label: 'Починить', maxTraversals: retry, onExhausted: WorkflowExhaustedAction.Ask },
      );
    }
    edges.push({ id: 'cx-e-check-review', from: 'cx-check', to: reviewer ? 'cx-reviewer' : 'cx-review', on: WorkflowEdgeTrigger.Pass, label: 'Проверки пройдены' });

    if (reviewer) {
      nodes.push(agentNode('cx-reviewer', reviewer, AgentRole.Reviewer, 'Ревьюер', 1380, 520));
      edges.push(
        { id: 'cx-e-review-dev', from: 'cx-reviewer', to: 'cx-dev', on: WorkflowEdgeTrigger.ChangesRequested, label: 'На доработку', maxTraversals: retry, onExhausted: WorkflowExhaustedAction.Ask },
        { id: 'cx-e-review-done', from: 'cx-reviewer', to: 'cx-review', on: WorkflowEdgeTrigger.Pass, label: 'Одобрено' },
      );
    }

    return {
      version: 1,
      id: 'preset-complexity-route',
      name: 'Маршрут по сложности (router → ветка)',
      entryNodeId: router ? 'cx-router' : 'cx-dev',
      nodes,
      edges,
      policies: { requireCheckAfterWrite: true, requireCycleLimits: true },
    };
  },
};
