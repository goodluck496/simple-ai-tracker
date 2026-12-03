import { existsSync } from 'node:fs';
import path from 'node:path';
import type { AgentRole } from '../../../shared/automation/contracts.js';
import type { ProjectMcp } from '../../../shared/automation/project-mcp.js';

export interface PreflightIssue {
  severity: 'error' | 'warning';
  code: 'MCP_COMMAND_MISSING' | 'MCP_ENV_MISSING' | 'MCP_URL_INVALID' | 'MCP_UNREACHABLE' | 'REPO_MISSING';
  target: string;
  message: string;
}

export interface PreflightReport {
  ok: boolean;
  checkedAt: string;
  checkedServers: number;
  issues: PreflightIssue[];
}

export interface PreflightOptions {
  mcpServers?: ProjectMcp[];
  role?: AgentRole;
  repositoryPath?: string;
  checkRepoPath?: boolean;
  probeHttp?: boolean;
  env?: NodeJS.ProcessEnv;
  probeUrl?: (url: string, timeoutMs: number) => Promise<boolean>;
  commandExists?: (command: string, env: NodeJS.ProcessEnv) => boolean;
}

function defaultCommandExists(command: string, env: NodeJS.ProcessEnv): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (path.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    return existsSync(trimmed);
  }
  const pathEnv = env.PATH ?? env.Path ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  for (const dir of dirs) {
    if (existsSync(path.join(dir, trimmed))) return true;
    for (const ext of exts) {
      if (ext && existsSync(path.join(dir, `${trimmed}${ext.toLowerCase()}`))) return true;
      if (ext && existsSync(path.join(dir, `${trimmed}${ext.toUpperCase()}`))) return true;
    }
  }
  return false;
}

async function defaultProbeUrl(url: string, timeoutMs: number): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'HEAD', signal: controller.signal });
    return res.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Preflight checker verifying MCP server availability, required env vars and workspace path
 * before launching an agent stage, avoiding wasted tokens on broken environments.
 */
export class PreflightChecker {
  public static async check(options: PreflightOptions): Promise<PreflightReport> {
    const env = options.env ?? process.env;
    const issues: PreflightIssue[] = [];
    const cmdExists = options.commandExists ?? defaultCommandExists;
    const probeUrl = options.probeUrl ?? defaultProbeUrl;

    if (options.checkRepoPath && options.repositoryPath && !existsSync(options.repositoryPath)) {
      issues.push({
        severity: 'error',
        code: 'REPO_MISSING',
        target: options.repositoryPath,
        message: `Директория репозитория не найдена: ${options.repositoryPath}`,
      });
    }

    const applicable = (options.mcpServers ?? []).filter(
      server => !options.role || !server.roles?.length || server.roles.includes(options.role),
    );

    for (const server of applicable) {
      if (server.url !== undefined) {
        if (!URL.canParse(server.url)) {
          issues.push({
            severity: 'error',
            code: 'MCP_URL_INVALID',
            target: server.name,
            message: `MCP «${server.name}»: некорректный URL (${server.url}).`,
          });
          continue;
        }
        if (server.bearerTokenEnvVar && !env[server.bearerTokenEnvVar]) {
          issues.push({
            severity: 'warning',
            code: 'MCP_ENV_MISSING',
            target: server.name,
            message: `MCP «${server.name}»: не задана переменная окружения ${server.bearerTokenEnvVar}.`,
          });
        }
        if (options.probeHttp !== false) {
          const reachable = await probeUrl(server.url, 1500);
          if (!reachable) {
            issues.push({
              severity: 'error',
              code: 'MCP_UNREACHABLE',
              target: server.name,
              message: `MCP «${server.name}» недоступен по адресу ${server.url}.`,
            });
          }
        }
      } else {
        if (!cmdExists(server.command, env)) {
          issues.push({
            severity: 'error',
            code: 'MCP_COMMAND_MISSING',
            target: server.name,
            message: `MCP «${server.name}»: исполняемый файл «${server.command}» не найден в PATH.`,
          });
        }
        for (const envVar of server.envVars ?? []) {
          if (!env[envVar]) {
            issues.push({
              severity: 'warning',
              code: 'MCP_ENV_MISSING',
              target: server.name,
              message: `MCP «${server.name}»: не задана переменная окружения ${envVar}.`,
            });
          }
        }
      }
    }

    return {
      ok: !issues.some(i => i.severity === 'error'),
      checkedAt: new Date().toISOString(),
      checkedServers: applicable.length,
      issues,
    };
  }
}
