import fs from 'node:fs/promises';
import path from 'node:path';
import { DshCli } from '../server/src/automation/runners/dsh-cli.js';
import { ProcessExecutor } from '../server/src/automation/runners/process-executor.js';

/**
 * Idempotently prepare a dedicated DeepSeek Harness profile for tracker agents.
 * Writes only $DSH_HOME/profiles/<name>; never the desktop/web profile, never credentials.
 * Usage: npx tsx scripts/setup-dsh-profile.ts [profile=sat-agent]
 */
const DEFAULT_PROFILE = 'sat-agent';
const HEADLESS_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] as const;
const CORDIS_ROOT = `# dsh profile root - an empty entry list. The tree is composed as patches:
# each bundle in package.json dsh.profile.bundles, then cordis.patch.yml, then any
# --patch overlays. Edit cordis.patch.yml, not this file.
[]
`;
const WORKSPACE = 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n';
const PATCH_LAYER = `# Automation layer for Simple AI Tracker agents (created by scripts/setup-dsh-profile.ts).
# Applied after every bundle layer of this profile; the desktop and web profiles stay untouched.
# Constrains file writes to the task worktree for tracker runs; the CLI flag
# --permission-mode still wins on releases that expose it.
- id: permission
  config:
    defaultPreset: workspace-write
`;

async function readIfExists(file: string): Promise<string | undefined> {
  try { return await fs.readFile(file, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function manifest(profile: string): string {
  return `${JSON.stringify({
    name: `dsh-profile-${profile}`, private: true, dependencies: {},
    dsh: { profile: { bundles: [...HEADLESS_BUNDLES] } },
  }, null, 2)}\n`;
}

/** Existing user manifests are validated, never rewritten behind the user's back. */
async function verifyManifest(file: string): Promise<'created' | 'kept'> {
  const existing = await readIfExists(file);
  if (existing === undefined) {
    const profile = path.basename(path.dirname(file));
    await fs.writeFile(file, manifest(profile), 'utf8');
    return 'created';
  }
  const parsed = JSON.parse(existing) as { dsh?: { profile?: { bundles?: unknown } } };
  const bundles = parsed.dsh?.profile?.bundles;
  if (!Array.isArray(bundles) || !HEADLESS_BUNDLES.every((bundle) => bundles.includes(bundle))) {
    throw new Error(`${file} уже существует без headless-бандла. Добавьте ${HEADLESS_BUNDLES.join(' и ')} в dsh.profile.bundles вручную.`);
  }
  return 'kept';
}

const profile = (process.argv[2] ?? DEFAULT_PROFILE).trim();
if (!DshCli.isProfileName(profile)) throw new Error(`Некорректное имя профиля «${profile}»: допустимы латинские буквы, цифры, «.», «_», «-».`);
const directory = DshCli.profileDirectory(profile);
await fs.mkdir(directory, { recursive: true });
const created: string[] = [];
for (const [name, content] of [['cordis.yml', CORDIS_ROOT], ['pnpm-workspace.yaml', WORKSPACE]] as const) {
  const file = path.join(directory, name);
  if (await readIfExists(file) === undefined) { await fs.writeFile(file, content, 'utf8'); created.push(name); }
}
if (await verifyManifest(path.join(directory, 'package.json')) === 'created') created.push('package.json');
const patchFile = path.join(directory, 'cordis.patch.yml');
if (await readIfExists(patchFile) === undefined) { await fs.writeFile(patchFile, PATCH_LAYER, 'utf8'); created.push('cordis.patch.yml'); }

const executor = new ProcessExecutor();
const launcher = DshCli.resolve();
const version = await DshCli.version(launcher, executor);
const inspected = await DshCli.inspect(launcher, profile, executor);
const capabilities = await DshCli.capabilities(launcher, profile, executor);
console.log(`CLI: ${launcher.entry} (${launcher.source})`);
console.log(`Версия: ${version}`);
console.log(`Профиль: ${directory}${created.length ? ` [создано: ${created.join(', ')}]` : ' [уже настроен]'}`);
console.log(`Headless-бандл: ${inspected.headless ? 'да' : 'нет'}`);
console.log(`Эффективная модель профиля: ${inspected.provider ?? 'не задана'}/${inspected.model ?? 'не задана'}`);
console.log(`Режим доступа: ${capabilities.permissionMode
  ? '--permission-mode по роли этапа (read-only / workspace-write)'
  : `из профиля и настроек DSH (CLI ${version} не поддерживает --permission-mode)`}`);
console.log('В трекере укажите этот профиль в поле «Профиль DeepSeek Harness на worker».');
