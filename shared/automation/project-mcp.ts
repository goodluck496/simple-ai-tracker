import { AGENT_ROLES, RunnerId, type AgentRole } from './contracts.js';

export const MCP_WORKER_TOKEN_ENV = 'SAT_MCP_STORED_TOKEN';
export const MCP_MAX_HEADERS = 32;
export const MCP_MAX_HEADER_NAME_LENGTH = 128;
export const MCP_MAX_HEADER_VALUE_LENGTH = 4096;
export const MCP_MAX_STORED_SECRETS = 32;
export const MCP_MAX_ENV_NAME_LENGTH = 128;

export const MCP_RESERVED_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-connection',
  'upgrade',
  'te',
  'trailer',
  'content-type',
  'mcp-session-id',
]);

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x08\x0A-\x1F\x7F]/;
const HEADER_TEMPLATE_TOKEN_PATTERN = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;

export interface McpHeader {
  name: string;
  value: string;
}

interface McpOptions { name: string; tools: string[]; roles?: AgentRole[]; required?: boolean; probeResourceUri?: string; }
export type ProjectMcp = McpOptions & (
  {command:string; args:string[]; envVars:string[]; url?:never} |
  {
    url:string;
    bearerTokenEnvVar?:string;
    queryToken?: { parameter: string; envVar: string };
    headers?: McpHeader[];
    storedSecrets?: string[];
    command?:never;
  }
);

function isValidEnvName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= MCP_MAX_ENV_NAME_LENGTH && ENV_NAME_PATTERN.test(name);
}

function isValidHeaderTemplate(value: string): boolean {
  let index = 0;
  while (index < value.length) {
    const open = value.indexOf('{', index);
    const close = value.indexOf('}', index);
    if (close !== -1 && (open === -1 || close < open)) return false;
    if (open === -1) break;
    if (close === -1) return false;
    const nextOpen = value.indexOf('{', open + 1);
    if (nextOpen !== -1 && nextOpen < close) return false;
    const token = value.slice(open + 1, close);
    if (!token.startsWith('env:')) return false;
    if (!isValidEnvName(token.slice(4))) return false;
    index = close + 1;
  }
  return true;
}

export function mcpTemplateEnvNames(value: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const match of value.matchAll(HEADER_TEMPLATE_TOKEN_PATTERN)) {
    const name = match[1];
    if (name.length <= MCP_MAX_ENV_NAME_LENGTH && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

export function mcpHeaderEnvNames(server: ProjectMcp): string[] {
  if (server.url === undefined || !server.headers?.length) return [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const header of server.headers) {
    for (const name of mcpTemplateEnvNames(header.value)) {
      if (!seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }
  }
  return names;
}

export function usesWorkerStoredSecrets(server: ProjectMcp): boolean {
  if (server.url === undefined) return false;
  return server.bearerTokenEnvVar === MCP_WORKER_TOKEN_ENV
    || server.queryToken?.envVar === MCP_WORKER_TOKEN_ENV
    || (server.storedSecrets?.length ?? 0) > 0
    || mcpHeaderEnvNames(server).includes(MCP_WORKER_TOKEN_ENV);
}

export function needsMcpBridge(server: ProjectMcp): boolean {
  if (server.url === undefined) return false;
  return Boolean(server.queryToken)
    || (server.headers?.length ?? 0) > 0
    || usesWorkerStoredSecrets(server);
}

export function resolveMcpHeaderValue(value: string, lookup: (name: string) => string | undefined): string {
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new Error('Invalid control characters in MCP header template.');
  }
  if (!isValidHeaderTemplate(value)) {
    throw new Error('Invalid MCP header template syntax.');
  }
  const envNames = mcpTemplateEnvNames(value);
  if (!envNames.length) return value;

  const missing: string[] = [];
  const resolved = new Map<string, string>();
  for (const name of envNames) {
    const raw = lookup(name);
    if (!raw) {
      missing.push(name);
      continue;
    }
    if (CONTROL_CHAR_PATTERN.test(raw)) {
      throw new Error(`Invalid control characters in MCP header environment variable: ${name}`);
    }
    resolved.set(name, raw);
  }
  if (missing.length) {
    throw new Error(`Missing MCP header environment variables: ${missing.join(', ')}`);
  }
  return value.replace(HEADER_TEMPLATE_TOKEN_PATTERN, (_, name: string) => resolved.get(name)!);
}

export function resolveMcpHeaders(
  server: ProjectMcp,
  lookup: (name: string) => string | undefined,
): Record<string, string> {
  if (server.url === undefined) return {};
  const headers = server.headers ?? [];
  const seen = new Set<string>();
  const requiredEnvNames: string[] = [];
  const requiredEnvSet = new Set<string>();
  const addEnvName = (name: string) => {
    if (!requiredEnvSet.has(name)) {
      requiredEnvSet.add(name);
      requiredEnvNames.push(name);
    }
  };

  if (server.bearerTokenEnvVar) {
    seen.add('authorization');
    addEnvName(server.bearerTokenEnvVar);
  }

  for (const header of headers) {
    const lower = header.name.toLowerCase();
    if (seen.has(lower)) {
      throw new Error(`Duplicate MCP HTTP header: ${header.name}`);
    }
    seen.add(lower);
    if (CONTROL_CHAR_PATTERN.test(header.value)) {
      throw new Error(`Invalid control characters in MCP header template: ${header.name}`);
    }
    if (!isValidHeaderTemplate(header.value)) {
      throw new Error(`Invalid MCP header template syntax: ${header.name}`);
    }
    for (const name of mcpTemplateEnvNames(header.value)) addEnvName(name);
  }

  const missing: string[] = [];
  const resolved = new Map<string, string>();
  for (const name of requiredEnvNames) {
    const raw = lookup(name);
    if (!raw) {
      missing.push(name);
      continue;
    }
    if (CONTROL_CHAR_PATTERN.test(raw)) {
      throw new Error(`Invalid control characters in MCP header environment variable: ${name}`);
    }
    resolved.set(name, raw);
  }
  if (missing.length) {
    throw new Error(`Missing MCP header environment variables: ${missing.join(', ')}`);
  }

  const result: Record<string, string> = {};
  if (server.bearerTokenEnvVar) {
    result.Authorization = 'Bearer ' + resolved.get(server.bearerTokenEnvVar)!;
  }
  for (const header of headers) {
    result[header.name] = header.value.replace(HEADER_TEMPLATE_TOKEN_PATTERN, (_, name: string) => resolved.get(name)!);
  }
  return result;
}

export function mcpSecretBinding(server: ProjectMcp): string {
  return JSON.stringify([server.name, server.url, server.url !== undefined ? server.queryToken?.parameter ?? '' : '']);
}

function validHeaders(raw: unknown, hasBearerToken: boolean): boolean {
  if (raw === undefined) return true;
  if (!Array.isArray(raw) || raw.length > MCP_MAX_HEADERS) return false;
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const record = item as Record<string, unknown>;
    const itemKeys = Object.keys(record);
    if (itemKeys.length !== 2 || !('name' in record) || !('value' in record)) return false;
    const { name, value } = record;
    if (typeof name !== 'string' || !name.length || name.length > MCP_MAX_HEADER_NAME_LENGTH || !HEADER_NAME_PATTERN.test(name)) {
      return false;
    }
    const lower = name.toLowerCase();
    if (MCP_RESERVED_HEADERS.has(lower) || seen.has(lower)) return false;
    if (hasBearerToken && lower === 'authorization') return false;
    seen.add(lower);
    if (typeof value !== 'string' || !value.trim() || value.length > MCP_MAX_HEADER_VALUE_LENGTH
      || CONTROL_CHAR_PATTERN.test(value) || !isValidHeaderTemplate(value)) {
      return false;
    }
  }
  return true;
}

function validStoredSecrets(raw: unknown): boolean {
  if (raw === undefined) return true;
  if (!Array.isArray(raw) || raw.length > MCP_MAX_STORED_SECRETS) return false;
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isValidEnvName(item) || seen.has(item)) return false;
    seen.add(item);
  }
  return true;
}

