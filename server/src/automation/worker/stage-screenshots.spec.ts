import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverStageScreenshots, listDiscoveredScreenshotPaths, readStageScreenshots } from './stage-screenshots.js';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

test('discoverStageScreenshots auto-discovers PNGs in .sat/screenshots and deduplicates explicit paths', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sat-shots-'));
  try {
    const shotsDir = path.join(dir, '.sat', 'screenshots');
    await fs.mkdir(shotsDir, { recursive: true });
    await fs.writeFile(path.join(shotsDir, 'mockup-a.png'), TINY_PNG);
    await fs.writeFile(path.join(shotsDir, 'mockup-b.png'), TINY_PNG);
    await fs.writeFile(path.join(shotsDir, 'broken.png'), Buffer.from('not-a-png'));
    await fs.writeFile(path.join(shotsDir, 'notes.txt'), 'ignore');

    const paths = await listDiscoveredScreenshotPaths(dir);
    assert.deepEqual(paths, [
      '.sat/screenshots/broken.png',
      '.sat/screenshots/mockup-a.png',
      '.sat/screenshots/mockup-b.png',
    ]);

    const discovered = await discoverStageScreenshots(dir, ['.sat/screenshots/mockup-a.png']);
    assert.equal(discovered.length, 2);
    assert.ok(discovered.every(item => item.startsWith('data:image/png;base64,iVBORw0KGg')));

    const strict = await readStageScreenshots(dir, ['.sat/screenshots/mockup-b.png']);
    assert.equal(strict.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
