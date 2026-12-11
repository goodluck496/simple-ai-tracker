import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AutomationSettingsValidator } from './settings.js';
import { CONNECTION_PRESETS } from '../../../shared/automation/presets.js';
import { AgentRole, DEFAULT_AUTOMATION_SETTINGS, RUNNER_IDS, ProviderKind, RunnerId,
  type AgentProfile, type AutomationSettings, type ModelConnection } from '../../../shared/automation/contracts.js';
import { WorkflowNodeKind, type WorkflowGraph } from '../../../shared/automation/workflow-graph.js';
import { PROVIDER_PRESET_LIMITS, ProviderPresets, TeamConsolidation, type ProviderPreset } from '../../../shared/automation/provider-presets.js';

test('every supported runner is available through a connection preset and native selection survives renamed labels', () => {
  assert.deepEqual(new Set(CONNECTION_PRESETS.map(p => p.runner)), new Set(RUNNER_IDS));
  const validator = new AutomationSettingsValidator();
  for (const preset of CONNECTION_PRESETS) {
    const settings = validator.validate({ ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
      connections: [{ ...preset.connection, id: preset.id, label: 'Переименованное подключение' }] });
    assert.equal(settings.connections[0].nativeRunner, preset.connection.kind === ProviderKind.Native ? preset.runner : undefined);
  }
  assert.throws(() => validator.validate({ ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
    connections: [{ id: 'bad', label: 'Native', kind: ProviderKind.Native, supportsImages: false, nativeRunner: RunnerId.ModelApi }] }), /native runner/);
});

const connections = (): ModelConnection[] => [
  { id: 'codex', label: 'Codex CLI', kind: ProviderKind.Native, nativeRunner: RunnerId.Codex, supportsImages: false },
  { id: 'local', label: 'Ollama', kind: ProviderKind.Ollama, baseUrl: 'http://localhost:11434', supportsImages: false, isLocal: true },
];

const profile = (id: string, role: AgentRole, connectionId: string, model: string): AgentProfile => ({
  id, role, connectionId, model, instructions: `${role} instructions`,
  runner: connectionId === 'local' ? RunnerId.ModelApi : RunnerId.Codex,
});

const team = (agents: AgentProfile[], pipeline: string[], extra: Partial<AutomationSettings> = {}): AutomationSettings => ({
  ...structuredClone(DEFAULT_AUTOMATION_SETTINGS),
  repositoryPath: 'E:/repo', baseBranch: 'main', connections: connections(), agents, pipeline, ...extra,
});

const preset = (overrides: Partial<ProviderPreset> = {}): ProviderPreset => ({
  id: 'preset-1', name: 'Codex CLI · gpt-5', connectionId: 'codex', runner: RunnerId.Codex, model: 'gpt-5', ...overrides,
});

test('applying a preset retargets every role and keeps role semantics intact', () => {
  const agents = [profile('a', AgentRole.Analyst, 'codex', 'gpt-5'), profile('d', AgentRole.Developer, 'local', 'qwen3')];
  const local = preset({ connectionId: 'local', runner: RunnerId.ModelApi, model: 'qwen3-coder' });
  const applied = ProviderPresets.apply(agents, local);
  assert.deepEqual(applied.map(agent => [agent.connectionId, agent.runner, agent.model]),
    [['local', RunnerId.ModelApi, 'qwen3-coder'], ['local', RunnerId.ModelApi, 'qwen3-coder']]);
  assert.deepEqual(applied.map(agent => agent.id), ['a', 'd']);
  assert.deepEqual(applied.map(agent => agent.role), [AgentRole.Analyst, AgentRole.Developer]);
  assert.deepEqual(applied.map(agent => agent.instructions), agents.map(agent => agent.instructions));
  assert.deepEqual(agents.map(agent => agent.model), ['gpt-5', 'qwen3'], 'source team is not mutated');
  assert.deepEqual(ProviderPresets.drift(applied, local), []);
  assert.equal(ProviderPresets.drift(applied, preset()).length, 2);
});

