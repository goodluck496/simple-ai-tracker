import {
  AgentRole,
  MergePolicy,
  TEST_WRITABLE_AGENT_ROLES,
  WRITABLE_AGENT_ROLES,
  type AgentProfile,
  type AutomationSettings,
} from './contracts.js';
import { PipelinePolicy } from './pipeline-policy.js';
import { agentProfileName } from './team-profiles.js';
import {
  WorkflowActionKind,
  WorkflowConditionField,
  WorkflowConditionOp,
  WorkflowContextInput,
  WorkflowEdgeTrigger,
  WorkflowExhaustedAction,
  WorkflowHumanKind,
  WorkflowNodeKind,
  type AgentWorkflowNode,
  type WorkflowEdge,
  type WorkflowGraph,
  type WorkflowNode,
} from './workflow-graph.js';

const STEP_X = 340;
const ROW_Y = 230;
const BASE_Y = 90;
const MAX_PER_ROW = 3;

function gridPos(slot: number): { x: number; y: number } {
  const row = Math.floor(slot / MAX_PER_ROW);
  const col = slot % MAX_PER_ROW;
  const visualCol = row % 2 === 0 ? col : (MAX_PER_ROW - 1 - col);
  return { x: 70 + visualCol * STEP_X, y: BASE_Y + row * ROW_Y };
}

function stageNodeId(index: number): string {
  return `stage-${index + 1}`;
}

function checkNodeId(index: number): string {
  return `check-${index + 1}`;
}

