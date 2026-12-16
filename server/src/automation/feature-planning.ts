import type { TaskService } from '../services/task-service.js';
import type { AgentOutcome, AgentRun } from '../../../shared/automation/contracts.js';
import { Decomposition, type DecomposedTask, type FeatureExecution, type FeatureCallBudget, type TaskDagState } from '../../../shared/automation/decomposition.js';
import { createHash } from 'node:crypto';

/** Shared parent material is capped: every child packet must stay inside the handoff limit. */
export const CHILD_CONTEXT_LIMITS = { parentPlanChars: 2000, parentDescriptionChars: 1500 } as const;

function childDescription(
  part: Pick<DecomposedTask, 'key' | 'description'>,
  parent: { id: string; description?: string | null; plan?: { content?: string } | null },
): string {
  const clip = (value: string, limit: number) => (value.length > limit ? `${value.slice(0, limit)}\n…[сокращено, полный текст — в плане родителя]` : value);
  const constraints = clip(parent.description?.trim() ?? '', CHILD_CONTEXT_LIMITS.parentDescriptionChars);
  const plan = clip(parent.plan?.content?.trim() ?? '', CHILD_CONTEXT_LIMITS.parentPlanChars);
  return [part.description.trim(), '',
    `Parent: ${parent.id}. Execute only this child's plan. Siblings own the other deliverables.`,
    'The parent material below defines shared constraints and contracts, not additional steps.',
    '', constraints, '', plan].join('\n').trim();
}

export class FeaturePlanning {
  public static requirementsKey(parent: { description?: string | null; plan?: { content?: string } | null }): string {
    return createHash('sha256')
      .update(JSON.stringify({ description: parent.description ?? '', plan: parent.plan?.content ?? '' }))
      .digest('hex');
  }

  public static planHash(planContent: string): string {
    return createHash('sha256').update(planContent).digest('hex');
  }

  public static async createChildCards(    parent: { id: string; description?: string | null; plan?: { content?: string } | null },
    parts: Pick<DecomposedTask, 'key' | 'title' | 'description' | 'plan' | 'dependsOn'>[],
    tasks: TaskService,
  ): Promise<Map<string, string>> {
    const keyToTaskId = new Map<string, string>();
    for (const part of parts) {
      const child = await tasks.createTask({
        title: part.title,
        // Only the constraints are inherited: the full parent plan in every child packet overflows
        // the handoff limit and repeats sibling work.
        description: childDescription(part, parent),
        parentId: parent.id,
        type: 'task',
        actor: 'agent',
      });
      await tasks.attachPlan({ id: child.id, planContent: part.plan, summary: `Decomposed from ${parent.id}: ${part.key}`, actor: 'agent' });
      keyToTaskId.set(part.key, child.id);
    }
    for (const part of parts) {
      const childId = keyToTaskId.get(part.key)!;
      for (const dependency of part.dependsOn) {
        const depId = keyToTaskId.get(dependency);
        if (!depId) throw new Error(`Unknown dependency key "${dependency}" for child "${part.key}".`);
        await tasks.linkTasks(childId, depId, 'blocked_by');
      }
    }
    return keyToTaskId;
  }

  public static async materializeDagChildren(
    run: AgentRun,
    dag: TaskDagState,
    tasks: TaskService,
  ): Promise<{ keyToTaskId: Map<string, string>; callBudget: FeatureCallBudget }> {
    const parent = await tasks.getTaskCard(run.taskId);
    const keyToTaskId = await this.createChildCards(parent, dag.nodes, tasks);
    const callBudget = this.dagCallBudget(run, dag.nodes.length);
    return { keyToTaskId, callBudget };
  }

  public static dagCallBudget(run: AgentRun, count: number): FeatureCallBudget {
    const planned = (run.usageAttempts?.length ?? 0) + count * 2 + Math.max(1, run.settings.pipeline.length - run.stage);
    const revisions = Math.max(0, run.settings.maxRevisions - run.revision) * Math.max(2, count);
    const resolver = run.settings.mergePolicy === 'local' && run.settings.resolveConflicts !== false
      ? Math.max(0, (run.settings.maxResolverCalls ?? 1) - (run.usageAttempts ?? []).filter(a => a.kind === 'resolver').length)
      : 0;
    const limit = planned + revisions + resolver;
    if (limit > 100 && !run.trustedExecution) {
      throw new Error('DAG exceeds the hard limit of 100 calls. Simplify the plan or reduce the configured revision allowance.');
    }
    return { planned, revisions, resolver, limit };
  }

  public static requiredCalls(run: AgentRun, outcome: AgentOutcome): number {
    const parts = Decomposition.validate(outcome.decomposition, { mode: 'legacy' });
    const pipeline = Decomposition.schedule(run.settings, run.stage, parts.length);
    return (run.usageAttempts?.length ?? 0) + pipeline.length - run.stage - 2;
  }
  public static async apply(run: AgentRun, outcome: AgentOutcome, tasks: TaskService): Promise<{ feature: FeatureExecution; pipeline: string[] }> {
    const parts = Decomposition.validate(outcome.decomposition, { mode: 'legacy' });
    const pipeline = Decomposition.schedule(run.settings, run.stage, parts.length);
    const callBudget = this.callBudget(run, outcome);
    const parent = await tasks.getTaskCard(run.taskId);
    const keyToTaskId = await this.createChildCards(parent, parts, tasks);
    const children = parts.map((part, i) => ({
      ...part,
      taskId: keyToTaskId.get(part.key)!,
      developerStage: run.stage + 1 + i * 2,
      reviewerStage: run.stage + 2 + i * 2,
      state: 'ready' as const,
    }));
    const requirementsKey = this.requirementsKey(parent);
    return { pipeline, feature: { children, finalDeveloperStage: run.stage + 1 + children.length * 2, requirementsKey, callBudget } };
  }
  public static callBudget(run: AgentRun, outcome: AgentOutcome): FeatureCallBudget {
    const count = Decomposition.validate(outcome.decomposition, { mode: 'legacy' }).length;
    const pipeline = Decomposition.schedule(run.settings, run.stage, count);
    const planned = this.requiredCalls(run, outcome);
    const revisionSize = Math.max(2, pipeline.length - (run.stage + 1 + count * 2));
    const revisions = Math.max(0, run.settings.maxRevisions - run.revision) * revisionSize;
    const resolver = run.settings.mergePolicy === 'local' && run.settings.resolveConflicts !== false
      ? Math.max(0, (run.settings.maxResolverCalls ?? 1) - (run.usageAttempts ?? []).filter(a => a.kind === 'resolver').length) : 0;
    const limit = planned + revisions + resolver;
    if (limit > 100 && !run.trustedExecution) throw new Error('Feature exceeds the hard limit of 100 calls. Simplify the plan or reduce the configured revision allowance.');
    return { planned, revisions, resolver, limit };
  }
}
