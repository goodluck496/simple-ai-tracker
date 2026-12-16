import type { AppContainer } from '../../bootstrap/container.js';
import type { Router } from '../router.js';
import { sendJson } from '../router.js';
import { PyramidService } from '../../services/pyramid-service.js';
import type {
  CreatePyramidBlockInput,
  CreatePyramidLayerInput,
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
  router.get('/api/roadmap/pyramid', ({ req, res, query }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 200, service.getRoadmap(ws));
  });

  router.patch('/api/roadmap/pyramid/meta', ({ req, res, query, body }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 200, service.updateMeta(ws, (body ?? {}) as UpdatePyramidMetaInput));
  });

  router.post('/api/roadmap/pyramid/layers', ({ req, res, query, body }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 201, service.createLayer(ws, (body ?? {}) as CreatePyramidLayerInput));
  });

  router.patch('/api/roadmap/pyramid/layers/:id', ({ req, res, query, params, body }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 200, service.updateLayer(ws, params.id, (body ?? {}) as UpdatePyramidLayerInput));
  });

  router.delete('/api/roadmap/pyramid/layers/:id', ({ req, res, query, params }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 200, service.deleteLayer(ws, params.id));
  });

  router.post('/api/roadmap/pyramid/blocks', ({ req, res, query, body }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 201, service.createBlock(ws, (body ?? {}) as CreatePyramidBlockInput));
  });

  router.patch('/api/roadmap/pyramid/blocks/:id', ({ req, res, query, params, body }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 200, service.updateBlock(ws, params.id, (body ?? {}) as UpdatePyramidBlockInput));
  });

  router.delete('/api/roadmap/pyramid/blocks/:id', ({ req, res, query, params }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const service = new PyramidService(app.db);
    sendJson(res, 200, service.deleteBlock(ws, params.id));
  });

  router.post('/api/roadmap/pyramid/seed', ({ req, res, query, body }) => {
    const ws = resolveWorkspaceName(req.headers['x-tracker-workspace'], query.get('workspace'));
    const template = (body as { template?: 'sat' | 'blank' } | undefined)?.template === 'blank' ? 'blank' : 'sat';
    const service = new PyramidService(app.db);
    sendJson(res, 200, service.seedTemplate(ws, template));
  });
}