export class WorkflowMigration {
  /**
   * Deterministically converts legacy pipeline[] + pipelineRoutes[] settings into a valid WorkflowGraph.
   * Preserves check barriers, explicit passTo/retry routes, PlanReviewer loop and Local squash merge.
   */
  public static fromSettings(settings: AutomationSettings): WorkflowGraph {
    const nodes: WorkflowNode[] = [];
    const edges: WorkflowEdge[] = [];
    const checksAfterStage = new Map<number, string>();
    const hasChecks = settings.checks.length > 0;
    const writes = PipelinePolicy.writes(settings);

    let slot = 0;
    const nextPos = () => gridPos(slot++);

    const stageIds = settings.pipeline.map((_, index) => stageNodeId(index));
    const reviewId = 'human-review';
    const mergeId = 'action-squash-merge';

    for (let index = 0; index < settings.pipeline.length; index++) {
      const profileId = settings.pipeline[index];
      const profile = settings.agents.find(a => a.id === profileId);
      const role = profile?.role ?? AgentRole.Developer;
      const label = profile ? agentProfileName(profile, settings.agents) : profileId;
      const accessMode = WRITABLE_AGENT_ROLES.includes(role)
        ? 'write'
        : TEST_WRITABLE_AGENT_ROLES.includes(role)
          ? 'test-write'
          : 'read-only';

      nodes.push({
        id: stageIds[index],
        kind: WorkflowNodeKind.Agent,
        label,
        profileId,
        role,
        accessMode,
        position: nextPos(),
      });

      if (hasChecks && PipelinePolicy.checkAt(settings, index)) {
        const cid = checkNodeId(index);
        checksAfterStage.set(index, cid);
        nodes.push({
          id: cid,
          kind: WorkflowNodeKind.Check,
          label: 'Проверки проекта',
          requireCleanTree: true,
          position: nextPos(),
        });
      }
    }

    const terminalId = writes && settings.mergePolicy === MergePolicy.Local ? mergeId : reviewId;
    nodes.push({
      id: reviewId,
      kind: WorkflowNodeKind.Human,
      label: 'Ручная приёмка',
      humanKind: WorkflowHumanKind.Review,
      position: nextPos(),
    });

    if (terminalId === mergeId) {
      nodes.push({
        id: mergeId,
        kind: WorkflowNodeKind.Action,
        label: 'Squash-слияние',
        action: WorkflowActionKind.SquashMerge,
        position: nextPos(),
      });
      edges.push({
        id: 'edge-review-merge',
        from: reviewId,
        to: mergeId,
        on: WorkflowEdgeTrigger.Pass,
        label: 'Принято',
      });
    }

    let edgeSeq = 1;
    const nextEdgeId = (prefix: string) => `${prefix}-${edgeSeq++}`;

    for (let index = 0; index < settings.pipeline.length; index++) {
      const fromStageId = stageIds[index];
      const checkId = checksAfterStage.get(index);
      const profile = settings.agents.find(a => a.id === settings.pipeline[index]);
      const role = profile?.role ?? AgentRole.Developer;
      const route = PipelinePolicy.route(settings, index);
      const passTargetIndex = PipelinePolicy.passStage(settings, index);
      const passTargetId = passTargetIndex >= settings.pipeline.length ? reviewId : stageIds[passTargetIndex];

      // Forward transition (stage -> optional check -> next stage / review)
      if (checkId) {
        edges.push({
          id: nextEdgeId('pass'),
          from: fromStageId,
          to: checkId,
          on: WorkflowEdgeTrigger.Pass,
          label: 'На проверку',
        });
        edges.push({
          id: nextEdgeId('check-pass'),
          from: checkId,
          to: passTargetId,
          on: WorkflowEdgeTrigger.Pass,
          label: 'Проверки пройдены',
        });
        const retryTarget = route?.retry
          ? stageIds[settings.pipeline.indexOf(route.retry.to)]
          : stageIds[PipelinePolicy.revisionStage(settings, index, WRITABLE_AGENT_ROLES.includes(role))];
        if (retryTarget) {
          edges.push({
            id: nextEdgeId('check-retry'),
            from: checkId,
            to: retryTarget,
            on: WorkflowEdgeTrigger.CheckFailed,
            label: 'Исправить ошибки',
            maxTraversals: route?.retry?.limit ?? settings.maxRevisions,
            onExhausted: route?.retry?.exhausted === 'ask' ? WorkflowExhaustedAction.Ask : WorkflowExhaustedAction.Stop,
          });
        }
      } else {
        edges.push({
          id: nextEdgeId('pass'),
          from: fromStageId,
          to: passTargetId,
          on: WorkflowEdgeTrigger.Pass,
          label: 'Далее',
        });
      }

      // Retry transitions for PlanReviewer and Evidence/Gate roles
      if (role === AgentRole.PlanReviewer && index > 0) {
        edges.push({
          id: nextEdgeId('plan-retry'),
          from: fromStageId,
          to: stageIds[index - 1],
          on: WorkflowEdgeTrigger.ChangesRequested,
          label: 'Доработать план',
          maxTraversals: settings.maxRevisions,
          onExhausted: WorkflowExhaustedAction.Stop,
        });
      } else if (route?.retry && !checkId) {
        const retryIndex = settings.pipeline.indexOf(route.retry.to);
        if (retryIndex >= 0) {
          edges.push({
            id: nextEdgeId('retry'),
            from: fromStageId,
            to: stageIds[retryIndex],
            on: WorkflowEdgeTrigger.ChangesRequested,
            label: 'На доработку',
            maxTraversals: route.retry.limit,
            onExhausted: route.retry.exhausted === 'ask' ? WorkflowExhaustedAction.Ask : WorkflowExhaustedAction.Stop,
          });
        }
      } else if (PipelinePolicy.isGate(settings, index) && !checkId) {
        const defaultTarget = PipelinePolicy.revisionStage(settings, index, false);
        if (defaultTarget >= 0) {
          edges.push({
            id: nextEdgeId('retry'),
            from: fromStageId,
            to: stageIds[defaultTarget],
            on: WorkflowEdgeTrigger.ChangesRequested,
            label: 'На доработку',
            maxTraversals: settings.maxRevisions,
            onExhausted: WorkflowExhaustedAction.Stop,
          });
        }
      }
    }

    // Ensure non-empty entry node even for empty draft pipeline
    if (!nodes.length || !settings.pipeline.length) {
      return {
        version: 1,
        id: 'legacy-empty',
        name: 'Базовый процесс',
        entryNodeId: reviewId,
        nodes: [nodes[0] ?? {
          id: reviewId,
          kind: WorkflowNodeKind.Human,
          label: 'Ручная приёмка',
          humanKind: WorkflowHumanKind.Review,
          position: { x: 80, y: BASE_Y },
        }],
        edges: [],
        policies: { requireCheckAfterWrite: true, requireCycleLimits: true },
      };
    }

    return {
      version: 1,
      id: 'migrated-pipeline',
      name: 'Текущий маршрут',
      entryNodeId: stageIds[0],
      nodes,
      edges,
      policies: { requireCheckAfterWrite: true, requireCycleLimits: true },
    };
  }
}

export interface WorkflowPresetDescriptor {
  id: string;
  name: string;
  description: string;
  build(settings: Pick<AutomationSettings, 'agents' | 'checks' | 'maxRevisions'>): WorkflowGraph;
}

function findProfile(agents: AgentProfile[], ...roles: AgentRole[]): AgentProfile | undefined {
  for (const role of roles) {
    const match = agents.find(agent => agent.role === role);
    if (match) return match;
  }
  return agents[0];
}