/** Settings and repository manifests share the same connection format. */
export function validMcp(value: unknown): value is ProjectMcp {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const list = (x: unknown): x is string[] => Array.isArray(x) && x.every(item => typeof item === 'string');
  if (typeof v.name !== 'string' || !/^[a-zA-Z][\w-]*$/.test(v.name) || ['codegraph','simple-ai-tracker'].includes(v.name)
    || !list(v.tools) || !v.tools.every(tool => !!tool.trim())
    || (v.roles !== undefined && (!list(v.roles) || !v.roles.every(role => AGENT_ROLES.includes(role as AgentRole))))) return false;
  if (v.required !== undefined && typeof v.required !== 'boolean') return false;
  if (v.probeResourceUri !== undefined && (typeof v.probeResourceUri !== 'string'
    || v.probeResourceUri.length > 2048 || !URL.canParse(v.probeResourceUri))) return false;
  const keys = ['name','tools','roles','required','probeResourceUri'];
  if (v.url !== undefined) {
    if (typeof v.url !== 'string' || !URL.canParse(v.url)) return false;
    const url = new URL(v.url);
    const queryToken = v.queryToken as Record<string, unknown> | undefined;
    const validQueryToken = queryToken === undefined || (
      !!queryToken && typeof queryToken.parameter === 'string' &&
      /^[A-Za-z0-9_.~-]+$/.test(queryToken.parameter) && isValidEnvName(queryToken.envVar) &&
      Object.keys(queryToken).length === 2
    );
    return validQueryToken && !url.username && !url.password && !url.hash && !url.search &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) &&
      (v.bearerTokenEnvVar === undefined || isValidEnvName(v.bearerTokenEnvVar)) &&
      validHeaders(v.headers, v.bearerTokenEnvVar !== undefined) &&
      validStoredSecrets(v.storedSecrets) &&
      Object.keys(v).every(key => [...keys,'url','bearerTokenEnvVar','queryToken','headers','storedSecrets'].includes(key));
  }
  return typeof v.command === 'string' && !!v.command.trim() && list(v.args) && list(v.envVars) && v.envVars.every(isValidEnvName)
    && Object.keys(v).every(key => [...keys,'command','args','envVars'].includes(key));
}

export function supportsProjectMcp(runner: RunnerId): boolean {
  return runner === RunnerId.Codex || runner === RunnerId.ModelApi || runner === RunnerId.Antigravity
    || runner === RunnerId.OpenCode || runner === RunnerId.DeepSeekHarness;
}
