import type { GoogleAuth } from './google-auth.js';
import http from 'node:http';
import type { AppContainer } from '../bootstrap/container.js';
import { Router, sendJson } from './router.js';
import { StaticFileServer } from './static-files.js';
import { registerTaskRoutes } from './routes/tasks.routes.js';
import { registerTagRoutes } from './routes/tags.routes.js';
import { registerSystemRoutes } from './routes/system.routes.js';
import { registerAdminRoutes } from './routes/admin.routes.js';
import { registerImageRoutes } from './routes/images.routes.js';
import { registerWorkspaceRoutes } from './routes/workspace.routes.js';
import { registerAutomationRoutes } from './routes/automation.routes.js';
import { registerRoadmapRoutes } from './routes/roadmap.routes.js';

export interface ApiServerOptions {
  readonly cors?: boolean;
  readonly auth?: GoogleAuth;
}

/**
 * HTTP-сервер: REST API карточек + раздача собранного веб-клиента.
 * API и UI живут на одном порту — трекер остаётся единым приложением.
 */
export function createApiServer(app: AppContainer, options: ApiServerOptions = {}): http.Server {
  const router = new Router();
  registerSystemRoutes(router, app);
  registerTaskRoutes(router, app);
  registerTagRoutes(router, app);
  registerAdminRoutes(router, app);
  registerImageRoutes(router, app);
  registerWorkspaceRoutes(router, app, app.workspaceManager);
  registerAutomationRoutes(router, app);
  registerRoadmapRoutes(router, app);

  const staticServer = new StaticFileServer(app.config.webDistDir);
  const cors = options.auth?.enabled ? false : options.cors ?? true;
  const prefix = options.auth?.basePath.replace(/\/$/, '') ?? '';

  /**
   * Сервер понимает запросы и с префиксом base path (прямой доступ к порту),
   * и без него (nginx в prod срезает /tracker/ перед проксированием).
   */
  const resolveUrl = (req: http.IncomingMessage): URL => {
    const target = new URL(req.url ?? '/', 'http://localhost');
    if (prefix && (target.pathname === prefix || target.pathname.startsWith(prefix + '/'))) {
      target.pathname = target.pathname.slice(prefix.length) || '/';
    }
    return target;
  };

  const dispatch = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> => {
    if (cors) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Tracker-Workspace');
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
    }

    if (url.pathname.startsWith('/api/')) {
      const workspace = url.pathname.startsWith('/api/workspaces') ? 'default'
        : req.headers['x-tracker-workspace'] ?? url.searchParams.get('workspace') ?? 'default';
      if (typeof workspace !== 'string') {
        sendJson(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'Invalid workspace header.' } });
        return;
      }
      try {
        const handled = await app.workspaceManager.within(workspace, () => router.handle(req, res, url));
        if (!handled) {
          sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `Маршрут ${url.pathname} не найден.` } });
        }
      } catch (error) {
        sendJson(res, 404, { error: { code: 'WORKSPACE_NOT_FOUND', message: error instanceof Error ? error.message : String(error) } });
      }
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      staticServer.serve(req, res, url.pathname, options.auth?.basePath);
      return;
    }

    sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: `${req.method} не поддерживается.` } });
  };
  return http.createServer(async (req, res) => {
    let url: URL;
    try { url = resolveUrl(req); }
    catch { sendJson(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'Invalid request URL.' } }); return; }
    if (req.method === 'GET' && url.pathname === '/healthz') {
      const ready = staticServer.available;
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, ready ? 200 : 503, { app: 'simple-ai-tracker', status: ready ? 'ok' : 'ui_missing' });
      return;
    }
    if (!options.auth) { await dispatch(req, res, url); return; }
    void options.auth.handle(req, res, url).then(async handled => { if (!handled) await dispatch(req, res, url); }).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: { code: 'INTERNAL', message: 'Request failed.' } });
      else res.end();
    });
  });
}
