import test from 'node:test';
import assert from 'node:assert/strict';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { McpUsageTracker } from './mcp-usage.js';
import { McpCallCollector } from './runners/mcp-call-collector.js';
import { SkillUsageTracker } from './skill-usage.js';

test('SkillUsageTracker records usedSkills per stage and computes usage/unused metrics', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const tracker = new SkillUsageTracker(app.db);
    await tracker.record({
      skillIds: ['skill-a', 'skill-a', 'skill-b'],
      runId: 'run-1',
      taskId: 'SAT-1',
      role: 'developer',
      usedAt: '2026-12-14T10:00:00.000Z',
    });
    await tracker.record({
      skillIds: ['skill-a'],
      runId: 'run-2',
      taskId: 'SAT-2',
      role: 'reviewer',
      usedAt: '2026-12-14T11:00:00.000Z',
    });

    const metrics = await tracker.metrics([
      { id: 'skill-a', name: 'Regression Tests', description: 'Run before/after regression', version: 1 },
      { id: 'skill-b', name: 'Browser Acceptance', description: 'Verify UI in browser', version: 1 },
      { id: 'skill-c', name: 'Unused Skill', description: 'Never used', version: 1 },
    ]);

    assert.equal(metrics.length, 3);
    assert.equal(metrics[0].skillId, 'skill-a');
    assert.equal(metrics[0].uses, 2);
    assert.equal(metrics[0].uniqueRuns, 2);
    assert.equal(metrics[0].unused, false);
    assert.deepEqual(metrics[0].roles.sort(), ['developer', 'reviewer']);
    assert.equal(metrics[0].lastUsedAt, '2026-12-14T11:00:00.000Z');

    const unused = metrics.find(m => m.skillId === 'skill-c')!;
    assert.equal(unused.uses, 0);
    assert.equal(unused.unused, true);
    assert.equal(unused.lastUsedAt, null);
  } finally {
    await app.close();
  }
});

test('McpUsageTracker records MCP tool calls, error rates, avg duration, and flags unused servers', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const tracker = new McpUsageTracker(app.db);
    await tracker.record({ serverName: 'codegraph', toolName: 'codegraph_explore', runId: 'r1', taskId: 'SAT-1', role: 'developer', ok: true, durationMs: 120, calledAt: '2026-12-14T10:00:00.000Z' });
    await tracker.record({ serverName: 'codegraph', toolName: 'codegraph_explore', runId: 'r2', taskId: 'SAT-2', role: 'reviewer', ok: false, durationMs: 280, calledAt: '2026-12-14T11:00:00.000Z' });

    const metrics = await tracker.metrics([
      { name: 'codegraph', command: 'codegraph', args: [], envVars: [], tools: [] },
      { name: 'unused-mcp', command: 'node', args: [], envVars: [], tools: [] },
    ]);

    assert.equal(metrics.length, 2);
    assert.equal(metrics[0].serverName, 'codegraph');
    assert.equal(metrics[0].calls, 2);
    assert.equal(metrics[0].errors, 1);
    assert.equal(metrics[0].errorRate, 50);
    assert.equal(metrics[0].avgDurationMs, 200);
    assert.equal(metrics[0].unused, false);

    assert.equal(metrics[1].serverName, 'unused-mcp');
    assert.equal(metrics[1].calls, 0);
    assert.equal(metrics[1].unused, true);
    await tracker.record({serverName:'sat_codegraph', toolName:'codegraph_explore', runId:'r2', taskId:'SAT-2', role:'reviewer', ok:true});
    const merged = await tracker.metrics([{name:'codegraph', command:'codegraph', args:[], envVars:[], tools:[]}]);
    assert.equal(merged.length, 1);
    assert.deepEqual([merged[0].calls, merged[0].uniqueRuns, merged[0].avgDurationMs], [3, 2, 200]);
  } finally {
    await app.close();
  }
});

test('McpCallCollector parses Codex, Antigravity, and OpenCode MCP tool events from JSONL streams', () => {
  const collector = new McpCallCollector();
  collector.pushChunk([
    JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', server: 'codegraph', tool: 'codegraph_explore', status: 'completed', duration_ms: 85 } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', server: 'simple-ai-tracker', tool: 'tracker_get_task', status: 'failed' } }),
    JSON.stringify({ parameters: { ServerName: 'penpot', ToolName: 'export_shape' }, status: 'ok' }),
    JSON.stringify({ type: 'tool_use', part: { tool: 'mcp__blender__get_scene_info', state: { status: 'completed' } } }),
    'plain non-json progress line',
  ].join('\n'));
  collector.flush();

  assert.equal(collector.records.length, 4);
  assert.deepEqual(collector.records[0], { serverName: 'codegraph', toolName: 'codegraph_explore', ok: true, durationMs: 85 });
  assert.deepEqual(collector.records[1], { serverName: 'simple-ai-tracker', toolName: 'tracker_get_task', ok: false });
  assert.deepEqual(collector.records[2], { serverName: 'penpot', toolName: 'export_shape', ok: true });
  assert.deepEqual(collector.records[3], { serverName: 'blender', toolName: 'get_scene_info', ok: true });
});

test('usage metrics replay terminal progress once while a run is still running', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const task = await app.taskService.createTask({title:'Active stage'});
    const at = '2026-12-16T10:00:00.000Z';
    await app.db.prepare("INSERT INTO agent_runs(id,task_id,status,payload,updated_at) VALUES ('live', ?, 'running', '{}', ?)").run([task.id, at]);
    const event = async (kind: string, text: string) => await app.db.prepare(
      "INSERT INTO agent_run_events(run_id,at,kind,text) VALUES ('live',?,?,?)").run([at, kind, text]);
    await event('stage', 'developer: antigravity / model');
    await event('skills_offered', 'regression-tests');
    const prefix = 'Antigravity tool call_mcp_tool (codegraph/codegraph_explore): ';
    await event('progress', prefix + 'вызов.');
    const service = app.automationService;
    assert.equal((await service.mcpMetrics()).some(row => row.calls), false);
    await event('progress', [prefix + 'завершён.', prefix + 'ошибка — disconnected.',
      String.raw`Antigravity tool read_file (E:\repo\.sat\skills\developer\regression-tests-v1.md:1): завершён.`,
      'Antigravity tool run_command: ' + prefix + 'завершён.'].join('\n'));
    for (let repeat = 0; repeat < 2; repeat++) {
      const skill = (await service.skillMetrics()).find(s => s.skillId === 'regression-tests')!;
      assert.deepEqual([skill.offered, skill.reads, skill.uses], [1, 1, 0]);
      const metric = (await service.mcpMetrics()).find(m => m.serverName === 'codegraph')!;
      assert.deepEqual([metric.calls, metric.errors, metric.uniqueRuns, metric.roles], [2, 1, 1, ['developer']]);
    }
    await event('progress', 'MCP codegraph/codegraph_explore: вызов.\nMCP codegraph/codegraph_explore: завершён.');
    assert.equal((await service.mcpMetrics()).find(m => m.serverName === 'codegraph')?.calls, 3);
    await event('stage', 'reviewer: model-api / model');
    await event('progress', 'Model API tool call_mcp_tool (playwright/browser_snapshot): завершён.');
    assert.deepEqual((await service.mcpMetrics()).find(m => m.serverName === 'playwright')?.roles, ['reviewer']);
  } finally { await app.close(); }
});