test('preset matching tolerates model whitespace and treats a missing native profile as a mismatch', () => {
  const agent = profile('d', AgentRole.Developer, 'codex', ' gpt-5 ');
  assert.equal(ProviderPresets.matches(agent, preset()), true);
  assert.equal(ProviderPresets.matches({ ...agent, nativeProfile: 'dsh-main' }, preset()), false);
  assert.equal(ProviderPresets.matches({ ...agent, nativeProfile: 'dsh-main' }, preset({ nativeProfile: 'dsh-main' })), true);
});

test('presets are derived from the team bindings once, named after connection and model', () => {
  const agents = [profile('a', AgentRole.Analyst, 'codex', 'gpt-5'), profile('d', AgentRole.Developer, 'local', 'qwen3'),
    profile('r', AgentRole.Reviewer, 'codex', 'gpt-5')];
  const presets = ProviderPresets.fromTeam(agents, connections());
  assert.equal(presets.length, 2);
  assert.deepEqual(presets.map(entry => entry.name), ['Codex CLI · gpt-5', 'Ollama · qwen3']);
  assert.deepEqual(presets.map(entry => entry.id), ['preset-1', 'preset-2']);
  assert.equal(ProviderPresets.active({ ...team(agents, ['a']), providerPresets: presets }), undefined, 'two presets are not auto-selected');
  assert.equal(ProviderPresets.active({ ...team(agents, ['a']), providerPresets: presets, activePresetId: 'preset-2' })?.id, 'preset-2');
  assert.equal(ProviderPresets.list(team(agents, ['a'])).length, 2, 'derived presets are available without saved ones');
});

test('roles without a model produce no preset and never leak a null into the list', () => {
  const draft = profile('n', AgentRole.Developer, 'codex', '');
  assert.deepEqual(ProviderPresets.fromTeam([draft], connections()), [], 'incomplete role yields no preset');
  const presets = ProviderPresets.fromTeam([draft, profile('a', AgentRole.Analyst, 'codex', 'gpt-5')], connections());
  assert.deepEqual(presets.map(entry => [entry.id, entry.name]), [['preset-1', 'Codex CLI · gpt-5']],
    'numbering skips the incomplete role without duplicating ids');
  const list = ProviderPresets.list(team([draft, profile('d', AgentRole.Tester, 'local', 'qwen3')], ['d', 'n']));
  assert.ok(list.every(entry => !!entry && typeof entry.id === 'string'), 'every listed preset is usable');
  assert.deepEqual(list.map(entry => entry.id), ['preset-1']);
  assert.equal(ProviderPresets.active(team([draft], ['n'])), undefined, 'a team of drafts has no active preset');
});

test('consolidation collapses provider duplicates per role and remaps the route', () => {
  const agents = [
    profile('a-codex', AgentRole.Analyst, 'codex', 'gpt-5'), profile('a-local', AgentRole.Analyst, 'local', 'qwen3'),
    profile('d-codex', AgentRole.Developer, 'codex', 'gpt-5'), profile('d-local', AgentRole.Developer, 'local', 'qwen3'),
    profile('r-local', AgentRole.Reviewer, 'local', 'qwen3'), profile('r-codex', AgentRole.Reviewer, 'codex', 'gpt-5'),
  ];
  const input = team(agents, ['a-local', 'd-local', 'r-local']);
  const plan = TeamConsolidation.plan(input);
  assert.deepEqual(plan.agents.map(agent => agent.id), ['a-local', 'd-local', 'r-local'], 'route profiles survive, extra bindings go away');
  assert.deepEqual(plan.pipeline, ['a-local', 'd-local', 'r-local']);
  assert.equal(plan.removed.length, 3);
  assert.deepEqual(plan.removed.map(entry => entry.replacementId), ['a-local', 'd-local', 'r-local']);
  assert.deepEqual(plan.providerPresets.map(entry => entry.name).sort(), ['Codex CLI · gpt-5', 'Ollama · qwen3']);
  assert.equal(plan.activePresetId, plan.providerPresets.find(entry => entry.model === 'qwen3')?.id, 'single surviving binding becomes the team preset');
  assert.deepEqual(plan.issues, []);
  assert.deepEqual(TeamConsolidation.plan(TeamConsolidation.apply(input, plan)).removed, [], 'consolidation is idempotent');
});

