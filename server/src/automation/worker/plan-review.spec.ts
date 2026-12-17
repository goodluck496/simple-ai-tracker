import { asyncList } from '../../core/async-list.js';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_AUTOMATION_SETTINGS, type AgentJob, type AgentOutcome } from '../../../../shared/automation/contracts.js';
import { createContainer } from '../../bootstrap/container.js';
import { SilentLogger } from '../../core/logger.js';
import { TrackerToolRegistry } from '../../mcp/tools.js';
import { codeRequirements, planReviewKey } from '../automation-shared.js';
import { guardMap, guardPlan } from '../plan-gate.js';
import { AgentRunnerRegistry } from '../runners/registry.js';
import { PipelineWorker } from './pipeline-worker.js';
import { gitFixture } from './testing/git-fixture.js';

test('plan review returns feedback to the analyst, waits for answers and publishes only the approved plan', async () => {
  const fixture = await gitFixture();
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const registry = new TrackerToolRegistry(app);
    const roles = ['analyst', 'plan-reviewer', 'developer'] as const;
    await app.automationService.configure({
      ...DEFAULT_AUTOMATION_SETTINGS, repositoryPath: fixture.repository, baseBranch: 'master',
      connections: [{ id: 'native', label: 'Native', kind: 'native', supportsImages: false }],
      agents: roles.map(role => ({ id: role, role, runner: 'codex', model: 'fixture', connectionId: 'native', instructions: '' })),
      pipeline: [...roles], checks: [{ command: process.execPath, args: ['--version'] }],
    });
    const task = await app.taskService.createTask({ title: 'Update the answer' });
    const run = await app.automationService.enqueue(task.id);
    const calls: string[] = [];
    const approvedPlan = '1. Update a.txt to blue.\n2. Verify a.txt contains blue.';
    class Fixtures extends AgentRunnerRegistry {
      public override get() {
        return { id: 'codex' as const, async run(job: AgentJob) {
          const role = job.profile.role;
          const count = calls.filter(previous => previous === role).length + 1;
          calls.push(role);
          const order = JSON.parse(await readFile(path.join(job.cwd, '.sat/work-order.json'), 'utf8'));
          let outcome: AgentOutcome;
          if (role === 'analyst') {
            if (count === 2) assert.equal(order.planProposal.feedback, 'Specify the expected value.');
            if (count === 3) assert.match(JSON.stringify(order.task.questions), /Use blue/);
            outcome = { verdict: 'pass', summary: 'Proposed plan', plan: [
              '1. Update a.txt.', '1. Update a.txt using the expected color.', approvedPlan,
            ][count - 1] };
          } else if (role === 'plan-reviewer') {
            assert.equal((await app.taskService.getTaskCard(task.id)).plan, null, 'Draft is not attached before approval');
            assert.ok(order.planProposal.plan.startsWith('1. Update a.txt'));
            if (count === 1) outcome = { verdict: 'changes_requested', summary: 'Specify the expected value.' };
            else if (count === 2) outcome = { verdict: 'questions', summary: 'Need the desired color.', questions: ['Which color?'] };
            else {
              assert.equal(order.planProposal.plan, approvedPlan);
              outcome = { verdict: 'pass', summary: 'Verified the plan', plan: 'This must not replace the proposal.' };
            }
          } else {
            assert.equal((await app.taskService.getTaskCard(task.id)).plan?.content, approvedPlan);
            assert.equal(order.planProposal, undefined);
            await writeFile(path.join(job.cwd, 'a.txt'), 'blue\n');
            assert.equal(await readFile(path.join(job.cwd, 'a.txt'), 'utf8'), 'blue\n');
            await writeFile(path.join(job.cwd, '.sat/milestones.json'), JSON.stringify({ milestones: [
              { stepId: 'S1', status: 'done', evidence: 'Updated a.txt' },
              { stepId: 'S2', status: 'done', evidence: 'Read a.txt and confirmed blue' },
            ] }));
            outcome = { verdict: 'pass', summary: 'Updated the answer', commitMessage: `[#${task.id}] - Обновлён ответ для проверки плана` };
          }
          return { text: JSON.stringify(outcome) };
        } };
      }
    }
    const worker = new PipelineWorker({ async call<T>(name: string, args = {}): Promise<T> {
      const result = await registry.call(name, args);
      const response = result.content.filter(block => block.type === 'text').map(block => block.text).join('');
      if (result.isError) throw new Error(response);
      return JSON.parse(response) as T;
    } }, 'plan-review-fixture', fixture.executor, new Fixtures());

    await worker.tick();
    assert.equal((await app.automationService.detail(run.id)).run.status, 'waiting');
    assert.deepEqual(calls, ['analyst', 'plan-reviewer', 'analyst', 'plan-reviewer']);
    const question = (await app.taskService.getTaskCard(task.id)).unansweredQuestions[0];
    await app.taskService.answerQuestions({ id: task.id, answers: [{ questionId: question.id, answer: 'Use blue' }], actor: 'user' });
    await app.automationService.resume(run.id);
    await worker.tick();
    const result = (await app.automationService.detail(run.id)).run;
    assert.equal(result.status, 'review', result.summary);
    assert.equal(result.revision, 0, 'Plan returns do not consume implementation revisions');
    assert.deepEqual(calls.slice(4), ['analyst', 'plan-reviewer', 'developer']);
    assert.equal((await app.taskService.getTaskCard(task.id)).planHistory.length, 1);
  } finally {
    await app.close();
    await fixture.dispose();
  }
});

