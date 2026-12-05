import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { MCP_WORKER_TOKEN_ENV, type ProjectMcp } from '../../../../shared/automation/project-mcp.js';
import { TaskEnvironment } from './task-environment.js';

import { readMcpToken } from '../mcp-worker-secrets.js';

export function mcpCredential(server: ProjectMcp, name: string, source: NodeJS.ProcessEnv): string | undefined {
  return server.url !== undefined && name === MCP_WORKER_TOKEN_ENV ? source[name] ?? readMcpToken(server) : source[name];
}

export function bindProjectMcp(server: ProjectMcp, cwd: string): ProjectMcp {
  const environment = TaskEnvironment.create();
  const names = server.url !== undefined ? [server.bearerTokenEnvVar, server.queryToken?.envVar].filter(name => name !== undefined) : server.envVars;
  for (const key of names) if (!mcpCredential(server, key, environment)) {
    throw new Error(key === MCP_WORKER_TOKEN_ENV
      ? 'Введите токен для этого воркера в настройках MCP.'
      : 'Missing or host-reserved project MCP environment variable: ' + key);
  }
  if (server.url !== undefined) return server;
  const bind = (text: string) => text.replaceAll('{worktreeRoot}', cwd);
  return { ...server, command: bind(server.command), args: server.args.map(bind) };
}
export function projectMcpTransport(server: ProjectMcp, cwd: string) {
  const source = TaskEnvironment.create();
  if (server.url !== undefined) {
    const token = server.bearerTokenEnvVar && mcpCredential(server, server.bearerTokenEnvVar, source);
    const url = new URL(server.url);
    if (server.queryToken) {
      const { parameter, envVar } = server.queryToken;
      const value = mcpCredential(server, envVar, source);
      if (!value) throw new Error('Missing project MCP environment variable: ' + envVar);
      url.searchParams.set(parameter, value);
    }
    return new StreamableHTTPClientTransport(url, {requestInit:{
      redirect: 'error', ...(token ? {headers:{Authorization:'Bearer ' + token}} : {}),
    }});
  }
  const env: Record<string,string> = {};
  for (const key of ['PATH','Path','SystemRoot','WINDIR','USERPROFILE','HOME','TEMP','TMP','PORT', ...server.envVars]) {
    if (source[key] !== undefined) env[key] = source[key]!;
  }
  return new StdioClientTransport({command:server.command,args:server.args,cwd,env,stderr:'ignore'});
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
