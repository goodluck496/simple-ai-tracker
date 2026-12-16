import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { DEFAULT_AUTOMATION_SETTINGS, ProviderKind } from '../../../shared/automation/contracts.js';
import {PipelineDoctor} from './pipeline-doctor.js';
import type {AgentRun} from '../../../shared/automation/contracts.js';

test('changed requirements diagnosis is deterministic despite old npm/build logs and never calls a model',async()=>{
  const doctor=new PipelineDoctor(undefined,async()=>{assert.fail('Routing state must not use a model');});
  const run={summary:'Requirements changed after routing; restart the run.',settings:{...DEFAULT_AUTOMATION_SETTINGS}} as AgentRun;
  const fix=await doctor.diagnose(run,['npm ci completed','old TypeScript build warning']);
  assert.equal(fix.action,'retry_stage');assert.equal(fix.diagnosis?.confidence,'confirmed');
  assert.match(fix.applyLabel!,/Обновить требования/);assert.equal(fix.diff,'');assert.equal(fix.diagnosis?.steps.length,3);
});
test('unexplained failure is labelled unknown and gives investigation steps without an invented patch',async()=>{
  const doctor=new PipelineDoctor();
  const run={summary:'Agent stopped unexpectedly',stage:1,settings:{...DEFAULT_AUTOMATION_SETTINGS}} as AgentRun;
  const fix=await doctor.diagnose(run,[]);
  assert.equal(fix.diagnosis?.confidence,'unknown');assert.equal(fix.action,'advice_only');assert.equal(fix.diff,'');
  assert.ok(fix.diagnosis!.steps.length>0);assert.match(fix.title,/не установлена/);
});
test('provider usage limit gives an access recovery plan instead of a code repair',async()=>{
  const doctor=new PipelineDoctor(undefined,async()=>assert.fail('No model needed for usage limits'));
  const run={summary:'designer/codex failed: подробности доступны у исполнителя',settings:{...DEFAULT_AUTOMATION_SETTINGS}} as AgentRun;
  const fix=await doctor.diagnose(run,["Error: You've hit your usage limit. Try again at 6:20 PM."]);
  assert.equal(fix.action,'retry_stage');assert.equal(fix.diagnosis?.confidence,'confirmed');
  assert.match(fix.title,/лимитом/);assert.equal(fix.diff,'');
});

test('pipeline doctor creates proposed fix and handles apply/discard', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const task = await app.taskService.createTask({ title: 'Doctor fixture' });
    await app.automationService.configure({
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      repositoryPath: '/fixture',
      connections: [{ id: 'n', label: 'Native', kind: 'native', supportsImages: false }],
      agents: [
        { id: 'a1', role: 'developer', runner: 'codex', connectionId: 'n', model: 'fixture', instructions: '' },
      ],
      pipeline: ['a1'],
      checks: [{ command: 'node', args: ['--version'] }],
    });
    const run = await app.automationService.enqueue(task.id);
    const claimed = (await app.automationService.claim('fixture-worker'))!;
    await app.automationService.fail(claimed.id, claimed.leaseToken!, 'TypeScript build failed: ts(2304) Cannot find name AuthOptions');

    // Diagnose directly
    const fix = await app.automationService.diagnoseFix(run.id);
    assert.ok(fix.id);
    assert.match(fix.title, /синтаксиса|компиляции/);
    assert.ok(fix.explanation.includes('компиляции'));

    const detailWithFix = await app.automationService.detail(run.id);
    assert.ok(detailWithFix.run.proposedFix);
    assert.equal(detailWithFix.item?.proposedFix?.id, fix.id);

    // Discard fix
    const discarded = await app.automationService.discardFix(run.id);
    assert.equal(discarded.proposedFix, null);
    assert.equal((await app.automationService.detail(run.id)).run.proposedFix, null);
  } finally {
    await app.close();
  }
});

