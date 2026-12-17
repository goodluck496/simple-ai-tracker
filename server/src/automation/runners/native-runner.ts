import fs from 'node:fs/promises';
import path from 'node:path';
import { RunnerId, READ_ONLY_AGENT_ROLES, type AgentJob, type AgentRunner, type McpCallRecord, type RunnerResult } from '../../../../shared/automation/contracts.js';
import { ProcessExecutor, ProcessExecutionError } from './process-executor.js';
import { detectQuotaExhausted, TerminalAgentError } from './terminal-agent-error.js';
import { McpCallCollector } from './mcp-call-collector.js';
import { NativeUsageStream, UsageParser } from './usage-parser.js';
import { CompactProgress } from '../../../../shared/automation/compact-progress.js';
import { AGENT_TRACKER_READ_TOOLS, AGENT_TRACKER_SERVER } from '../../../../shared/automation/tracker-access.js';
import { TaskEnvironment } from './task-environment.js';
import { outcomeSchema } from '../../../../shared/automation/outcome-schema.js';
import { NativeExecutable } from './native-executable.js';
import { DshCli } from './dsh-cli.js';
import { AntigravityResult } from './antigravity-result.js';
import { WorktreePermissions } from './worktree-permissions.js';
import { AntigravityStream } from './antigravity-stream.js';
import { StageNotes } from '../../../../shared/automation/stage-note.js';
import { openCodeOutcome } from './opencode-outcome.js';
import { usesStoredMcpToken } from '../mcp-worker-secrets.js';
import { openNativeProjectMcp } from './native-project-mcp.js';
import { bridgedMcpRunners, configureNativeProjectMcp } from './native-project-mcp-config.js';
import { mcpCredential } from './mcp-transport.js';

interface Envelope { thread_id?: string; sessionID?: string; type?: string; is_error?: boolean; result?: string; response?: string; status?: string; session_id?: string; conversation_id?: string; item?: { type?: string; text?: string }; part?: { type?: string; text?: string }; }
const NATIVE_SUCCESS_STATUSES = new Set(['SUCCESS', 'success']);

