import { supportsProjectMcp } from '../../../../shared/automation/project-mcp.js';
import { TerminalAgentError } from './terminal-agent-error.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { bindProjectMcp, listProjectMcpTools, projectMcpTransport } from './mcp-transport.js';
import { validMcp } from '../../../../shared/automation/project-mcp.js';
import { RunnerId, type AgentJob } from '../../../../shared/automation/contracts.js';
import { SKILL_LIMITS, skillProvenance } from '../../../../shared/automation/skills.js';
import { validateSkillContent } from '../skill-library.js';
import { RunWorkspace } from '../worker/run-workspace.js';

type Server = NonNullable<AgentJob['projectMcp']>[number];
interface FileRule { path: string; roles?: string[]; }
interface Manifest { version: 1; instructions?: FileRule[]; skills?: FileRule[]; mcp?: (Server & { roles?: string[] })[]; }
const LIMIT = 48000;
const FULL_AGENT_INSTRUCTIONS = 'AGENT_INSTRUCTIONS.md';
const WORKER_AGENT_INSTRUCTIONS = 'AGENT_INSTRUCTIONS.worker.md';
const ROOT_FILES = ['AGENTS.md', FULL_AGENT_INSTRUCTIONS, 'CLAUDE.md'];
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(v => typeof v === 'string' && v.length > 0);

