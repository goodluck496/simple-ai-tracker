import { AgentRole } from '../contracts.js';
import {
  WorkflowActionKind,
  WorkflowConditionField,
  WorkflowConditionOp,
  WorkflowContextInput,
  WorkflowEdgeTrigger,
  WorkflowExhaustedAction,
  WorkflowHumanKind,
  WorkflowNodeKind,
  type WorkflowEdge,
  type WorkflowNode,
} from '../workflow-graph.js';
import { BASE_Y, STEP_X, agentNode, findProfile, type WorkflowPresetDescriptor } from './preset-helpers.js';

export const fullFeaturePreset: WorkflowPresetDescriptor = {
  id: 'full-feature',
  name: 'Полная фича с декомпозицией',
  description: 'Проверка наличия плана, анализ, ревью плана, декомпозиция, разработка, проверки и код-ревью.',
  build(settings) {
    const analyst = findProfile(settings.agents, AgentRole.Analyst);
    const planReviewer = findProfile(settings.agents, AgentRole.PlanReviewer);
    const dev = findProfile(settings.agents, AgentRole.Developer);
    const reviewer = findProfile(settings.agents, AgentRole.Reviewer);

    const nodes: WorkflowNode[] = [
      {
        id: 'cond-has-plan',
        kind: WorkflowNodeKind.Condition,
        label: 'Есть план?',
        condition: { field: WorkflowConditionField.HasPlan, op: WorkflowConditionOp.Truthy },
        position: { x: 80, y: BASE_Y },
      },
      agentNode('node-analyst', analyst, AgentRole.Analyst, 'Аналитик', 320, 60),
      ...(planReviewer ? [agentNode('node-plan-review', planReviewer, AgentRole.PlanReviewer, 'Ревью плана', 560, 60)] : []),
      {
        id: 'action-decompose',
        kind: WorkflowNodeKind.Action,
        label: 'Декомпозиция DAG',
        action: WorkflowActionKind.DecomposeDag,
        position: { x: planReviewer ? 800 : 560, y: 60 },
      },
      agentNode('node-dev', dev, AgentRole.Developer, 'Разработчик', 800, 220),
      {
        id: 'node-check',
        kind: WorkflowNodeKind.Check,
        label: 'Полные проверки',
        requireCleanTree: true,
        position: { x: 1040, y: 220 },
      },
      ...(reviewer ? [agentNode('node-reviewer', reviewer, AgentRole.Reviewer, 'Ревьюер', 1280, 220)] : []),
      {
        id: 'node-review',
        kind: WorkflowNodeKind.Human,
        label: 'Ручная приёмка',
        humanKind: WorkflowHumanKind.Review,
        position: { x: reviewer ? 1520 : 1280, y: 220 },
      },
    ];

    const edges: WorkflowEdge[] = [
      { id: 'e-cond-true', from: 'cond-has-plan', to: 'node-dev', on: WorkflowEdgeTrigger.True, label: 'План готов' },
      { id: 'e-cond-false', from: 'cond-has-plan', to: 'node-analyst', on: WorkflowEdgeTrigger.False, label: 'Нужен анализ' },
      ...(planReviewer ? [
        { id: 'e-analyst-planrev', from: 'node-analyst', to: 'node-plan-review', on: WorkflowEdgeTrigger.Pass, label: 'На ревью плана' },
        {
          id: 'e-planrev-retry',
          from: 'node-plan-review',
          to: 'node-analyst',
          on: WorkflowEdgeTrigger.ChangesRequested,
          label: 'Доработать план',
          maxTraversals: Math.max(1, settings.maxRevisions),
          onExhausted: WorkflowExhaustedAction.Ask,
        },
        { id: 'e-planrev-decomp', from: 'node-plan-review', to: 'action-decompose', on: WorkflowEdgeTrigger.Pass, label: 'План одобрен' },
      ] : [
        { id: 'e-analyst-decomp', from: 'node-analyst', to: 'action-decompose', on: WorkflowEdgeTrigger.Pass, label: 'План готов' },
      ]),
      { id: 'e-decomp-dev', from: 'action-decompose', to: 'node-dev', on: WorkflowEdgeTrigger.Pass, label: 'К реализации' },
      { id: 'e-dev-check', from: 'node-dev', to: 'node-check', on: WorkflowEdgeTrigger.Pass, label: 'На проверки' },
      {
        id: 'e-check-retry',
        from: 'node-check',
        to: 'node-dev',
        on: WorkflowEdgeTrigger.CheckFailed,
        label: 'Исправить проверки',
        maxTraversals: Math.max(1, settings.maxRevisions),
        onExhausted: WorkflowExhaustedAction.Stop,
      },
      ...(reviewer ? [
        { id: 'e-check-reviewer', from: 'node-check', to: 'node-reviewer', on: WorkflowEdgeTrigger.Pass, label: 'На код-ревью' },
        { id: 'e-reviewer-review', from: 'node-reviewer', to: 'node-review', on: WorkflowEdgeTrigger.Pass, label: 'Одобрено' },
        {
          id: 'e-reviewer-retry',
          from: 'node-reviewer',
          to: 'node-dev',
          on: WorkflowEdgeTrigger.ChangesRequested,
          label: 'Правки по ревью',
          maxTraversals: Math.max(1, settings.maxRevisions),
          onExhausted: WorkflowExhaustedAction.Ask,
        },
      ] : [
        { id: 'e-check-review', from: 'node-check', to: 'node-review', on: WorkflowEdgeTrigger.Pass, label: 'На приёмку' },
      ]),
    ];

    return {
      version: 1,
      id: 'preset-full-feature',
      name: 'Полная фича с декомпозицией',
      entryNodeId: 'cond-has-plan',
      nodes,
      edges,
      policies: { requireCheckAfterWrite: true, requireCycleLimits: true },
    };
  },
};

