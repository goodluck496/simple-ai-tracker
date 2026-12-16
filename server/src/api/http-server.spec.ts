import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import type { Server } from 'node:http';
import { createContainer, type AppContainer } from '../bootstrap/container.js';
import { createApiServer } from './http-server.js';
import { NodeSqliteDatabase } from '../db/node-sqlite-database.js';
import { SilentLogger } from '../core/logger.js';
import { AgentRole, DEFAULT_AUTOMATION_SETTINGS, ProviderKind, RunnerId } from '../../../shared/automation/contracts.js';
import { TaskStatus } from '../../../shared/tasks/status.js';
import { STANDARD_TEAM_ROLES } from '../../../shared/automation/presets.js';

let app: AppContainer;
let server: Server;
let baseUrl: string;

async function request<T>(pathname: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : null) as T };
}

before(async () => {
  app = (await createContainer({
    config: { dbPath: ':memory:', idPrefix: 'SAT' },
    db: new NodeSqliteDatabase({ file: ':memory:' }),
    logger: new SilentLogger(),
  }));
  server = createApiServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await app.close();
});

describe('HTTP API', () => {
  it('отдаёт health и метаданные со всеми статусами', async () => {
    const health = await request<{ status: string; app: string }>('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.app, 'simple-ai-tracker');

    const meta = await request<{ statuses: { status: string }[]; app: { idPrefix: string } }>('/api/meta');
    assert.equal(meta.status, 200);
    assert.equal(meta.body.statuses.length, 8);
    assert.equal(meta.body.app.idPrefix, 'SAT');
  });

  it('создаёт карточку, отдаёт её и список', async () => {
    const created = await request<{ task: { id: string; status: string; title: string } }>('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({ title: 'Первая API задача', type: 'task', tags: ['api'] }),
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.task.id, 'SAT-1');
    assert.equal(created.body.task.status, 'backlog');

    const list = await request<{ tasks: { id: string }[]; total: number }>('/api/tasks');
    assert.equal(list.body.total, 1);

    const card = await request<{ task: { id: string; tags: { name: string }[] } }>('/api/tasks/SAT-1');
    assert.equal(card.body.task.id, 'SAT-1');
    assert.deepEqual(
      card.body.task.tags.map((tag) => tag.name),
      ['api'],
    );

    const missing = await request<{ error: { code: string } }>('/api/tasks/SAT-404');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'TASK_NOT_FOUND');
  });

  it('пользователь проходит цикл вопросов и закрывает задачу в done', async () => {
    await request('/api/tasks', { method: 'POST', body: JSON.stringify({ title: 'С вопросами' }) });

    const asked = await request<{ task: { status: string }; questions: { id: number }[] }>('/api/tasks/SAT-1/questions', {
      method: 'POST',
      body: JSON.stringify({ questions: ['Нужен ли туман?'], phase: 'planning' }),
    });
    assert.equal(asked.body.task.status, 'questions');

    const questionId = asked.body.questions[0].id;
    const answered = await request<{ task: { status: string } }>(`/api/tasks/SAT-1/questions/${questionId}/answer`, {
      method: 'POST',
      body: JSON.stringify({ answer: 'Да' }),
    });
    assert.equal(answered.body.task.status, 'planning');

    const planned = await request<{ task: { status: string }; plan: { version: number } }>('/api/tasks/SAT-1/plan', {
      method: 'POST',
      body: JSON.stringify({ content: '# План\n1. Шаг', name: 'plan-SAT-1.md' }),
    });
    assert.equal(planned.body.task.status, 'ready');
    assert.equal(planned.body.plan.version, 1);

    const done = await request<{ task: { status: string } }>('/api/tasks/SAT-1/status', {
      method: 'POST',
      body: JSON.stringify({ status: 'done', comment: 'проверено вручную' }),
    });
    assert.equal(done.status, 200);
    assert.equal(done.body.task.status, 'done');
  });

  it('фиксирует уточнение и отдаёт контекст-пак агенту', async () => {
    await request('/api/tasks', { method: 'POST', body: JSON.stringify({ title: 'Уточнение через API', status: 'in_progress' }) });

    const clarification = await request<{ task: { status: string; description: string } }>(
      '/api/tasks/SAT-2/clarifications',
      {
        method: 'POST',
        body: JSON.stringify({
          clarification: 'Нужен журнал версий плана',
          reason: 'чтобы видеть историю',
          impact: 'новая таблица',
          planChanged: true,
          questions: ['Сколько версий хранить?'],
        }),
      },
    );
    assert.equal(clarification.body.task.status, 'questions');
    assert.match(clarification.body.task.description, /Дополнительные требования пользователя/);

    const context = await request<{ decisionLog: { type: string }[]; workflow: { guidance: string } }>(
      '/api/tasks/SAT-2/context',
    );
    assert.ok(context.body.decisionLog.some((entry) => entry.type === 'clarification'));
    assert.ok(context.body.workflow.guidance.length > 0);
  });

  it('управляет тегами и связями', async () => {
    const tag = await request<{ tag: { name: string } }>('/api/tags', {
      method: 'POST',
      body: JSON.stringify({ name: 'Backend', color: '#123456' }),
    });
    assert.equal(tag.body.tag.name, 'backend');

    const tags = await request<{ tags: { name: string }[] }>('/api/tags');
    assert.ok(tags.body.tags.some((item) => item.name === 'backend'));

    const linked = await request<{ task: { links: { relation: string }[] } }>('/api/tasks/SAT-1/links', {
      method: 'POST',
      body: JSON.stringify({ linkedTaskId: 'SAT-2', relation: 'blocks' }),
    });
    assert.equal(linked.body.task.links.length >= 1, true);

    const unlinked = await request<{ task: { links: unknown[] } }>('/api/tasks/SAT-1/links/SAT-2', { method: 'DELETE' });
    assert.equal(unlinked.status, 200);

    const removed = await request<{ success: boolean }>('/api/tags/backend', { method: 'DELETE' });
    assert.equal(removed.body.success, true);
  });

  it('валидирует недопустимые данные и неизвестные маршруты', async () => {
    const invalid = await request<{ error: { code: string } }>('/api/tasks', { method: 'POST', body: JSON.stringify({}) });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error.code, 'VALIDATION_FAILED');

    const invalidStatus = await request<{ error: { code: string } }>('/api/tasks/SAT-1/status', {
      method: 'POST',
      body: JSON.stringify({ status: 'нет-такого' }),
    });
    assert.equal(invalidStatus.status, 400);

    const missingRoute = await request<{ error: { code: string } }>('/api/nope');
    assert.equal(missingRoute.status, 404);
  });

  it('cancels only queued runs through the dequeue endpoint and reports claim conflicts', async () => {
    await app.automationService.configure({ ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/fixture',
      connections: [{ id: 'native', kind: 'native', label: 'Codex', supportsImages: false }],
      agents: STANDARD_TEAM_ROLES.map((role) => ({ id: role, role, runner: 'codex' as const, model: 'fixture', connectionId: 'native', instructions: '' })),
      pipeline: [...STANDARD_TEAM_ROLES], checks: [{ command: 'npm', args: ['test'] }] });
    const task = await app.taskService.createTask({ title: 'API dequeue' });
    const queued = await app.automationService.enqueue(task.id);
    const cancelled = await request(`/api/automation/runs/${queued.id}/dequeue`, { method: 'POST', body: '{}' });
    assert.equal(cancelled.status, 200);
    assert.equal((await app.automationService.detail(queued.id)).run.status, 'cancelled');
    assert.equal((await app.automationService.claim('api-worker')), null);
    const another = await app.taskService.createTask({ title: 'API claim conflict' });
    const pending = await app.automationService.enqueue(another.id);
    const claimed = (await app.automationService.claim('api-worker'))!;
    assert.equal(claimed.id, pending.id);
    const conflict = await request<{ error: { code: string } }>(`/api/automation/runs/${pending.id}/dequeue`, { method: 'POST', body: '{}' });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'CONFLICT');
    assert.equal((await app.automationService.detail(pending.id)).run.status, 'running');
  });

  it('отдаёт markdown-инструкцию для агента', async () => {
    const response = await fetch(`${baseUrl}/api/instructions`);
    const text = await response.text();
    assert.equal(response.status, 200);
    assert.match(text, /tracker_get_task/);
  });

  it('S1: закрепляет контракты маршрутов автоматизации и preflight (успех и ошибки)', async () => {
    const catalog = await request<{ roles: string[]; runners: string[] }>('/api/automation/catalog');
    assert.equal(catalog.status, 200);
    assert.ok(catalog.body.roles.includes('developer'));
    assert.ok(catalog.body.runners.includes('codex'));

    const settings = await request<{ repositoryPath: string; pipeline: string[] }>('/api/automation/settings');
    assert.equal(settings.status, 200);
    assert.equal(typeof settings.body.repositoryPath, 'string');
    assert.ok(Array.isArray(settings.body.pipeline));

    const runsList = await request<{ runs: unknown[]; activeTaskIds: string[]; tasks: unknown[] }>('/api/automation/runs');
    assert.equal(runsList.status, 200);
    assert.ok(Array.isArray(runsList.body.runs));
    assert.ok(Array.isArray(runsList.body.activeTaskIds));
    assert.ok(Array.isArray(runsList.body.tasks));

    const queue = await request<{ items: unknown[]; host: unknown; serverTime: string }>('/api/automation/queue');
    assert.equal(queue.status, 200);
    assert.ok(Array.isArray(queue.body.items));
    assert.equal(typeof queue.body.serverTime, 'string');

    const missingRun = await request<{ error: { code: string } }>('/api/automation/runs/run-does-not-exist');
    assert.equal(missingRun.status, 404);
    assert.equal(missingRun.body.error.code, 'TASK_NOT_FOUND');

    const badEventId = await request<{ error: { code: string } }>('/api/automation/runs/run-1?eventId=abc');
    assert.equal(badEventId.status, 400);
    assert.equal(badEventId.body.error.code, 'VALIDATION_FAILED');

    const preflight = await request<{ ok: boolean; issues: unknown[]; checkedAt: string }>('/api/automation/preflight');
    assert.equal(preflight.status, 200);
    assert.equal(typeof preflight.body.ok, 'boolean');
    assert.ok(Array.isArray(preflight.body.issues));

    const badLaunchPreflight = await request<{ error: { code: string } }>('/api/automation/launch-preflight', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(badLaunchPreflight.status, 400);
    assert.equal(badLaunchPreflight.body.error.code, 'VALIDATION_FAILED');

    const task = await app.taskService.createTask({ title: 'S1 launch preflight task' });
    const launchPreflight = await request<{ firstNode: string | null; profiles: unknown[]; problems: string[] }>('/api/automation/launch-preflight', {
      method: 'POST',
      body: JSON.stringify({ taskId: task.id }),
    });
    assert.equal(launchPreflight.status, 200);
    assert.ok(Array.isArray(launchPreflight.body.profiles));
    assert.ok(Array.isArray(launchPreflight.body.problems));
  });

  it('SAT-164: POST /api/automation/runs и /restart отклоняют невалидный маршрут без ручного preflight и без побочных изменений задачи', async () => {
    const prevSettings = await app.automationService.settings();
    try {
      const invalidSettings = {
        ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
        repositoryPath: process.cwd(),
        checks: [{ command: 'npm', args: ['run', 'typecheck'] }],
        connections: [
          { id: 'c-agy', label: 'AGY', kind: ProviderKind.Native, supportsImages: false },
        ],
        agents: [
          {
            id: 'analyst',
            name: 'Analyst',
            role: AgentRole.Analyst,
            runner: RunnerId.Antigravity,
            model: 'gemini-3.8-flash-low', // deprecated -> static preflight error
            connectionId: 'c-agy',
            instructions: '',
          },
          {
            id: 'dev',
            name: 'Dev',
            role: AgentRole.Developer,
            runner: RunnerId.Antigravity,
            model: 'gemini-3.8-flash-low',
            connectionId: 'c-agy',
            instructions: '',
          },
        ],
        pipeline: ['analyst', 'dev'],
      };
      await app.automationService.configure(invalidSettings);

      const task = await app.taskService.createTask({ title: 'SAT-164 HTTP preflight gate', status: TaskStatus.Ready });
      const beforeCard = await app.taskService.getTaskCard(task.id);

      // Enqueue without calling /api/automation/launch-preflight first
      const rejected = await request<{
        error: { code: string; message: string; details?: { report?: { ok: boolean; status: string; issues: unknown[] } } };
      }>('/api/automation/runs', {
        method: 'POST',
        body: JSON.stringify({ taskId: task.id }),
      });

      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.error.code, 'VALIDATION_FAILED');
      assert.equal(typeof rejected.body.error.message, 'string');
      assert.equal(rejected.body.error.details?.report?.ok, false);
      assert.equal(rejected.body.error.details?.report?.status, 'error');
      assert.ok(Array.isArray(rejected.body.error.details?.report?.issues));
      assert.equal((await app.automationService.list(task.id)).length, 0);
      const afterRejectCard = await app.taskService.getTaskCard(task.id);
      assert.equal(afterRejectCard.status, beforeCard.status);
      assert.equal(afterRejectCard.comments.length, beforeCard.comments.length);
      assert.equal(afterRejectCard.events.length, beforeCard.events.length);

      // Valid enqueue -> cancel -> switch settings to invalid -> restart must fail with preflight report
      const validSettings = {
        ...invalidSettings,
        agents: invalidSettings.agents.map(a => ({ ...a, model: 'gemini-3.1-pro' })),
      };
      await app.automationService.configure(validSettings);
      const created = await request<{ run: { id: string; taskId: string } }>('/api/automation/runs', {
        method: 'POST',
        body: JSON.stringify({ taskId: task.id }),
      });
      assert.equal(created.status, 201);
      assert.equal(created.body.run.taskId, task.id);
      await app.automationService.cancel(created.body.run.id);

      await app.automationService.configure(invalidSettings);
      const beforeRestartCard = await app.taskService.getTaskCard(task.id);
      const restartRejected = await request<{
        error: { code: string; message: string; details?: { report?: { ok: boolean; issues: unknown[] } } };
      }>(`/api/automation/runs/${created.body.run.id}/restart`, {
        method: 'POST',
        body: '{}',
      });

      assert.equal(restartRejected.status, 400);
      assert.equal(restartRejected.body.error.code, 'VALIDATION_FAILED');
      assert.equal(restartRejected.body.error.details?.report?.ok, false);
      assert.ok(Array.isArray(restartRejected.body.error.details?.report?.issues));
      assert.equal((await app.automationService.list(task.id)).length, 1);
      const afterRestartCard = await app.taskService.getTaskCard(task.id);
      assert.equal(afterRestartCard.status, beforeRestartCard.status);
      assert.equal(afterRestartCard.comments.length, beforeRestartCard.comments.length);
    } finally {
      await app.automationService.configure(prevSettings);
    }
  });
});
