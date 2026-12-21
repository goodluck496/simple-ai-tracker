import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createContainer } from '../bootstrap/container.js';
import { PyramidService } from './pyramid-service.js';
import { PyramidGenerationService } from './pyramid-generation-service.js';
import { TrackerToolRegistry } from '../mcp/tools.js';
import { parsePyramidSpec } from '../../../shared/roadmap-pyramid.js';
import { AgentRole, MergePolicy, ProviderKind, RunnerId } from '../../../shared/automation/contracts.js';

describe('Roadmap Pyramid & Agent Generation', () => {
  it('starts empty for any workspace without auto-seeding SAT template even when SAT- tasks exist', async () => {
    const app = await createContainer({ config: { dbPath: ':memory:', idPrefix: 'SAT' }, searchIndexing: false });
    try {
      await app.taskService.createTask({ title: 'Первая задача проекта', type: 'task', actor: 'user' });
      const service = new PyramidService(app.db);
      const roadmap = await service.getRoadmap('default');
      assert.equal(roadmap.layers.length, 0);
      assert.equal(roadmap.stats.totalBlocks, 0);
      assert.ok(!roadmap.title.includes('Simple AI Tracker'));
    } finally {
      await app.close();
    }
  });

  it('parsePyramidSpec extracts fenced JSON and rejects invalid payloads', () => {
    const fenced = [
      'Вот собранная пирамида:',
      '```json',
      JSON.stringify({
        title: 'Пирамида CRM',
        vision: 'Единая CRM для малого бизнеса',
        layers: [
          {
            level: 1,
            title: 'Фундамент',
            blocks: [{ id: 'b1', title: 'Postgres + API', manualStatus: 'done', tags: ['Backend'] }],
          },
        ],
      }),
      '```',
    ].join('\n');

    const parsed = parsePyramidSpec(fenced);
    assert.ok(parsed);
    assert.equal(parsed.title, 'Пирамида CRM');
    assert.equal(parsed.layers.length, 1);
    assert.equal(parsed.layers[0].blocks[0].id, 'b1');

    assert.equal(parsePyramidSpec('просто текст без json'), null);
    assert.equal(parsePyramidSpec('{"title": "Empty", "layers": []}'), null);
  });

  it('replacePyramid builds dependencies, rejects cycles, and resetPyramid clears it', async () => {
    const app = await createContainer({ config: { dbPath: ':memory:' }, searchIndexing: false });
    try {
      const service = new PyramidService(app.db);
      const built = await service.replacePyramid('crm-app', {
        title: 'Архитектура CRM',
        vision: 'Автоматизация продаж',
        layers: [
          {
            id: 'l1',
            level: 1,
            title: 'Фундамент',
            blocks: [
              { id: 'b-db', title: 'БД и миграции', manualStatus: 'done', tags: ['БД'] },
              { id: 'b-auth', title: 'Авторизация', manualStatus: 'in_progress', dependsOn: ['b-db'] },
            ],
          },
          {
            id: 'l2',
            level: 2,
            title: 'Воронка продаж',
            blocks: [
              { id: 'b-deals', title: 'Сделки', manualStatus: 'planned', dependsOn: ['b-auth'] },
            ],
          },
        ],
      });

      assert.equal(built.layers.length, 2);
      assert.equal(built.stats.doneBlocks, 1);
      assert.equal(built.stats.inProgressBlocks, 1);
      assert.equal(built.stats.lockedBlocks, 1);

      await assert.rejects(
        () =>
          service.replacePyramid('crm-app', {
            title: 'Cycle',
            layers: [
              {
                level: 1,
                title: 'L1',
                blocks: [
                  { id: 'a', title: 'A', dependsOn: ['b'] },
                  { id: 'b', title: 'B', dependsOn: ['a'] },
                ],
              },
            ],
          }),
        /циклическая зависимость/i,
      );

      const cleared = await service.resetPyramid('crm-app');
      assert.equal(cleared.layers.length, 0);
      assert.equal(cleared.stats.totalBlocks, 0);
    } finally {
      await app.close();
    }
  });

  it('supports MCP tools tracker_set_roadmap_pyramid and tracker_get_roadmap_pyramid', async () => {
    const app = await createContainer({ config: { dbPath: ':memory:' }, searchIndexing: false });
    try {
      const registry = new TrackerToolRegistry(app);
      const names = registry.definitions().map((d) => d.name);
      assert.ok(names.includes('tracker_get_roadmap_pyramid'));
      assert.ok(names.includes('tracker_set_roadmap_pyramid'));

      const setRes = await registry.call('tracker_set_roadmap_pyramid', {
        title: 'MCP Pyramid',
        vision: 'Built via MCP',
        layers: [
          { level: 1, title: 'Core', blocks: [{ id: 'core-1', title: 'Core Engine', manualStatus: 'done' }] },
        ],
      });
      assert.equal(setRes.isError, undefined);

      const getRes = await registry.call('tracker_get_roadmap_pyramid', {});
      const firstContent = getRes.content[0];
      assert.equal(firstContent.type, 'text');
      const parsed = JSON.parse(firstContent.text);
      assert.equal(parsed.title, 'MCP Pyramid');
      assert.equal(parsed.layers.length, 1);
      assert.equal(parsed.stats.doneBlocks, 1);
    } finally {
      await app.close();
    }
  });

  it('runs agent generation flow: guiding brief -> clarifying questions -> answer -> apply', async () => {
    const app = await createContainer({ config: { dbPath: ':memory:' }, searchIndexing: false });
    try {
      await app.automationService.configure({
        repositoryPath: process.cwd(),
        baseBranch: 'main',
        connections: [
          { id: 'conn-1', label: 'Codex', kind: ProviderKind.Native, nativeRunner: RunnerId.Codex, supportsImages: false },
        ],
        agents: [
          {
            id: 'dev-1',
            role: AgentRole.Developer,
            runner: RunnerId.Codex,
            connectionId: 'conn-1',
            model: 'gpt-5',
            instructions: 'Dev',
          },
        ],
        pipeline: ['dev-1'],
        setup: [],
        checks: [{ command: 'npm', args: ['test'] }],
        artifactPaths: [],
        timeoutMinutes: 15,
        maxRevisions: 2,
        mergePolicy: MergePolicy.Manual,
      });

      const genService = new PyramidGenerationService(app);
      const started = await genService.startGeneration('my-app', {
        goal: 'Построить аналитическую платформу',
        audience: 'Продуктовые команды',
        depth: 'compact',
        askQuestionsFirst: true,
      });

      assert.equal(started.state, 'queued');
      assert.ok(started.taskId);
      assert.ok(started.runId);

      // Simulate agent asking clarifying questions
      await app.taskService.askQuestions({
        id: started.taskId!,
        questions: ['Какие источники данных приоритетны для MVP?'],
        actor: 'agent',
      });
      const awaiting = await genService.getStatus('my-app');
      assert.equal(awaiting.state, 'questions');
      assert.equal(awaiting.questions.length, 1);

      // User answers clarifying question
      const answered = await genService.answerQuestions('my-app', {
        taskId: started.taskId!,
        answers: [{ questionId: awaiting.questions[0].id, answer: 'PostgreSQL и ClickHouse' }],
      });
      assert.equal(answered.questions[0].answer, 'PostgreSQL и ClickHouse');

      // Agent attaches generated pyramid JSON plan
      await app.taskService.attachPlan({
        id: started.taskId!,
        planContent: JSON.stringify({
          title: 'Пирамида my-app',
          vision: 'Аналитическая платформа',
          layers: [
            {
              level: 1,
              title: 'Слой данных',
              blocks: [{ id: 'b-pg', title: 'Коннекторы PostgreSQL и ClickHouse', manualStatus: 'planned' }],
            },
          ],
        }),
        summary: 'Готовая пирамида',
        actor: 'agent',
      });

      const applied = await genService.applyFromTask('my-app', started.taskId!);
      assert.equal(applied.roadmap.title, 'Пирамида my-app');
      assert.equal(applied.roadmap.layers.length, 1);
      assert.equal(applied.roadmap.layers[0].blocks[0].title, 'Коннекторы PostgreSQL и ClickHouse');
    } finally {
      await app.close();
    }
  });
});