/** Load policy before a model call. Receipts contain identities, never file bodies or secrets. */
export class ProjectEnvironment {
  public constructor(private readonly probe: (server: Server, cwd: string, signal: AbortSignal) => Promise<unknown> = ProjectEnvironment.probe) {}
  public async prepare(job: AgentJob, progress: (text: string) => void): Promise<AgentJob> {
    const root = await fs.realpath(job.cwd);
    const safe = async (relative: string, base: string): Promise<string> => {
      if (!relative || path.isAbsolute(relative) || relative.includes('\\') || relative.split('/').includes('..')) throw new Error('Environment file must use a relative project path.');
      const target = await fs.realpath(path.join(base, relative));
      const resolved = path.relative(base, target);
      if (resolved.startsWith('..') || path.isAbsolute(resolved)) throw new Error('Environment file escapes worktree.');
      if (!(await fs.stat(target)).isFile()) throw new Error('Environment entry must be a file.');
      return target;
    };
    const read = async (relative: string, base = root) => {
      const target = await safe(relative, base);
      if ((await fs.stat(target)).size > LIMIT * 4) throw new Error('Environment file exceeds context limit: ' + relative);
      return fs.readFile(target, 'utf8');
    };
    let manifest: Manifest = { version: 1 };
    let manifestHash: string | undefined;
    try {
      await fs.lstat(path.join(root, 'docs/agent-environment.json'));
      const text = await read('docs/agent-environment.json'); manifestHash = digest(text);
      manifest = JSON.parse(text) as Manifest;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // A present profile with a missing target is an error, not an absent profile.
      try { await fs.lstat(path.join(root, 'docs/agent-environment.json')); throw new Error('Environment profile target is missing.'); }
      catch (check) { if ((check as NodeJS.ErrnoException).code !== 'ENOENT') throw check; }
    }
    if (!manifest || manifest.version !== 1 || Object.keys(manifest).some(k => !['version', 'instructions', 'skills', 'mcp'].includes(k))) throw new Error('Invalid environment profile version or field.');
    const selected = (rule: { roles?: string[] }) => !rule.roles || rule.roles.includes(job.profile.role);
    const explicitRules: FileRule[] = [];
    for (const key of ['instructions', 'skills'] as const) {
      const entries = manifest[key] ?? [];
      if (!Array.isArray(entries) || entries.length > 32) throw new Error('Invalid environment file list.');
      for (const entry of entries) {
        if (!entry || typeof entry.path !== 'string' || (entry.roles !== undefined && !strings(entry.roles)) || Object.keys(entry).some(k => !['path', 'roles'].includes(k))) throw new Error('Invalid environment file rule.');
        if (selected(entry)) explicitRules.push(entry);
      }
    }
    const explicitFullInstructionDirs = new Set<string>();
    for (const entry of explicitRules) {
      if (path.posix.basename(entry.path) === FULL_AGENT_INSTRUCTIONS) {
        explicitFullInstructionDirs.add(path.resolve(root, path.dirname(entry.path)));
      }
    }
    const rules = new Map<string, { file: string; base: string }>();
    const worktree = job.worktreeRoot ? await fs.realpath(job.worktreeRoot) : root;
    const relative = path.relative(worktree, root);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('Application directory escapes worktree.');
    const directories = [worktree];
    for (const part of relative.split(path.sep).filter(Boolean)) directories.push(path.join(directories.at(-1)!, part));
    for (const base of directories) for (const file of ROOT_FILES) {
      let candidate = file;
      if (file === FULL_AGENT_INSTRUCTIONS && !explicitFullInstructionDirs.has(path.resolve(base))) {
        try {
          await fs.lstat(path.join(base, WORKER_AGENT_INSTRUCTIONS));
          candidate = WORKER_AGENT_INSTRUCTIONS;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      const declared = path.relative(root, path.join(base, candidate)).split(path.sep).join('/');
      try { await fs.lstat(path.join(base, candidate)); rules.set(declared, { file: candidate, base }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    for (const entry of explicitRules) {
      const declared = path.relative(root, path.resolve(root, entry.path)).split(path.sep).join('/');
      rules.set(declared, { file: entry.path, base: root });
    }
    const receipts: { path: string; sha256: string; chars: number }[] = [];
    const texts: string[] = [];
    let total = 0;
    for (const [file, source] of rules) {
      const text = await read(source.file, source.base); total += text.length;
      if (total > LIMIT) throw new Error('Required project instructions exceed 48000 characters; select fewer skills. Nothing was truncated.');
      receipts.push({ path: file, sha256: digest(text), chars: text.length });
      texts.push('--- Project file: ' + file + ' ---\n' + text);
    }
    if (manifest.mcp !== undefined && !Array.isArray(manifest.mcp)) throw new Error('Invalid project MCP list.');
    const servers = [...(manifest.mcp ?? []), ...(job.settings?.mcpServers ?? [])];
    if (!Array.isArray(servers) || servers.length > 12) throw new Error('Invalid project MCP list.');
    const configured: Server[] = [];
    const names = new Set<string>();
    for (const server of servers) {
      if (!validMcp(server)) throw new Error('Invalid project MCP rule.');
      if (names.has(server.name)) throw new Error('Duplicate project MCP name in settings or manifest: ' + server.name);
      names.add(server.name);
      if (!selected(server)) continue;
      await job.waitForPreparation?.();
      try {
        if (!supportsProjectMcp(job.profile.runner)) {
          throw new TerminalAgentError('This runner does not support managed project MCP. No model was called.');
        }
        const bound = bindProjectMcp(server, root);
        await this.probe(bound, root, job.signal);
        configured.push(bound);
        progress('MCP preflight ' + server.name + ': initialize/listTools OK; tools=' + server.tools.join(', ') + '\n');
      } catch (error) {
        job.signal.throwIfAborted();
        if (server.required !== false) throw error;
        progress('Необязательный MCP ' + server.name + ' пропущен: подключение или инструменты недоступны.\n');
      }
    }
    await fs.mkdir(path.join(root, '.sat'), { recursive: true });
    await fs.writeFile(path.join(root, '.sat', 'environment-' + job.profile.role + '.json'),
      JSON.stringify({ role: job.profile.role, runner: job.profile.runner, manifestHash, files: receipts,
        mcp: configured.map(s => ({ name: s.name, tools: s.tools, status: 'ready' })), checkedAt: new Date().toISOString() }, null, 2), 'utf8');
    for (const file of receipts) progress('Project policy loaded: ' + file.path + ' sha256=' + file.sha256.slice(0, 12) + ' chars=' + file.chars + '\n');
    progress('Environment preflight OK: ' + receipts.length + ' files, ' + configured.length + ' project MCP; role=' + job.profile.role + '\n');
    let prompt = job.prompt + (texts.length ? '\nRequired project instructions (loaded by worker, do not reread unchanged files):\n' + texts.join('\n') : '');
    if (job.librarySkills?.length) {
      const available = [];
      const native = job.profile.runner !== RunnerId.ModelApi;
      const directory = native ? await RunWorkspace.localDirectory(root, '.sat/skills/' + job.profile.role) : undefined;
      for (const skill of job.librarySkills) {
        const { id, name, description, version, content } = skill;
        if (!/^[\w-]{1,80}$/.test(id) || !Number.isSafeInteger(version) || version < 1) throw new Error('Invalid library skill reference.');
        validateSkillContent(content);
        const provenance = skillProvenance(skill);
        const file = `${id}-v${version}.md`;
        if (directory) await RunWorkspace.atomicText(path.join(directory, file), content);
        const when = description.length > SKILL_LIMITS.promptDescription
          ? description.slice(0, SKILL_LIMITS.promptDescription - 1) + '…'
          : description;
        available.push({
          id, version, name, when,
          ...provenance,
          ...(directory ? { path: path.relative(root, path.join(directory, file)).split(path.sep).join('/') } : {}),
        });
      }
      prompt += '\nAvailable skills for this role. When a description applies, read the corresponding instruction once using '
        + (native ? 'its worktree path' : 'read_skill(id)') + ':\n' + JSON.stringify(available);
    }
    return { ...job, projectMcp: configured, prompt };
  }
  public static async probe(server: Server, cwd: string, signal: AbortSignal): Promise<string[]> {
    signal.throwIfAborted();
    const client = new Client({ name: 'sat-environment-preflight', version: '1' });
    const transport = projectMcpTransport(server, cwd);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => { void client.close(); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      const timeoutMs = server.url !== undefined ? 30000 : 60000;
      const available = await Promise.race([(async () => {
        await client.connect(transport);
        const tools = new Set((await listProjectMcpTools(client, signal)).map(tool => tool.name));
        for (const name of server.tools) if (!tools.has(name)) throw new Error('Required MCP tool unavailable: ' + name);
        if (server.probeResourceUri) {
          try { await client.readResource({ uri: server.probeResourceUri }, { signal }); }
          catch { throw new Error('Configured MCP resource is not readable.'); }
        }
        return [...tools].sort();
      })(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`MCP preflight timed out after ${Math.round(timeoutMs / 1000)}s.`)), timeoutMs); })]);
      signal.throwIfAborted();
      return available;
    } catch (error) {
      const detail = error instanceof Error && error.message ? ` (${error.message.slice(0, 200)})` : '';
      throw new Error('Project MCP preflight failed: ' + server.name + detail + '. Check transport, credentials and required tool names; no model was called.');
    }
    finally { clearTimeout(timer); signal.removeEventListener('abort', abort); await client.close(); await transport.close(); }
  }
}
