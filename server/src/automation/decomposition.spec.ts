import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Decomposition, type DecomposedTask } from '../../../shared/automation/decomposition.js';
import { createContainer } from '../bootstrap/container.js';
import { SilentLogger } from '../core/logger.js';
import { DEFAULT_AUTOMATION_SETTINGS, type AgentRole } from '../../../shared/automation/contracts.js';

function makeTask(key: string, dependsOn: string[] = [], touchedFiles?: string[]): DecomposedTask {
  return {
    key,
    title: `Task ${key}`,
    description: `Deliver ${key}`,
    plan: `1. Implement ${key}.\n2. Run focused test for ${key}.`,
    dependsOn,
    ...(touchedFiles !== undefined ? { touchedFiles } : {}),
  };
}

test('Decomposition.validate enforces 2-6 for new DAGs, 2-12 for legacy, and rejects cycles/unknown/duplicates', () => {
  assert.throws(() => Decomposition.validate([makeTask('A', [], ['a.ts'])]), /2–6/);
  assert.equal(Decomposition.validate([makeTask('A', [], ['a.ts']), makeTask('B', ['A'], ['b.ts'])]).length, 2);
  const six = Array.from({ length: 6 }, (_, i) => makeTask(`T${i}`, [], [`f${i}.ts`]));
  assert.equal(Decomposition.validate(six).length, 6);
  const seven = Array.from({ length: 7 }, (_, i) => makeTask(`T${i}`, [], [`f${i}.ts`]));
  assert.throws(() => Decomposition.validate(seven), /2–6/);
  assert.equal(Decomposition.validate(seven, { mode: 'legacy' }).length, 7);
  assert.throws(() => Decomposition.validate(Array.from({ length: 13 }, (_, i) => makeTask(`T${i}`)), { mode: 'legacy' }), /2–12/);

  assert.throws(() => Decomposition.validate([makeTask('A', ['missing']), makeTask('B')]), /unknown/);
  assert.throws(() => Decomposition.validate([makeTask('A', ['A']), makeTask('B')]), /self/);
  assert.throws(() => Decomposition.validate([makeTask('A'), makeTask('a')]), /Duplicate/);
  assert.throws(() => Decomposition.validate([makeTask('A', ['B']), makeTask('B', ['A'])]), /cycle/);
});

test('Decomposition normalizes touchedFiles, deduplicates, and rejects absolute or escaping paths', () => {
  const [a, b] = Decomposition.validate([
    makeTask('A', [], ['./src\\api\\routes.ts', 'src/api/./routes.ts', 'src/sub/../util.ts']),
    makeTask('B', [], []),
  ], { caseInsensitive: true });
  assert.deepEqual(a.touchedFiles, ['src/api/routes.ts', 'src/util.ts']);
  assert.deepEqual(b.touchedFiles, []);

  for (const badPath of ['/etc/passwd', 'C:\\Windows\\win.ini', '~/secret', '../outside.ts', 'a/../../outside.ts', '   ', './']) {
    assert.throws(() => Decomposition.validate([makeTask('A', [], [badPath]), makeTask('B', [], [])]));
  }
});

