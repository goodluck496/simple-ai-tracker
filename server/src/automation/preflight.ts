import { mcpCredential } from './runners/mcp-transport.js';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { AgentProfile, AgentRole, CheckCommand } from '../../../shared/automation/contracts.js';
import { MCP_WORKER_TOKEN_ENV, mcpHeaderEnvNames, type ProjectMcp } from '../../../shared/automation/project-mcp.js';

export interface PreflightIssue {
  severity: 'error' | 'warning';
  code:
    | 'MCP_COMMAND_MISSING'
    | 'MCP_ENV_MISSING'
    | 'MCP_URL_INVALID'
    | 'MCP_UNREACHABLE'
    | 'REPO_MISSING'
    | 'MODEL_DEPRECATED'
    | 'LOW_TOOL_LIMIT'
    | 'RISKY_POST_OP';
  target: string;
  message: string;
}

export interface PreflightReport {
  ok: boolean;
  checkedAt: string;
  checkedServers: number;
  issues: PreflightIssue[];
  mcpSelection?: {
    stage: number;
    role: AgentRole;
    servers: { name: string; tools: string[]; reason: string; mandatory?: boolean }[];
    modelResult?: string;
  };
}

export interface PreflightOptions {
  mcpServers?: ProjectMcp[];
  role?: AgentRole;
  includeOptional?: boolean;
  repositoryPath?: string;
  checkRepoPath?: boolean;
  probeHttp?: boolean;
  env?: NodeJS.ProcessEnv;
  probeUrl?: (url: string, timeoutMs: number) => Promise<boolean>;
  commandExists?: (command: string, env: NodeJS.ProcessEnv) => boolean;
  agents?: Pick<AgentProfile, 'id' | 'role' | 'runner' | 'model' | 'name'>[];
  doctorAgent?: Pick<AgentProfile, 'id' | 'role' | 'runner' | 'model'>;
  maxStageToolCalls?: number;
  postOperations?: CheckCommand[];
}

const DEPRECATED_AGY_MODELS: Record<string, string> = {
  'gemini-3.8-flash-low': 'gemini-4-hydrogen-low',
  'gemini-3.8-flash-medium': 'gemini-4-hydrogen-medium',
  'gemini-3.8-flash-high': 'gemini-4-hydrogen-high',
  'gemini-4-argon-low': 'gemini-4-carbon-low',
  'gemini-4-argon-medium': 'gemini-4-carbon-medium',
  'gemini-4-argon-high': 'gemini-4-carbon-high',
};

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

    const applicable = (options.mcpServers ?? []).filter(server =>
      (options.includeOptional || server.required !== false)
      && (!options.role || !server.roles || server.roles.includes(options.role)),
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
        const requiredEnvNames = [...new Set([
          server.bearerTokenEnvVar,
          server.queryToken?.envVar,
          ...mcpHeaderEnvNames(server),
          ...(server.storedSecrets ?? []),
        ].filter((name): name is string => Boolean(name)))];
        for (const name of requiredEnvNames) {
          if (mcpCredential(server, name, env)) continue;
          const isStored = name === MCP_WORKER_TOKEN_ENV || Boolean(server.storedSecrets?.includes(name));
          issues.push({
            severity: 'warning',
            code: 'MCP_ENV_MISSING',
            target: server.name,
            message: isStored
              ? `MCP «${server.name}»: не задан секрет воркера ${name}.`
              : `MCP «${server.name}»: не задана переменная окружения ${name}.`,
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

    const allAgents = [
      ...(options.agents ?? []),
      ...(options.doctorAgent ? [options.doctorAgent] : []),
    ];
    for (const agent of allAgents) {
      if (agent.runner !== 'antigravity') continue;
      const model = (agent.model ?? '').trim();
      if (!model) {
        issues.push({
          severity: 'warning',
          code: 'MODEL_DEPRECATED',
          target: `${agent.role}`,
          message: `Роль «${agent.role}» (antigravity): не выбрана модель.`,
        });
      } else if (DEPRECATED_AGY_MODELS[model]) {
        issues.push({
          severity: 'error',
          code: 'MODEL_DEPRECATED',
          target: `${agent.role}`,
          message: `Роль «${agent.role}»: устаревшая модель agy.exe «${model}» → замените на «${DEPRECATED_AGY_MODELS[model]}».`,
        });
      }
    }

    if (typeof options.maxStageToolCalls === 'number' && options.maxStageToolCalls > 0 && options.maxStageToolCalls < 40) {
      issues.push({
        severity: 'warning',
        code: 'LOW_TOOL_LIMIT',
        target: 'maxStageToolCalls',
        message: `Слишком низкий лимит вызовов инструментов на этап (${options.maxStageToolCalls}); рекомендуется 80–120.`,
      });
    }

    for (const op of options.postOperations ?? []) {
      const full = `${op.command} ${(op.args ?? []).join(' ')}`.trim();
      if (/docker:run|docker\s+compose\s+up/i.test(full)) {
        issues.push({
          severity: 'warning',
          code: 'RISKY_POST_OP',
          target: full,
          message: `Пост-операция «${full}» может перезапустить контейнер трекера во время работы воркера.`,
        });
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
