import { AUTOMATION_LIMITS, AgentRole } from '../contracts.js';
import {
  WorkflowEdgeTrigger,
  WorkflowExhaustedAction,
  WorkflowHumanKind,
  WorkflowNodeKind,
  type WorkflowEdge,
  type WorkflowNode,
} from '../workflow-graph.js';
import { BASE_Y, agentNode, type WorkflowPresetDescriptor } from './preset-helpers.js';

/** Critics look at the same plan from different angles; each one can send it back to the planner. */
export const PLAN_CRITIC_LENSES = [
  {
    id: 'rp-critic-code',
    label: 'Критик: корректность',
    lens: 'Проверь план как инженер: точки входа, файлы и символы существуют, шаги исполнимы и упорядочены, у каждого шага есть проверка, нет скрытых зависимостей и забытых потребителей. Требуй конкретики: путь, символ, что меняется.',
  },
  {
    id: 'rp-critic-requirements',
    label: 'Критик: требования',
    lens: 'Проверь план как аналитик: каждый критерий приёмки покрыт хотя бы одним шагом, границы задачи не размыты, ответы пользователя учтены, нет шагов «уточнить позже». Верни на доработку, если хоть один критерий не покрыт.',
  },
  {
    id: 'rp-critic-red',
    label: 'Критик: красная команда',
    lens: 'Проверь план как противник: где он сломается, что не проверяет, какие пограничные случаи и регрессии пропущены, что будет при сбое внешней зависимости. Ищи не стиль, а дыры в покрытии и допущения без доказательств.',
  },
] as const;

/**
 * Requirements → executable plan → panel of independent critics → execution.
 *
 * The planner is read-only, so an unreviewed plan cannot touch sources; every critic runs in its own
 * session with its own lens and can send the plan back; only after all critics pass does a writing
 * developer execute the approved plan.
 */
export const planReviewPanelPreset: WorkflowPresetDescriptor = {
  id: 'plan-review-panel',
  name: 'Панель ревью плана (3 критика)',
  description: 'Требования → разработчик разворачивает исполнимый план (без правки кода) → трое независимых критиков с разными линзами → исполнение утверждённого плана.',
  build: settings => buildPlanPanel(settings),
};

export function buildPlanPanel(
  settings: Parameters<WorkflowPresetDescriptor['build']>[0],
  critics: 0 | 1 | 3 = 3,
  reviewCode = true,
): ReturnType<WorkflowPresetDescriptor['build']> {
  const byRole = (role: AgentRole) => settings.agents.find(agent => agent.role === role);
  const analyst = byRole(AgentRole.Analyst);
  const planReviewer = byRole(AgentRole.PlanReviewer);
  const developer = byRole(AgentRole.Developer);
  const reviewer = reviewCode ? byRole(AgentRole.Reviewer) : undefined;

  const retry = Math.min(Math.max(2, settings.maxRevisions), AUTOMATION_LIMITS.revisions.max);
  const nodes: WorkflowNode[] = [];
  const edges: WorkflowEdge[] = [];

  const planner = agentNode('rp-dev-plan', developer, AgentRole.Developer, 'Разработчик-планировщик', 60, BASE_Y);
  planner.accessMode = 'read-only';
  const executor = agentNode('rp-dev-exec', developer, AgentRole.Developer, 'Разработчик-исполнитель', 1680, BASE_Y);
  executor.contextMode = 'continue';
  nodes.push(
    planner,
    executor,
    { id: 'rp-check', kind: WorkflowNodeKind.Check, label: 'Проверки проекта', requireCleanTree: true, position: { x: 2020, y: BASE_Y } },
    { id: 'rp-review', kind: WorkflowNodeKind.Human, label: 'Ручная приёмка', humanKind: WorkflowHumanKind.Review, position: { x: 2360, y: BASE_Y } },
  );
  edges.push(
    { id: 'rp-e-exec-check', from: 'rp-dev-exec', to: 'rp-check', on: WorkflowEdgeTrigger.Pass, label: 'Проверить' },
    { id: 'rp-e-check-retry', from: 'rp-check', to: 'rp-dev-exec', on: WorkflowEdgeTrigger.CheckFailed, label: 'Исправить', maxTraversals: retry, onExhausted: WorkflowExhaustedAction.Stop },
  );

  if (analyst) {
    nodes.push({ ...agentNode('rp-analyst', analyst, AgentRole.Analyst, 'Аналитик', -320, BASE_Y), requireCodeMap: true });
    edges.push({ id: 'rp-e-analyst-plan', from: 'rp-analyst', to: 'rp-dev-plan', on: WorkflowEdgeTrigger.Pass, label: 'Требования собраны' });
  }

  if (planReviewer && critics) {
    // Three critics, one profile: the lens lives in the node instructions, so the team needs
    // one PlanReviewer profile and the graph stays readable.
    const panel = PLAN_CRITIC_LENSES.slice(0, critics);
    panel.forEach((critic, index) => {
      const node = agentNode(critic.id, planReviewer, AgentRole.PlanReviewer, critic.label, 420 + index * 340, BASE_Y);
      node.description = critic.lens;
      nodes.push(node);
      edges.push({
        id: `${critic.id}-rework`, from: critic.id, to: 'rp-dev-plan', on: WorkflowEdgeTrigger.ChangesRequested,
        label: 'Переписать план', maxTraversals: retry, onExhausted: WorkflowExhaustedAction.Ask,
      });
    });
    panel.forEach((critic, index) => {
      edges.push({
        id: index ? `rp-e-critic-${index}-${index + 1}` : 'rp-e-plan-first',
        from: index ? panel[index - 1].id : 'rp-dev-plan', to: critic.id,
        on: WorkflowEdgeTrigger.Pass, label: `Критика ${index + 1}`,
      });
    });
    edges.push({ id: 'rp-e-approved', from: panel[panel.length - 1].id, to: 'rp-dev-exec', on: WorkflowEdgeTrigger.Pass, label: 'План принят' });
  } else {
    edges.push({ id: 'rp-e-plan-exec', from: 'rp-dev-plan', to: 'rp-dev-exec', on: WorkflowEdgeTrigger.Pass, label: 'План принят' });
  }

  if (reviewer) {
    nodes.push(agentNode('rp-reviewer', reviewer, AgentRole.Reviewer, 'Ревьюер', 2020, BASE_Y + 320));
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
    id: 'preset-plan-review-panel',
    name: 'Панель ревью плана (3 критика)',
    entryNodeId: analyst ? 'rp-analyst' : 'rp-dev-plan',
    nodes,
    edges,
    policies: { requireCheckAfterWrite: true, requireCycleLimits: true },
  };
}