export class NativeAgentRunner implements AgentRunner {
  public constructor(public readonly id: RunnerId, private readonly executor = new ProcessExecutor(),
    private readonly worktreePermissions: Pick<WorktreePermissions, 'verify'> = new WorktreePermissions()) {}
  public async run(job: AgentJob, onProgress: (text: string) => void, { audit = false } = {}): Promise<RunnerResult> {
    const resume = !audit && job.sessionId ? StageNotes.session(job.sessionId) : undefined;
    if (this.id === RunnerId.Antigravity && !audit) {
      await this.worktreePermissions.verify(job);
      if (!job.readOnly) onProgress('Antigravity: YOLO включён для проверенной отдельной worktree.\n');
    }
    const promptDir = path.join(job.cwd, '.sat');
    await fs.mkdir(promptDir, { recursive: true });
    const promptFile = path.join(promptDir, 'instructions.md');
    await fs.writeFile(promptFile, job.prompt, 'utf8');
    const brief = 'Read .sat/instructions.md and execute that task. Return only the requested JSON outcome.';
    let command = ''; let args: string[] = []; let stdin: string | undefined; let trailing: string | undefined;
    const model = job.profile.model;
    const schemaPath = path.join(promptDir, 'outcome-schema.json');
    if (this.id === RunnerId.Codex || this.id === RunnerId.Antigravity) await fs.writeFile(schemaPath, JSON.stringify(outcomeSchema(job.requireCodeMap)), 'utf8');
    switch (this.id) {
      case RunnerId.Codex:
        command = NativeExecutable.codex(job.connection?.nativeCommand);
        args = ['exec', '--json', '--output-schema', schemaPath, '--sandbox', audit || job.readOnly ? 'read-only' : 'workspace-write',
          '--model', model, '-c', 'tool_output_token_limit=800'];
        if (audit) args.push('--skip-git-repo-check');
        else args.push('-c', `mcp_servers.${AGENT_TRACKER_SERVER}.enabled_tools=${JSON.stringify(AGENT_TRACKER_READ_TOOLS)}`,
          '-c', `mcp_servers.${AGENT_TRACKER_SERVER}.default_tools_approval_mode="auto"`);
        if (!resume) args.push('-');
        stdin = job.prompt;
        break;
      case RunnerId.ClaudeCode:
        command = 'claude';
        args = ['-p', '--output-format', 'json', '--model', model];
        if (resume) args.push('--resume', resume);
        if (audit || job.readOnly) args.push('--permission-mode', 'plan');
        else if (resume) args.push('--permission-mode', 'default');
        stdin = job.prompt;
        break;
      case RunnerId.OpenCode:
        command = RunnerId.OpenCode;
        args = ['run', '--format', 'json', '--model', model, ...(resume ? ['--session', resume] : []), brief
          + ' Send it as the final assistant message, never in a file. Required fields: verdict (pass, changes_requested, questions or blocked) and summary (string).'];
        break;
      case RunnerId.DeepSeekHarness: {
        // The CLI may live outside PATH (bundled desktop runtime, explicit path);
        // the task text stays trailing so MCP launcher flags precede it.
        const launcher = DshCli.resolve();
        command = launcher.command;
        args = [...launcher.prefixArgs, '--profile', job.profile.nativeProfile!];
        trailing = brief;
        break;
      }
      case RunnerId.Antigravity: {
        command = NativeExecutable.antigravity();
        args = ['--add-dir', job.cwd, ...(audit || job.readOnly ? [] : ['--dangerously-skip-permissions']), '--output-format', 'stream-json', '--json-schema', schemaPath, '--model', model,
          '--print-timeout', job.trustedExecution ? '0' : `${job.settings.timeoutMinutes}m`];
        if (resume) args.push('--conversation', resume);
        args.push('-p', job.sessionId ? brief + ' Continue the saved stage only. Re-read current instructions, partialCheckpoint and .sat/stage-context.json currentNote: recovered progress and repository files may have changed. Do not repeat completed research.' : brief);
        break;
      }
      case RunnerId.Custom: {
        command = job.profile.command!;
        const values: Record<string, string> = { promptFile, model, cwd: job.cwd, role: audit ? 'stage-audit' : job.profile.role, provider: job.connection.id };
        args = (job.profile.args ?? []).map((argument) => argument.replace(/\{(\w+)\}/g, (_, key: string) => {
          if (!(key in values)) throw new Error(`Unknown runner placeholder: ${key}`);
          return values[key];
        }));
        break;
      }
      default: throw new Error(`Not a native runner: ${this.id}`);
    }
    if (this.id === RunnerId.Codex) {
      if (!audit) {
        // Match the host worker's transport instead of inheriting an account-wide
        // tracker configuration which may point to a different store/runtime.
        const trackerCommand = process.env.SAT_MCP_COMMAND ?? process.execPath;
        const trackerArgs: unknown = JSON.parse(process.env.SAT_MCP_ARGS ?? JSON.stringify([path.resolve('dist/server/mcp.mjs')]));
        if (!Array.isArray(trackerArgs) || !trackerArgs.every(arg => typeof arg === 'string')) throw new Error('SAT_MCP_ARGS must be a JSON string array.');
        const trackerEnv: Record<string, string> = { SAT_WORKSPACE: process.env.SAT_WORKSPACE ?? 'default' };
        for (const key of ['SAT_HOME', 'SAT_DB_PATH', 'SAT_BACKUP_ENABLED']) {
          const value = process.env[key]; if (value !== undefined) trackerEnv[key] = value;
        }
        args.push('-c', `mcp_servers.${AGENT_TRACKER_SERVER}.command=${JSON.stringify(trackerCommand)}`,
          '-c', `mcp_servers.${AGENT_TRACKER_SERVER}.args=${JSON.stringify(trackerArgs)}`,
          '-c', `mcp_servers.${AGENT_TRACKER_SERVER}.env={${Object.entries(trackerEnv).map(([key, value]) => `${JSON.stringify(key)}=${JSON.stringify(value)}`).join(',')}}`,
          '-c', `mcp_servers.${AGENT_TRACKER_SERVER}.enabled=true`);
      }
      // Task context is already supplied by the worker. Do not inherit unrelated
      // account-wide servers (and their large tool descriptions) in every role.
      const inventory = await this.executor.run({ command: command, args: ['mcp', 'list', '--json'], cwd: job.cwd,
        env: TaskEnvironment.forCli(), signal: job.signal, maxOutputChars: 100000 });
      let servers: { name: string; enabled?: boolean; transport?: { type?: string; command?: string; url?: string } }[];
      try {
        const parsed: unknown = JSON.parse(inventory);
        if (!Array.isArray(parsed) || parsed.some(server => !server || typeof server.name !== 'string' || !/^[\w-]+$/.test(server.name))) throw new Error();
        servers = parsed;
      } catch { throw new Error('Cannot inspect Codex MCP configuration; refusing an uncontrolled nested-agent context.'); }
      let indexed = false;
      try { indexed = (await fs.stat(path.join(job.cwd, '.codegraph'))).isDirectory(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (!audit && indexed) {
        const graph = servers.find(s => s.name === 'codegraph');
        if (graph?.transport?.type && graph.transport.type !== 'stdio') throw new Error('Worktree CodeGraph requires a local stdio connection.');
        const executable = NativeExecutable.codegraphMcp(job.cwd);
        args.push('-c', `mcp_servers.codegraph.command=${JSON.stringify(executable.command)}`, '-c', `mcp_servers.codegraph.args=${JSON.stringify(executable.args)}`,
          '-c', 'mcp_servers.codegraph.enabled=true', '-c', 'mcp_servers.codegraph.enabled_tools=["codegraph_explore"]', '-c', 'mcp_servers.codegraph.default_tools_approval_mode="auto"');
      }
      const projectServers = audit ? [] : job.projectMcp ?? [];
      for (const server of projectServers) {
        const inherited = servers.find(s => s.name === server.name);
        if (server.url !== undefined) {
          if (inherited) throw new Error('Use a distinct project MCP name to avoid inheriting account credentials: ' + server.name);
          const key = 'mcp_servers.' + server.name;
          if (!server.queryToken && !usesStoredMcpToken(server)) args.push('-c', key + '.url=' + JSON.stringify(server.url));
          args.push('-c', key + '.enabled_tools=' + JSON.stringify(server.tools),
            '-c', key + '.default_tools_approval_mode="auto"', '-c', key + '.enabled=true');
          if (!server.queryToken && !usesStoredMcpToken(server) && server.bearerTokenEnvVar) args.push('-c', key + '.bearer_token_env_var=' + JSON.stringify(server.bearerTokenEnvVar));
          continue;
        }
        if (inherited && inherited.transport?.type !== 'stdio') throw new Error('Project MCP name conflicts with a non-stdio account server: ' + server.name);
        args.push('-c', `mcp_servers.${server.name}.command=${JSON.stringify(server.command)}`,
          '-c', `mcp_servers.${server.name}.args=${JSON.stringify(server.args)}`,
          '-c', `mcp_servers.${server.name}.cwd=${JSON.stringify(job.cwd)}`,
          '-c', `mcp_servers.${server.name}.env_vars=${JSON.stringify(server.envVars)}`,
          '-c', `mcp_servers.${server.name}.enabled_tools=${JSON.stringify(server.tools)}`,
          '-c', `mcp_servers.${server.name}.default_tools_approval_mode="auto"`,
          '-c', `mcp_servers.${server.name}.enabled=true`);
      }
      const retainedServers = audit ? [] : [AGENT_TRACKER_SERVER, ...projectServers.map(server => server.name)];
      if (!audit && indexed) retainedServers.push('codegraph');
      for (const server of servers) if (server.enabled !== false && !retainedServers.includes(server.name)) {
        // Desktop-injected servers may not exist in config.toml. An enabled-only
        // override would create a transport-less entry and make Codex refuse startup.
        if (server.transport?.type === 'stdio' && server.transport.command) args.push('-c', `mcp_servers.${server.name}.command=${JSON.stringify(server.transport.command)}`);
        if (server.transport?.type === 'streamable_http' && server.transport.url) args.push('-c', `mcp_servers.${server.name}.url=${JSON.stringify(server.transport.url)}`);
        args.push('-c', `mcp_servers.${server.name}.enabled=false`);
      }
    }
    if (!audit && this.id !== RunnerId.Custom) args.push(...(job.profile.args ?? []));
    const toolIds = new Set<string>();
    let toolThresholdReported = false;
    const nativeStop = new AbortController();
    let nativeError: string | undefined;
    let sessionId: string | undefined;
    const rememberSession = (event: Envelope) => {
      if (audit || !event || typeof event !== 'object') return;
      const candidate = this.id === RunnerId.Codex ? (event.type === 'thread.started' ? event.thread_id : undefined)
        : this.id === RunnerId.ClaudeCode ? event.session_id
        : this.id === RunnerId.OpenCode ? event.sessionID ?? event.session_id : undefined;
      if (!candidate || candidate === sessionId) return;
      if ((resume && candidate !== resume) || (sessionId && candidate !== sessionId)) {
        nativeError = this.id + ': CLI вернул другую сессию. Продолжение остановлено.';
        nativeStop.abort();
        return;
      }
      try { sessionId = StageNotes.session(candidate); }
      catch { nativeError = this.id + ': некорректный идентификатор сессии.'; nativeStop.abort(); return; }
      job.onSession?.(sessionId);
    };
    const antigravity = this.id === RunnerId.Antigravity ? new AntigravityStream(onProgress, job.onUsage, id => {
      if (job.sessionId && id !== job.sessionId) { nativeError = 'Antigravity resumed a different conversation; refusing a silent restart.'; nativeStop.abort(); return; }
      job.onSession?.(id);
    }, count => {
      if (!job.trustedExecution && job.maxToolCalls && count > job.maxToolCalls && !nativeError) {
        nativeError = `Antigravity остановлен: превышен предел ${job.maxToolCalls} наблюдаемых вызовов инструментов. Последний checkpoint и worktree сохранены; автоматического повтора нет.`;
        onProgress(nativeError + '\n'); nativeStop.abort();
      }
    }, job.sessionId ? job.sessionUsage : undefined) : undefined;
    const meter = new NativeUsageStream(this.id, sample => job.onUsage?.(sample, { terminal: true }), (value) => {
      if (antigravity) { antigravity.record(value); return; }
      rememberSession(value as Envelope);
      for (const line of CompactProgress.record(value)) onProgress(line + '\n');
      const record = value as { type?: string; item?: { id?: string; type?: string } };
      if (!job.trustedExecution && job.maxToolCalls && record.item?.id && ['command_execution', 'mcp_tool_call', 'web_search', 'file_change'].includes(record.item.type ?? '')) {
        toolIds.add(record.item.id);
        const softMaxToolCalls = job.softMaxToolCalls ?? job.maxToolCalls;
        if (toolIds.size > softMaxToolCalls && !toolThresholdReported) {
          toolThresholdReported = true;
          onProgress(`Предупреждение: выполнено более ${softMaxToolCalls} действий (мягкий лимит). Перейдите к финализации: `
            + `завершите текущую проверку и сохраните результат. Жёсткий предел — ${job.maxToolCalls} действий.\n`);
        }
      }
    });
    let raw: string; let diagnosticTail = '';
    const collectedMcpCalls: McpCallRecord[] = [];
    let bridge: Awaited<ReturnType<typeof openNativeProjectMcp>> | undefined;
    let mcpConfig: Awaited<ReturnType<typeof configureNativeProjectMcp>> | undefined;
    try {
      if (this.id === RunnerId.DeepSeekHarness) {
        // Preflight proves the profile composes with the headless bundle and reports the model
        // that really runs. When the role declares provider+model, an overlay pins it, so the
        // declared model wins over the profile and over the global $DSH_HOME patch.
        const launcher = DshCli.resolve();
        const nativeProfile = job.profile.nativeProfile!;
        let profile = await DshCli.inspect(launcher, nativeProfile, this.executor);
        const overlay = DshCli.modelMatches(job.profile, profile) ? undefined : DshCli.modelOverlay(job.profile);
        if (overlay) {
          const overlayPath = path.join(job.cwd, '.sat', 'dsh-model.patch.yml');
          await fs.mkdir(path.dirname(overlayPath), { recursive: true });
          await fs.writeFile(overlayPath, overlay, 'utf8');
          args.push('--patch', overlayPath);
          profile = await DshCli.inspect(launcher, nativeProfile, this.executor, process.env, { patch: overlayPath });
        }
        const mismatch = DshCli.modelMismatch({ ...job.profile, nativeProfile }, profile);
        if (mismatch) throw new TerminalAgentError(mismatch);
        const catalogProblem = DshCli.catalogProblem(job.profile, profile.providers ?? []);
        if (catalogProblem) throw new TerminalAgentError(catalogProblem);
        const capabilities = await DshCli.capabilities(launcher, nativeProfile, this.executor);
        const mode = job.readOnly || READ_ONLY_AGENT_ROLES.includes(job.profile.role) ? 'read-only' : 'workspace-write';
        if (capabilities.permissionMode) args.push('--permission-mode', mode);
        if (capabilities.approvalPolicy) args.push('--approval-policy', 'never');
        if (capabilities.addDir) args.push('--add-dir', job.cwd);
        onProgress('DeepSeek Harness: ' + launcher.entry + ' (' + launcher.source + '), профиль '
          + nativeProfile + ', модель профиля ' + (profile.provider ?? 'не задана') + '/' + (profile.model ?? 'не задана')
          + (overlay ? ' (закреплена оверлеем роли)' : '')
          + (capabilities.permissionMode ? ', режим ' + mode : ', режим доступа задаёт профиль') + '.\n');
      }
      if (!audit && job.projectMcp?.length && bridgedMcpRunners.has(this.id)) {
        bridge = await openNativeProjectMcp(job);
        mcpConfig = await configureNativeProjectMcp(this.id, job, bridge.urls, args, this.executor);
      }
      if (!audit && this.id === RunnerId.Codex) {
        const queryServers = job.projectMcp?.filter(server => server.url !== undefined && (server.queryToken || usesStoredMcpToken(server)));
        if (queryServers?.length) {
          bridge = await openNativeProjectMcp({ ...job, projectMcp: queryServers });
          for (const [name, url] of Object.entries(bridge.urls)) {
            args.push('-c', 'mcp_servers.' + name + '.url=' + JSON.stringify(url));
          }
        }
      }
      // --sandbox belongs to exec, so keep all parent options before the resume subcommand.
      if (this.id === RunnerId.Codex && resume) args.push('resume', resume, '-');
      if (trailing !== undefined) args.push(trailing);
      const cliExtras: Record<string, string> = {};
      const dshHome = process.env.DSH_HOME?.trim();
      if (this.id === RunnerId.DeepSeekHarness && dshHome) cliExtras.DSH_HOME = dshHome;
      if (this.id === RunnerId.Codex) {
        // The CLI is spawned without a shell, so shell aliases (e.g. `subcodex`) never apply.
        // Corporate proxy access is configured on the worker and forwarded to Codex only.
        for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']) {
          const value = process.env[key] ?? process.env[key.toLowerCase()];
          if (value !== undefined) cliExtras[key] = value;
        }
      }
      const credentialEnv = job.connection?.credentialEnv;
      if (credentialEnv) {
        const secret = TaskEnvironment.readCredential(credentialEnv);
        if (secret !== undefined) cliExtras[credentialEnv] = secret;
      }
      if (!audit && this.id === RunnerId.Codex && job.projectMcp?.length) {
        for (const server of job.projectMcp) {
          if (server.url !== undefined) {
            if (!server.queryToken && !usesStoredMcpToken(server) && server.bearerTokenEnvVar) {
              const token = mcpCredential(server, server.bearerTokenEnvVar);
              if (token !== undefined) cliExtras[server.bearerTokenEnvVar] = token;
            }
          } else {
            for (const key of server.envVars) {
              const value = mcpCredential(server, key);
              if (value !== undefined) cliExtras[key] = value;
            }
          }
        }
      }
      if (mcpConfig?.env?.OPENCODE_PASSWORD) {
        cliExtras.OPENCODE_PASSWORD = mcpConfig.env.OPENCODE_PASSWORD;
      }
      const cliEnv = TaskEnvironment.extend(TaskEnvironment.forCli(), cliExtras);
      const mcpCollector = new McpCallCollector();
      raw = await this.executor.run({ command, args, cwd: job.cwd, stdin, env: cliEnv, signal: AbortSignal.any([job.signal, nativeStop.signal]), compactProgress: true,
      ...(this.id === RunnerId.OpenCode ? { progressIntervalMs: 60000, outputIdleWarningMs: 90000, outputIdleTimeoutMs: 600000 } : {}),
      onProgress, onStdout: (text) => { meter.push(text); mcpCollector.pushChunk(text); },
      onStderr: this.id === RunnerId.Antigravity ? text => { diagnosticTail = (diagnosticTail + text).slice(-8000); } : undefined });
      mcpCollector.flush();
      collectedMcpCalls.push(...mcpCollector.records); }
    catch (error) {
      if (nativeError) throw new TerminalAgentError(nativeError);
      if (this.id === RunnerId.Antigravity && error instanceof ProcessExecutionError
        && /invalid model selection/i.test(error.stderr)) {
        throw new TerminalAgentError(`Antigravity отклонил модель «${model}». Выберите доступную модель в настройках профиля запуска.`);
      }
      const errText = error instanceof ProcessExecutionError
        ? `${error.message}\n${error.stderr}\n${diagnosticTail}`
        : `${error instanceof Error ? error.message : String(error)}\n${diagnosticTail}`;
      const quota = detectQuotaExhausted(errText);
      if (quota.matched) {
        const suffix = quota.resetsIn ? ` Сброс через ${quota.resetsIn}.` : '';
        throw new TerminalAgentError(`Исчерпана квота провайдера (${this.id}).${suffix} Повтор отменён.`);
      }
      throw error;
    }
    finally {
      meter.finish();
      try { await mcpConfig?.close(); }
      finally { await bridge?.close(); }
    }
    if (nativeError) throw new TerminalAgentError(nativeError);
    // Some executors and formatted JSON outputs provide only the final complete document.
    if (!meter.usage) {
      try { const usage = UsageParser.native(this.id, JSON.parse(raw)); if (usage) { meter.usage = usage; job.onUsage?.(usage); } }
      catch { /* JSONL is consumed by the stream parser. */ }
    }
    if (this.id === RunnerId.Custom) return { text: raw.trim(), ...(collectedMcpCalls.length ? { mcpCalls: collectedMcpCalls } : {}) };
    if (this.id === RunnerId.Antigravity) return { ...AntigravityResult.parse(antigravity?.result ?? raw, diagnosticTail, onProgress), usage: antigravity?.usage ?? meter.usage, ...(collectedMcpCalls.length ? { mcpCalls: collectedMcpCalls } : {}) };
    let answer = '';
    const records: string[] = [];
    try { JSON.parse(raw); records.push(raw); } catch { records.push(...raw.split(/\r?\n/)); }
    for (const line of records) {
      let envelope: Envelope;
      try { envelope = JSON.parse(line) as Envelope; } catch { continue; }
      if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) continue;
      if (envelope.is_error || envelope.type === 'turn.failed' || (envelope.status && !NATIVE_SUCCESS_STATUSES.has(envelope.status)))
        throw new Error(`Native agent failed: ${CompactProgress.record(envelope).join('\n') || CompactProgress.diagnostics(`Error: ${envelope.result ?? envelope.response ?? 'CLI failure'}`)}`);
      rememberSession(envelope);
      if (nativeError) throw new TerminalAgentError(nativeError);
      if (typeof envelope.result === 'string') answer = envelope.result;
      if (typeof envelope.response === 'string') answer = envelope.response;
      if (envelope.item?.type === 'agent_message' && envelope.item.text) answer = envelope.item.text;
      if (envelope.type === 'text' && envelope.part?.text) answer += envelope.part.text;
    }
    // DeepSeek/custom profiles may use a different event envelope; preserve output for strict outcome parsing.
    if (resume && !sessionId) throw new TerminalAgentError(this.id + ': CLI не подтвердил продолжение сессии.');
    const finalText = answer || raw.trim();
    return { text: this.id === RunnerId.OpenCode ? openCodeOutcome(finalText) : finalText, sessionId, usage: meter.usage, ...(collectedMcpCalls.length ? { mcpCalls: collectedMcpCalls } : {}) };
  }
}
