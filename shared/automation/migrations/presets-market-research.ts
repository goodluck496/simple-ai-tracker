import { AgentRole } from '../contracts.js';
import {
  WorkflowContextInput,
  WorkflowEdgeTrigger,
  WorkflowHumanKind,
  WorkflowNodeKind,
  type WorkflowGraph,
} from '../workflow-graph.js';
import { BASE_Y, agentNode, type WorkflowPresetDescriptor } from './preset-helpers.js';

/**
 * SAT-99: исследование рынка как отдельный маршрут — сначала доказательства с датой и ссылкой,
 * затем предложение эксперимента и ручное согласование карточки. Ни один агент здесь не пишет код,
 * поэтому карточка-эксперимент появляется только после согласования человеком.
 */
export const marketResearchPreset: WorkflowPresetDescriptor = {
  id: 'market-research',
  name: 'Исследование рынка для улучшения дизайна',
  description: 'Исследование источников, проектирование эксперимента и ручное согласование карточки.',
  build(settings): WorkflowGraph {
    const analyst = settings.agents.find(profile => profile.role === AgentRole.Analyst);
    if (!analyst) throw new Error('Для исследования рынка нужен профиль аналитика.');
    return {
      version: 1, id: 'preset-market-research', name: 'Исследование рынка', entryNodeId: 'market-researcher',
      nodes: [
        {
          ...agentNode('market-researcher', analyst, AgentRole.Analyst, 'Исследователь', 70, BASE_Y),
          label: 'Исследователь рынка',
          description: 'Изучи актуальный продукт или подход. Верни в plan JSON с полями process (процесс), problem (проблема), source (URL первоисточника), date (дата наблюдения YYYY-MM-DD), observation, comparison (сравнение с проектом), uncertainty.',
        },
        {
          ...agentNode('market-analyst', analyst, AgentRole.Analyst, 'Аналитик', 410, BASE_Y),
          label: 'Аналитик эксперимента',
          contextInputs: [WorkflowContextInput.Plan, WorkflowContextInput.Description],
          description: 'Сопоставь исследование с проектом. Верни в plan только JSON с текстовыми полями process, problem, source (HTTP URL), date (YYYY-MM-DD), observation, comparison, uncertainty, solution (самостоятельное решение), experiment, metric и cost.',
        },
        {
          id: 'market-approval', kind: WorkflowNodeKind.Human, label: 'Согласовать создание задачи',
          humanKind: WorkflowHumanKind.PlanApproval, position: { x: 750, y: BASE_Y },
        },
      ],
      edges: [
        { id: 'market-analysis', from: 'market-researcher', to: 'market-analyst', on: WorkflowEdgeTrigger.Pass },
        { id: 'market-review', from: 'market-analyst', to: 'market-approval', on: WorkflowEdgeTrigger.Pass },
      ],
      policies: { requireCheckAfterWrite: true, requireCycleLimits: true },
    };
  },
};
