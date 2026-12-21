import type { AppContainer } from '../../bootstrap/container.js';
import type { Router } from '../router.js';
import { sendJson } from '../router.js';
import { PyramidService } from '../../services/pyramid-service.js';
import { PyramidGenerationService } from '../../services/pyramid-generation-service.js';
import type {
  AnswerPyramidQuestionsInput,
  CreatePyramidBlockInput,
  CreatePyramidLayerInput,
  PyramidGenerationBrief,
  ReplacePyramidInput,
  UpdatePyramidBlockInput,
  UpdatePyramidLayerInput,
  UpdatePyramidMetaInput,
} from '../../../../shared/roadmap-pyramid.js';

function resolveWorkspaceName(reqHeader: string | string[] | undefined, queryWorkspace: string | null): string {
  if (typeof reqHeader === 'string' && reqHeader.trim()) return reqHeader.trim();
  if (queryWorkspace && queryWorkspace.trim()) return queryWorkspace.trim();
  return 'default';
}

export function registerRoadmapRoutes(router: Router, app: AppContainer): void {
  router.get('/api/roadmap/pyramid', async ({ req, res, query }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 200, await service.getRoadmap(ws));
  });

  router.post('/api/roadmap/pyramid/replace', async ({ req, res, query, body }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 200, await service.replacePyramid(ws, (body ?? {}) as ReplacePyramidInput));
  });

  router.patch('/api/roadmap/pyramid/meta', async ({ req, res, query, body }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 200, await service.updateMeta(ws, (body ?? {}) as UpdatePyramidMetaInput));
  });

  router.post('/api/roadmap/pyramid/layers', async ({ req, res, query, body }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 201, await service.createLayer(ws, (body ?? {}) as CreatePyramidLayerInput));
  });

  router.patch('/api/roadmap/pyramid/layers/:id', async ({ req, res, query, params, body }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 200, await service.updateLayer(ws, params.id, (body ?? {}) as UpdatePyramidLayerInput));
  });

  router.delete('/api/roadmap/pyramid/layers/:id', async ({ req, res, query, params }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 200, await service.deleteLayer(ws, params.id));
  });

  router.post('/api/roadmap/pyramid/blocks', async ({ req, res, query, body }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 201, await service.createBlock(ws, (body ?? {}) as CreatePyramidBlockInput));
  });

  router.patch('/api/roadmap/pyramid/blocks/:id', async ({ req, res, query, params, body }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 200, await service.updateBlock(ws, params.id, (body ?? {}) as UpdatePyramidBlockInput));
  });

  router.delete('/api/roadmap/pyramid/blocks/:id', async ({ req, res, query, params }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 200, await service.deleteBlock(ws, params.id));
  });

  router.post('/api/roadmap/pyramid/reset', async ({ req, res, query }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 200, await service.resetPyramid(ws));
  });

  router.get('/api/roadmap/pyramid/generation', async ({ req, res, query }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const gen = new PyramidGenerationService(app);
    sendJson(res, 200, await gen.getStatus(ws));
  });

  router.post('/api/roadmap/pyramid/generate', async ({ req, res, query, body }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const gen = new PyramidGenerationService(app);
    sendJson(res, 202, await gen.startGeneration(ws, (body ?? {}) as PyramidGenerationBrief));
  });

  router.post('/api/roadmap/pyramid/generation/answer', async ({ req, res, query, body }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const gen = new PyramidGenerationService(app);
    sendJson(res, 200, await gen.answerQuestions(ws, (body ?? {}) as AnswerPyramidQuestionsInput));
  });

  router.post('/api/roadmap/pyramid/generation/apply', async ({ req, res, query, body }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const taskId = typeof (body as { taskId?: unknown } | undefined)?.taskId === 'string'
      ? (body as { taskId: string }).taskId
      : undefined;
    const gen = new PyramidGenerationService(app);
    sendJson(res, 200, await gen.applyFromTask(ws, taskId));
  });
}
