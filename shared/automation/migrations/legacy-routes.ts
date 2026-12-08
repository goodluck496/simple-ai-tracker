import {
  AgentRole,
  MergePolicy,
  TEST_WRITABLE_AGENT_ROLES,
  WRITABLE_AGENT_ROLES,
  type AutomationSettings,
} from '../contracts.js';
import { PipelinePolicy } from '../pipeline-policy.js';
import { agentProfileName } from '../team-profiles.js';
import {
  WorkflowActionKind,
  WorkflowEdgeTrigger,
  WorkflowExhaustedAction,
  WorkflowHumanKind,
  WorkflowNodeKind,
  type WorkflowEdge,
  type WorkflowGraph,
  type WorkflowNode,
} from '../workflow-graph.js';
import { BASE_Y, gridPos } from './preset-helpers.js';

export function stageNodeId(index: number): string {
  return `stage-${index + 1}`;
}

export function checkNodeId(index: number): string {
  return `check-${index + 1}`;
}

/**
 * Deterministically converts legacy pipeline[] + pipelineRoutes[] settings into a valid WorkflowGraph.
 * Preserves check barriers, explicit passTo/retry routes, PlanReviewer loop and Local squash merge.
 */
export function migrateLegacySettings(settings: AutomationSettings): WorkflowGraph {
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
