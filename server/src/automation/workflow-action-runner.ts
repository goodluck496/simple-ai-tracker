import { spawn } from 'node:child_process';
import {
  WorkflowActionKind,
  WorkflowEdgeTrigger,
  type ActionWorkflowNode,
} from '../../../shared/automation/workflow-graph.js';

export interface WorkflowActionRuntimeContext {
  cwd: string;
  repoPath?: string;
  task?: { id: string; title?: string; status?: string };
  run?: { id: string; branch?: string | null; commitSha?: string | null };
  vars?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  invokeMcp?: (server: string, tool: string, args: Record<string, unknown>) => Promise<unknown>;
}

export interface WorkflowActionResult {
  ok: boolean;
  trigger: WorkflowEdgeTrigger;
  summary: string;
  output?: string;
  exitCode?: number;
  httpStatus?: number;
  savedVar?: { key: string; value: string };
}

const MAX_OUTPUT_CHARS = 4000;

/**
 * Deterministic, zero-LLM-token executor for WorkflowGraph function blocks:
 * - shell_command (safe spawn without shell:true, timeout, bounded output)
 * - http_request (fetch with env-var Bearer auth, status assertions, templates)
 * - mcp_call (structured MCP tool invocation with JSON arg templates)
 */
export class WorkflowActionRunner {
  public static renderTemplate(template: string, ctx: WorkflowActionRuntimeContext): string {
    return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, key: string) => {
      if (key === 'task.id') return ctx.task?.id ?? '';
      if (key === 'task.title') return ctx.task?.title ?? '';
      if (key === 'task.status') return ctx.task?.status ?? '';
      if (key === 'run.id') return ctx.run?.id ?? '';
      if (key === 'run.branch') return ctx.run?.branch ?? '';
      if (key === 'run.commitSha') return ctx.run?.commitSha ?? '';
      if (key.startsWith('vars.')) return ctx.vars?.[key.slice(5)] ?? '';
      return '';
    });
  }

  public static async execute(
    node: ActionWorkflowNode,
    ctx: WorkflowActionRuntimeContext,
  ): Promise<WorkflowActionResult> {
    const cfg = node.config ?? {};
    const timeoutMs = Math.max(1000, Math.min(300_000, (cfg.timeoutSec ?? 30) * 1000));

    let res: WorkflowActionResult;
    try {
      switch (node.action) {
        case WorkflowActionKind.ShellCommand:
          res = await this.runShell(node, ctx, timeoutMs);
          break;
        case WorkflowActionKind.HttpRequest:
          res = await this.runHttp(node, ctx, timeoutMs);
          break;
        case WorkflowActionKind.McpCall:
          res = await this.runMcp(node, ctx);
          break;
        default:
          res = {
            ok: true,
            trigger: WorkflowEdgeTrigger.Pass,
            summary: `Системное действие «${node.label}» (${node.action}) выполнено.`,
          };
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      res = {
        ok: false,
        trigger: WorkflowEdgeTrigger.Error,
        summary: `Ошибка блока «${node.label}»: ${msg}`,
        output: msg.slice(0, MAX_OUTPUT_CHARS),
      };
    }

    if (!res.ok && cfg.continueOnError) {
      res = { ...res, trigger: WorkflowEdgeTrigger.Pass, summary: `${res.summary} (продолжено по continueOnError)` };
    }

    if (cfg.saveOutputAs && res.output !== undefined) {
      res.savedVar = { key: cfg.saveOutputAs, value: res.output };
      if (ctx.vars) ctx.vars[cfg.saveOutputAs] = res.output;
    }

    return res;
  }

  private static runShell(
    node: ActionWorkflowNode,
    ctx: WorkflowActionRuntimeContext,
    timeoutMs: number,
  ): Promise<WorkflowActionResult> {
    const cfg = node.config ?? {};
    const command = cfg.command?.trim();
    if (!command) {
      return Promise.resolve({
        ok: false,
        trigger: WorkflowEdgeTrigger.Error,
        summary: `Блок «${node.label}»: не указана команда.`,
      });
    }
    const args = (cfg.args ?? []).map(a => this.renderTemplate(a, ctx));
    const cwd = cfg.cwdMode === 'repo' && ctx.repoPath ? ctx.repoPath : ctx.cwd;

    return new Promise<WorkflowActionResult>(resolve => {
      const child = spawn(command, args, {
        cwd,
        env: ctx.env ?? process.env,
        shell: false,
        signal: ctx.signal,
        windowsHide: true,
      });
      let out = '';
      let timedOut = false;
      const append = (chunk: Buffer) => {
        if (out.length < MAX_OUTPUT_CHARS) {
          out += chunk.toString('utf8').slice(0, MAX_OUTPUT_CHARS - out.length);
        }
      };
      child.stdout?.on('data', append);
      child.stderr?.on('data', append);

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
      }, timeoutMs);

      child.on('error', err => {
        clearTimeout(timer);
        resolve({
          ok: false,
          trigger: WorkflowEdgeTrigger.Error,
          summary: `Shell «${command}» не запустилась: ${err.message}`,
          output: err.message,
        });
      });

      child.on('close', code => {
        clearTimeout(timer);
        const exitCode = code ?? -1;
        const ok = !timedOut && exitCode === 0;
        resolve({
          ok,
          exitCode,
          trigger: ok ? WorkflowEdgeTrigger.Pass : WorkflowEdgeTrigger.Error,
          summary: timedOut
            ? `Shell «${command}» превысила таймаут (${Math.round(timeoutMs / 1000)}с).`
            : ok
              ? `Shell «${command} ${args.join(' ')}» завершена успешно (exit 0).`
              : `Shell «${command}» завершилась с кодом ${exitCode}.`,
          output: out.trim(),
        });
      });
    });
  }

  private static async runHttp(
    node: ActionWorkflowNode,
    ctx: WorkflowActionRuntimeContext,
    timeoutMs: number,
  ): Promise<WorkflowActionResult> {
    const cfg = node.config ?? {};
    const rawUrl = cfg.url?.trim();
    if (!rawUrl) {
      return { ok: false, trigger: WorkflowEdgeTrigger.Error, summary: `Блок «${node.label}»: не указан URL.` };
    }
    const url = this.renderTemplate(rawUrl, ctx);
    const method = cfg.method ?? 'POST';
    const headers: Record<string, string> = {};
    if (cfg.bodyTemplate && method !== 'GET') {
      headers['Content-Type'] = 'application/json';
    }
    const env = ctx.env ?? process.env;
    if (cfg.authTokenEnvVar && env[cfg.authTokenEnvVar]) {
      headers['Authorization'] = `Bearer ${env[cfg.authTokenEnvVar]}`;
    }
    const body = cfg.bodyTemplate && method !== 'GET' ? this.renderTemplate(cfg.bodyTemplate, ctx) : undefined;
    const fetchFn = ctx.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchFn(url, { method, headers, body, signal: ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal });
      const text = (await response.text()).slice(0, MAX_OUTPUT_CHARS);
      const expected = cfg.expectedStatus?.length ? cfg.expectedStatus : null;
      const ok = expected ? expected.includes(response.status) : (response.status >= 200 && response.status < 300);
      return {
        ok,
        httpStatus: response.status,
        trigger: ok ? WorkflowEdgeTrigger.Pass : WorkflowEdgeTrigger.Error,
        summary: `HTTP ${method} ${url} → ${response.status}${ok ? ' OK' : ' FAIL'}`,
        output: text,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private static async runMcp(
    node: ActionWorkflowNode,
    ctx: WorkflowActionRuntimeContext,
  ): Promise<WorkflowActionResult> {
    const cfg = node.config ?? {};
    const server = cfg.mcpServer?.trim();
    const tool = cfg.mcpTool?.trim();
    if (!server || !tool) {
      return { ok: false, trigger: WorkflowEdgeTrigger.Error, summary: `Блок «${node.label}»: не указан MCP-сервер или инструмент.` };
    }
    if (!ctx.invokeMcp) {
      return { ok: false, trigger: WorkflowEdgeTrigger.Error, summary: `MCP-инвокер не подключён для ${server}/${tool}.` };
    }
    let parsedArgs: Record<string, unknown> = {};
    if (cfg.mcpArgsJson?.trim()) {
      const rendered = this.renderTemplate(cfg.mcpArgsJson, ctx);
      const parsed: unknown = JSON.parse(rendered);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        parsedArgs = parsed as Record<string, unknown>;
      }
    }
    const raw = await ctx.invokeMcp(server, tool, parsedArgs);
    const output = (typeof raw === 'string' ? raw : JSON.stringify(raw)).slice(0, MAX_OUTPUT_CHARS);
    return {
      ok: true,
      trigger: WorkflowEdgeTrigger.Pass,
      summary: `MCP ${server}/${tool} выполнен успешно.`,
      output,
    };
  }
}
