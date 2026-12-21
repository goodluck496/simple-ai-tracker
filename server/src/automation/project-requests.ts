import { randomUUID } from 'node:crypto';
import type { MetaRepository } from '../domain/ports.js';
import type { SqlDatabase } from '../db/sql-database.js';
import { TrackerError } from '../core/errors.js';
import { DEFAULT_AUTOMATION_SETTINGS, RUNNER_IDS, RunnerId, ProviderKind } from '../../../shared/automation/contracts.js';
import { AutomationSettingsValidator } from './settings.js';
import { validMcp } from '../../../shared/automation/project-mcp.js';
import { ProjectAction, ProjectRequestStatus, PROJECT_LIMITS, isProjectScript, type HostStatus, type PreviewPatch, type PreviewPatchState, type ProjectInput, type ProjectRequest, type ProjectResult, type ExecutionStatus, type ProjectPassport } from '../../../shared/automation/project.js';

const STATE_KEY = 'automation_host_requests_v1';
interface HostState { mcpSecretPublicKey?: string; workerId?: string; lastSeen?: number; platform?: string; execution?: ExecutionStatus; executionDesired?: boolean; requests: ProjectRequest[]; passport?: ProjectPassport; previewRuns?: string[]; }
/** Workspace-scoped mailbox: only the host worker touches its filesystem. */
export class ProjectRequests {
  public constructor(private readonly meta: MetaRepository, private readonly db: SqlDatabase, private readonly now: () => number = Date.now) {}
  public async passport(): Promise<ProjectPassport | undefined> { return (await this.read()).passport; }
  public async status(): Promise<HostStatus> { const state = await this.read(); return { online: !!state.lastSeen && this.now() - state.lastSeen < PROJECT_LIMITS.requestMs, workerId: state.workerId, mcpSecretPublicKey: state.mcpSecretPublicKey, lastSeen: state.lastSeen, platform: state.platform, execution: state.execution, executionDesired: state.executionDesired }; }
  public async previewPatchState(runId: string): Promise<PreviewPatchState> {
    const state = await this.read();
    const latest = state.requests.filter(request => request.previewPatch?.runId === runId).at(-1);
    if (latest?.previewPatch && (latest.status === ProjectRequestStatus.Queued || latest.status === ProjectRequestStatus.Running)) {
      if (latest.previewPatch.acceptAfterRollback) return { status: 'rolling_back_for_merge' };
      return { status: latest.previewPatch.rollback ? 'rolling_back' : 'applying' };
    }
    const status = state.previewRuns?.includes(runId) ? 'applied' : 'idle';
    return latest?.error ? { status, error: latest.error } : { status };
  }
  public async previewPatchPending(runId: string): Promise<boolean> {
    const { status } = await this.previewPatchState(runId);
    return status !== 'idle' && status !== 'applied';
  }
  public async hasPreviewPatch(runId: string): Promise<boolean> {
    return (await this.previewPatchState(runId)).status !== 'idle';
  }
  public async enqueue(input: ProjectInput, internal = false): Promise<ProjectRequest> {
    if (input?.action === ProjectAction.Cleanup && (!internal || !input.cleanup)) throw new TrackerError('VALIDATION_FAILED', 'Очистку запуска создаёт только сервис запусков.');
    if (input?.action === ProjectAction.Diff && (!internal || !input.diff)) throw new TrackerError('VALIDATION_FAILED', 'Diff запрашивается по сохранённому запуску.');
    if (input?.action === ProjectAction.PreviewPatch && (!internal || !input.previewPatch)) throw new TrackerError('VALIDATION_FAILED', 'Патч запрашивается по сохранённому запуску.');
    if (!input || !Object.values(ProjectAction).includes(input.action) || typeof input.path !== 'string' || input.path.length > 4096) throw new TrackerError('VALIDATION_FAILED', 'Некорректный запрос проекта.');
    const runScript = input.action === ProjectAction.RunScript;
    if (runScript && (!internal || !input.path.trim() || !isProjectScript(input.script))) throw new TrackerError('VALIDATION_FAILED', 'Некорректный запрос запуска скрипта проекта.');
    if (input.action === ProjectAction.CreateBranch && (!input.baseBranch || !input.newBranch || input.baseBranch.length > 250 || input.newBranch.length > 250)) throw new TrackerError('VALIDATION_FAILED', 'Укажите исходную и новую ветки.');
    if (input.action === ProjectAction.Research && (!input.path.trim() || typeof input.baseBranch !== 'string' || !input.baseBranch.trim() || input.baseBranch.length > 250)) {
      throw new TrackerError('VALIDATION_FAILED', 'Укажите репозиторий и базовую ветку.');
    }
    let catalog: ProjectInput['catalog'];
    if (input.action === ProjectAction.ProbeMcp && (!validMcp(input.mcp) || (input.mcp.command !== undefined && !input.path.trim()))) {
      throw new TrackerError('VALIDATION_FAILED', 'Укажите каталог проекта и параметры сервера MCP.');
    }
    if (input.action === ProjectAction.DshCatalog && !/^[A-Za-z0-9][\w.-]{0,63}$/.test(input.nativeProfile ?? '')) {
      throw new TrackerError('VALIDATION_FAILED', 'Укажите имя профиля DeepSeek Harness на worker.');
    }
    if (input.action === ProjectAction.Models || input.action === ProjectAction.UnloadOllama) {
      if (!input.catalog || !RUNNER_IDS.includes(input.catalog.runner)) throw new TrackerError('VALIDATION_FAILED', 'Укажите исполнитель и подключение моделей.');
      const connection = new AutomationSettingsValidator().validate({ ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), connections: [input.catalog.connection] }).connections[0];
      if ((connection.kind === ProviderKind.Native) === (input.catalog.runner === RunnerId.ModelApi)) throw new TrackerError('VALIDATION_FAILED', 'Исполнитель не соответствует типу подключения.');
      if (input.action === ProjectAction.UnloadOllama && (connection.kind !== ProviderKind.Ollama || typeof input.model !== 'string' || !/^[\w][\w./:-]{0,199}$/.test(input.model))) {
        throw new TrackerError('VALIDATION_FAILED', 'Выберите подключение Ollama и укажите точное имя модели.');
      }
      catalog = { runner: input.catalog.runner, connection };
    }
    return await this.db.transaction(async () => {
      const state = await this.read();
      const envelope = input.action === ProjectAction.ProbeMcp ? input.mcpSecretEnvelope : undefined;
      if (envelope !== undefined && (typeof envelope !== 'string' || envelope.length > 200000 ||
        !/^[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/.test(envelope) ||
        !state.workerId || !state.mcpSecretPublicKey || this.now() - (state.lastSeen ?? 0) >= PROJECT_LIMITS.requestMs)) {
        throw new TrackerError('VALIDATION_FAILED', 'Обновите подключение воркера и повторите ввод токена.');
      }
      const control = input.action === ProjectAction.StartWorker || input.action === ProjectAction.StopWorker;
      if ((control || runScript) && (!state.lastSeen || this.now() - state.lastSeen >= PROJECT_LIMITS.requestMs)) {
        throw new TrackerError('CONFLICT', 'Локальный хост не подключён. Запустите supervisor на компьютере один раз.');
      }
      if (control) {
        if (!state.execution) throw new TrackerError('CONFLICT', 'Старый worker не поддерживает управление. Обновите локальный host supervisor.');
        const previous = state.requests.find(r => r.action === input.action && r.targetWorkerId === state.workerId && (r.status === ProjectRequestStatus.Queued || r.status === ProjectRequestStatus.Running));
        if (previous) return this.public(previous);
      }
      if ((!internal || runScript) && state.requests.some((r) => r.status === ProjectRequestStatus.Queued || r.status === ProjectRequestStatus.Running)) throw new TrackerError('CONFLICT', 'Предыдущий запрос к worker ещё выполняется.');
      const request: ProjectRequest = { action: input.action, path: input.path, baseBranch: input.baseBranch, newBranch: input.newBranch, catalog, model: input.action === ProjectAction.UnloadOllama ? input.model : undefined, cleanup: input.cleanup, diff: input.diff,
        ...(input.action === ProjectAction.DshCatalog ? { nativeProfile: input.nativeProfile } : {}),
        ...(input.action === ProjectAction.PreviewPatch ? { previewPatch: input.previewPatch } : {}),
        ...(input.action === ProjectAction.ProbeMcp ? {mcp: input.mcp, mcpSecretEnvelope: envelope} : {}),
        ...(runScript ? { script: input.script } : {}),
        id: randomUUID(), status: ProjectRequestStatus.Queued, createdAt: this.now(), ...(control || runScript || envelope ? { targetWorkerId: state.workerId } : {}) };
      const retained = state.requests.filter((r, index) => r.status === ProjectRequestStatus.Queued || r.status === ProjectRequestStatus.Running || index >= state.requests.length - PROJECT_LIMITS.maxHistory + 1);
      if (control) state.executionDesired = input.action === ProjectAction.StartWorker;
      state.requests = [...retained, request]; await this.save(state); return this.public(request);
    });
  }
  public async get(id: string): Promise<ProjectRequest> { const request = (await this.read()).requests.find((r) => r.id === id); if (!request) throw new TrackerError('VALIDATION_FAILED', 'Запрос проекта не найден.'); return this.public(request); }
  public async poll(workerId: string, platform?: string, execution?: ExecutionStatus, mcpSecretPublicKey?: string): Promise<ProjectRequest | null> {
    return await this.db.transaction(async () => {
      const state = await this.read(); state.workerId = workerId; state.lastSeen = this.now(); state.platform = platform; state.mcpSecretPublicKey = mcpSecretPublicKey?.slice(0, 1024); state.execution = this.execution(execution);
      const request = state.requests.find((r) => r.status === ProjectRequestStatus.Queued && (!r.targetWorkerId || r.targetWorkerId === workerId));
      if (request) {
        request.status = ProjectRequestStatus.Running; request.workerId = workerId; request.token = randomUUID();
        if (state.execution && (request.action === ProjectAction.StartWorker || request.action === ProjectAction.StopWorker)) state.execution = { ...state.execution, state: request.action === ProjectAction.StartWorker ? 'starting' : 'stopping' };
      }
      await this.save(state); return request ?? null;
    });
  }
  public async complete(id: string, token: string, result?: ProjectResult, error?: string, afterRollback?: (patch: PreviewPatch) => Promise<void> | void): Promise<void> {
    await this.db.transaction(async () => {
      const state = await this.read(); const request = state.requests.find((r) => r.id === id);
      if (!request || request.status !== ProjectRequestStatus.Running || request.token !== token) throw new TrackerError('CONFLICT', 'Запрос истёк или принадлежит другому worker.');
      if (JSON.stringify(result ?? {}).length > 256000) throw new TrackerError('VALIDATION_FAILED', 'Результат проекта слишком большой.');
      request.status = error ? ProjectRequestStatus.Failed : ProjectRequestStatus.Completed;
      if (!error && request.previewPatch) {
        const runs = new Set(state.previewRuns);
        if (request.previewPatch.rollback) runs.delete(request.previewPatch.runId);
        else runs.add(request.previewPatch.runId);
        state.previewRuns = [...runs];
      }
      if (!error && request.action === ProjectAction.Research && result?.passport) state.passport = result.passport;
      request.result = result; request.error = error?.slice(0, 4000); delete request.token; delete request.mcpSecretEnvelope; await this.save(state);
      if (!error && request.action === ProjectAction.PreviewPatch && request.previewPatch?.rollback && request.previewPatch.acceptAfterRollback && afterRollback) {
        try { await afterRollback(request.previewPatch); }
        catch (cause) {
          if (!(cause instanceof TrackerError)) throw cause;
          request.status = ProjectRequestStatus.Failed;
          request.error = `Патч снят. Не удалось поставить слияние в очередь. ${cause.message}`;
          await this.save(state);
        }
      }
      if (!error && (request.action === ProjectAction.StartWorker || request.action === ProjectAction.StopWorker) && result?.execution && state.workerId === request.workerId) { state.execution = this.execution(result.execution); await this.save(state); }
    });
  }
  private public(request: ProjectRequest): ProjectRequest { const { token: _token, mcpSecretEnvelope: _envelope, ...value } = request; return value; }
  private execution(value?: ExecutionStatus): ExecutionStatus | undefined {
    if (!value) return undefined;
    if (!['starting', 'running', 'stopping', 'stopped'].includes(value.state) || value.pid !== undefined && (!Number.isSafeInteger(value.pid) || value.pid < 1)) throw new TrackerError('VALIDATION_FAILED', 'Некорректное состояние исполнителя.');
    return { state: value.state, pid: value.pid, hostName: typeof value.hostName === 'string' ? value.hostName.slice(0, 200) : undefined, error: typeof value.error === 'string' ? value.error.slice(0, 4000) : undefined };
  }
  private async read(): Promise<HostState> {
    const state: HostState = JSON.parse((await this.meta.get(STATE_KEY)) ?? '{"requests":[]}');
    for (const request of state.requests) {
      const runningScript = request.action === ProjectAction.RunScript && request.status === ProjectRequestStatus.Running;
      const limit = request.action === ProjectAction.Cleanup ? PROJECT_LIMITS.cleanupMs
        : request.previewPatch?.deployment || runningScript ? PROJECT_LIMITS.deploymentMs : PROJECT_LIMITS.requestMs;
      if ((request.status !== ProjectRequestStatus.Queued && request.status !== ProjectRequestStatus.Running) || this.now() - request.createdAt <= limit) continue;
      const wasQueued = request.status === ProjectRequestStatus.Queued;
      request.status = ProjectRequestStatus.Failed;
      request.error = request.action === ProjectAction.Research
        ? wasQueued ? 'Воркер не забрал запрос исследования за минуту. Проверьте подключение воркера этого пространства.'
          : 'Воркер начал исследование, но SAT не получил результат за минуту. Проверьте журнал воркера.'
        : 'Истекло время ожидания ответа воркера. Проверьте, что он запущен для этого пространства, и повторите запрос.';
      delete request.token; delete request.mcpSecretEnvelope;
    }
    return state;
  }
  private async save(state: HostState): Promise<void> { await this.meta.set(STATE_KEY, JSON.stringify(state)); }
}
