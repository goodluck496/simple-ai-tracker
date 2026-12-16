import './env.js';
import { createContainer } from './container.js';
import { TrackerMcpServer } from '../mcp/server.js';

/**
 * Точка входа MCP-сервера (stdio).
 * stdout принадлежит протоколу — все логи идут в stderr.
 */
const app = await createContainer();

const server = new TrackerMcpServer(app);
await server.serve();

app.logger.info('MCP-сервер Simple AI Tracker запущен на stdio', { db: app.config.dbPath });

const shutdown = async (signal: string): Promise<void> => {
  app.logger.info('Завершение MCP-сервера', { signal });
  try {
    await app.close();
  } catch {}
  process.exit(0);
};

process.on('SIGINT', async () => await shutdown('SIGINT'));
process.on('SIGTERM', async () => await shutdown('SIGTERM'));
process.on('SIGHUP', async () => await shutdown('SIGHUP'));

process.stdin.on('close', async () => await shutdown('stdin_close'));
process.stdin.on('end', async () => await shutdown('stdin_end'));
process.stdout.on('error', async (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') await shutdown('EPIPE');
});
