import { asyncList } from '../core/async-list.js';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { RunStatus, type AgentRun } from '../../../shared/automation/contracts.js';
import { Decomposition } from '../../../shared/automation/decomposition.js';
import type { CheckExecution } from '../../../shared/automation/improvement-metrics.js';
import { COMMENT_SCREENSHOT, SCREENSHOT_LIMIT, SCREENSHOT_MAX_BYTES, SCREENSHOT_MAX_ENCODED_LENGTH, SCREENSHOT_PATH } from '../../../shared/automation/screenshots.js';
import { PipelinePolicy } from '../../../shared/automation/pipeline-policy.js';
import { TaskRouting } from '../../../shared/automation/task-routing.js';
import { WorkflowEngine } from '../../../shared/automation/workflow-engine.js';
import { isExecutableWorkflowNode, type ExecutableWorkflowNode, type WorkflowNodeReceipt } from '../../../shared/automation/workflow-execution.js';
import { WorkflowEdgeTrigger, WorkflowNodeKind, WorkflowNodeStatus } from '../../../shared/automation/workflow-graph.js';
import { WorkflowNodeContext } from '../../../shared/automation/workflow-prompt.js';
import { TrackerError } from '../core/errors.js';
import type { Repositories } from '../domain/ports.js';
import type { ImageService } from '../services/image-service.js';
import type { Clock, TaskService } from '../services/task-service.js';
import { isTerminalPlanGate, ownedRun, requireRun } from './automation-shared.js';
import { checkBelongsToRun } from './check-evidence.js';
import type { ImprovementService } from './improvement-service.js';
import type { ProjectRequests } from './project-requests.js';
import type { AgentRunRepository } from './run-repository.js';
import type { SkillLibrary } from './skill-library.js';

export interface WorkflowReceiptDeps {
  readonly runs: AgentRunRepository;
  readonly repos: Repositories;
  readonly tasks: TaskService;
  readonly clock: Clock;
  readonly workspace: string;
  readonly images?: ImageService;
  readonly improvements: ImprovementService;
  readonly skillLibrary: SkillLibrary;
  readonly projects: () => ProjectRequests;
  readonly evaluateSelfImprovement: (sourceTaskId?: string) => Promise<unknown>;
}

export function validateWorkflowReceipt(node: ExecutableWorkflowNode, value: unknown, sha: string): WorkflowNodeReceipt {
  const receipt = value as WorkflowNodeReceipt | undefined;
  const failure = node.kind === WorkflowNodeKind.Check ? WorkflowEdgeTrigger.CheckFailed : WorkflowEdgeTrigger.Error;
  if (
    !receipt
    || receipt.nodeId !== node.id
    || (receipt.trigger !== WorkflowEdgeTrigger.Pass && receipt.trigger !== failure)
    || typeof receipt.summary !== 'string'
    || receipt.summary.length > 400
  ) {
    throw new TrackerError('VALIDATION_FAILED', 'Workflow node result does not match the selected route.');
  }
  const evidence = receipt.checkEvidence;
  if (
    evidence !== undefined
    && (node.kind !== WorkflowNodeKind.Check || !evidence || evidence.sha !== sha
      || !Array.isArray(evidence.commands) || evidence.commands.length > 128
      || evidence.commands.some(command => !command || typeof command.label !== 'string' || command.label.length > 320
        || (command.exitCode !== null && !Number.isSafeInteger(command.exitCode))
        || (receipt.trigger === WorkflowEdgeTrigger.Pass && command.exitCode !== 0)))
  ) {
    throw new TrackerError('VALIDATION_FAILED', 'Workflow check evidence does not match the commit or result.');
  }
  return receipt;
}