test('consolidation keeps every developer a multi-developer route still needs', () => {
  const agents = [
    profile('a', AgentRole.Analyst, 'codex', 'gpt-5'),
    profile('dev-codex', AgentRole.Developer, 'codex', 'gpt-5'), profile('dev-local', AgentRole.Developer, 'local', 'qwen3'),
    profile('dev-spare', AgentRole.Developer, 'local', 'qwen3-small'),
    profile('r', AgentRole.Reviewer, 'codex', 'gpt-5'),
  ];
  const plan = TeamConsolidation.plan(team(agents, ['a', 'dev-codex', 'dev-local', 'r']));
  assert.deepEqual(plan.pipeline, ['a', 'dev-codex', 'dev-local', 'r']);
  assert.deepEqual(plan.agents.map(agent => agent.id), ['a', 'dev-codex', 'dev-local', 'r']);
  assert.deepEqual(plan.removed.map(entry => entry.id), ['dev-spare']);
  assert.equal(plan.activePresetId, undefined, 'mixed routes do not claim a single preset');
});

test('consolidation rewrites graph nodes, the graph library and the routing allowlist', () => {
  const agents = [
    profile('a', AgentRole.Analyst, 'local', 'qwen3'), profile('a-codex', AgentRole.Analyst, 'codex', 'gpt-5'),
    profile('d', AgentRole.Developer, 'local', 'qwen3'),
  ];
  const node = (id: string, role: AgentRole, profileId: string, accessMode: 'read-only' | 'write') =>
    ({ id, kind: WorkflowNodeKind.Agent, label: role, position: { x: 0, y: 0 }, role, profileId, accessMode });
  const graph = {
    id: 'graph-1', name: 'Маршрут', version: '1',
    nodes: [node('n1', AgentRole.Analyst, 'a-codex', 'read-only'), node('n2', AgentRole.Developer, 'd', 'write')],
    edges: [{ id: 'e1', from: 'n1', to: 'n2' }],
  } as unknown as WorkflowGraph;
  const saved = { ...graph, id: 'graph-2', name: 'Сохранённый', nodes: [node('n1', AgentRole.Analyst, 'a-codex', 'read-only')], edges: [] } as unknown as WorkflowGraph;
  const input = team(agents, ['a', 'd'], {
    workflowGraph: graph,
    workflowGraphs: [{ id: 'lib-1', name: 'Сохранённый', savedAt: '2026-01-01T00:00:00.000Z', graph: saved }],
    routingProfileIds: ['a-codex', 'd'],
  });
  const plan = TeamConsolidation.plan(input);
  const nodeProfiles = (value: WorkflowGraph) => value.nodes.flatMap(entry => entry.kind === WorkflowNodeKind.Agent ? [entry.profileId] : []);
  assert.deepEqual(nodeProfiles(plan.workflowGraph!), ['a', 'd']);
  assert.deepEqual(nodeProfiles(plan.workflowGraphs![0].graph), ['a']);
  assert.deepEqual(plan.routingProfileIds, ['a', 'd']);
  assert.deepEqual(plan.affectedGraphs.sort(), ['Сохранённый', 'текущий граф проекта']);
  assert.deepEqual(plan.removed.map(entry => entry.id), ['a-codex']);
});

