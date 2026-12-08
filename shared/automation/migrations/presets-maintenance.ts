import { AgentRole } from '../contracts.js';
import {
  WorkflowEdgeTrigger,
  WorkflowExhaustedAction,
  WorkflowHumanKind,
  WorkflowNodeKind,
  type WorkflowEdge,
  type WorkflowNode,
} from '../workflow-graph.js';
import { BASE_Y, ROW_Y, agentNode, findProfile, gridPos, type WorkflowPresetDescriptor } from './preset-helpers.js';

export const regressionDiagnosisPreset: WorkflowPresetDescriptor = {
  id: 'regression-diagnosis',
  name: 'Диагностика регрессии',
  description: 'План воспроизведения, настроенные проверки и диагностический отчёт без правки кода.',
  build: ({ agents, checks }) => {
    const analyst = agents.find(agent => agent.role === AgentRole.Analyst);
    const reviewer = agents.find(agent => agent.role === AgentRole.Reviewer);
    if (!analyst || !reviewer) throw new Error('Для диагностики добавьте в команду Аналитика и Ревьюера.');
    if (!checks.length) throw new Error('Настройте хотя бы одну команду для воспроизведения регрессии.');
    return {
      version: 1, id: 'preset-regression-diagnosis', name: 'Диагностика регрессии', entryNodeId: 'reproduction',
      nodes: [
        { ...agentNode('reproduction', analyst, AgentRole.Analyst, 'Воспроизведение', 70, BASE_Y),
          description: 'Опиши шаги воспроизведения, ожидаемое и наблюдаемое поведение. Укажи, что подтверждают настроенные проверки.' },
        { id: 'diagnostic-check', kind: WorkflowNodeKind.Check, label: 'Проверки воспроизведения', position: gridPos(1) },
        { ...agentNode('diagnosis-failed', reviewer, AgentRole.Reviewer, 'Диагноз по отказу', 750, BASE_Y),
          description: 'Составь отчёт: шаги воспроизведения, первая упавшая проверка, предполагаемая причина и файлы для расследования. Отдели факты от гипотез. Верни pass, когда отчёт готов.' },
        { ...agentNode('diagnosis-passed', reviewer, AgentRole.Reviewer, 'Отчёт о проверке', 750, BASE_Y + ROW_Y),
          description: 'Составь отчёт о проверенных шагах и условиях. Если регрессия не воспроизвелась, укажи какие данные и файлы проверить дальше.' },
        { id: 'diagnosis-review', kind: WorkflowNodeKind.Human, label: 'Приёмка отчёта',
          humanKind: WorkflowHumanKind.Review, position: gridPos(4) },
      ],
      edges: [
        { id: 'reproduction-check', from: 'reproduction', to: 'diagnostic-check', on: WorkflowEdgeTrigger.Pass },
        { id: 'check-passed', from: 'diagnostic-check', to: 'diagnosis-passed', on: WorkflowEdgeTrigger.Pass },
        { id: 'check-failed', from: 'diagnostic-check', to: 'diagnosis-failed', on: WorkflowEdgeTrigger.CheckFailed },
        { id: 'accept-passed', from: 'diagnosis-passed', to: 'diagnosis-review', on: WorkflowEdgeTrigger.Pass },
        { id: 'accept-failed', from: 'diagnosis-failed', to: 'diagnosis-review', on: WorkflowEdgeTrigger.Pass },
      ],
    };
  },
};