export const migrationApiPlanPreset: WorkflowPresetDescriptor = {
  id: 'migration-api-plan',
  name: 'План миграции или изменения API',
  description: 'Read-only маршрут без правки кода: Аналитик готовит план миграции/изменения API (совместимость, зависимости, выкладка, откат, критерии) → Ревьюер проверяет совместимость с ограниченным возвратом → Ручное согласование плана.',
  build(settings) {
    const analyst = settings.agents.find(agent => agent.role === AgentRole.Analyst);
    const reviewer = settings.agents.find(agent => agent.role === AgentRole.PlanReviewer)
      ?? settings.agents.find(agent => agent.role === AgentRole.Reviewer);
    const missingRoles: string[] = [];
    if (!analyst) missingRoles.push('Аналитик (analyst)');
    if (!reviewer) missingRoles.push('Ревьюер плана или Ревьюер (plan-reviewer / reviewer)');
    if (missingRoles.length > 0) {
      throw new Error(
        `Для пресета «План миграции или изменения API» не хватает обязательных ролей в команде: ${missingRoles.join(', ')}. Добавьте недостающие профили агентов в настройках команды.`,
      );
    }

    const analystProfile = analyst!;
    const reviewerProfile = reviewer!;
    const nodes: WorkflowNode[] = [
      {
        id: 'node-migration-analyst',
        kind: WorkflowNodeKind.Agent,
        label: analystProfile.name?.trim() || 'Аналитик',
        description: 'Подготовь подробный read-only план миграции или изменения API: затронутые компоненты и потребители, обратная совместимость и контракты, зависимости, пошаговый план выкладки, план отката и наблюдаемые критерии проверки.',
        profileId: analystProfile.id,
        role: analystProfile.role,
        accessMode: 'read-only',
        contextInputs: [
          WorkflowContextInput.Description,
          WorkflowContextInput.Questions,
          WorkflowContextInput.Relations,
          WorkflowContextInput.Attachments,
          WorkflowContextInput.Comments,
        ],
        position: { x: 80, y: BASE_Y },
      },
      {
        id: 'node-migration-reviewer',
        kind: WorkflowNodeKind.Agent,
        label: reviewerProfile.name?.trim() || (reviewerProfile.role === AgentRole.PlanReviewer ? 'Ревьюер плана' : 'Ревьюер'),
        description: 'Проверь план миграции или изменения API: обратную совместимость контрактов, неучтённые зависимости и потребителей, безопасность шагов выкладки, реализуемость отката и полноту критериев проверки. При замечаниях верни changes_requested с конкретными правками для аналитика.',
        profileId: reviewerProfile.id,
        role: reviewerProfile.role,
        accessMode: 'read-only',
        contextInputs: [
          WorkflowContextInput.Description,
          WorkflowContextInput.Plan,
          WorkflowContextInput.Questions,
          WorkflowContextInput.Relations,
        ],
        position: { x: 80 + STEP_X, y: BASE_Y },
      },
      {
        id: 'node-migration-approval',
        kind: WorkflowNodeKind.Human,
        label: 'Согласование плана',
        description: 'Ручное согласование плана миграции или изменения API и стратегии отката перед реализацией.',
        humanKind: WorkflowHumanKind.PlanApproval,
        position: { x: 80 + STEP_X * 2, y: BASE_Y },
      },
    ];

    const edges: WorkflowEdge[] = [
      {
        id: 'e-mig-analyst-reviewer',
        from: 'node-migration-analyst',
        to: 'node-migration-reviewer',
        on: WorkflowEdgeTrigger.Pass,
        label: 'На ревью совместимости',
      },
      {
        id: 'e-mig-reviewer-retry',
        from: 'node-migration-reviewer',
        to: 'node-migration-analyst',
        on: WorkflowEdgeTrigger.ChangesRequested,
        label: 'Доработать план',
        maxTraversals: Math.max(1, settings.maxRevisions),
        onExhausted: WorkflowExhaustedAction.Stop,
      },
      {
        id: 'e-mig-reviewer-approval',
        from: 'node-migration-reviewer',
        to: 'node-migration-approval',
        on: WorkflowEdgeTrigger.Pass,
        label: 'На согласование',
      },
    ];

    return {
      version: 1,
      id: 'preset-migration-api-plan',
      name: 'План миграции или изменения API',
      entryNodeId: 'node-migration-analyst',
      nodes,
      edges,
      policies: { requireCheckAfterWrite: true, requireCycleLimits: true },
    };
  },
};

