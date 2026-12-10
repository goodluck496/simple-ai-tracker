import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DshCli, DshSource, type DshLauncher } from './dsh-cli.js';
import { DshCatalog } from '../../../../shared/automation/dsh-catalog.js';

const DUMP = `# == @deepseek-ai/dsh-base, patched by C:\\Users\\fixture\\.dsh\\cordis.patch.yml
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: deepseek-official
    model: deepseek-v4-flash
- id: permission
  config:
    defaultPreset: workspace-write
- id: headless-runner
  name: '@deepseek-ai/dsh-headless'
- insert:
    - id: mcp-fixture
      name: '@deepseek-ai/dsh-mcp-client'
`;

function executorFor(responses: Record<string, string | Error>): { run(request: { args: string[] }): Promise<string>; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async run(request) {
      calls.push([...request.args]);
      const key = Object.keys(responses).find(marker => request.args.includes(marker));
      const response = key ? responses[key] : undefined;
      if (response === undefined) throw new Error('unexpected CLI call: ' + request.args.join(' '));
      if (response instanceof Error) throw response;
      return response;
    },
  };
}

test('DeepSeek profile names stay a single validated path segment', () => {
  assert.equal(DshCli.isProfileName('sat-agent'), true);
  assert.equal(DshCli.isProfileName('web'), true);
  assert.equal(DshCli.isProfileName(''), false);
  assert.equal(DshCli.isProfileName('a/b'), false);
  assert.equal(DshCli.isProfileName('../web'), false);
  assert.equal(DshCli.isProfileName('x'.repeat(65)), false);
  assert.equal(DshCli.profileDirectory('sat-agent', { DSH_HOME: path.join('tmp', 'home') } as NodeJS.ProcessEnv),
    path.join('tmp', 'home', 'profiles', 'sat-agent'));
  assert.throws(() => DshCli.profileDirectory('../web', { DSH_HOME: 'tmp' } as NodeJS.ProcessEnv), /Некорректное имя профиля/);
});

