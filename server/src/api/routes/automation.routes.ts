import type { AppContainer } from '../../bootstrap/container.js';
import type { Router } from '../router.js';
import { bodyField, requireBodyField, sendJson } from '../router.js';
import { AGENT_ROLES, RUNNER_IDS } from '../../../../shared/automation/contracts.js';
import { ProjectAction, type ProjectInput } from '../../../../shared/automation/project.js';
import { TASK_SELECTION_LIMIT } from '../../../../shared/automation/task-readiness.js';
import { RunLogDownload } from '../../automation/run-log-download.js';
import { TrackerError } from '../../core/errors.js';

export function registerAutomationRoutes(router: Router, app: AppContainer): void {
  router.get('/api/automation/skills', async ({ res }) => sendJson(res, 200, (await app.automationService.skillLibrary.list())));
  router.get('/api/automation/skills/:id/:version', async ({ params, res }) => sendJson(res, 200, (await app.automationService.skillLibrary.read({ id: params.id, version: Number(params.version) }))));
  router.post('/api/automation/skills', async ({ body, res }) => sendJson(res, 201, (await app.automationService.skillLibrary.save(body))));
  router.patch('/api/automation/skills/:id', async ({ params, body, res }) => sendJson(res, 200, (await app.automationService.skillLibrary.save(body, params.id))));
  router.get('/api/automation/runs/:id/context/:attemptId', async ({ params, res }) =>
    sendJson(res, 200, (await app.automationService.agentContext(params.id, params.attemptId))));
  router.post('/api/automation/runs/:id/profile', async ({params, body, res}) => sendJson(res, 200, {run: (await app.automationService.changeStageProfile(params.id, bodyField(body, 'stage'), bodyField(body, 'profileId'), bodyField(body, 'model'), bodyField(body, 'expectedProfileId')))}));
  router.get('/api/automation/metrics', async ({ query, res }) => sendJson(res, 200, (await app.automationService.metrics({
    from: query.get('from') ?? undefined, to: query.get('to') ?? undefined,
  }))));
  router.post('/api/automation/improvements/research/review', ({ body, res }) =>
    sendJson(res, 200, app.automationService.reviewMarketResearch(bodyField(body, 'proposal'))));
  router.post('/api/automation/improvements/apply', async ({ body, res }) => sendJson(res, 201, await app.automationService.applyImprovementProposalWithPreflight({
    kind: requireBodyField<string>(body, 'kind'),
    causeKey: bodyField<string>(body, 'causeKey'),
    title: requireBodyField<string>(body, 'title'),
    rationale: requireBodyField<string>(body, 'rationale'),
    targetId: bodyField<string>(body, 'targetId'),
    enqueueMeta: bodyField(body, 'enqueueMeta') === true,
  })));
  router.post('/api/automation/improvements/evaluate', async ({ res }) => sendJson(res, 200, await app.automationService.evaluateSelfImprovementWithPreflight()));
  router.post('/api/automation/runs/:id/accept-manually', async ({ params, res }) =>
    sendJson(res, 200, { run: (await app.automationService.acceptManually(params.id)) }));
  router.get('/api/automation/tasks/:id/dag', async ({ params, res }) =>
    sendJson(res, 200, (await app.automationService.getTaskDag(params.id)) ?? { dag: null }));
  router.get('/api/automation/runs/:id/dag', async ({ params, res }) =>
    sendJson(res, 200, (await app.automationService.getRunDag(params.id))));
  router.patch('/api/automation/runs/:id/dag', async ({ params, body, res }) =>
    sendJson(res, 200, (await app.automationService.updateDagEdges(params.id, bodyField(body, 'expectedRevision'), bodyField(body, 'edges')))));
  router.post('/api/automation/runs/:id/dag/confirm', async ({ params, body, res }) =>
    sendJson(res, 200, (await app.automationService.confirmDag(params.id, bodyField(body, 'expectedRevision')))));
  router.get('/api/automation/tasks/:id/preview-patch', async ({ params, res }) =>
    sendJson(res, 200, (await app.automationService.taskReviewState(params.id))));
  router.post('/api/automation/tasks/:id/preview-patch', async ({ params, body, res }) =>
    sendJson(res, 201, (await app.automationService.requestPreviewPatch(params.id, bodyField(body, 'rollback') === true, bodyField(body, 'deploy') === true))));
  router.post('/api/automation/runs/:id/preview-patch', async ({ params, body, res }) => {
    const run = (await app.automationService.detail(params.id)).run;
    sendJson(res, 201, (await app.automationService.requestPreviewPatch(run.taskId, bodyField(body, 'rollback') === true, bodyField(body, 'deploy') === true, run.id)));
  });
  router.post('/api/automation/runs/:id/diff', async ({ params, body, res }) =>
    sendJson(res, 201, (await app.automationService.requestDiff(params.id, bodyField(body, 'wholeRun') === true))));
  router.post('/api/automation/tasks/:id/review/accept', async ({ params, res }) =>
    sendJson(res, 200, { run: (await app.automationService.reviewTask(params.id, 'accept')) }));
  router.post('/api/automation/tasks/:id/review/rework', async ({ params, body, res }) =>
    sendJson(res, 200, { run: (await app.automationService.reviewTask(params.id, 'rework', bodyField(body, 'feedback'))) }));
  router.get('/api/automation/host', async ({ res }) => sendJson(res, 200, (await app.automationService.projects.status())));
  router.get('/api/automation/queue', async ({ res }) => sendJson(res, 200, (await app.automationService.queue(false))));
  router.get('/api/automation/history', async ({ query, res }) => sendJson(res, 200, (await app.automationService.queue(true, query.get('taskId') ?? undefined))));
  router.post('/api/automation/runs/:id/cleanup', async ({ params, body, res }) => sendJson(res, 202, (await app.automationService.cleanup(params.id, bodyField(body, 'discard') === true))));
  router.post('/api/automation/runs/:id/delete', async ({ params, body, res }) => { await app.automationService.deleteRun(params.id, bodyField(body, 'force') === true); sendJson(res, 200, { ok: true }); });
  router.get('/api/automation/runs/archive', async ({ res }) => sendJson(res, 200, { runs: (await app.automationService.archive()) }));
  router.post('/api/automation/runs/:id/hide', async ({ params, res }) => { await app.automationService.hide(params.id); sendJson(res, 200, { ok: true }); });
  router.post('/api/automation/runs/:id/restore', async ({ params, res }) => { await app.automationService.restore(params.id); sendJson(res, 200, { ok: true }); });
  router.post('/api/automation/runs/:id/restart', async ({ params, res }) => sendJson(res, 201, { run: await app.automationService.restartWithPreflight(params.id) }));
  router.get('/api/automation/project-passport', async ({ res }) => sendJson(res, 200, { passport: (await app.automationService.projects.passport()) ?? null }));
  router.post('/api/automation/project-requests', async ({ body, res }) => {
    const input = body as ProjectInput;
    const request = input?.action === ProjectAction.RunScript
      ? (await app.automationService.requestProjectScript(input.path, input.script))
      : (await app.automationService.projects.enqueue(input));
    sendJson(res, 201, request);
  });
  router.get('/api/automation/project-requests/:id', async ({ params, res }) => sendJson(res, 200, (await app.automationService.projects.get(params.id))));
  router.get('/api/automation/catalog', ({ res }) => sendJson(res, 200, { roles: AGENT_ROLES, runners: RUNNER_IDS }));
  router.get('/api/automation/settings', async ({ res }) => sendJson(res, 200, (await app.automationService.settings())));
  router.get('/api/automation/project-team', async ({ res }) => sendJson(res, 200, (await app.automationService.projectTeam.read())));
  router.post('/api/automation/base-team', async ({body, res}) => sendJson(res, 200, (await app.automationService.publishTeam(bodyField(body, 'settings'), bodyField(body, 'revision')))));
  router.get('/api/automation/tasks/:id/team', async ({ params, res }) => sendJson(res, 200, (await app.automationService.taskTeam(params.id))));
  router.post('/api/automation/tasks/:id/team', async ({ params, body, res }) => sendJson(res, 200, (await app.automationService.taskTeam(params.id, body))));
  router.post('/api/automation/tasks/:id/team/reset', async ({ params, res }) => sendJson(res, 200, (await app.automationService.taskTeam(params.id, null))));
  router.post('/api/automation/settings', async ({ body, res }) => sendJson(res, 200, (await app.automationService.configure(body, bodyField(body, 'baseTeamRevision'), bodyField(body, 'adoptBaseTeam') === true))));
  router.get('/api/automation/runs', async ({ query, res }) => sendJson(res, 200, {
    runs: (await app.automationService.list(query.get('taskId') ?? undefined)), activeTaskIds: (await app.automationService.activeTaskIds()),
    tasks: (await app.taskService.listTasks({ limit: TASK_SELECTION_LIMIT })).map(({ id, title, status, hasPlan, openQuestionsCount, trustedExecution }) => ({ id, title, status, hasPlan, openQuestionsCount, trustedExecution: trustedExecution === true })),
  }));
  router.get('/api/automation/runs/:id', async ({ params, query, res }) => {
    const value = query.get('eventId');
    const eventId = value === null ? undefined : Number(value);
    if (value !== null && (!/^\d+$/.test(value) || !Number.isSafeInteger(eventId) || eventId! <= 0))
      throw new TrackerError('VALIDATION_FAILED', 'Некорректный ID события.');
    sendJson(res, 200, (await app.automationService.detail(params.id, eventId)));
  });
  router.get('/api/automation/runs/:id/log', ({ params, res }) => new RunLogDownload(app.automationService).send(params.id, res));
  router.get('/api/automation/runs/:id/decision-diff', async ({ params, res }) => sendJson(res, 200, (await app.automationService.decisionDiff(params.id))));
  router.post('/api/automation/runs', async ({ body, res }) => sendJson(res, 201, { run: await app.automationService.enqueueWithPreflight(requireBodyField<string>(body, 'taskId'), bodyField(body, 'settings'), false) }));
  router.post('/api/automation/batch', async ({ body, res }) => sendJson(res, 201, { runs: await app.automationService.enqueueBatchWithPreflight(bodyField(body, 'taskIds'), bodyField(body, 'settings'), bodyField(body, 'requestId')) }));
  router.post('/api/automation/runs/:id/cancel', async ({ params, res }) => { await app.automationService.cancel(params.id); sendJson(res, 200, { ok: true }); });
  router.post('/api/automation/runs/:id/budget', async ({ params, body, res }) => sendJson(res, 200, { run: (await app.automationService.extendBudget(params.id, body)) }));
  router.post('/api/automation/runs/:id/dequeue', async ({ params, res }) => { await app.automationService.dequeue(params.id); sendJson(res, 200, { ok: true }); });
  router.post('/api/automation/runs/:id/resume', async ({ params, body, res }) => sendJson(res, 200, { run: (await app.automationService.resume(params.id, bodyField(body, 'replacementProfileId'), bodyField(body, 'replacementModel'), false, bodyField(body, 'refreshChecks') === true, bodyField(body, 'retryCurrent') === true)) }));
  router.post('/api/automation/runs/:id/fix/diagnose', async ({ params, res }) => sendJson(res, 200, { fix: await app.automationService.diagnoseFix(params.id) }));
  router.post('/api/automation/runs/:id/fix/apply', async ({ params, res }) => sendJson(res, 200, { run: await app.automationService.applyFix(params.id) }));
  router.post('/api/automation/runs/:id/fix/discard', async ({ params, res }) => sendJson(res, 200, { run: await app.automationService.discardFix(params.id) }));
  router.get('/api/automation/safety/status', async ({ res }) => sendJson(res, 200, (await app.automationService.autonomySafetyStatus())));
  router.post('/api/automation/safety/reset', async ({ res }) => sendJson(res, 200, (await app.automationService.resetCircuitBreaker())));
  router.post('/api/automation/safety/watchdog', async ({ res }) => sendJson(res, 200, (await app.automationService.runWatchdog())));
  router.post('/api/automation/launch-preflight', async ({ body, res }) =>
    sendJson(res, 200, await app.automationService.launchPreflight(requireBodyField<string>(body, 'taskId'), bodyField(body, 'settings'))));
  router.get('/api/automation/preflight', async ({ query, res }) => sendJson(res, 200, await app.automationService.preflight(query.get('runId') ?? undefined)));
  router.get('/api/automation/skills/metrics', async ({ res }) => sendJson(res, 200, await app.automationService.skillMetrics()));
  router.get('/api/automation/mcp/metrics', async ({ res }) => sendJson(res, 200, await app.automationService.mcpMetrics()));
}