export const saboteurAdversarialPreset: WorkflowPresetDescriptor = {
  id: 'saboteur-adversarial',
  name: 'Разработка со взломом тестами (Developer → Saboteur → Check)',
  description: 'Разработчик реализует задачу → Диверсант вслепую атакует граничные случаи автотестами (TEST_WRITABLE) с ограниченным возвратом к Разработчику → Проверки проекта → Ручная приёмка.',
  build(settings) {
    const developer = settings.agents.find(agent => agent.role === AgentRole.Developer);
    const saboteur = settings.agents.find(agent => agent.role === AgentRole.Saboteur);
    const missingRoles: string[] = [];
    if (!developer) missingRoles.push('Разработчик (developer)');
    if (!saboteur) missingRoles.push('Диверсант (saboteur)');
    if (missingRoles.length > 0) {
      throw new Error(
        `Для пресета «Разработка со взломом тестами (Developer → Saboteur → Check)» не хватает обязательных ролей в команде: ${missingRoles.join(', ')}. Добавьте недостающие профили агентов в настройках команды.`,
      );
    }

    const devProfile = developer!;
    const saboteurProfile = saboteur!;
    const nodes: WorkflowNode[] = [
      {
        ...agentNode('node-dev', devProfile, AgentRole.Developer, 'Разработчик', 80, BASE_Y),
        description: 'Реализуй задачу по требованиям и критериям AC-*. При возврате от Диверсанта исправь реализацию под красный тест, не удаляя и не ослабляя его.',
      },
      {
        ...agentNode('node-saboteur', saboteurProfile, AgentRole.Saboteur, 'Диверсант', 80 + STEP_X, BASE_Y),
        accessMode: 'test-write',
        description: 'Вслепую (без отчётов разработчика) найди пропущенные граничные сценарии по ТЗ, ответам пользователя и AC-* и попытайся уронить реализацию компилируемыми тестами (**/*.spec.ts, **/*.test.ts, e2e/**).',
        contextInputs: [
          WorkflowContextInput.Description,
          WorkflowContextInput.Questions,
        ],
      },
      {
        id: 'node-check',
        kind: WorkflowNodeKind.Check,
        label: 'Проверки проекта',
        requireCleanTree: true,
        position: { x: 80 + STEP_X * 2, y: BASE_Y },
      },
      {
        id: 'node-review',
        kind: WorkflowNodeKind.Human,
        label: 'Ручная приёмка',
        humanKind: WorkflowHumanKind.Review,
        position: { x: 80 + STEP_X * 3, y: BASE_Y },
      },
    ];

    const edges: WorkflowEdge[] = [
      {
        id: 'e-dev-saboteur',
        from: 'node-dev',
        to: 'node-saboteur',
        on: WorkflowEdgeTrigger.Pass,
        label: 'На взлом тестами',
      },
      {
        id: 'e-saboteur-retry',
        from: 'node-saboteur',
        to: 'node-dev',
        on: WorkflowEdgeTrigger.ChangesRequested,
        label: 'Исправить по тесту',
        maxTraversals: Math.max(1, settings.maxRevisions),
        onExhausted: WorkflowExhaustedAction.Stop,
      },
      {
        id: 'e-saboteur-check',
        from: 'node-saboteur',
        to: 'node-check',
        on: WorkflowEdgeTrigger.Pass,
        label: 'Атаки выдержаны',
      },
      {
        id: 'e-check-retry',
        from: 'node-check',
        to: 'node-dev',
        on: WorkflowEdgeTrigger.CheckFailed,
        label: 'Исправить проверки',
        maxTraversals: Math.max(1, settings.maxRevisions),
        onExhausted: WorkflowExhaustedAction.Stop,
      },
      {
        id: 'e-check-review',
        from: 'node-check',
        to: 'node-review',
        on: WorkflowEdgeTrigger.Pass,
        label: 'На приёмку',
      },
    ];

    return {
      version: 1,
      id: 'preset-saboteur-adversarial',
      name: 'Разработка со взломом тестами (Developer → Saboteur → Check)',
      entryNodeId: 'node-dev',
      nodes,
      edges,
      policies: { requireCheckAfterWrite: true, requireCycleLimits: true },
    };
  },
};
