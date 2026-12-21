import path from 'node:path';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { MCP_WORKER_TOKEN_ENV, mcpHeaderEnvNames, resolveMcpHeaders, type ProjectMcp } from '../../../../shared/automation/project-mcp.js';
import { ExecutionScope } from './execution-scope.js';
import { TaskEnvironment } from './task-environment.js';
import { readMcpSecret } from '../mcp-worker-secrets.js';

export function mcpCredential(server: ProjectMcp, name: string, source?: NodeJS.ProcessEnv): string | undefined {
  if (!name || TaskEnvironment.isHostReserved(name)) return undefined;
  if (source === undefined) {
    const scoped = ExecutionScope.current?.mcpCredentials?.[name];
    if (scoped !== undefined) return scoped;
  }
  const value = TaskEnvironment.readCredential(name, source);
  const isStored = server.url !== undefined
    && (name === MCP_WORKER_TOKEN_ENV || Boolean(server.storedSecrets?.includes(name)));
  if (!isStored) return value;
  return readMcpSecret(server, name) ?? value;
}

export function bindProjectMcp(server: ProjectMcp, cwd: string): ProjectMcp {
  const names = server.url !== undefined
    ? [...new Set([server.bearerTokenEnvVar, server.queryToken?.envVar, ...mcpHeaderEnvNames(server)].filter((name): name is string => name !== undefined))]
    : server.envVars;
  for (const key of names) {
    if (!mcpCredential(server, key)) {
      throw new Error(key === MCP_WORKER_TOKEN_ENV
        ? 'Введите токен для этого воркера в настройках MCP.'
        : server.url !== undefined && server.storedSecrets?.includes(key)
          ? 'Введите секрет ' + key + ' для этого воркера в настройках MCP.'
          : 'Missing or host-reserved project MCP environment variable: ' + key);
    }
  }
  if (server.url !== undefined) return server;
  const bind = (text: string) => text.replaceAll('{worktreeRoot}', cwd);
  return { ...server, command: bind(server.command), args: server.args.map(bind) };
}

export function projectMcpTransport(server: ProjectMcp, cwd: string) {
  if (server.url !== undefined) {
    const headers = resolveMcpHeaders(server, name => mcpCredential(server, name));
    const url = new URL(server.url);
    if (server.queryToken) {
      const { parameter, envVar } = server.queryToken;
      const value = mcpCredential(server, envVar);
      if (!value) throw new Error('Missing project MCP environment variable: ' + envVar);
      url.searchParams.set(parameter, value);
    }
    return new StreamableHTTPClientTransport(url, {
      requestInit: {
        redirect: 'error',
        ...(Object.keys(headers).length ? { headers } : {}),
      },
    });
  }
  const additions: Record<string, string> = {};
  for (const key of server.envVars) {
    const value = mcpCredential(server, key);
    if (value !== undefined) additions[key] = value;
  }
  const base = TaskEnvironment.forCommand(server.command);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(TaskEnvironment.extend(base, additions))) {
    if (value !== undefined) env[key] = value;
  }
  // Let npx/pnpx MCP launchers reuse the host's npm cache instead of redownloading packages
  // into a fresh empty worktree cache on every run.
  if (/^(?:npx|pnpx)(?:\.cmd|\.exe)?$/i.test(path.basename(server.command)) && additions.npm_config_cache === undefined) {
    delete env.npm_config_cache;
  }
  return new StdioClientTransport({ command: server.command, args: server.args, cwd, env, stderr: 'ignore' });
}

export async function listProjectMcpTools(client: Client, signal?: AbortSignal): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const result = await client.listTools(cursor ? { cursor } : {}, { signal });
    tools.push(...result.tools);
    cursor = result.nextCursor;
    if (!cursor) return tools;
  }
  throw new Error('MCP tool inventory exceeds the page limit.');
}
