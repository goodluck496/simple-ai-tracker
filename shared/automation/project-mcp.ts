import { AGENT_ROLES, RunnerId, type AgentRole } from './contracts.js';

export const MCP_WORKER_TOKEN_ENV = 'SAT_MCP_STORED_TOKEN';

interface McpOptions { name: string; tools: string[]; roles?: AgentRole[]; required?: boolean; probeResourceUri?: string; }
export type ProjectMcp = McpOptions & (
  {command:string; args:string[]; envVars:string[]; url?:never} |
  {url:string; bearerTokenEnvVar?:string; queryToken?: { parameter: string; envVar: string }; command?:never}
);

export function mcpSecretBinding(server: ProjectMcp): string {
  return JSON.stringify([server.name, server.url, server.url !== undefined ? server.queryToken?.parameter ?? '' : '']);
}

/** Settings and repository manifests share the same connection format. */
export function validMcp(value: unknown): value is ProjectMcp {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const list = (x: unknown): x is string[] => Array.isArray(x) && x.every(item => typeof item === 'string');
  const envName = (name: unknown) => typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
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
      /^[A-Za-z0-9_.~-]+$/.test(queryToken.parameter) && envName(queryToken.envVar) &&
      Object.keys(queryToken).length === 2
    );
    return validQueryToken && !url.username && !url.password && !url.hash && !url.search &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) &&
      (v.bearerTokenEnvVar === undefined || envName(v.bearerTokenEnvVar)) &&
      Object.keys(v).every(key => [...keys,'url','bearerTokenEnvVar','queryToken'].includes(key));
  }
  return typeof v.command === 'string' && !!v.command.trim() && list(v.args) && list(v.envVars) && v.envVars.every(envName)
    && Object.keys(v).every(key => [...keys,'command','args','envVars'].includes(key));
}

export function supportsProjectMcp(runner: RunnerId): boolean {
  return runner === RunnerId.Codex || runner === RunnerId.ModelApi || runner === RunnerId.Antigravity
    || runner === RunnerId.OpenCode || runner === RunnerId.DeepSeekHarness;
}
