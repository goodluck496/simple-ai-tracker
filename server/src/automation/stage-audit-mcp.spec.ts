import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { AGENT_ROLES, AgentRole, DEFAULT_AUTOMATION_SETTINGS, RunnerId } from '../../../shared/automation/contracts.js';
import { StageAudit } from './runners/stage-audit.js';
import type { StageAuditRecord } from '../../../shared/automation/improvement-metrics.js';

test('SAT-76: StageAudit.save emits structured StageAuditRecord via onAudit into SQLite and ImprovementMetrics', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-stage-audit-'));
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const settings = await app.automationService.configure({
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      repositoryPath: '/fixture',
      connections: [{ id: 'n', label: 'Native', kind: 'native', supportsImages: true }],
      agents: AGENT_ROLES.map(role => ({ id: role, role, runner: RunnerId.Codex, connectionId: 'n', model: 'fixture', instructions: '' })),
      pipeline: ['developer'],
      checks: [{ command: 'npm', args: ['test'] }],
    });
    const task = await app.taskService.createTask({ title: 'Audited MCP run' });
    await app.taskService.attachPlan({ id: task.id, planContent: '# Plan', actor: 'agent' });
    const run = await app.automationService.enqueue(task.id, settings, false);

    const delivered: StageAuditRecord[] = [];
    const audit = new StageAudit({
      runId: run.id,
      cwd: dir,
      prompt: 'test prompt',
      profile: settings.agents.find(a => a.role === AgentRole.Developer)!,
      connection: settings.connections[0],
      settings,
      signal: new AbortController().signal,
      auditAttempt: {
        id: '11111111-1111-4111-8111-111111111111',
        workspace: 'default',
        taskId: task.id,
        stage: 0,
        revision: 0,
        handoffBytes: 256,
      },
      onAudit: async record => {
        delivered.push(record);
        await app.automationService.recordStageAudit(record);
      },
    }, dir);

    audit.request();
    audit.sample({ source: 'chat-completions', inputTokens: 1000, outputTokens: 100, reportedRequests: 1, missingRequests: 0 });
    audit.tool('read_file', { path: 'a.ts', startLine: 1, endLine: 20 }, 'same content', false);
    audit.tool('read_file', { path: 'a.ts', startLine: 1, endLine: 20 }, 'same content', false);
    audit.request();
    audit.sample({ source: 'chat-completions', inputTokens: 4500, outputTokens: 200, reportedRequests: 2, missingRequests: 0 });
    audit.finish('pass');
    audit.save();

    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].repeatedReads, 1);
    assert.equal(delivered[0].inputGrowth, 3500);

    const metrics = await app.automationService.metrics();
    assert.equal(metrics.stageAudit?.totalAudits, 1);
    assert.equal(metrics.stageAudit?.repeatedReads, 1);
    assert.equal(metrics.stageAudit?.avgInputGrowth, 3500);
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
