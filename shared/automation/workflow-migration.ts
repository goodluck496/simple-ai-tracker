import {
  AgentRole,
  MergePolicy,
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
  WorkflowEdgeTrigger,
  WorkflowExhaustedAction,
  WorkflowHumanKind,
  WorkflowNodeKind,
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
      const accessMode = WRITABLE_AGENT_ROLES.includes(role) ? 'write' : 'read-only';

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
): WorkflowNode {
  const role = profile?.role ?? fallbackRole;
  return {
    id,
    kind: WorkflowNodeKind.Agent,
    label: profile?.name?.trim() || fallbackLabel,
    profileId: profile?.id ?? fallbackRole,
    role,
    accessMode: WRITABLE_AGENT_ROLES.includes(role) ? 'write' : 'read-only',
    position: { x, y },
  };
}

export const WORKFLOW_PRESETS: readonly WorkflowPresetDescriptor[] = [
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
];