export const regressionBeforeAfterPreset: WorkflowPresetDescriptor = {
  id: 'regression-before-after',
  name: 'Регрессия: до и после',
  description: 'Первая настроенная команда должна упасть на исходном коммите и пройти на новом. Если сбой не воспроизводится, разработка не запускается.',
  build: ({ agents, checks }) => {
    const analyst = agents.find(agent => agent.role === AgentRole.Analyst);
    const developer = agents.find(agent => agent.role === AgentRole.Developer);
    const command = checks[0];
    if (!analyst || !developer) throw new Error('Добавьте в команду Аналитика и Разработчика.');
    if (!command) throw new Error('Первой в настройках проверок укажите команду воспроизведения регрессии.');
    return {
      version: 1, id: 'preset-regression-before-after', name: 'Регрессия: до и после', entryNodeId: 'diagnose',
      nodes: [
        { ...agentNode('diagnose', analyst, AgentRole.Analyst, 'Диагностика', 70, BASE_Y),
          description: 'Опиши регрессию, ожидаемый отказ первой настроенной проверки и план исправления. Не меняй исходники.' },
        { id: 'baseline', kind: WorkflowNodeKind.Check, label: 'Воспроизвести на исходном коммите',
          commands: [structuredClone(command)], requireReproducedFailure: true, position: gridPos(1) },
        { ...agentNode('fix', developer, AgentRole.Developer, 'Исправить регрессию', 750, BASE_Y),
          description: 'Устрани подтверждённую причину. Не ослабляй воспроизводящую проверку.' },
        { id: 'verify', kind: WorkflowNodeKind.Check, label: 'Повторить на исправленном коммите',
          commands: [structuredClone(command)], baselineCheckId: 'baseline', position: gridPos(3) },
        { id: 'accept', kind: WorkflowNodeKind.Human, label: 'Приёмка исправления',
          humanKind: WorkflowHumanKind.Review, position: gridPos(4) },
      ],
      edges: [
        { id: 'diagnose-baseline', from: 'diagnose', to: 'baseline', on: WorkflowEdgeTrigger.Pass },
        { id: 'baseline-fix', from: 'baseline', to: 'fix', on: WorkflowEdgeTrigger.CheckFailed, label: 'Регрессия воспроизведена' },
        { id: 'fix-verify', from: 'fix', to: 'verify', on: WorkflowEdgeTrigger.Pass },
        { id: 'verify-accept', from: 'verify', to: 'accept', on: WorkflowEdgeTrigger.Pass, label: 'Проверка прошла' },
      ],
    };
  },
};

export const selfImprovementPreset: WorkflowPresetDescriptor = {
  id: 'self-improvement',
  name: 'Мета-граф: Самоулучшение',
  description: 'Анализ кластеров сбоев и StageAudit → Правка кода/скила/графа → Регрессионные проверки → Ревью → Приёмка.',
  build(settings) {
    const analyst = findProfile(settings.agents, AgentRole.Analyst);
    const dev = findProfile(settings.agents, AgentRole.Developer);
    const reviewer = findProfile(settings.agents, AgentRole.Reviewer);
    const nodes: WorkflowNode[] = [
      agentNode('meta-analyst', analyst, AgentRole.Analyst, 'Мета-аналитик сбоев', 70, BASE_Y),
      agentNode('meta-dev', dev, AgentRole.Developer, 'Улучшение кода / скила', 410, BASE_Y),
      {
        id: 'meta-check',
        kind: WorkflowNodeKind.Check,
        label: 'Регрессионные проверки',
        requireCleanTree: true,
        position: { x: 750, y: BASE_Y },
      },
      ...(reviewer ? [agentNode('meta-reviewer', reviewer, AgentRole.Reviewer, 'Ревью улучшения', 750, BASE_Y + ROW_Y)] : []),
      {
        id: 'meta-review',
        kind: WorkflowNodeKind.Human,
        label: 'Приёмка улучшения',
        humanKind: WorkflowHumanKind.Review,
        position: { x: 410, y: BASE_Y + ROW_Y },
      },
    ];
    const edges: WorkflowEdge[] = [
      { id: 'me-1', from: 'meta-analyst', to: 'meta-dev', on: WorkflowEdgeTrigger.Pass, label: 'План улучшения' },
      { id: 'me-2', from: 'meta-dev', to: 'meta-check', on: WorkflowEdgeTrigger.Pass, label: 'Проверить эффект' },
      {
        id: 'me-check-retry',
        from: 'meta-check',
        to: 'meta-dev',
        on: WorkflowEdgeTrigger.CheckFailed,
        label: 'Исправить регрессию',
        maxTraversals: Math.max(1, settings.maxRevisions),
        onExhausted: WorkflowExhaustedAction.Stop,
      },
      ...(reviewer ? [
        { id: 'me-3', from: 'meta-check', to: 'meta-reviewer', on: WorkflowEdgeTrigger.Pass, label: 'На ревью' },
        { id: 'me-4', from: 'meta-reviewer', to: 'meta-review', on: WorkflowEdgeTrigger.Pass, label: 'Одобрено' },
        {
          id: 'me-rev-retry',
          from: 'meta-reviewer',
          to: 'meta-dev',
          on: WorkflowEdgeTrigger.ChangesRequested,
          label: 'Доработать',
          maxTraversals: Math.max(1, settings.maxRevisions),
          onExhausted: WorkflowExhaustedAction.Ask,
        },
      ] : [
        { id: 'me-3', from: 'meta-check', to: 'meta-review', on: WorkflowEdgeTrigger.Pass, label: 'На приёмку' },
      ]),
    ];
    return {
      version: 1,
      id: 'preset-self-improvement',
      name: 'Мета-граф: Самоулучшение',
      entryNodeId: 'meta-analyst',
      nodes,
      edges,
      policies: { requireCheckAfterWrite: true, requireCycleLimits: true },
    };
  },
};
