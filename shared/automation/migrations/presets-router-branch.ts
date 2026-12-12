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
 * Three arms driven by the router's own branch signals (SAT-131):
 * `needsDesign` → analyst + designer, `needsArchitecture` → analyst only, neither → straight to the
 * developer. Condition nodes open no sessions, so an untaken arm costs nothing.
 *
 * `WorkflowEngine.selectEdge` takes the first unconditional edge for a trigger, so every edge that
 * leaves a branch is expressed with `on: Expr` + `conditionExpr`; otherwise one arm would always win.
 */
export const routerBranchPreset: WorkflowPresetDescriptor = {
  id: 'router-branch',
  name: 'Умное ветвление от роутера (UI / архитектура / правка)',
  description: 'Роутер выставляет needsDesign и needsArchitecture: с UI — полный цикл с дизайнером, без UI но с архитектурой — через аналитика, простая правка — сразу в разработку.',
  build(settings) {
    // Strict role lookup: a fallback profile would silently turn the router into an analyst.
    const byRole = (role: AgentRole) => settings.agents.find(agent => agent.role === role);
    const router = byRole(AgentRole.Router);
    const analyst = byRole(AgentRole.Analyst);
    const designer = byRole(AgentRole.Designer);
    const developer = byRole(AgentRole.Developer);
    const reviewer = byRole(AgentRole.Reviewer);
    const retry = Math.max(1, settings.maxRevisions);

    const nodes: WorkflowNode[] = [];
    const edges: WorkflowEdge[] = [];
    const uiArm = Boolean(analyst && designer);
    const architectureArm = Boolean(analyst);

    if (router) {
      nodes.push({ ...agentNode('rb-router', router, AgentRole.Router, 'Роутер', 60, BASE_Y), requireCodeMap: true });
    }
    nodes.push(
      agentNode('rb-dev', developer, AgentRole.Developer, 'Разработчик', 1180, 520),
      { id: 'rb-check', kind: WorkflowNodeKind.Check, label: 'Проверки проекта', requireCleanTree: true, position: { x: 1520, y: 520 } },
      { id: 'rb-accept', kind: WorkflowNodeKind.Human, label: 'Ручная приёмка', humanKind: WorkflowHumanKind.Review, position: { x: 2200, y: 520 } },
    );

    if (router && uiArm) {
      nodes.push(
        {
          id: 'rb-needs-ui', kind: WorkflowNodeKind.Condition, label: 'Нужен дизайн?',
          description: 'needsDesign = true из решения роутера: задача меняет интерфейс.',
          condition: { field: WorkflowConditionField.NeedsDesign, op: WorkflowConditionOp.Truthy },
          position: { x: 340, y: BASE_Y },
        },
        {
          id: 'rb-needs-arch', kind: WorkflowNodeKind.Condition, label: 'Нужна архитектура?',
          description: 'needsArchitecture = true из решения роутера: новая архитектура, контракты или рефакторинг.',
          condition: { field: WorkflowConditionField.NeedsArchitecture, op: WorkflowConditionOp.Truthy },
          position: { x: 340, y: 330 },
        },
        agentNode('rb-analyst', analyst, AgentRole.Analyst, 'Аналитик', 680, BASE_Y),
        agentNode('rb-designer', designer, AgentRole.Designer, 'Дизайнер', 1020, BASE_Y),
      );
      edges.push(
        { id: 'rb-e-router-ui', from: 'rb-router', to: 'rb-needs-ui', on: WorkflowEdgeTrigger.Pass, label: 'Решение роутера' },
        { id: 'rb-e-ui-yes', from: 'rb-needs-ui', to: 'rb-analyst', on: WorkflowEdgeTrigger.True, label: 'Да (UI)' },
        { id: 'rb-e-ui-no', from: 'rb-needs-ui', to: 'rb-needs-arch', on: WorkflowEdgeTrigger.False, label: 'Нет (без UI)' },
        { id: 'rb-e-analyst-designer', from: 'rb-analyst', to: 'rb-designer', on: WorkflowEdgeTrigger.Expr, label: 'Нужен макет', conditionExpr: { field: WorkflowConditionField.NeedsDesign, op: WorkflowConditionOp.Truthy } },
        { id: 'rb-e-analyst-dev', from: 'rb-analyst', to: 'rb-dev', on: WorkflowEdgeTrigger.Expr, label: 'Без макета', conditionExpr: { field: WorkflowConditionField.NeedsDesign, op: WorkflowConditionOp.Falsy } },
        { id: 'rb-e-designer-dev', from: 'rb-designer', to: 'rb-dev', on: WorkflowEdgeTrigger.Pass, label: 'К разработке' },
        { id: 'rb-e-arch-yes', from: 'rb-needs-arch', to: 'rb-analyst', on: WorkflowEdgeTrigger.True, label: 'Да (архитектура)' },
        { id: 'rb-e-arch-no', from: 'rb-needs-arch', to: 'rb-dev', on: WorkflowEdgeTrigger.False, label: 'Нет (правка)' },
      );
    } else if (router && architectureArm) {
      nodes.push(
        {
          id: 'rb-needs-arch', kind: WorkflowNodeKind.Condition, label: 'Нужна архитектура?',
          description: 'needsArchitecture = true из решения роутера.',
          condition: { field: WorkflowConditionField.NeedsArchitecture, op: WorkflowConditionOp.Truthy },
          position: { x: 340, y: BASE_Y },
        },
        agentNode('rb-analyst', analyst, AgentRole.Analyst, 'Аналитик', 680, BASE_Y),
      );
      edges.push(
        { id: 'rb-e-router-arch', from: 'rb-router', to: 'rb-needs-arch', on: WorkflowEdgeTrigger.Pass, label: 'Решение роутера' },
        { id: 'rb-e-arch-yes', from: 'rb-needs-arch', to: 'rb-analyst', on: WorkflowEdgeTrigger.True, label: 'Да (архитектура)' },
        { id: 'rb-e-arch-no', from: 'rb-needs-arch', to: 'rb-dev', on: WorkflowEdgeTrigger.False, label: 'Нет (правка)' },
        { id: 'rb-e-analyst-dev', from: 'rb-analyst', to: 'rb-dev', on: WorkflowEdgeTrigger.Pass, label: 'К разработке' },
      );
    } else if (router) {
      edges.push({ id: 'rb-e-router-dev', from: 'rb-router', to: 'rb-dev', on: WorkflowEdgeTrigger.Pass, label: 'К разработке' });
    }

    edges.push(
      { id: 'rb-e-dev-check', from: 'rb-dev', to: 'rb-check', on: WorkflowEdgeTrigger.Pass, label: 'Проверить' },
      { id: 'rb-e-check-retry', from: 'rb-check', to: 'rb-dev', on: WorkflowEdgeTrigger.CheckFailed, label: 'Исправить', maxTraversals: retry, onExhausted: WorkflowExhaustedAction.Stop },
      { id: 'rb-e-check-review', from: 'rb-check', to: reviewer ? 'rb-reviewer' : 'rb-accept', on: WorkflowEdgeTrigger.Pass, label: 'Проверки пройдены' },
    );
    if (reviewer) {
      nodes.push(agentNode('rb-reviewer', reviewer, AgentRole.Reviewer, 'Ревьюер', 1860, 520));
      edges.push(
        { id: 'rb-e-review-dev', from: 'rb-reviewer', to: 'rb-dev', on: WorkflowEdgeTrigger.ChangesRequested, label: 'На доработку', maxTraversals: retry, onExhausted: WorkflowExhaustedAction.Ask },
        { id: 'rb-e-review-accept', from: 'rb-reviewer', to: 'rb-accept', on: WorkflowEdgeTrigger.Pass, label: 'Одобрено' },
      );
    }

    return {
      version: 1,
      id: 'preset-router-branch',
      name: 'Умное ветвление от роутера (UI / архитектура / правка)',
      entryNodeId: router ? 'rb-router' : 'rb-dev',
      nodes,
      edges,
      policies: { requireCheckAfterWrite: true, requireCycleLimits: true },
    };
  },
};
