import { AgentRole } from '../contracts.js';
import {
  WorkflowEdgeTrigger,
  WorkflowExhaustedAction,
  WorkflowHumanKind,
  WorkflowNodeKind,
  type WorkflowEdge,
  type WorkflowNode,
} from '../workflow-graph.js';
import { BASE_Y, agentNode, type WorkflowPresetDescriptor } from './preset-helpers.js';

/**
 * Requirements first, executable plan second, and a reviewer between them.
 *
 * The analyst collects requirements and asks questions; the developer then expands that into an
 * executable work order while still read-only, so a wrong plan costs a review instead of wasted
 * edits; only the approved plan is executed by a writing developer that continues the same context.
 */
export const requirementsToPlanPreset: WorkflowPresetDescriptor = {
  id: 'requirements-plan-gate',
  name: 'Требования → план → ревью → исполнение',
  description: 'Аналитик собирает требования и вопросы, разработчик разворачивает план без правки кода, ревьюер плана утверждает его — и только потом идёт исполнение. Два гейта плана.',
  build(settings) {
    const byRole = (role: AgentRole) => settings.agents.find(agent => agent.role === role);
    const analyst = byRole(AgentRole.Analyst);
    const planReviewer = byRole(AgentRole.PlanReviewer);
    const developer = byRole(AgentRole.Developer);
    const reviewer = byRole(AgentRole.Reviewer);

    const retry = Math.max(1, settings.maxRevisions);
    const nodes: WorkflowNode[] = [];
    const edges: WorkflowEdge[] = [];
    const hasAnalyst = Boolean(analyst);

    // Planner first: read-only, so an unreviewed plan can never touch sources.
    const planner = agentNode('rp-dev-plan', developer, AgentRole.Developer, 'Разработчик-планировщик', hasAnalyst ? 700 : 60, BASE_Y);
    planner.accessMode = 'read-only';
    const executor = agentNode('rp-dev-exec', developer, AgentRole.Developer, 'Разработчик-исполнитель', 1380, BASE_Y);
    executor.contextMode = 'continue';
    nodes.push(
      planner,
      executor,
      { id: 'rp-check', kind: WorkflowNodeKind.Check, label: 'Проверки проекта', requireCleanTree: true, position: { x: 1720, y: BASE_Y } },
      { id: 'rp-review', kind: WorkflowNodeKind.Human, label: 'Ручная приёмка', humanKind: WorkflowHumanKind.Review, position: { x: 2400, y: BASE_Y } },
    );
    edges.push(
      { id: 'rp-e-plan-exec', from: 'rp-dev-plan', to: 'rp-dev-exec', on: WorkflowEdgeTrigger.Pass, label: 'План утверждён' },
      { id: 'rp-e-exec-check', from: 'rp-dev-exec', to: 'rp-check', on: WorkflowEdgeTrigger.Pass, label: 'Проверить' },
      { id: 'rp-e-check-retry', from: 'rp-check', to: 'rp-dev-exec', on: WorkflowEdgeTrigger.CheckFailed, label: 'Исправить', maxTraversals: retry, onExhausted: WorkflowExhaustedAction.Stop },
    );

    // Gate before the executable plan: the reviewer sees the requirements plan and the expanded one.
    if (planReviewer) {
      nodes.push(agentNode('rp-plan-review', planReviewer, AgentRole.PlanReviewer, 'Ревьюер плана', 1040, BASE_Y));
      edges.push(
        { id: 'rp-e-plan-gate', from: 'rp-dev-plan', to: 'rp-plan-review', on: WorkflowEdgeTrigger.Pass, label: 'Проверить план' },
        { id: 'rp-e-plan-rework', from: 'rp-plan-review', to: 'rp-dev-plan', on: WorkflowEdgeTrigger.ChangesRequested, label: 'Переписать план', maxTraversals: Math.max(2, retry), onExhausted: WorkflowExhaustedAction.Ask },
        { id: 'rp-e-plan-approved', from: 'rp-plan-review', to: 'rp-dev-exec', on: WorkflowEdgeTrigger.Pass, label: 'План принят' },
      );
      edges.splice(edges.findIndex(edge => edge.id === 'rp-e-plan-exec'), 1);
    }

    if (hasAnalyst) {
      nodes.push({ ...agentNode('rp-analyst', analyst, AgentRole.Analyst, 'Аналитик', 60, BASE_Y), requireCodeMap: true });
      edges.push({ id: 'rp-e-analyst-plan', from: 'rp-analyst', to: 'rp-dev-plan', on: WorkflowEdgeTrigger.Pass, label: 'Требования собраны' });
      if (planReviewer) {
        // Requirements get their own gate, so a vague task is fixed before anyone plans the code.
        nodes.push(agentNode('rp-req-review', planReviewer, AgentRole.PlanReviewer, 'Ревьюер требований', 380, BASE_Y));
        edges.push(
          { id: 'rp-e-req-gate', from: 'rp-analyst', to: 'rp-req-review', on: WorkflowEdgeTrigger.Pass, label: 'Проверить требования' },
          { id: 'rp-e-req-rework', from: 'rp-req-review', to: 'rp-analyst', on: WorkflowEdgeTrigger.ChangesRequested, label: 'Дополнить требования', maxTraversals: Math.max(2, retry), onExhausted: WorkflowExhaustedAction.Ask },
          { id: 'rp-e-req-approved', from: 'rp-req-review', to: 'rp-dev-plan', on: WorkflowEdgeTrigger.Pass, label: 'Требования приняты' },
        );
        edges.splice(edges.findIndex(edge => edge.id === 'rp-e-analyst-plan'), 1);
      }
    }

    if (reviewer) {
      nodes.push(agentNode('rp-reviewer', reviewer, AgentRole.Reviewer, 'Ревьюер', 2060, BASE_Y));
      edges.push(
        { id: 'rp-e-check-review', from: 'rp-check', to: 'rp-reviewer', on: WorkflowEdgeTrigger.Pass, label: 'Проверки пройдены' },
        { id: 'rp-e-review-exec', from: 'rp-reviewer', to: 'rp-dev-exec', on: WorkflowEdgeTrigger.ChangesRequested, label: 'На доработку', maxTraversals: retry, onExhausted: WorkflowExhaustedAction.Ask },
        { id: 'rp-e-review-done', from: 'rp-reviewer', to: 'rp-review', on: WorkflowEdgeTrigger.Pass, label: 'Одобрено' },
      );
    } else {
      edges.push({ id: 'rp-e-check-review', from: 'rp-check', to: 'rp-review', on: WorkflowEdgeTrigger.Pass, label: 'Проверки пройдены' });
    }

    return {
      version: 1,
      id: 'preset-requirements-plan-gate',
      name: 'Требования → план → ревью → исполнение',
      entryNodeId: hasAnalyst ? 'rp-analyst' : 'rp-dev-plan',
      nodes,
      edges,
      policies: { requireCheckAfterWrite: true, requireCycleLimits: true },
    };
  },
};