test('DeepSeek CLI resolves explicit path, PATH shim, bundled desktop runtime and checkout', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sat-dsh-resolve-'));
  try {
    const shim = path.join(root, process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
    await writeFile(shim, process.platform === 'win32' ? '@echo off\n' : '#!/bin/sh\n');
    const script = path.join(root, 'bin.js'); await writeFile(script, 'process.exit(0);\n');
    const desktop = path.join(root, 'Programs', 'DeepSeek Harness', 'resources', 'app');
    await mkdir(path.join(desktop, 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true });
    await writeFile(path.join(desktop, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'process.exit(0);\n');
    const checkout = path.join(root, 'checkout');
    await mkdir(path.join(checkout, 'apps', 'cli', 'lib'), { recursive: true });
    await writeFile(path.join(checkout, 'apps', 'cli', 'lib', 'bin.js'), 'process.exit(0);\n');

    assert.deepEqual(DshCli.resolve({ SAT_DSH_PATH: shim } as NodeJS.ProcessEnv),
      { command: shim, prefixArgs: [], entry: shim, source: DshSource.Environment });
    assert.deepEqual(DshCli.resolve({ SAT_DSH_PATH: script } as NodeJS.ProcessEnv),
      { command: process.execPath, prefixArgs: [script], entry: script, source: DshSource.Environment });
    assert.throws(() => DshCli.resolve({ SAT_DSH_PATH: path.join(root, 'missing.cmd') } as NodeJS.ProcessEnv),
      /SAT_DSH_PATH должен указывать на существующий файл/);

    const pathLauncher = DshCli.resolve({ PATH: root } as NodeJS.ProcessEnv);
    assert.equal(pathLauncher.command, shim);
    assert.equal(pathLauncher.source, DshSource.Path);
    assert.deepEqual(pathLauncher.prefixArgs, []);

    const desktopLauncher = DshCli.resolve({
      LOCALAPPDATA: root, PATH: path.join(root, 'empty'),
    } as NodeJS.ProcessEnv);
    assert.equal(desktopLauncher.source, DshSource.Desktop);
    assert.equal(desktopLauncher.command, process.execPath);
    assert.deepEqual(desktopLauncher.prefixArgs,
      [path.join(desktop, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')]);

    const checkoutLauncher = DshCli.resolve({ SAT_DSH_CHECKOUT: checkout, PATH: path.join(root, 'empty') } as NodeJS.ProcessEnv);
    assert.equal(checkoutLauncher.source, DshSource.Checkout);
    assert.deepEqual(checkoutLauncher.prefixArgs, [path.join(checkout, 'apps', 'cli', 'lib', 'bin.js')]);

    await assert.rejects(async () => DshCli.resolve({ PATH: path.join(root, 'empty') } as NodeJS.ProcessEnv),
      /DeepSeek Harness CLI не найден/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('DeepSeek profile inspection reads the composed dump and reports the effective model', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'sat-dsh-home-'));
  try {
    const environment = { DSH_HOME: home } as NodeJS.ProcessEnv;
    const launcher: DshLauncher = { command: 'node', prefixArgs: ['bin.js'], entry: 'bin.js', source: DshSource.Environment };
    const missing = executorFor({});
    await assert.rejects(async () => DshCli.inspect(launcher, 'sat-agent', missing, environment),
      /не найден в .*profiles.*setup-dsh-profile/);

    await mkdir(path.join(home, 'profiles', 'sat-agent'), { recursive: true });
    await writeFile(path.join(home, 'profiles', 'sat-agent', 'package.json'), '{"name":"x"}');
    const full = await DshCli.inspect(launcher, 'sat-agent', executorFor({ '--dump-config': DUMP }), environment);
    assert.deepEqual(full, { headless: true, provider: 'deepseek-official', model: 'deepseek-v4-flash',
      providers: [], plugins: ['agent-default-model', 'permission', 'headless-runner'] });
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('DeepSeek profile inspection rejects a profile without the headless bundle', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'sat-dsh-home-'));
  try {
    await mkdir(path.join(home, 'profiles', 'noheadless'), { recursive: true });
    await writeFile(path.join(home, 'profiles', 'noheadless', 'package.json'), '{"name":"x"}');
    const launcher: DshLauncher = { command: 'node', prefixArgs: [], entry: 'bin.js', source: DshSource.Environment };
    await assert.rejects(async () => DshCli.inspect(launcher, 'noheadless',
      executorFor({ '--dump-config': '- id: agent\n' }), { DSH_HOME: home } as NodeJS.ProcessEnv),
    /собран без headless-бандла/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('DeepSeek capabilities are gated by what the installed headless app advertises', async () => {
  const launcher: DshLauncher = { command: 'node', prefixArgs: [], entry: 'bin.js', source: DshSource.Environment };
  const limited = await DshCli.capabilities(launcher, 'sat-agent',
    executorFor({ '--help': 'Usage: dsh --profile headless [options] [task...]\n  Arguments:\n    task\n  Options:\n    -h, --help\n' }));
  assert.deepEqual(limited, { jsonEvents: false, permissionMode: false, addDir: false, approvalPolicy: false });

  const modern = await DshCli.capabilities(launcher, 'sat-agent', executorFor({ '--help': [
    'Options:', '  --json', '  --session-id <id>', '  --permission-mode <preset>', '  --approval-policy <policy>',
    '  --add-dir <path>',
  ].join('\n') }));
  assert.deepEqual(modern, { jsonEvents: true, permissionMode: true, addDir: true, approvalPolicy: true });

  const broken = await DshCli.capabilities(launcher, 'sat-agent', executorFor({ '--help': new Error('boom') }));
  assert.deepEqual(broken, { jsonEvents: false, permissionMode: false, addDir: false, approvalPolicy: false });
});

test('DeepSeek version parsing fails loudly on an unrecognised output', async () => {
  const launcher: DshLauncher = { command: 'node', prefixArgs: [], entry: 'bin.js', source: DshSource.Environment };
  assert.equal(await DshCli.version(launcher, executorFor({ '--version': '0.2.1-rc.3\n' })), '0.2.1-rc.3');
  await assert.rejects(async () => DshCli.version(launcher, executorFor({ '--version': 'unknown build\n' })),
    /Не удалось определить версию/);
});

test('plugin ids ignore nested insert rows and default model parsing tolerates quoting', () => {
  assert.deepEqual(DshCli.pluginIds('- id: agent\n- id: tools\n'), ['agent', 'tools']);
  assert.deepEqual(DshCli.pluginIds('- insert:\n    - id: nested\n'), []);
  assert.deepEqual(DshCli.defaultModel(DUMP), { provider: 'deepseek-official', model: 'deepseek-v4-flash' });
  assert.deepEqual(DshCli.defaultModel("- id: agent-default-model\n  config:\n    provider: 'freellmapi'\n    model: \"auto\"\n"),
    { provider: 'freellmapi', model: 'auto' });
  assert.deepEqual(DshCli.defaultModel('- id: agent\n'), {});
});

test('model overlay pins the declared provider and model for the profile', () => {
  const overlay = DshCli.modelOverlay({ model: 'deepseek-v4-flash', nativeProvider: 'deepseek-official' });
  assert.match(overlay!, /- id: agent-default-model/);
  assert.match(overlay!, /provider: deepseek-official/);
  assert.match(overlay!, /model: deepseek-v4-flash/);
  assert.equal(DshCli.modelOverlay({ model: 'deepseek-v4-flash' }), undefined, 'a provider is required to pin the model');
  assert.equal(DshCli.modelOverlay({ nativeProvider: 'deepseek-official' }), undefined, 'a model is required');
  assert.equal(DshCli.modelOverlay({ model: '  ', nativeProvider: 'deepseek-official' }), undefined);
});

test('model matching compares the declared binding with the composed profile', () => {
  const profile = { provider: 'freellmapi', model: 'auto' };
  assert.equal(DshCli.modelMatches({ model: 'deepseek-v4-flash', nativeProvider: 'deepseek-official' }, profile), false);
  assert.equal(DshCli.modelMatches({ model: 'deepseek-v4-flash' }, profile), false);
  assert.equal(DshCli.modelMatches({ model: 'AUTO' }, profile), true, 'model ids compare case-insensitively');
  assert.equal(DshCli.modelMatches({ model: 'auto', nativeProvider: 'FreeLLMAPI' }, profile), true);
  assert.equal(DshCli.modelMatches({}, profile), true, 'a role without a model never blocks');

  const mismatch = DshCli.modelMismatch({ model: 'deepseek-v4-flash', nativeProvider: 'deepseek-official', nativeProfile: 'sat-agent' }, profile);
  assert.match(mismatch!, /freellmapi\/auto/);
  assert.match(mismatch!, /deepseek-official\/deepseek-v4-flash/);
  assert.match(mismatch!, /cordis\.patch\.yml/);
  assert.equal(DshCli.modelMismatch({ model: 'auto' }, profile), undefined);
});

const CATALOG_DUMP = [
  '    providers:',
  '      freellmapi:',
  '        displayName: FreeLLMAPI',
  '        apiKeyEnv: FREELLMAPI_API_KEY',
  '        api: openai-completions',
  '        baseURL: http://127.0.0.1:31415/v1',
  '        models:',
  '          - id: auto',
  '            name: Auto (router picks the best available model)',
  '            contextWindow: 102400',
  '          - id: gpt-oss-20b',
  '            name: >-',
  '              GPT Oss 20B (free tier)',
  '          - id: nameless',
  '      paid-lab:',
  '        displayName: Paid Lab',
  '        api: openai-completions',
  '        baseURL: https://api.example.com/v1',
  '        apiKeyEnv: PAID_LAB_KEY',
  '        models:',
  '          - id: big-model',
  '            name: Big Model',
  '    other-section:',
  '      ignored: true',
].join('\n');

test('catalog parses providers, models, endpoints and key envs from a composed profile', () => {
  const catalog = DshCli.catalog(CATALOG_DUMP);
  assert.deepEqual(catalog.map(entry => entry.provider), ['freellmapi', 'paid-lab'], 'stops at the next top-level section');
  const [free, paid] = catalog;
  assert.equal(free.displayName, 'FreeLLMAPI');
  assert.equal(free.api, 'openai-completions');
  assert.equal(free.baseURL, 'http://127.0.0.1:31415/v1');
  assert.equal(free.apiKeyEnv, 'FREELLMAPI_API_KEY');
  assert.deepEqual(free.models.map(model => model.id), ['auto', 'gpt-oss-20b', 'nameless']);
  assert.equal(free.models[1].name, undefined, 'a folded marker alone yields no name');
  assert.equal(free.models[2].name, undefined);
  assert.equal(paid.models[0].name, 'Big Model');
  assert.deepEqual(DshCli.catalog(''), []);
  assert.deepEqual(DshCli.catalog('- id: agent\n  providers: wrong-indent\n'), []);
});

test('free providers are recognised and summarised for messages', () => {
  const catalog = DshCli.catalog(CATALOG_DUMP);
  assert.equal(DshCatalog.isFree(catalog[0]), true, 'a localhost endpoint is free');
  assert.equal(DshCatalog.isFree(catalog[1]), false);
  assert.equal(DshCatalog.isFree({ provider: 'ollama-local' }), true);
  assert.equal(DshCatalog.isFree({ provider: 'deepseek-official' }), false);
  assert.equal(DshCatalog.find(catalog, 'FREeLLMAPI')?.provider, 'freellmapi');
  assert.match(DshCatalog.summarize(catalog), /freellmapi \(3 моделей, бесплатный\/локальный\)/);
  assert.equal(DshCatalog.summarize([]), 'каталог провайдеров профиля пуст');
});

test('catalog problem explains an unknown provider or model with what the profile offers', () => {
  const catalog = DshCli.catalog(CATALOG_DUMP);
  assert.equal(DshCli.catalogProblem({ nativeProvider: 'freellmapi', model: 'AUTO' }, catalog), undefined, 'model ids match case-insensitively');
  assert.equal(DshCli.catalogProblem({ nativeProvider: 'deepseek-official', model: 'deepseek-v4-flash' }, catalog), undefined,
    'the built-in paid provider composes without appearing in the profile list');
  assert.equal(DshCli.catalogProblem({}, catalog), undefined, 'a role without a provider is not validated');
  assert.equal(DshCli.catalogProblem({ nativeProvider: 'freellmapi' }, catalog), undefined, 'a provider alone is enough');

  const modelProblem = DshCli.catalogProblem({ nativeProvider: 'freellmapi', model: 'missing-model' }, catalog);
  assert.match(modelProblem!, /не объявлена у провайдера «freellmapi»/);
  assert.match(modelProblem!, /auto, gpt-oss-20b, nameless/);

  const providerProblem = DshCli.catalogProblem({ nativeProvider: 'ollama-local', model: 'qwen3:8b' }, catalog);
  assert.match(providerProblem!, /отсутствует в профиле/);
  assert.match(providerProblem!, /Доступно: freellmapi/);
});