function agentNode(
  id: string,
  profile: AgentProfile | undefined,
  fallbackRole: AgentRole,
  fallbackLabel: string,
  x: number,
  y: number,
): AgentWorkflowNode {
  const role = profile?.role ?? fallbackRole;
  return {
    id,
    kind: WorkflowNodeKind.Agent,
    label: profile?.name?.trim() || fallbackLabel,
    profileId: profile?.id ?? fallbackRole,
    role,
    accessMode: WRITABLE_AGENT_ROLES.includes(role)
      ? 'write'
      : TEST_WRITABLE_AGENT_ROLES.includes(role)
        ? 'test-write'
        : 'read-only',
    position: { x, y },
  };
}

export const WORKFLOW_PRESETS: readonly WorkflowPresetDescriptor[] = [
  {
    id: 'clarify-task',
    name: 'Уточнение задачи',
    description: 'Собирает критерии и проверяет план. При нехватке данных ждёт ответов в карточке.',
    build: ({ agents, maxRevisions }) => {
      const analyst = agents.find(agent => agent.role === AgentRole.Analyst);
      const reviewer = agents.find(agent => agent.role === AgentRole.Reviewer);
      if (!analyst || !reviewer) throw new Error('Для уточнения задачи добавьте в команду Аналитика и Ревьюера.');
      return {
        version: 1, id: 'preset-clarify-task', name: 'Уточнение задачи', entryNodeId: 'has-plan',
        nodes: [
          { id: 'has-plan', kind: WorkflowNodeKind.Condition, label: 'Есть план?',
            condition: { field: WorkflowConditionField.HasPlan, op: WorkflowConditionOp.Truthy }, position: gridPos(0) },
          { ...agentNode('clarify', analyst, AgentRole.Analyst, 'Уточнение', 410, BASE_Y),
            description: 'Уточни требования. Если для плана нужны ответы пользователя, верни вопросы. Иначе составь план и измеримые критерии приёмки.' },
          { ...agentNode('plan-review', reviewer, AgentRole.Reviewer, 'Ревью плана', 750, BASE_Y),
            description: 'Проверь план и критерии приёмки. Верни changes_requested, если разработчик не сможет однозначно выполнить или проверить задачу.' },
          { id: 'accept-plan', kind: WorkflowNodeKind.Human, label: 'Приёмка плана',
            humanKind: WorkflowHumanKind.Review, position: gridPos(3) },
        ],
        edges: [
          { id: 'has-plan-yes', from: 'has-plan', to: 'plan-review', on: WorkflowEdgeTrigger.True },
          { id: 'has-plan-no', from: 'has-plan', to: 'clarify', on: WorkflowEdgeTrigger.False },
          { id: 'clarify-review', from: 'clarify', to: 'plan-review', on: WorkflowEdgeTrigger.Pass },
          { id: 'review-retry', from: 'plan-review', to: 'clarify', on: WorkflowEdgeTrigger.ChangesRequested,
            maxTraversals: Math.max(1, maxRevisions), onExhausted: WorkflowExhaustedAction.Stop },
          { id: 'review-accept', from: 'plan-review', to: 'accept-plan', on: WorkflowEdgeTrigger.Pass },
        ],
      };
    },
  },
  {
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
  },
  {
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
  },
  {
    id: 'branch-acceptance',
    name: 'Приёмка готовой ветки',
    description: 'Выберите проверяемую Git-ветку в поле «Базовая ветка» запуска. Укажите в карточке ветку для сравнения и критерии приёмки.',
    build: ({ agents, checks }) => {
      const reviewer = agents.find(agent => agent.role === AgentRole.Reviewer);
      if (!reviewer) throw new Error('Для приёмки ветки добавьте в команду Ревьюера.');
      if (!checks.length) throw new Error('Настройте хотя бы одну команду проверки ветки.');
      return {
        version: 1, id: 'preset-branch-acceptance', name: 'Приёмка готовой ветки', entryNodeId: 'branch-context',
        nodes: [
          { ...agentNode('branch-context', reviewer, AgentRole.Reviewer, 'Контекст ветки', 70, BASE_Y),
            description: 'Проверь текущий SHA и указанную в карточке ветку сравнения. Если сравнение невозможно или не указано, задай вопрос. Зафиксируй SHA базы для этапа ревью.' },
          { id: 'branch-checks', kind: WorkflowNodeKind.Check, label: 'Проверки ветки', position: gridPos(1) },
          { ...agentNode('branch-diff', reviewer, AgentRole.Reviewer, 'Ревью изменений', 750, BASE_Y),
            description: 'Сравни текущий HEAD с согласованной базой, учитывая результаты проверок. Составь итог с найденными проблемами и критериями приёмки.' },
          { ...agentNode('branch-check-report', reviewer, AgentRole.Reviewer, 'Отчёт об отказе', 750, BASE_Y + ROW_Y),
            description: 'Зафиксируй SHA, первую неуспешную проверку и шаги воспроизведения. Возвращай blocked с отчётом, поскольку ветка не прошла проверки.' },
          { id: 'branch-manual', kind: WorkflowNodeKind.Condition, label: 'Нужна ручная проверка?',
            condition: { field: WorkflowConditionField.RequiresManualTest, op: WorkflowConditionOp.Truthy }, position: gridPos(4) },
          { id: 'branch-manual-review', kind: WorkflowNodeKind.Human, label: 'Ручная проверка ветки',
            humanKind: WorkflowHumanKind.Review, position: gridPos(5) },
          { id: 'branch-report', kind: WorkflowNodeKind.Human, label: 'Итоговый отчёт',
            humanKind: WorkflowHumanKind.Review, position: gridPos(7) },
        ],
        edges: [
          { id: 'branch-start', from: 'branch-context', to: 'branch-checks', on: WorkflowEdgeTrigger.Pass },
          { id: 'branch-checks-pass', from: 'branch-checks', to: 'branch-diff', on: WorkflowEdgeTrigger.Pass },
          { id: 'branch-checks-failed', from: 'branch-checks', to: 'branch-check-report', on: WorkflowEdgeTrigger.CheckFailed },
          { id: 'branch-review-pass', from: 'branch-diff', to: 'branch-manual', on: WorkflowEdgeTrigger.Pass },
          { id: 'branch-manual-yes', from: 'branch-manual', to: 'branch-manual-review', on: WorkflowEdgeTrigger.True },
          { id: 'branch-manual-no', from: 'branch-manual', to: 'branch-report', on: WorkflowEdgeTrigger.False },
        ],
      };
    },
  },
  {
    id: 'quick-fix',
    name: 'Быстрый фикс',
    description: 'Короткий маршрут для понятных задач и багов: Роутер → Разработчик → Проверки → Ручная приёмка.',
    build(settings) {
      const router = findProfile(settings.agents, AgentRole.Router);
      const dev = findProfile(settings.agents, AgentRole.Developer);
      const nodes: WorkflowNode[] = [];
      const edges: WorkflowEdge[] = [];
      let x = 80;

      if (router) {
        nodes.push(agentNode('node-router', router, AgentRole.Router, 'Роутер', x, BASE_Y));
        x += STEP_X;
      }
      nodes.push(agentNode('node-dev', dev, AgentRole.Developer, 'Разработчик', x, BASE_Y));
      x += STEP_X;
      nodes.push({
        id: 'node-check',
        kind: WorkflowNodeKind.Check,
        label: 'Сборка и тесты',
        requireCleanTree: true,
        position: { x, y: BASE_Y },
      });
      x += STEP_X;
      nodes.push({
        id: 'node-review',
        kind: WorkflowNodeKind.Human,
        label: 'Ручная приёмка',
        humanKind: WorkflowHumanKind.Review,
        position: { x, y: BASE_Y },
      });

      if (router) {
        edges.push({ id: 'e-router-dev', from: 'node-router', to: 'node-dev', on: WorkflowEdgeTrigger.Pass, label: 'Критерии готовы' });
      }
      edges.push(
        { id: 'e-dev-check', from: 'node-dev', to: 'node-check', on: WorkflowEdgeTrigger.Pass, label: 'Проверить код' },
        { id: 'e-check-review', from: 'node-check', to: 'node-review', on: WorkflowEdgeTrigger.Pass, label: 'Зелёные тесты' },
        {
          id: 'e-check-retry',
          from: 'node-check',
          to: 'node-dev',
          on: WorkflowEdgeTrigger.CheckFailed,
          label: 'Исправить сбой',
          maxTraversals: Math.max(1, settings.maxRevisions),
          onExhausted: WorkflowExhaustedAction.Stop,
        },
      );

      return {
        version: 1,
        id: 'preset-quick-fix',
        name: 'Быстрый фикс',
        entryNodeId: router ? 'node-router' : 'node-dev',
        nodes,
        edges,
        policies: { requireCheckAfterWrite: true, requireCycleLimits: true },
      };
    },
  },
  {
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
  },
  {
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
  },
  {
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
  },
  {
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
  },
  {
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
  },
  {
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
  },
];
