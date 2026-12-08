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
import { BASE_Y, agentNode, findProfile, type WorkflowPresetDescriptor } from './preset-helpers.js';

export const uiVisualTaskPreset: WorkflowPresetDescriptor = {
  id: 'ui-visual-task',
  name: 'UI-задача с визуальной проверкой',
  description: 'Дизайнер/разработчик → сборка и e2e → параллельная проверка Ревьюером и Визуальным валидатором → приёмка.',
  build(settings) {
    const writer = findProfile(settings.agents, AgentRole.Designer, AgentRole.Developer);
    const reviewer = findProfile(settings.agents, AgentRole.Reviewer);
    const visual = findProfile(settings.agents, AgentRole.VisualValidator);

    const useParallel = Boolean(reviewer && visual);
    const nodes: WorkflowNode[] = [
      agentNode('node-writer', writer, AgentRole.Developer, writer?.role === AgentRole.Designer ? 'Дизайнер' : 'Разработчик', 80, BASE_Y),
      {
        id: 'node-check',
        kind: WorkflowNodeKind.Check,
        label: 'Сборка и E2E',
        requireCleanTree: true,
        position: { x: 320, y: BASE_Y },
      },
    ];
    const edges: WorkflowEdge[] = [
      { id: 'e-writer-check', from: 'node-writer', to: 'node-check', on: WorkflowEdgeTrigger.Pass, label: 'Проверить сборку' },
      {
        id: 'e-check-retry',
        from: 'node-check',
        to: 'node-writer',
        on: WorkflowEdgeTrigger.CheckFailed,
        label: 'Исправить UI',
        maxTraversals: Math.max(1, settings.maxRevisions),
        onExhausted: WorkflowExhaustedAction.Stop,
      },
    ];

    if (useParallel) {
      nodes.push(
        {
          id: 'node-parallel',
          kind: WorkflowNodeKind.Parallel,
          label: 'Параллельный контроль',
          branchNodeIds: ['node-reviewer', 'node-visual'],
          joinNodeId: 'node-join',
          position: { x: 560, y: BASE_Y },
        },
        agentNode('node-reviewer', reviewer, AgentRole.Reviewer, 'Ревьюер', 800, 60),
        agentNode('node-visual', visual, AgentRole.VisualValidator, 'Визуальный валидатор', 800, 220),
        {
          id: 'node-join',
          kind: WorkflowNodeKind.Join,
          label: 'Слияние проверок',
          mode: 'all',
          position: { x: 1040, y: BASE_Y },
        },
        {
          id: 'node-review',
          kind: WorkflowNodeKind.Human,
          label: 'Ручная приёмка',
          humanKind: WorkflowHumanKind.Review,
          position: { x: 1280, y: BASE_Y },
        },
      );
      edges.push(
        { id: 'e-check-parallel', from: 'node-check', to: 'node-parallel', on: WorkflowEdgeTrigger.Pass, label: 'Запустить контроль' },
        { id: 'e-rev-join', from: 'node-reviewer', to: 'node-join', on: WorkflowEdgeTrigger.Pass, label: 'Код OK' },
        { id: 'e-vis-join', from: 'node-visual', to: 'node-join', on: WorkflowEdgeTrigger.Pass, label: 'UI OK' },
        {
          id: 'e-rev-retry',
          from: 'node-reviewer',
          to: 'node-writer',
          on: WorkflowEdgeTrigger.ChangesRequested,
          label: 'Правки кода',
          maxTraversals: Math.max(1, settings.maxRevisions),
          onExhausted: WorkflowExhaustedAction.Ask,
        },
        {
          id: 'e-vis-retry',
          from: 'node-visual',
          to: 'node-writer',
          on: WorkflowEdgeTrigger.ChangesRequested,
          label: 'Правки вёрстки',
          maxTraversals: Math.max(1, settings.maxRevisions),
          onExhausted: WorkflowExhaustedAction.Ask,
        },
        { id: 'e-join-review', from: 'node-join', to: 'node-review', on: WorkflowEdgeTrigger.Pass, label: 'Всё пройдено' },
      );
    } else {
      const singleGate = visual ?? reviewer;
      if (singleGate) {
        nodes.push(agentNode('node-gate', singleGate, singleGate.role, singleGate.role === AgentRole.VisualValidator ? 'Визуальный валидатор' : 'Ревьюер', 560, BASE_Y));
        nodes.push({ id: 'node-review', kind: WorkflowNodeKind.Human, label: 'Ручная приёмка', humanKind: WorkflowHumanKind.Review, position: { x: 800, y: BASE_Y } });
        edges.push(
          { id: 'e-check-gate', from: 'node-check', to: 'node-gate', on: WorkflowEdgeTrigger.Pass, label: 'На проверку' },
          { id: 'e-gate-review', from: 'node-gate', to: 'node-review', on: WorkflowEdgeTrigger.Pass, label: 'Готово' },
          {
            id: 'e-gate-retry',
            from: 'node-gate',
            to: 'node-writer',
            on: WorkflowEdgeTrigger.ChangesRequested,
            label: 'Правки UI',
            maxTraversals: Math.max(1, settings.maxRevisions),
            onExhausted: WorkflowExhaustedAction.Ask,
          },
        );
      } else {
        nodes.push({ id: 'node-review', kind: WorkflowNodeKind.Human, label: 'Ручная приёмка', humanKind: WorkflowHumanKind.Review, position: { x: 560, y: BASE_Y } });
        edges.push({ id: 'e-check-review', from: 'node-check', to: 'node-review', on: WorkflowEdgeTrigger.Pass, label: 'Готово' });
      }
    }

    return {
      version: 1,
      id: 'preset-ui-visual',
      name: 'UI-задача с визуальной проверкой',
      entryNodeId: 'node-writer',
      nodes,
      edges,
      policies: { requireCheckAfterWrite: true, requireCycleLimits: true },
    };
  },
};

