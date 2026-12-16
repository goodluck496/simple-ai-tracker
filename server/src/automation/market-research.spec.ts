import assert from 'node:assert/strict';
import test from 'node:test';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';

test('market research requires dated evidence and approval of the reviewed proposal, then creates one card', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const service = app.automationService;
    const proposal = { process: 'Design review', problem: 'Repeated feedback', source: 'https://example.org/review',
      date: '2026-01-15', observation: 'Reviews use a checklist', comparison: 'Our reviews use free text',
      uncertainty: 'Small sample', solution: 'Pilot a local checklist', experiment: 'Compare ten reviews',
      metric: 'Median review time', cost: 'Two hours' };
    const before = (await app.taskService.listTasks({})).length;
    assert.throws(() => service.reviewMarketResearch({ ...proposal, source: '' }), /source/);
    assert.throws(() => service.reviewMarketResearch({ ...proposal, date: '2026-02-31' }), /date/);
    const preview = service.reviewMarketResearch(proposal);
    await assert.rejects(async () => await service.approveMarketResearch({ ...proposal, cost: 'One week' }, preview.reviewKey));
    assert.equal((await app.taskService.listTasks({})).length, before);
    const card = await service.approveMarketResearch(proposal, preview.reviewKey);
    assert.deepEqual((await service.approveMarketResearch(proposal, preview.reviewKey)), card);
    assert.equal((await app.taskService.listTasks({})).length, before + 1);
    const description = (await app.taskService.getTaskCard(card.taskId)).description;
    for (const value of Object.values(proposal)) assert.ok(description.includes(value));
  } finally { await app.db.close(); }
});