import { planReviewPanelPreset } from '../../../../shared/automation/migrations/presets-plan-panel.js';

test('worker runs three distinct planning calls and three critics before write', async () => {
  const fixture = await gitFixture();
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const registry = new TrackerToolRegistry(app);
    const roles = ['developer', 'plan-reviewer'] as const;
    const settings = {
      ...DEFAULT_AUTOMATION_SETTINGS, repositoryPath: fixture.repository, baseBranch: 'master',
      connections: [{ id: 'native', label: 'Native', kind: 'native' as const, supportsImages: false }],
      agents: roles.map(role => ({ id: role, role, runner: 'antigravity' as const, model: 'fixture', connectionId: 'native', instructions: '' })),
      pipeline: ['developer'], checks: [{ command: process.execPath, args: ['--version'] }],
    };
    const workflowGraph = planReviewPanelPreset.build(settings);
    const planner = workflowGraph.nodes.find(n => n.id === 'rp-dev-plan')!;
    if (planner.kind === 'agent') planner.planRounds = 3;
    await app.automationService.configure({ ...settings, workflowGraph });
    const task = await app.taskService.createTask({ title: 'Update the answer' });
    const run = await app.automationService.enqueue(task.id);
    const calls: string[] = [];
    const plan = '1. Edit a.txt. Verify: text is blue\n2. Check a.txt. Verify: exact match';
    class Fixtures extends AgentRunnerRegistry {
      public override get() {
        return { id: 'codex' as const, async run(job: AgentJob) {
          const order = JSON.parse(await readFile(path.join(job.cwd, '.sat/work-order.json'), 'utf8'));
          const memory = await readFile(path.join(job.cwd, '.sat/memory.md'), 'utf8');
          if (job.profile.role === 'developer' && calls.length) {
            assert.match(memory, /Edit a.txt/);
            assert.match(job.prompt, /\.sat\/memory.md/);
          } else assert.equal(memory, '');
          const session = 'a1234567-1234-4123-9123-123456789abc';
          if (job.profile.role === 'developer') {
            assert.equal(job.sessionId, calls.length ? session : undefined, 'session after calls: ' + calls.join(','));
            job.onSession?.(session);
          } else assert.equal(job.sessionId, undefined);
          if (job.readOnly) {
            if (calls.length) assert.equal(order.planProposal.plan, plan);
            assert.equal((await app.taskService.getTaskCard(task.id)).plan, null);
            calls.push(job.profile.role);
            return { text: JSON.stringify({ verdict: 'pass', summary: 'Verified', plan: job.profile.role === 'developer' ? plan : '' }) };
          }
          calls.push('write');
          assert.equal((await app.taskService.getTaskCard(task.id)).plan?.content, plan);
          await writeFile(path.join(job.cwd, 'a.txt'), 'blue\n');
          assert.equal(await readFile(path.join(job.cwd, 'a.txt'), 'utf8'), 'blue\n');
          await job.onCheckpoint?.({ summary: 'Verified text', completedSteps: ['S1', 'S2'] }, [
            { stepId: 'S1', evidence: 'Updated a.txt' }, { stepId: 'S2', evidence: 'Read a.txt and confirmed blue' },
          ]);
          return { text: JSON.stringify({ verdict: 'pass', summary: 'Verified', commitMessage: `[#${task.id}] - Обновлён ответ для проверки плана` }) };
        } };
      }
    }
    const worker = new PipelineWorker({ async call<T>(name: string, args = {}): Promise<T> {
      const result = await registry.call(name, args);
      const response = result.content.filter(block => block.type === 'text').map(block => block.text).join('');
      if (result.isError) throw new Error(response);
      return JSON.parse(response) as T;
    } }, 'plan-review-fixture', fixture.executor, new Fixtures());

    await worker.tick();

    const result = (await app.automationService.detail(run.id)).run;
    assert.equal(result.status, 'review', result.summary);
    assert.deepEqual(result.planGate?.completedSteps, ['S1', 'S2']);
    const last = result.usageAttempts!.at(-1)!;
    assert.equal(last.contextNodeId, 'rp-dev-exec');
    const snapshot = await app.automationService.agentContext(result.id, last.id);
    assert.equal(snapshot.mode, 'session');
    assert.match(snapshot.memory, /Edit a.txt/);
    assert.ok(snapshot.report?.files.includes('a.txt'));
    assert.deepEqual(snapshot.report?.completed, ['S1', 'S2']);
    assert.equal(snapshot.report?.note?.summary, 'Verified text');
    await assert.rejects(async () => await app.automationService.agentContext('other', last.id));
    assert.deepEqual(calls, ['developer','developer','developer','plan-reviewer','plan-reviewer','plan-reviewer','write']);
  } finally { await app.close(); await fixture.dispose(); }
});