export const smartUiSplitPreset: WorkflowPresetDescriptor = {
  id: 'smart-ui-split',
  name: 'Умный граф (IF: UI / Бэкенд)',
  description: 'Аналитик определяет по плану/тегам, затрагивает ли задача UI: для UI подключаются Дизайнер и Визуальный валидатор, для бэкенда — сразу Разработчик и Ревьюер.',
  build(settings) {
    const router = findProfile(settings.agents, AgentRole.Router);
    const analyst = findProfile(settings.agents, AgentRole.Analyst);
    const designer = findProfile(settings.agents, AgentRole.Designer);
    const dev = findProfile(settings.agents, AgentRole.Developer) ?? settings.agents[0];
    const reviewer = findProfile(settings.agents, AgentRole.Reviewer);
    const visual = findProfile(settings.agents, AgentRole.VisualValidator);

    const nodes: WorkflowNode[] = [];
    const edges: WorkflowEdge[] = [];
    let entryNodeId = 'if-ui';

    if (router) {
      nodes.push({
        id: 'smart-router',
        kind: WorkflowNodeKind.Agent,
        label: 'Роутер',
        profileId: router.id,
        role: router.role,
        accessMode: 'read-only',
        position: { x: 60, y: BASE_Y },
      });
      entryNodeId = 'smart-router';
    }
    if (analyst) {
      nodes.push({
        id: 'smart-analyst',
        kind: WorkflowNodeKind.Agent,
        label: 'Аналитик',
        profileId: analyst.id,
        role: analyst.role,
        accessMode: 'read-only',
        position: { x: 390, y: BASE_Y },
      });
      if (router) {
        edges.push({ id: 'se-ra', from: 'smart-router', to: 'smart-analyst', on: WorkflowEdgeTrigger.Pass, label: 'К плану' });
      } else {
        entryNodeId = 'smart-analyst';
      }
    }

    nodes.push({
      id: 'if-ui',
      kind: WorkflowNodeKind.Condition,
      label: 'Затрагивает UI?',
      description: 'Если в плане или тегах есть UI/web/дизайн — подключает Дизайнера и Визуального валидатора; иначе экономит токены.',
      condition: { field: WorkflowConditionField.TouchesUi, op: WorkflowConditionOp.Truthy },
      position: { x: 720, y: BASE_Y },
    });
    if (analyst) {
      edges.push({ id: 'se-aif', from: 'smart-analyst', to: 'if-ui', on: WorkflowEdgeTrigger.Pass, label: 'План готов' });
    } else if (router) {
      edges.push({ id: 'se-rif', from: 'smart-router', to: 'if-ui', on: WorkflowEdgeTrigger.Pass, label: 'Оценка' });
    }

    if (designer) {
      nodes.push({
        id: 'smart-designer',
        kind: WorkflowNodeKind.Agent,
        label: 'Дизайнер (UI)',
        profileId: designer.id,
        role: designer.role,
        accessMode: 'read-only',
        maxToolCalls: 20,
        position: { x: 1050, y: BASE_Y - 130 },
      });
    }

    nodes.push({
      id: 'smart-dev',
      kind: WorkflowNodeKind.Agent,
      label: 'Разработчик',
      profileId: dev?.id ?? 'developer',
      role: dev?.role ?? AgentRole.Developer,
      accessMode: 'write',
      position: { x: 1050, y: BASE_Y + 130 },
    });

    nodes.push({
      id: 'smart-check',
      kind: WorkflowNodeKind.Check,
      label: 'Проверки проекта',
      requireCleanTree: true,
      position: { x: 1380, y: BASE_Y },
    });

    if (reviewer) {
      nodes.push({
        id: 'smart-reviewer',
        kind: WorkflowNodeKind.Agent,
        label: 'Ревьюер',
        profileId: reviewer.id,
        role: reviewer.role,
        accessMode: 'read-only',
        position: { x: 1710, y: BASE_Y },
      });
    }

    if (visual) {
      nodes.push({
        id: 'if-ui-visual',
        kind: WorkflowNodeKind.Condition,
        label: 'Нужна визуальная проверка?',
        condition: { field: WorkflowConditionField.TouchesUi, op: WorkflowConditionOp.Truthy },
        position: { x: 2040, y: BASE_Y },
      });
      nodes.push({
        id: 'smart-visual',
        kind: WorkflowNodeKind.Agent,
        label: 'Визуальный валидатор',
        profileId: visual.id,
        role: visual.role,
        accessMode: 'read-only',
        position: { x: 2370, y: BASE_Y - 120 },
      });
    }

    nodes.push({
      id: 'smart-review',
      kind: WorkflowNodeKind.Human,
      label: 'Ручная приёмка',
      humanKind: WorkflowHumanKind.Review,
      position: { x: 2370, y: BASE_Y + 120 },
    });

    if (designer) {
      edges.push({ id: 'se-ui-yes', from: 'if-ui', to: 'smart-designer', on: WorkflowEdgeTrigger.True, label: 'Да (UI)' });
      edges.push({ id: 'se-ui-no', from: 'if-ui', to: 'smart-dev', on: WorkflowEdgeTrigger.False, label: 'Нет (Бэкенд)' });
      edges.push({ id: 'se-dd', from: 'smart-designer', to: 'smart-dev', on: WorkflowEdgeTrigger.Pass, label: 'UI готов' });
    } else {
      edges.push({ id: 'se-ui-all', from: 'if-ui', to: 'smart-dev', on: WorkflowEdgeTrigger.Default, label: 'В работу' });
    }

    edges.push({ id: 'se-dc', from: 'smart-dev', to: 'smart-check', on: WorkflowEdgeTrigger.Pass, label: 'Проверить' });
    edges.push({
      id: 'se-check-fail',
      from: 'smart-check',
      to: 'smart-dev',
      on: WorkflowEdgeTrigger.CheckFailed,
      label: 'Исправить ошибки',
      maxTraversals: Math.max(1, settings.maxRevisions),
      onExhausted: WorkflowExhaustedAction.Stop,
    });

    const afterCheckTarget = reviewer ? 'smart-reviewer' : (visual ? 'if-ui-visual' : 'smart-review');
    edges.push({ id: 'se-cnext', from: 'smart-check', to: afterCheckTarget, on: WorkflowEdgeTrigger.Pass, label: 'Проверки пройдены' });

    if (reviewer) {
      edges.push({
        id: 'se-rev-retry',
        from: 'smart-reviewer',
        to: 'smart-dev',
        on: WorkflowEdgeTrigger.ChangesRequested,
        label: 'На доработку',
        maxTraversals: Math.max(1, settings.maxRevisions),
        onExhausted: WorkflowExhaustedAction.Ask,
      });
      edges.push({ id: 'se-rnext', from: 'smart-reviewer', to: visual ? 'if-ui-visual' : 'smart-review', on: WorkflowEdgeTrigger.Pass, label: 'Одобрено' });
    }

    if (visual) {
      edges.push({ id: 'se-vis-yes', from: 'if-ui-visual', to: 'smart-visual', on: WorkflowEdgeTrigger.True, label: 'Да (UI)' });
      edges.push({ id: 'se-vis-no', from: 'if-ui-visual', to: 'smart-review', on: WorkflowEdgeTrigger.False, label: 'Нет (Бэкенд)' });
      edges.push({ id: 'se-vdone', from: 'smart-visual', to: 'smart-review', on: WorkflowEdgeTrigger.Pass, label: 'Проверено' });
    }

    return {
      version: 1,
      id: 'preset-smart-ui-split',
      name: 'Умный граф (IF: UI / Бэкенд)',
      entryNodeId,
      nodes,
      edges,
      policies: { requireCheckAfterWrite: true, requireCycleLimits: true },
    };
  },
};
