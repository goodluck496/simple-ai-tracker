import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { AgentRun } from '../../../../shared/automation/contracts.js';
import type { CodeMapDraft } from '../../../../shared/automation/code-map.js';
import { checkSourceDrift, verifySources } from './code-map.js';

test('map rejects documentation, missing or ambiguous fragments and skills outside the developer catalog', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'sat-map-'));
  try {
    const run = { settings: {} } as AgentRun;
    const ref = { file: 'service.ts', symbol: 'function refresh', reason: 'Entry point', kind: 'entry' as const };
    const verify = (draft: CodeMapDraft) => verifySources(draft, run, cwd, 'a'.repeat(40), async () => 'service.ts\0', AbortSignal.timeout(3000));
    await writeFile(path.join(cwd, ref.file), 'export function refresh() {}\nrefresh();');
    const result = await verify({ references: [ref], skills: [] });
    assert.deepEqual(await checkSourceDrift(result, cwd), []);
    for (const file of ['README.md', '../service.ts', '.sat/memory.md', 'no.ts']) {
      await assert.rejects(verify({ references: [{ ...ref, file }], skills: [] }));
    }
    for (const symbol of ['refresh', 'missing']) await assert.rejects(verify({ references: [{ ...ref, symbol }], skills: [] }));
    await assert.rejects(verify({ references: [ref], skills: [{ id: 'other', reason: 'arbitrary' }] }), /навык/);
    await writeFile(path.join(cwd, ref.file), 'export function refresh() { return true; }');
    assert.deepEqual(await checkSourceDrift(result, cwd), [ref.file]);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
