import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { NativeExecutable } from './native-executable.js';
import { NativeAgentRunner } from './native-runner.js';
import { ProcessExecutor, type ProcessRequest } from './process-executor.js';
import { DEFAULT_AUTOMATION_SETTINGS, NATIVE_COMMAND_LIMIT, ProviderKind, RunnerId,
  type AgentJob } from '../../../../shared/automation/contracts.js';

test('Codex executable keeps the default CLI name unless a command is configured', () => {
  assert.equal(NativeExecutable.codex(undefined, {}), 'codex');
  assert.equal(NativeExecutable.codex('   ', {}), 'codex');
  assert.equal(NativeExecutable.codex('subcodex', {}), 'subcodex');
  // A wrapper name stays a PATH lookup: nothing is resolved or invented on this machine.
  assert.equal(NativeExecutable.codex(undefined, { SAT_CODEX_PATH: ' subcodex ' }), 'subcodex');
  assert.equal(NativeExecutable.codex('subcodex', { SAT_CODEX_PATH: 'other-wrapper' }), 'subcodex');
});

test('Codex executable rejects unusable commands and missing paths before a stage starts', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sat-codex-command-'));
  try {
    const wrapper = path.join(root, 'subcodex');
    await writeFile(wrapper, '#!/bin/sh\nexec codex "$@"\n');
    assert.equal(NativeExecutable.codex(wrapper, {}), wrapper);
    assert.throws(() => NativeExecutable.codex(path.join(root, 'missing-subcodex'), {}), /не найдена/);
    assert.throws(() => NativeExecutable.codex('codex\n--danger', {}), /одной строкой/);
    assert.throws(() => NativeExecutable.codex('x'.repeat(NATIVE_COMMAND_LIMIT + 1), {}), /одной строкой/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Codex runner starts both the run and the MCP inventory through the connection command', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'sat-codex-wrapper-'));
  class FixtureExecutor extends ProcessExecutor {
    public requests: ProcessRequest[] = [];
    public override async run(request: ProcessRequest): Promise<string> {
      this.requests.push(request);
      if (request.args[0] === 'mcp') return JSON.stringify([{ name: 'simple-ai-tracker' }]);
      return JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'wrapped-answer' } });
    }
  }
  const executor = new FixtureExecutor();
  try {
    const job: AgentJob = {
      runId: 'wrapped', cwd, prompt: 'Инструкции задачи', signal: AbortSignal.timeout(5000),
      profile: { id: 'dev', role: 'developer', runner: RunnerId.Codex, connectionId: 'wrapped', model: 'chosen-model', instructions: '' },
      connection: { id: 'wrapped', label: 'Codex через subcodex', kind: ProviderKind.Native, nativeRunner: RunnerId.Codex,
        nativeCommand: 'subcodex', supportsImages: false },
      settings: structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    };
    const result = await new NativeAgentRunner(RunnerId.Codex, executor).run(job, () => undefined);
    assert.ok(result.text.includes('wrapped-answer'));
    assert.deepEqual(executor.requests.map(request => request.command), ['subcodex', 'subcodex']);
    assert.deepEqual(executor.requests[0].args.slice(0, 2), ['mcp', 'list']);
    assert.equal(executor.requests[1].args[0], 'exec');
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