test('local connection preset automatically sets trustedExecution on new runs', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const task = await app.taskService.createTask({ title: 'Local model fixture' });
    assert.equal(task.trustedExecution, false);

    await app.automationService.configure({
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      repositoryPath: '/fixture',
      connections: [
        { id: 'ollama-conn', label: 'Local Ollama', kind: ProviderKind.Ollama, baseUrl: 'http://localhost:11434', supportsImages: false, isLocal: true },
      ],
      agents: [
        { id: 'a1', role: 'developer', runner: 'model-api', connectionId: 'ollama-conn', model: 'qwen2.5-coder', instructions: '' },
      ],
      pipeline: ['a1'],
      checks: [{ command: 'node', args: ['--version'] }],
    });

    const run = await app.automationService.enqueue(task.id);
    assert.equal(run.trustedExecution, true, 'Run with local model must have trustedExecution enabled automatically');
  } finally {
    await app.close();
  }
});

test('doctor queues a fresh repair in the saved worktree with the existing budget', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const task = await app.taskService.createTask({ title: 'Repair fixture' });
    const service = app.automationService;
    await service.configure({
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS), repositoryPath: '/fixture', maxRevisions: 1,
      connections: [{ id: 'n', label: 'Native', kind: 'native', supportsImages: false }],
      agents: [{ id: 'dev', role: 'developer', runner: 'codex', connectionId: 'n', model: 'fixture', instructions: '' }],
      pipeline: ['dev'], checks: [{ command: 'node', args: ['--version'] }],
    });
    const run = await service.enqueue(task.id);
    const owned = (await service.claim('fixture-worker'))!;
    const checkout = { repositoryRoot: '/fixture', worktreePath: '/fixture-worktree', baseSha: 'b'.repeat(40), dependencyMode: 'isolated' };
    await service.checkout(run.id, owned.leaseToken!, checkout);
    await service.beginStage(run.id, owned.leaseToken!);
    await service.fail(run.id, owned.leaseToken!, 'TypeScript build failed: ts(2304) Cannot find name AuthOptions');
    assert.equal((await service.diagnoseFix(run.id)).action, 'repair_stage');
    const queued = await service.applyFix(run.id);
    assert.equal(queued.status, 'queued');
    assert.equal(queued.revision, 1);
    assert.deepEqual(queued.checkout, checkout);
    assert.equal(queued.usageAttempts?.length, 1);
    assert.match(queued.doctorRepair?.diagnostic ?? '', /AuthOptions/);
    await assert.rejects(service.applyFix(run.id), /Нет предложенного исправления/);
    const repair = (await service.claim('fixture-worker'))!;
    const failed = await service.completeStage(run.id, repair.leaseToken!, { verdict: 'changes_requested', summary: 'Check still fails' }, 'sat/fixture', 'c'.repeat(40), undefined, true);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.doctorRepair, undefined);
  } finally {
    await app.close();
  }
});


test('doctor consults model and uses its recommendations', async () => {
  const mockFetch = async () => ({
    ok: true,
    json: async () => ({
      choices: [{
        message: {
          content: JSON.stringify({
            title: 'Анализ через локальную модель Ollama',
            explanation: 'Модель выявила отсутствие файла конфигурации',
            scope: 'worktree',
            action: 'patch_code'
          })
        }
      }]
    })
  });

  const { PipelineDoctor } = await import('./pipeline-doctor.js');
  const doctor = new PipelineDoctor(undefined, mockFetch as unknown as typeof fetch);

  const run: any = {
    id: 'run-1',
    taskId: 'TASK-1',
    stage: 0,
    summary: 'Build failure in module',
    settings: {
      ...DEFAULT_AUTOMATION_SETTINGS,
      doctorConnectionId: 'my-ollama',
      doctorModel: 'qwen2.5-coder:7b',
      connections: [
        { id: 'my-ollama', label: 'Моя Ollama', kind: ProviderKind.Ollama, baseUrl: 'http://localhost:11434', supportsImages: false, isLocal: true }
      ],
      agents: []
    }
  };

  const fix = await doctor.diagnose(run, ['error TS2304']);
  assert.equal(fix.title, 'Анализ через локальную модель Ollama');
  assert.equal(fix.explanation, 'Модель выявила отсутствие файла конфигурации');
  assert.equal(fix.model, 'Моя Ollama (qwen2.5-coder:7b)');
  assert.equal(fix.scope, 'worktree');
});