test('Decomposition.buildDraft computes diamond layers, adds deterministic conflict edges, and distinguishes omitted vs [] touchedFiles', () => {
  // Diamond with disjoint touchedFiles -> B and C stay parallel in layer 1
  const diamond = Decomposition.buildDraft([
    makeTask('A', [], ['shared/base.ts']),
    makeTask('B', ['A'], ['server/b.ts']),
    makeTask('C', ['A'], ['web/c.ts']),
    makeTask('D', ['B', 'C'], ['web/d.ts']),
  ], { requirementsKey: 'req', planContentHash: 'plan' });
  assert.equal(diamond.version, 2);
  assert.equal(diamond.phase, 'draft');
  assert.equal(diamond.revision, 1);
  const byKey = new Map(diamond.nodes.map(n => [n.key, n]));
  assert.equal(byKey.get('A')?.layer, 0);
  assert.equal(byKey.get('B')?.layer, 1);
  assert.equal(byKey.get('C')?.layer, 1);
  assert.equal(byKey.get('D')?.layer, 2);
  assert.equal(diamond.edges.every(e => !e.auto), true);

  // Overlapping normalized path adds deterministic edge following analyst order
  const overlap = Decomposition.buildDraft([
    makeTask('First', [], ['./src\\shared.ts']),
    makeTask('Second', [], ['src/shared.ts']),
  ], { requirementsKey: 'req', planContentHash: 'plan', caseInsensitive: true });
  const autoEdge = overlap.edges.find(e => e.from === 'First' && e.to === 'Second');
  assert.ok(autoEdge, 'Overlapping touchedFiles must add deterministic edge First -> Second');
  assert.equal(autoEdge.auto, true);
  assert.equal(autoEdge.reasonKind, 'shared_file');
  assert.match(autoEdge.reason ?? '', /src\/shared\.ts/);

  // Transitive dependency is sufficient: no redundant auto edge between A and C
  const transitive = Decomposition.buildDraft([
    makeTask('A', [], ['shared.ts']),
    makeTask('B', ['A'], ['other.ts']),
    makeTask('C', ['B'], ['shared.ts']),
  ], { requirementsKey: 'req', planContentHash: 'plan' });
  assert.equal(transitive.edges.some(e => e.from === 'A' && e.to === 'C'), false);

  // Omitted touchedFiles enforces exclusive ordering; explicit [] allows parallel execution
  const omittedVsEmpty = Decomposition.buildDraft([
    makeTask('Unknown', []), // touchedFiles omitted
    makeTask('NoFiles', [], []),
    makeTask('NoFiles2', [], []),
  ], { requirementsKey: 'req', planContentHash: 'plan' });
  assert.ok(omittedVsEmpty.edges.some(e => e.from === 'Unknown' && e.to === 'NoFiles' && e.reasonKind === 'unknown_files' && e.reason === 'Файлы не указаны'));
  assert.ok(omittedVsEmpty.edges.some(e => e.from === 'Unknown' && e.to === 'NoFiles2' && e.reasonKind === 'unknown_files'));
  assert.equal(omittedVsEmpty.edges.some(e => (e.from === 'NoFiles' && e.to === 'NoFiles2') || (e.from === 'NoFiles2' && e.to === 'NoFiles')), false);
});

test('Decomposition.applyDraftEdges allows removing redundant edge when transitive path remains, rejects unsafe removal or cycles', () => {
  const draft = Decomposition.buildDraft([
    makeTask('A', [], ['shared.ts']),
    makeTask('B', ['A'], ['other.ts']),
    makeTask('C', ['A', 'B'], ['shared.ts']),
  ], { requirementsKey: 'req', planContentHash: 'plan' });

  // Removing direct A -> C is safe because A -> B -> C still orders A and C
  const withoutDirect = Decomposition.applyDraftEdges(draft, [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }]);
  assert.equal(withoutDirect.revision, 2);
  assert.equal(withoutDirect.edges.length, 2);

  // Removing B -> C leaves A and C unordered despite shared.ts
  assert.throws(() => Decomposition.applyDraftEdges(withoutDirect, [{ from: 'A', to: 'B' }]), /общий файл/);

  // Adding cycle C -> A is rejected
  assert.throws(() => Decomposition.applyDraftEdges(withoutDirect, [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }, { from: 'C', to: 'A' }]), /Цикл/);
});

test('published DAG draft releases lease and exposes zero claimable children until confirmed', async () => {
  const app = await createContainer({ config: { dbPath: ':memory:' }, logger: new SilentLogger() });
  try {
    const roles: AgentRole[] = ['analyst', 'developer', 'reviewer'];
    await app.automationService.configure({
      ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      repositoryPath: '/project',
      connections: [{ id: 'n', label: 'Native', kind: 'native', supportsImages: false }],
      agents: roles.map(role => ({ id: role, role, runner: 'codex', connectionId: 'n', model: 'm', instructions: '' })),
      pipeline: roles,
      checks: [{ command: 'npm', args: ['test'] }],
    });
    const feature = await app.taskService.createTask({ title: 'Decomposed feature', type: 'feature', description: 'Build two independent parts' });
    const queued = await app.automationService.enqueue(feature.id);
    const run = (await app.automationService.claim('worker-1'))!;
    await app.automationService.beginStage(run.id, run.leaseToken!);
    const afterAnalyst = await app.automationService.completeStage(run.id, run.leaseToken!, {
      verdict: 'pass',
      summary: 'Draft ready',
      plan: '# Feature plan\n1. Part A and Part B.',
      decomposition: [
        makeTask('A', [], ['src/a.ts']),
        makeTask('B', [], ['src/b.ts']),
      ],
    }, `sat/${run.id}`, 'a'.repeat(40));

    assert.equal(afterAnalyst.status, 'waiting');
    assert.equal(afterAnalyst.leaseToken, null);
    assert.equal(afterAnalyst.dag?.phase, 'draft');
    assert.equal((await app.taskService.getTaskCard(feature.id)).subtasks.length, 0);
    assert.equal((await app.automationService.claim('worker-2')), null, 'Unconfirmed draft must not dispatch children');
    assert.equal((await app.automationService.getTaskDag(feature.id))?.dag.nodes.length, 2);
  } finally {
    await app.close();
  }
});
