import type { AgentRun } from '../../../shared/automation/contracts.js';
import type { AgentWorkflowNode } from '../../../shared/automation/workflow-graph.js';
import { WorkOrder } from '../../../shared/automation/work-order.js';
import { TrackerError } from '../core/errors.js';

export function activeAgent(run: AgentRun) {
  const node = run.settings.workflowGraph?.nodes.find(n => n.id === run.workflowState?.activeNodeId);
  return node?.kind === 'agent' ? node : undefined;
}

export function isPlanner(node?: AgentWorkflowNode) {
  return node?.role === 'developer' && node.accessMode === 'read-only';
}

export function guardMap(run: AgentRun, requirements: string) {
  const node = activeAgent(run);
  if (node?.role !== 'developer' || !run.settings.workflowGraph?.nodes.some(n => n.kind === 'agent' && n.requireCodeMap)) return;
  if (run.codeMap?.requirements !== requirements) {
    throw new TrackerError('CONFLICT', 'Разработка заблокирована. Аналитик или роутер должен собрать карту по актуальной задаче.');
  }
}

export function guardPlan(run: AgentRun, key: string) {
  const graph = run.settings.workflowGraph;
  if (!graph?.nodes.some(n => n.kind === 'agent' && isPlanner(n))) return;
  const node = activeAgent(run);
  if (!node || node.profileId !== run.settings.pipeline[run.stage]) {
    throw new TrackerError('CONFLICT', 'Текущий этап не соответствует узлу графа.');
  }
  if (node.accessMode !== 'read-only' && (run.planGate?.approvedKey !== key || run.planProposal)) {
    throw new TrackerError('CONFLICT', 'Запись заблокирована. Пройдите планирование и все ревью по актуальной карточке.');
  }
  if (node.role === 'plan-reviewer' && run.planGate && run.planGate.nextReviewer !== node.id) {
    throw new TrackerError('CONFLICT', 'Нарушен порядок ревью плана.');
  }
}

export function planSteps(plan: string, minimum: number) {
  const steps = WorkOrder.from(plan)?.steps.filter(s => s.kind === 'step') ?? [];
  if (steps.length < minimum || steps.length > 12 || steps.some(s => !/^\s*\d+[.)]\s+\S/.test(s.text)
    || !/(?:проверка|verify|verification|check)\s*:\s*\S/i.test(s.text))) {
    throw new TrackerError('VALIDATION_FAILED', `Нужно от ${minimum} до 12 нумерованных шагов с «Проверка: …» в каждом.`);
  }
  return steps.length;
}
