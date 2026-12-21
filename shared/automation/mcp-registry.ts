import {
  MCP_MAX_ENV_NAME_LENGTH,
  MCP_MAX_HEADER_NAME_LENGTH,
  MCP_MAX_HEADER_VALUE_LENGTH,
  MCP_MAX_HEADERS,
  MCP_RESERVED_HEADERS,
  MCP_WORKER_TOKEN_ENV,
  validMcp,
  type McpHeader,
  type ProjectMcp,
} from './project-mcp.js';

export interface RegistryHeader {
  name: string;
  value?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  description?: string;
}

export interface RegistryRemote {
  type: string;
  url: string;
  headers?: RegistryHeader[];
}

export interface RegistryServer {
  name: string;
  description?: string;
  repository?: { url?: string };
  remotes?: RegistryRemote[];
}

export type HttpProjectMcp = Extract<ProjectMcp, { url: string }>;

export interface RegistryConnection {
  connection: HttpProjectMcp;
  requiredSecrets: string[];
}

export interface RegistryEntry {
  name: string;
  description?: string;
  source?: string;
  connection?: HttpProjectMcp;
  requiredSecrets: string[];
  unsupportedReason?: string;
}

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SENSITIVE_HEADER_RE = /(authorization|api[-_]?key|token|secret|cookie|password|credential)/i;
const CONTROL_CHAR_RE = /[\x00-\x08\x0A-\x1F\x7F]/;
const PREFIX_PLACEHOLDER_RE = /^([^{}\r\n]+)\{[^{}\r\n]+\}$/;

function deriveEnvName(serverName: string, headerName: string, used: Set<string>): string {
  const serverPart = serverName.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();
  const headerPart = headerName.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();
  let base = [serverPart, headerPart].filter(Boolean).join('_') || 'MCP_SECRET';
  if (!/^[A-Z_]/.test(base)) base = 'MCP_' + base;
  if (base === MCP_WORKER_TOKEN_ENV) base = base + '_VALUE';
  base = base.slice(0, MCP_MAX_ENV_NAME_LENGTH - 6);
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate) || candidate === MCP_WORKER_TOKEN_ENV) {
    candidate = `${base}_${suffix++}`;
  }
  used.add(candidate);
  return candidate;
}

export function registryConnection(server: RegistryServer): RegistryConnection | undefined {
  const rawSegment = (server.name.split('/').pop() || '').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '');
  const initialName = /^[a-z]/i.test(rawSegment) ? rawSegment : 'mcp-' + (rawSegment || 'server');
  const name = ['codegraph', 'simple-ai-tracker'].includes(initialName) ? 'mcp-' + initialName : initialName;

  for (const remote of server.remotes ?? []) {
    if (remote.type !== 'streamable-http' || !remote.url.startsWith('https://') || /[{}]/.test(remote.url)) continue;

    const seenHeaders = new Set<string>();
    const usedEnvNames = new Set<string>();
    const headers: McpHeader[] = [];
    const requiredSecrets: string[] = [];
    let remoteValid = true;

    for (const header of remote.headers ?? []) {
      const headerName = typeof header.name === 'string' ? header.name.trim() : '';
      if (!headerName || headerName.length > MCP_MAX_HEADER_NAME_LENGTH || !HEADER_NAME_RE.test(headerName)) {
        if (header.isRequired !== false) { remoteValid = false; break; }
        continue;
      }
      const lower = headerName.toLowerCase();
      if (MCP_RESERVED_HEADERS.has(lower)) {
        if (header.isRequired !== false) { remoteValid = false; break; }
        continue;
      }
      if (seenHeaders.has(lower)) continue;
      if (headers.length >= MCP_MAX_HEADERS) {
        if (header.isRequired !== false) { remoteValid = false; break; }
        break;
      }

      const rawValue = typeof header.value === 'string' ? header.value.trim() : '';
      const hasPlaceholder = /[{}]/.test(rawValue);
      const sensitive = header.isSecret === true || SENSITIVE_HEADER_RE.test(headerName);
      const needsSecret = !rawValue || hasPlaceholder || sensitive || CONTROL_CHAR_RE.test(rawValue);

      if (needsSecret) {
        const envName = deriveEnvName(name, headerName, usedEnvNames);
        let templatedValue: string;
        if (lower === 'authorization' && (!rawValue || /^Bearer\b/i.test(rawValue))) {
          templatedValue = `Bearer {env:${envName}}`;
        } else if (rawValue && !CONTROL_CHAR_RE.test(rawValue) && PREFIX_PLACEHOLDER_RE.test(rawValue)) {
          const prefix = rawValue.match(PREFIX_PLACEHOLDER_RE)![1];
          templatedValue = `${prefix}{env:${envName}}`;
        } else {
          templatedValue = `{env:${envName}}`;
        }
        headers.push({ name: headerName, value: templatedValue });
        requiredSecrets.push(envName);
        seenHeaders.add(lower);
      } else if (rawValue.length <= MCP_MAX_HEADER_VALUE_LENGTH) {
        headers.push({ name: headerName, value: rawValue });
        seenHeaders.add(lower);
      }
    }

    if (!remoteValid) continue;
    const connection: HttpProjectMcp = {
      name,
      url: remote.url,
      tools: [],
      roles: [],
      ...(headers.length ? { headers } : {}),
    };
    if (validMcp(connection)) {
      return { connection, requiredSecrets };
    }
  }
  return undefined;
}

export function registryEntry(server: RegistryServer): RegistryEntry {
  const source = server.repository?.url?.startsWith('https://') ? server.repository.url : undefined;
  const mapped = registryConnection(server);
  if (mapped) {
    return {
      name: server.name,
      description: server.description,
      source,
      connection: mapped.connection,
      requiredSecrets: mapped.requiredSecrets,
    };
  }
  const hasTemplatedUrl = (server.remotes ?? []).some(
    remote => remote.type === 'streamable-http' && remote.url.startsWith('https://') && /[{}]/.test(remote.url),
  );
  return {
    name: server.name,
    description: server.description,
    source,
    requiredSecrets: [],
    unsupportedReason: hasTemplatedUrl
      ? 'URL сервера содержит шаблонные параметры — укажите адрес вручную.'
      : 'Требуется ручная настройка подключения.',
  };
}
