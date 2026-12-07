import fs from 'node:fs/promises';
import path from 'node:path';
import { SCREENSHOT_LIMIT, SCREENSHOT_MAX_BYTES, SCREENSHOT_PATH } from '../../../../shared/automation/screenshots.js';

async function readValidatedPng(root: string, name: string): Promise<string> {
  if (!SCREENSHOT_PATH.test(name)) throw new Error('Screenshot must be a PNG in .sat/screenshots.');
  const file = await fs.realpath(path.join(root, name));
  if (path.relative(root, file).split(path.sep).join('/') !== name) throw new Error('Screenshot path must stay inside the worktree without links.');
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > SCREENSHOT_MAX_BYTES) throw new Error('Screenshot must be a regular PNG up to 2 MB.');
  const bytes = await fs.readFile(file);
  if (bytes.length > SCREENSHOT_MAX_BYTES || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('Invalid PNG screenshot.');
  return `data:image/png;base64,${bytes.toString('base64')}`;
}

export async function readStageScreenshots(cwd: string, screenshots: unknown): Promise<string[]> {
  if (screenshots === undefined) return [];
  if (!Array.isArray(screenshots) || screenshots.length > SCREENSHOT_LIMIT) throw new Error('Invalid stage screenshot list.');
  const root = await fs.realpath(cwd);
  const images: string[] = [];
  for (const name of new Set(screenshots)) {
    if (typeof name !== 'string') throw new Error('Screenshot must be a PNG in .sat/screenshots.');
    images.push(await readValidatedPng(root, name));
  }
  return images;
}

export async function listDiscoveredScreenshotPaths(cwd: string): Promise<string[]> {
  const root = await fs.realpath(cwd).catch(() => null);
  if (!root) return [];
  const dir = path.join(root, '.sat', 'screenshots');
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const paths: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const relative = `.sat/screenshots/${entry.name}`;
    if (!SCREENSHOT_PATH.test(relative)) continue;
    paths.push(relative);
  }
  return paths.sort().slice(0, SCREENSHOT_LIMIT);
}

export async function discoverStageScreenshots(cwd: string, explicit?: unknown): Promise<string[]> {
  const images = explicit !== undefined ? await readStageScreenshots(cwd, explicit) : [];
  const explicitSet = new Set(Array.isArray(explicit) ? explicit.filter((item): item is string => typeof item === 'string') : []);
  if (images.length >= SCREENSHOT_LIMIT) return images.slice(0, SCREENSHOT_LIMIT);
  const root = await fs.realpath(cwd).catch(() => null);
  if (!root) return images;
  const discovered = await listDiscoveredScreenshotPaths(root);
  for (const relative of discovered) {
    if (explicitSet.has(relative)) continue;
    if (images.length >= SCREENSHOT_LIMIT) break;
    try {
      images.push(await readValidatedPng(root, relative));
    } catch {
      // Ignore invalid or oversized auto-discovered files; explicit list remains strict.
    }
  }
  return images;
}
