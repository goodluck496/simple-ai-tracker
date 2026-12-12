import { AgentRole } from '../contracts.js';
import type { WorkflowGraph } from '../workflow-graph.js';
import { buildPlanPanel } from './presets-plan-panel.js';
import { BASE_Y, type WorkflowPresetDescriptor } from './preset-helpers.js';

const routes = [
  {
    id: 'feature', name: 'Фича', rounds: 3, critics: 3, review: true,
    description: 'Сложное изменение с проверкой требований, зависимостей и рисков.',
    objective: 'Trace integration boundaries and consumers. Cover acceptance criteria, failure cases, compatibility and regression checks. Identify any independent subtasks.',
  },
  {
    id: 'task', name: 'Задача', rounds: 2, critics: 1, review: true,
    description: 'Ограниченное изменение с проверкой результата.',
    objective: 'Keep the change scoped to the requested behavior. Identify affected callers and focused tests.',
  },
  {
    id: 'bug', name: 'Баг', rounds: 2, critics: 0, review: false,
    description: 'Воспроизведение, точечная правка и проверка регрессии.',
    objective: 'Identify the failing path and root cause. Start with a reproduction or failing regression test, then plan a minimal fix and verify the original reproduction. Avoid unrelated refactoring.',
  },
] as const;

// Keep the complete registry for migrations and service workflows. Only these templates are offered for everyday work.
export const TASK_PRESETS: readonly WorkflowPresetDescriptor[] = routes.map(route => ({
  id: route.id,
  name: route.name,
  description: route.description,
  build(settings) {
    if (!settings.agents.some(a => a.role === AgentRole.Developer)) throw new Error('Для реализации добавьте разработчика в команду.');
    if (!settings.agents.some(a => a.role === AgentRole.Analyst)) throw new Error('Для карты кода добавьте аналитика в команду.');
    const graph = buildPlanPanel(settings, route.critics, route.review);
    graph.id = 'preset-' + route.id;
    graph.name = route.name;
    const critics = graph.nodes.filter(n => n.kind === 'agent' && n.role === AgentRole.PlanReviewer);
    const planner = graph.nodes.find(n => n.id === 'rp-dev-plan');
    if (planner?.kind === 'agent') {
      planner.planRounds = route.rounds;
      planner.minPlanSteps = route.id === 'feature' ? 3 : 2;
      planner.minPlanReviews = critics.length;
      planner.description = route.objective;
    }
    const order = ['rp-analyst', 'rp-dev-plan', ...critics.map(n => n.id), 'rp-dev-exec', 'rp-check', 'rp-reviewer', 'rp-review'];
    const present = order.filter(id => graph.nodes.some(n => n.id === id));
    for (const node of graph.nodes) {
      node.position = { x: 60 + 340 * present.indexOf(node.id), y: BASE_Y };
      if (node.kind !== 'agent') continue;
      if (node.id === 'rp-analyst') node.description = route.objective;
      if (node.id === 'rp-dev-exec' && route.id === 'bug') {
        node.description = 'Reproduce the defect, implement the approved minimal fix, and run the regression check.';
      }
      if (node.id === 'rp-dev-plan') node.label = 'План и самопроверка';
      if (node.id === 'rp-dev-exec') node.label = 'Реализация';
      const critic = critics.indexOf(node);
      if (critic >= 0) node.label = ['Корректность плана', 'Покрытие требований', 'Риски и регрессии'][critic];
    }
    return graph;
  },
}));

export function taskPresetSummary(graph: WorkflowGraph): string {
  const planner = graph.nodes.find(n => n.id === 'rp-dev-plan');
  if (planner?.kind !== 'agent') return '';
  const count = graph.nodes.filter(n => n.kind === 'agent' && n.role === AgentRole.PlanReviewer).length;
  const reviewer = graph.nodes.some(n => n.kind === 'agent' && n.role === AgentRole.Reviewer);
  return [
    'Карта кода', `проходов плана — ${planner.planRounds}, минимум шагов — ${planner.minPlanSteps}`,
    count ? `внешних ревью плана — ${count}` : 'без внешнего ревью плана',
    'реализация', 'проверки проекта', ...(reviewer ? ['ревью кода'] : []), 'ручная приёмка',
  ].join(' → ');
}
