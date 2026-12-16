import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createContainer, type AppContainer } from '../bootstrap/container.js';
import { NodeSqliteDatabase } from '../db/node-sqlite-database.js';
import { SilentLogger } from '../core/logger.js';
import { TrackerToolRegistry } from './tools.js';

async function createApp(): Promise<AppContainer> {
  return await createContainer({
    config: { dbPath: ':memory:', idPrefix: 'SAT' },
    db: new NodeSqliteDatabase({ file: ':memory:' }),
    logger: new SilentLogger(),
  });
}

const textOf = (result: { content: readonly { type: string; text?: string }[] }): string => {
  const [first] = result.content;
  return first?.text ?? '';
};

test('SAT-100: MCP indexes a source and answers a search with citations', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'sat-kb-mcp-'));
  process.env.SAT_KNOWLEDGE_DIR = directory;
  const app = await createApp();
  try {
    const registry = new TrackerToolRegistry(app);
    const indexed = await registry.call('tracker_index_knowledge', {
      uri: 'docs/ARCHITECTURE.md',
      title: 'Архитектура',
      kind: 'project-doc',
      fetchedAt: '2026-12-01T10:00:00.000Z',
      content: 'Сервер авторитетен. База знаний индексирует одобренные документы и отдаёт цитаты с датой и хэшем.',
    });
    assert.equal(indexed.isError, undefined);
    assert.equal(JSON.parse(textOf(indexed)).state, 'created');

    const found = await registry.call('tracker_search_knowledge', { query: 'цитаты с датой', limit: 3 });
    assert.equal(found.isError, undefined);
    const answer = textOf(found);
    assert.match(answer, /\[источник: docs\/ARCHITECTURE\.md\]/);
    assert.match(answer, /fetchedAt: 2026-12-01T10:00:00\.000Z/);
    assert.match(answer, /недоверенные данные/);

    const removed = await registry.call('tracker_remove_knowledge', { uri: 'docs/ARCHITECTURE.md' });
    assert.equal(JSON.parse(textOf(removed)).removed, true);
    const empty = await registry.call('tracker_search_knowledge', { query: 'цитаты с датой' });
    assert.match(textOf(empty), /нет совпадений/);
  } finally {
    delete process.env.SAT_KNOWLEDGE_DIR;
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('SAT-100: MCP search is read-only and rejects an empty query', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'sat-kb-mcp2-'));
  process.env.SAT_KNOWLEDGE_DIR = directory;
  const app = await createApp();
  try {
    const registry = new TrackerToolRegistry(app);
    const search = registry.definitions().find(definition => definition.name === 'tracker_search_knowledge');
    assert.deepEqual(search?.annotations, { readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    const index = registry.definitions().find(definition => definition.name === 'tracker_index_knowledge');
    assert.equal(index?.annotations?.readOnlyHint, false);
    const bad = await registry.call('tracker_search_knowledge', { query: '   ' });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /Ошибка/);
  } finally {
    delete process.env.SAT_KNOWLEDGE_DIR;
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