test('source map: analyst hands verified source and only relevant skills to developer', async () => {
  const fixture = await gitFixture();
  const app = await createContainer({ config: { appRoot: fixture.root, dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    await writeFile(path.join(fixture.repository, 'service.ts'), 'export function refresh() {}\n');
    await fixture.git(['add','service.ts']);
    await fixture.git(['commit','-m','source']);
    const registry = new TrackerToolRegistry(app);
    const roles = ['analyst', 'developer'] as const;
    const skills = (await asyncList.map(['Authentication','Styles'], async name => await app.automationService.skillLibrary.save({
      name, description: name + ' conventions', content: 'Private instructions for ' + name,
    })));
    const settings = {
      ...DEFAULT_AUTOMATION_SETTINGS, repositoryPath: fixture.repository, baseBranch: 'master',
      connections: [{ id: 'native', label: 'Native', kind: 'native' as const, supportsImages: false }],
      agents: roles.map(role => ({ id: role, role, runner: 'codex' as const, model: 'fixture', connectionId: 'native', instructions: '' })),
      skillBindings: skills.map(s => ({ skillId: s.id, roles: ['developer' as const] })),
      pipeline: [...roles], checks: [{ command: process.execPath, args: ['--version'] }],
    };
    const workflowGraph = planReviewPanelPreset.build(settings);
    await app.automationService.configure({ ...settings, workflowGraph });
    const task = await app.taskService.createTask({ title: 'Refresh token' });
    const run = await app.automationService.enqueue(task.id);
    const calls: string[] = [];
    class Fixtures extends AgentRunnerRegistry {
      public override get() {
        return { id: 'codex' as const, async run(job: AgentJob) {
          calls.push(job.profile.role);
          if (job.profile.role === 'analyst') {
            assert.equal(job.requireCodeMap, true);
            assert.match(job.prompt, /Authentication conventions/);
            assert.doesNotMatch(job.prompt, /Private instructions/);
            return { text: JSON.stringify({ verdict: 'pass', summary: 'Found refresh', plan: 'Fix token refresh',
              codeMap: { references: [{ file: 'service.ts', symbol: 'function refresh', kind: 'entry', reason: 'Refresh entry point' }],
                skills: [{ id: skills[0].id, reason: 'Authentication change' }] } }) };
          }
          assert.deepEqual(job.librarySkills?.map(skill => skill.id), [skills[0].id]);
          assert.match(job.prompt, /Refresh entry point/);
          return { text: JSON.stringify({ verdict: 'questions', summary: 'Clarify', questions: ['Which timeout?'] }) };
        } };
      }
    }
    const worker = new PipelineWorker({ async call<T>(name: string, args = {}): Promise<T> {
      const result = await registry.call(name, args);
      const response = result.content.filter(block => block.type === 'text').map(block => block.text).join('');
      if (result.isError) throw new Error(response);
      return JSON.parse(response) as T;
    } }, 'plan-review-fixture', fixture.executor, new Fixtures());

    await worker.tick();

    const result = (await app.automationService.detail(run.id)).run;
    assert.equal(result.status, 'waiting', result.summary);
    assert.deepEqual(calls, ['analyst', 'developer']);
    assert.equal(result.codeMap?.references[0].line, 1);
    assert.equal(result.codeMap?.references[0].indexed, false);
  } finally { await app.close(); await fixture.dispose(); }
});

test('freshness keys: answering existing questions preserves codeRequirements and planReviewKey, new question invalidates them', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const task = await app.taskService.createTask({ title: 'Refresh token', description: 'Keep session alive' });
    await app.taskService.askQuestions({ id: task.id, questions: ['Which timeout?'], actor: 'agent' });
    const withOpenQuestion = await app.taskService.getTaskCard(task.id);
    const reqBeforeAnswer = codeRequirements(withOpenQuestion);
    const planKeyBeforeAnswer = planReviewKey(withOpenQuestion);

    const questionId = withOpenQuestion.questions[0].id;
    await app.taskService.answerQuestions({ id: task.id, answers: [{ questionId, answer: '30s' }], actor: 'user' });
    const withAnswer = await app.taskService.getTaskCard(task.id);
    assert.equal(codeRequirements(withAnswer), reqBeforeAnswer);
    assert.equal(planReviewKey(withAnswer), planKeyBeforeAnswer);

    await app.taskService.answerQuestions({ id: task.id, answers: [{ questionId, answer: '60s' }], actor: 'user' });
    const withEditedAnswer = await app.taskService.getTaskCard(task.id);
    assert.equal(codeRequirements(withEditedAnswer), reqBeforeAnswer);
    assert.equal(planReviewKey(withEditedAnswer), planKeyBeforeAnswer);

    const settings = {
      ...DEFAULT_AUTOMATION_SETTINGS,
      agents: [
        { id: 'analyst', role: 'analyst' as const, runner: 'codex' as const, model: 'fixture', connectionId: 'native', instructions: '' },
        { id: 'developer', role: 'developer' as const, runner: 'codex' as const, model: 'fixture', connectionId: 'native', instructions: '' },
        { id: 'plan-reviewer', role: 'plan-reviewer' as const, runner: 'codex' as const, model: 'fixture', connectionId: 'native', instructions: '' },
      ],
      pipeline: ['analyst', 'developer'],
    };
    const workflowGraph = planReviewPanelPreset.build(settings);
    const run = {
      stage: 1,
      settings: { ...settings, workflowGraph },
      workflowState: { activeNodeId: 'rp-dev-exec' },
      codeMap: { requirements: reqBeforeAnswer },
      planGate: { approvedKey: planKeyBeforeAnswer },
    } as Parameters<typeof guardMap>[0];

    assert.doesNotThrow(() => guardMap(run, codeRequirements(withEditedAnswer)));
    assert.doesNotThrow(() => guardPlan(run, planReviewKey(withEditedAnswer)));

    await app.taskService.askQuestions({ id: task.id, questions: ['Should refresh rotate token?'], actor: 'user' });
    const withNewQuestion = await app.taskService.getTaskCard(task.id);
    assert.notEqual(codeRequirements(withNewQuestion), reqBeforeAnswer);
    assert.notEqual(planReviewKey(withNewQuestion), planKeyBeforeAnswer);
    assert.throws(() => guardMap(run, codeRequirements(withNewQuestion)), /Разработка заблокирована/);
    assert.throws(() => guardPlan(run, planReviewKey(withNewQuestion)), /Запись заблокирована/);
  } finally {
    await app.close();
  }
});