test('doctor detects clean target checkout failure and diagnoses repository scope', async () => {
  const { PipelineDoctor } = await import('./pipeline-doctor.js');
  const doctor = new PipelineDoctor();

  const run: any = {
    id: 'run-2',
    taskId: 'SAT-28',
    stage: 0,
    summary: 'Automatic integration requires a clean target checkout. Preserve its changes or select manual review before starting.',
    settings: {
      ...DEFAULT_AUTOMATION_SETTINGS,
      connections: [],
      agents: []
    }
  };

  const fix = await doctor.diagnose(run, ['Automatic integration requires a clean target checkout.']);
  assert.equal(fix.scope, 'repository');
  assert.equal(fix.action, 'commit_dirty_repo');
  assert.match(fix.title, /Сохранение локальных файлов/);
  assert.ok(fix.explanation.includes('Автоматическая интеграция требует чистого состояния'));
});


test('doctor respects doctorAgent profile configuration and custom instructions', async () => {
  let capturedBody: any;
  const mockFetch = async (_url: string, init: any) => {
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              title: 'Специальный анализ доктор-агента',
              explanation: 'Диагностика по кастомной инструкции',
              scope: 'worktree',
              action: 'patch_code'
            })
          }
        }]
      })
    };
  };

  const { PipelineDoctor } = await import('./pipeline-doctor.js');
  const doctor = new PipelineDoctor(undefined, mockFetch as unknown as typeof fetch);

  const run: any = {
    id: 'run-doctor-agent',
    taskId: 'TASK-DOC',
    stage: 0,
    summary: 'Custom failure',
    settings: {
      ...DEFAULT_AUTOMATION_SETTINGS,
      connections: [
        { id: 'doc-conn', label: 'Доктор Коннект', kind: ProviderKind.Ollama, baseUrl: 'http://localhost:11434', supportsImages: false, isLocal: true }
      ],
      agents: [],
      doctorAgent: {
        id: 'pipeline-doctor',
        role: 'doctor',
        runner: 'model-api',
        connectionId: 'doc-conn',
        model: 'deepseek-coder:14b',
        instructions: 'КАСТОМНАЯ ИНСТРУКЦИЯ ДОКТОРА'
      }
    }
  };

  const fix = await doctor.diagnose(run, ['some error']);
  assert.equal(fix.title, 'Специальный анализ доктор-агента');
  assert.equal(fix.model, 'Доктор Коннект (deepseek-coder:14b)');
  assert.ok(capturedBody.messages[0].content.includes('КАСТОМНАЯ ИНСТРУКЦИЯ ДОКТОРА'));
});

test('doctor detects uncommitted check artifacts, proposes accept_risk, and applies exclude', async () => {
  const { PipelineDoctor } = await import('./pipeline-doctor.js');
  const doctor = new PipelineDoctor();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sat-doctor-check-'));
  const git = (args: string[]) => execSync(`git ${args.join(' ')}`, { cwd: tmp, encoding: 'utf8' });

  try {
    git(['init']);
    git(['config', 'user.name', 'Tester']);
    git(['config', 'user.email', 'tester@example.com']);
    fs.writeFileSync(path.join(tmp, 'app.ts'), 'console.log("hello");\n');
    git(['add', '.']);
    git(['commit', '-m', 'initial']);

    // Create untracked test artifact
    fs.mkdirSync(path.join(tmp, 'test-results'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'test-results', 'junit.xml'), '<xml/>\n');

    const run: any = {
      id: 'run-uncommitted-checks',
      taskId: 'SAT-99',
      stage: 1,
      summary: 'Checks changed the tested commit or left uncommitted files.',
      checkout: {
        repositoryRoot: tmp,
        worktreePath: tmp,
        baseSha: 'dummy',
        dependencyMode: 'isolated'
      },
      settings: {
        ...DEFAULT_AUTOMATION_SETTINGS,
        connections: [],
        agents: []
      }
    };

    const fix = await doctor.diagnose(run, ['Checks changed the tested commit or left uncommitted files.']);
    assert.equal(fix.scope, 'worktree');
    assert.equal(fix.action, 'accept_risk');
    assert.equal(fix.applyLabel, 'Принять риск и продолжить');
    assert.match(fix.title, /Неотслеживаемые файлы или артефакты после проверок/);
    assert.ok(fix.files.some(f => f.includes('junit.xml')));

    // Apply the fix
    await doctor.apply(run, fix);

    // Verify git ls-files now reports clean worktree
    const remainingUntracked = git(['ls-files', '--others', '--exclude-standard']).trim();
    assert.equal(remainingUntracked, '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