function canonicalJson(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return `[${value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export class WorkflowReceiptHandler {
  public constructor(private readonly deps: WorkflowReceiptDeps) {}

  public async checkout(id: string, token: string, input: unknown): Promise<void> {
    await this.deps.runs.db.transaction(async () => {
      const run = await ownedRun(this.deps.runs, this.deps.projects(), this.deps.tasks, this.deps.clock.now(), id, token);
      const value = input as NonNullable<AgentRun['checkout']>;
      const text = (s: unknown) => typeof s === 'string' && s.length > 0 && s.length <= 2048 && !/[\r\n\x00]/.test(s);
      if (
        !value || !text(value.repositoryRoot) || !text(value.worktreePath) || !/^[a-f0-9]{40,64}$/.test(value.baseSha)
        || !['isolated', 'linked'].includes(value.dependencyMode)
      ) {
        throw new TrackerError('VALIDATION_FAILED', 'Invalid checkout metadata.');
      }
      if (run.checkout && (run.checkout.baseSha !== value.baseSha || run.checkout.repositoryRoot !== value.repositoryRoot || run.checkout.worktreePath !== value.worktreePath)) {
        throw new TrackerError('CONFLICT', 'Checkout identity changed.');
      }
      await this.deps.runs.save({
        ...run,
        checkout: {
          repositoryRoot: value.repositoryRoot,
          worktreePath: value.worktreePath,
          baseSha: value.baseSha,
          dependencyMode: value.dependencyMode,
          dependencyKey: typeof value.dependencyKey === 'string' ? value.dependencyKey.slice(0, 128) : undefined,
          dependencyNote: typeof value.dependencyNote === 'string' ? value.dependencyNote.slice(0, 500) : undefined,
        },
      });
    });
  }

  public async checkExecution(id: string, token: string, input: unknown, begin = false) {
    return await this.deps.runs.db.transaction(async () => {
      const current = await requireRun(this.deps.runs, this.deps.projects(), id);
      const value = input as CheckExecution;
      if (
        !value || typeof value.id !== 'string' || !/^[a-f\d-]{36}$/.test(value.id)
        || !Number.isSafeInteger(value.position) || !Number.isSafeInteger(value.attempt) || value.attempt < 1
        || !/^[a-f\d]{40,64}$/.test(value.sha) || !checkBelongsToRun(value, current)
        || !value.outcome || !['exit', 'launch_error', 'unknown'].includes(value.outcome.kind)
        || (value.outcome.kind === 'exit' && !Number.isSafeInteger(value.outcome.code))
        || !Number.isFinite(Date.parse(value.at))
      ) {
        throw new TrackerError('VALIDATION_FAILED', 'Invalid check execution evidence.');
      }
      if (
        value.browserResults !== undefined
        && (value.outcome.kind !== 'exit' || value.outcome.code !== 0
          || !Array.isArray(value.browserResults) || value.browserResults.length > SCREENSHOT_LIMIT
          || value.browserResults.some(result => !result || !/^[a-f\d]{64}$/.test(result.imageDigest) || !SCREENSHOT_PATH.test(result.screenshot)
            || [result.criterionId, result.action, result.assertion, result.actual].some(field => typeof field !== 'string' || !field.trim() || field.length > 500)))
      ) {
        throw new TrackerError('VALIDATION_FAILED', 'Invalid browser assertion evidence.');
      }
      const intent = await this.deps.runs.db.prepare('SELECT lease_hash, payload FROM automation_check_intents WHERE id = ? AND run_id = ?')
        .get<{ lease_hash: string; payload: string }>([value.id, id]);
      const leaseHash = createHash('sha256').update(token).digest('hex');
      const identity = (check: CheckExecution) => {
        const { outcome: _, browserResults: __, at: ___, ...context } = check;
        return canonicalJson(context);
      };
      if (intent && identity(JSON.parse(intent.payload) as CheckExecution) !== identity(value)) {
        throw new TrackerError('CONFLICT', 'Check execution identity changed.');
      }
      const cancelled = !begin && current.status === RunStatus.Cancelled && !!current.userCancelledAt && intent?.lease_hash === leaseHash;
      const run = cancelled ? current : (await ownedRun(this.deps.runs, this.deps.projects(), this.deps.tasks, this.deps.clock.now(), id, token));
      const existing = await this.deps.runs.check(id, value.id);
      if (existing && !begin) {
        const { eventId: _, ...prior } = existing;
        if (
          identity(prior) !== identity(value) || prior.at !== value.at
          || ((!cancelled || prior.outcome.kind !== 'cancelled') && canonicalJson(prior.outcome) !== canonicalJson(value.outcome))
          || canonicalJson(prior.browserResults) !== canonicalJson(value.browserResults)
        ) {
          throw new TrackerError('CONFLICT', 'Check execution identity changed.');
        }
        return existing;
      }
      if (
        value.phase === 'candidate'
          ? run.status !== RunStatus.Integrating || run.integration?.candidateSha !== value.sha || run.integration.attempt !== value.attempt
          : value.phase !== 'stage' || run.status !== RunStatus.Running || !PipelinePolicy.checkAt(run.settings, run.stage, run.feature, Boolean(run.dag), WorkflowNodeContext.resolveForStage(run)?.accessMode)
      ) {
        if (!cancelled) throw new TrackerError('CONFLICT', 'Execution belongs to a different stage or integration candidate.');
      }
      if (begin) {
        if (existing || value.outcome.kind !== 'unknown' || value.browserResults || (intent && intent.lease_hash !== leaseHash)) {
          throw new TrackerError('CONFLICT', 'Check execution was already started or finished.');
        }
        await this.deps.runs.db.prepare('INSERT OR IGNORE INTO automation_check_intents(id, run_id, lease_hash, payload) VALUES (?, ?, ?, ?)')
          .run([value.id, id, leaseHash, JSON.stringify(value)]);
        return { ok: true };
      }
      if (!intent) throw new TrackerError('CONFLICT', 'Execution belongs to a different stage or integration candidate.');
      const result = await this.deps.runs.recordCheck(cancelled && value.outcome.kind === 'unknown' ? { ...value, outcome: { kind: 'cancelled' } } : value);
      if (!cancelled) await this.deps.runs.db.prepare('DELETE FROM automation_check_intents WHERE id = ?').run([value.id]);
      return result;
    });
  }

  public async completeWorkflowNode(id: string, token: string, branch: string, sha: string, value: unknown): Promise<AgentRun> {
    return await this.deps.runs.db.transaction(async () => {
      const now = this.deps.clock.now();
      const run = await ownedRun(this.deps.runs, this.deps.projects(), this.deps.tasks, now, id, token);
      const graph = run.settings.workflowGraph;
      const state = run.workflowState;
      const node = graph?.nodes.find(item => item.id === state?.activeNodeId);
      if (run.status !== RunStatus.Running || !graph || !state || !run.checkout || branch !== `sat/${id}` || sha !== run.checkout.baseSha) {
        throw new TrackerError('CONFLICT', 'Workflow node requires the original run checkout and an active lease.');
      }
      const completion = value as { edgeTraversals?: unknown; receipt?: unknown } | undefined;
      if (canonicalJson(completion?.edgeTraversals) !== canonicalJson(state.edgeTraversals)) {
        throw new TrackerError('CONFLICT', 'Workflow route changed before receipt submission.');
      }
      if (isTerminalPlanGate(graph, node) && completion?.receipt === undefined) {
        const summary = 'Ожидается ручное согласование плана.';
        const updated: AgentRun = {
          ...run, branch, commitSha: sha, summary, updatedAt: now, status: RunStatus.Waiting, leaseToken: null,
          workflowState: {
            ...state, nodeStatus: WorkflowNodeStatus.WaitingHuman,
            trace: state.trace.map((entry, index) => index === state.trace.length - 1
              ? { ...entry, status: WorkflowNodeStatus.WaitingHuman, summary } : entry),
          },
        };
        await this.deps.runs.save(updated);
        await this.deps.runs.event(id, 'workflow_action', summary, now);
        return updated;
      }
      if (!isExecutableWorkflowNode(node)) throw new TrackerError('CONFLICT', 'Active workflow node cannot accept a worker result.');
      const receipt = validateWorkflowReceipt(node, completion?.receipt, sha);
      if (node.kind === WorkflowNodeKind.Check && !receipt.checkEvidence) {
        throw new TrackerError('VALIDATION_FAILED', 'Startup check requires evidence for the original commit.');
      }
      const task = await this.deps.tasks.getTaskCard(run.taskId);
      let { trigger, summary } = receipt;
      if (node.kind === WorkflowNodeKind.Check && (node.baselineCheckId || (node.requireReproducedFailure
        && (trigger !== WorkflowEdgeTrigger.CheckFailed || !receipt.checkEvidence?.commands.some(command => (command.exitCode ?? 0) > 0))))) {
        trigger = WorkflowEdgeTrigger.Error;
        summary = node.baselineCheckId ? 'Для повторной проверки нужен исправленный коммит.'
          : 'Регрессия не воспроизведена на исходном коммите.';
      }
      const step = WorkflowEngine.step(graph, state, {
        trigger, now, summary, checkEvidence: receipt.checkEvidence,
        conditionContext: {
          taskType: task.type, hasPlan: !!task.plan, requiresManualTest: task.requiresManualTest,
          touchesUi: WorkflowEngine.detectTouchesUi({ tags: task.tags, planContent: task.plan?.content }),
        },
      });
      const next = step.nextNode;
      let updated: AgentRun = { ...run, branch, commitSha: sha, summary, updatedAt: now, workflowState: step.state };
      if ((step.outcome === 'continue' || step.outcome === 'escalated') && next?.kind === WorkflowNodeKind.Agent) {
        let stage = WorkflowEngine.resolveStageIndex(graph, next.id, run.settings);
        if (stage < 0 && run.settings.agents.some(agent => agent.id === next.profileId)) {
          stage = run.settings.pipeline.length;
          updated.settings = { ...run.settings, pipeline: [...run.settings.pipeline, next.profileId] };
        }
        if (stage < 0) throw new TrackerError('VALIDATION_FAILED', 'Workflow agent profile is not configured.');
        updated.stage = stage;
      } else if (step.outcome === 'waiting_human') {
        updated.status = next?.kind === WorkflowNodeKind.Human && next.humanKind === 'review' ? RunStatus.Review : RunStatus.Waiting;
      } else if (step.outcome === 'completed') {
        updated.status = RunStatus.Review;
      } else if (step.outcome !== 'continue' || !isExecutableWorkflowNode(next)) {
        updated.status = RunStatus.Failed;
        if (step.outcome === 'continue') updated.summary = `Узел «${next?.label ?? '?'}» требует результата этапа агента.`;
      }
      if (updated.status !== RunStatus.Running) {
        updated.leaseToken = null;
        if (updated.status !== RunStatus.Waiting) updated.finishedAt = now;
      }
      await this.deps.runs.save(updated);
      await this.deps.runs.event(id, updated.status === RunStatus.Failed ? 'failed' : 'workflow_action', updated.summary.slice(0, 400), now);
      return updated;
    });
  }

  public async stageSkills(id: string, token: string) {
    const run = await ownedRun(this.deps.runs, this.deps.projects(), this.deps.tasks, this.deps.clock.now(), id, token);
    if (!run.settings.pipeline[run.stage]) return [];
    const role = TaskRouting.profile(run.settings, run.stage, run.routing).role;
    const wfNode = WorkflowNodeContext.resolveForStage(run);
    const versions = role === 'developer' && run.codeMap
      ? (run.skillVersions ?? []).filter(ref => run.codeMap!.skills.some(skill => skill.id === ref.id))
      : run.skillVersions ?? [];
    const allowed = wfNode?.skillIds?.length ? new Set(wfNode.skillIds) : undefined;
    const skills = (await asyncList.map(versions.filter(ref => allowed ? allowed.has(ref.id)
      : run.settings.skillBindings?.some(b => b.skillId === ref.id && b.roles.includes(role))), async ref => await this.deps.skillLibrary.read(ref)));
    if (skills.length) await this.deps.runs.event(id, 'skills_offered', skills.map(skill => skill.id).join(','), this.deps.clock.now());
    return skills;
  }

  public async reviewEvidence(id: string, token: string): Promise<{ name: string; base64: string }[]> {
    const run = await ownedRun(this.deps.runs, this.deps.projects(), this.deps.tasks, this.deps.clock.now(), id, token);
    return (run.reviewFeedback ?? '').split('\n').flatMap(line => {
      const match = COMMENT_SCREENSHOT.exec(line);
      return match && (!match[3] || match[3] === encodeURIComponent(this.deps.workspace)) ? [match[2]] : [];
    }).slice(0, SCREENSHOT_LIMIT).flatMap(name => {
      const file = this.deps.images?.resolveFile(name);
      return file && statSync(file).size <= SCREENSHOT_MAX_BYTES ? [{ name, base64: readFileSync(file).toString('base64') }] : [];
    });
  }

  public async attachStageScreenshots(taskId: string, screenshots: unknown, now: string): Promise<Map<string, string>> {
    if (
      !this.deps.images || !Array.isArray(screenshots) || screenshots.length > SCREENSHOT_LIMIT
      || screenshots.some(image => typeof image !== 'string' || image.length > SCREENSHOT_MAX_ENCODED_LENGTH
        || !/^data:image\/png;base64,iVBORw0KGg[A-Za-z0-9+/]*={0,2}$/.test(image))
    ) {
      throw new TrackerError('VALIDATION_FAILED', 'Invalid stage screenshots.');
    }
    const urls = new Map<string, string>();
    for (const image of new Set<string>(screenshots)) {
      const stored = this.deps.images.storeDataUrl(image, true);
      const url = `${stored.url}?workspace=${encodeURIComponent(this.deps.workspace)}`;
      if (!(await this.deps.repos.images.listByTask(taskId)).some(existing => existing.url === url)) await this.deps.repos.images.add(taskId, url, now);
      urls.set(createHash('sha256').update(image).digest('hex'), url);
    }
    return urls;
  }

  public async failedCheck(run: AgentRun, phase: CheckExecution['phase'], sha?: string) {
    return (await this.deps.runs.checks(run.id)).reverse().find(check => checkBelongsToRun(check, run) && check.phase === phase
      && (sha === undefined || phase === 'stage' || check.sha === sha)
      && (phase !== 'candidate' || check.attempt === run.integration?.attempt)
      && (check.outcome.kind === 'launch_error' || (check.outcome.kind === 'exit' && check.outcome.code !== 0)));
  }

  public async recordFailure(
    run: AgentRun,
    eventId: number,
    at: string,
    fact: string,
    technicalRejection: boolean,
    sha?: string,
    attempt?: number,
    cause?: { key: string; description: string },
    evidence: { diagnostic?: string; routine?: boolean } = {},
  ): Promise<void> {
    const profile = run.settings.agents.find(agent => agent.id === run.settings.pipeline[run.stage]);
    const attempts = run.usageAttempts ?? [];
    const taskId = Decomposition.child(run)?.taskId ?? run.taskId;
    const occurrence = await this.deps.improvements.recordOccurrence({
      runId: run.id, eventId, taskId, at, fact, sha,
      attempt: attempt ?? (attempts.length || undefined),
      revision: run.revision,
      phase: run.phase ?? run.status,
      role: profile?.role,
      executor: profile && `${profile.runner} / ${profile.model}`,
      technicalRejection,
      cause,
      cluster: !cause,
      diagnostic: evidence.diagnostic ?? (await this.deps.runs.eventById(run.id, eventId))?.text,
      journalOnly: evidence.routine,
      node: run.workflowState?.activeNodeId ?? undefined,
      recommendation: cause && 'Согласовать имена обязательных команд в настройках с текущим package.json.',
    });
    if (!occurrence.journalOnly) await this.deps.evaluateSelfImprovement(taskId);
  }
}