test('consolidation keeps pipeline routes and fallbacks consistent and leaves the input untouched', () => {
  const agents = [profile('a', AgentRole.Analyst, 'local', 'qwen3'), profile('a-codex', AgentRole.Analyst, 'codex', 'gpt-5'),
    profile('d', AgentRole.Developer, 'local', 'qwen3')];
  const input = team(agents, ['a', 'd'], {
    pipelineRoutes: [{ from: 'a-codex', passTo: 'a-codex', retry: { to: 'a-codex', limit: 1, exhausted: 'ask' } }],
  });
  const plan = TeamConsolidation.plan(input);
  assert.deepEqual(plan.pipelineRoutes, [{ from: 'a', passTo: 'a', retry: { to: 'a', limit: 1, exhausted: 'ask' } }]);
  const applied = TeamConsolidation.apply(input, plan);
  assert.deepEqual(applied.pipelineRoutes, plan.pipelineRoutes);
  assert.equal(input.pipelineRoutes![0].from, 'a-codex', 'input settings are untouched');
  assert.deepEqual(input.agents.map(agent => agent.id), agents.map(agent => agent.id));
});

test('consolidated settings pass the automation validator and keep presets after sanitizing', () => {
  const agents = [profile('a', AgentRole.Analyst, 'local', 'qwen3'), profile('a-codex', AgentRole.Analyst, 'codex', 'gpt-5'),
    profile('d', AgentRole.Developer, 'local', 'qwen3'), profile('r', AgentRole.Reviewer, 'local', 'qwen3')];
  const input = team(agents, ['a', 'd', 'r'], { checks: [{ command: 'npm', args: ['test'] }] });
  const validator = new AutomationSettingsValidator();
  const plan = TeamConsolidation.plan(input);
  const validated = validator.validate(TeamConsolidation.apply(input, plan));
  assert.deepEqual(validated.pipeline, ['a', 'd', 'r']);
  assert.deepEqual(validated.agents.map(agent => agent.id), ['a', 'd', 'r']);
  assert.deepEqual(validated.providerPresets?.map(entry => entry.id), plan.providerPresets.map(entry => entry.id));
  assert.equal(validated.activePresetId, plan.activePresetId);
  assert.equal(validator.validate(team(agents.slice(0, 2), ['a-codex'])).providerPresets, undefined,
    'projects without presets keep working');
});

test('validator rejects presets that would break the provider contracts', () => {
  const validator = new AutomationSettingsValidator();
  const base = team([profile('a', AgentRole.Analyst, 'local', 'qwen3')], ['a']);
  const withPresets = (presets: unknown[], activePresetId?: string) =>
    validator.validate({ ...base, providerPresets: presets, activePresetId });
  assert.throws(() => withPresets([preset({ connectionId: 'codex', runner: RunnerId.ModelApi })]), /API-раннер/);
  assert.throws(() => withPresets([preset({ connectionId: 'local', runner: RunnerId.Codex })]), /нативный раннер/);
  assert.throws(() => withPresets([preset({ model: '  ' })]), /пресеты/);
  assert.throws(() => withPresets([preset({ id: 'bad id' })]), /пресеты/);
  assert.throws(() => withPresets([preset({ connectionId: 'missing' })]), /неизвестное подключение/);
  assert.throws(() => withPresets([preset(), preset()]), /уникальны/);
  assert.throws(() => withPresets([preset({ runner: RunnerId.Custom })]), /свой CLI/);
  assert.throws(() => withPresets([preset()], 'preset-9'), /Активный пресет/);
  assert.throws(() => withPresets(Array.from({ length: PROVIDER_PRESET_LIMITS.maxPresets + 1 },
    (_, index) => preset({ id: `preset-${index}`, name: `p${index}` }))), /не больше/);
  const ok = withPresets([preset()], 'preset-1');
  assert.deepEqual(ok.providerPresets, [preset()]);
  assert.equal(ok.activePresetId, 'preset-1');
});
