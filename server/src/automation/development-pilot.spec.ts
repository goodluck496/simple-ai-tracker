import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pilotEntries, pilotSummary } from '../../../shared/automation/development-pilot.js';

test('SAT-157: ten distinct tasks, unknown results are not counted as failures or zero minutes', () => {
  const rows = pilotEntries([
    { taskId: 'A', review: 'failed' },
    { taskId: 'A', review: 'independent', quality: 'accepted', minutes: 0, incidents: 0 },
    { taskId: 'B', review: 'assisted', quality: 'returned', minutes: 5, incidents: 1 },
    ...Array.from({ length: 12 }, (_, i) => ({ taskId: 'C' + i, minutes: -1, incidents: 0.5 })),
  ]);
  assert.equal(rows.length, 10);
  assert.deepEqual(pilotSummary(rows), {
    reviewed: 2, independent: 1, qualityKnown: 2, accepted: 1,
    timeKnown: 2, median: 2.5, safetyKnown: 2, incidents: 1,
  });
  assert.equal(pilotSummary([]).median, null);
  assert.equal(pilotSummary(pilotEntries([{taskId: 'X', minutes: 7}])).median, 7);
});
