import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProcessExecutor } from '../runners/process-executor.js';
import { GitIntegrity, GitIntegrityError } from './git-integrity.js';

async function initRepoWithOrigin(root: string, baseBranch = 'main') {
  const executor = new ProcessExecutor();
  const signal = AbortSignal.timeout(60000);
  const origin = path.join(root, 'origin.git');
  const mainCheckout = path.join(root, 'main');
  await fs.mkdir(origin, { recursive: true });
  await fs.mkdir(mainCheckout, { recursive: true });
  const git = (args: string[], cwd: string) => executor.run({ command: 'git', args, cwd, signal });
  await git(['init', '--bare', origin], root);
  await git(['init', '-b', baseBranch], mainCheckout);
  await git(['config', 'user.email', 'test@example.com'], mainCheckout);
  await git(['config', 'user.name', 'Test User'], mainCheckout);
  await git(['remote', 'add', 'origin', origin], mainCheckout);
  await fs.writeFile(path.join(mainCheckout, 'README.md'), 'hello\n', 'utf8');
  await git(['add', 'README.md'], mainCheckout);
  await git(['commit', '-m', 'init'], mainCheckout);
  await git(['push', '-u', 'origin', baseBranch], mainCheckout);
  const common = await fs.realpath(path.resolve(mainCheckout, (await git(['rev-parse', '--git-common-dir'], mainCheckout)).trim()));
  return { executor, signal, origin, mainCheckout, common, git };
}

test('worktree push protection blocks push to origin while preserving main checkout and disabling worker git hooks', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sat-git-l0-')));
  try {
    const { executor, signal, origin, mainCheckout, common, git } = await initRepoWithOrigin(root);
    const worktree1 = path.join(root, 'wt1');
    const worktree2 = path.join(root, 'wt2');
    await git(['worktree', 'add', '-b', 'sat/task-1', worktree1, 'main'], mainCheckout);
    await git(['worktree', 'add', '-b', 'sat/task-2', worktree2, 'main'], mainCheckout);

    const mainFetchBefore = (await git(['remote', 'get-url', 'origin'], mainCheckout)).trim();
    const mainPushBefore = (await git(['remote', 'get-url', '--push', '--all', 'origin'], mainCheckout)).trim();

    // Configure both linked worktrees in parallel (verifying lock coordination)
    await Promise.all([
      GitIntegrity.configureWorktree(executor, mainCheckout, common, worktree1, signal),
      GitIntegrity.configureWorktree(executor, mainCheckout, common, worktree2, signal),
    ]);
    // Reopening / re-configuring is idempotent
    await GitIntegrity.configureWorktree(executor, mainCheckout, common, worktree1, signal);

    // Main checkout fetch/push URLs are preserved and main can still push
    assert.equal((await git(['remote', 'get-url', 'origin'], mainCheckout)).trim(), mainFetchBefore);
    assert.equal((await git(['remote', 'get-url', '--push', '--all', 'origin'], mainCheckout)).trim(), mainPushBefore);
    await fs.writeFile(path.join(mainCheckout, 'main.txt'), 'ok\n', 'utf8');
    await git(['add', 'main.txt'], mainCheckout);
    await git(['commit', '-m', 'main commit'], mainCheckout);
    await git(['push', 'origin', 'main'], mainCheckout);

    // Linked worktree push to origin fails and does NOT update remote ref
    await fs.writeFile(path.join(worktree1, 'wt.txt'), 'blocked\n', 'utf8');
    await git(['add', 'wt.txt'], worktree1);
    await git(['commit', '-m', 'wt commit'], worktree1);
    const originRefsBefore = (await git(['for-each-ref'], origin)).trim();
    await assert.rejects(git(['push', 'origin', 'sat/task-1'], worktree1));
    assert.equal((await git(['for-each-ref'], origin)).trim(), originRefsBefore);

    // Harmless hook marker in .git/hooks does NOT trigger during worker git commands (-c core.hooksPath=<empty>)
    const marker = path.join(root, 'hook-triggered.txt');
    const hookFile = path.join(common, 'hooks', 'post-commit');
    await fs.mkdir(path.dirname(hookFile), { recursive: true });
    await fs.writeFile(hookFile, `#!/bin/sh\necho triggered > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    await fs.writeFile(path.join(worktree1, 'wt2.txt'), 'no hook\n', 'utf8');
    await git(['add', 'wt2.txt'], worktree1);
    await git(['commit', '-m', 'commit without hook'], worktree1);
    await assert.rejects(fs.access(marker), { code: 'ENOENT' });

    // Pre-existing shared remote.origin.pushurl causes configureWorktree to fail clearly before agent start
    await git(['config', '--local', 'remote.origin.pushurl', origin], mainCheckout);
    await assert.rejects(
      GitIntegrity.configureWorktree(executor, mainCheckout, common, worktree2, signal),
      /remote\.origin\.pushurl/,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('GitIntegrity.guard detects hook, config, loose ref, packed ref tampering even on command error or cancel', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sat-git-integrity-')));
  try {
    const { executor, signal, mainCheckout, common, git } = await initRepoWithOrigin(root, 'release/1.0');
    const worktree = path.join(root, 'wt');
    await git(['worktree', 'add', '-b', 'sat/task', worktree, 'release/1.0'], mainCheckout);
    await GitIntegrity.configureWorktree(executor, mainCheckout, common, worktree, signal);

    const opts = { executor, worktree, baseBranch: 'release/1.0', stage: 'agent:developer', markerKey: 'run-1' };

    // 1. Clean execution passes and clears pending marker
    const clean = await GitIntegrity.guard(opts, async () => 'ok');
    assert.equal(clean, 'ok');
    await GitIntegrity.assertNoPendingMarker(common, 'run-1', 'resume');

    // 2. Hook creation detected
    const hookPath = path.join(common, 'hooks', 'pre-commit');
    await assert.rejects(
      GitIntegrity.guard(opts, async () => { await fs.writeFile(hookPath, '#!/bin/sh\nexit 0\n', 'utf8'); }),
      (err: unknown) => err instanceof GitIntegrityError && err.category === 'hooks' && err.stage === 'agent:developer',
    );
    // Hook modification detected
    await assert.rejects(
      GitIntegrity.guard(opts, async () => { await fs.writeFile(hookPath, '#!/bin/sh\necho pwned\n', 'utf8'); }),
      (err: unknown) => err instanceof GitIntegrityError && err.category === 'hooks',
    );
    // Hook deletion detected
    await assert.rejects(
      GitIntegrity.guard(opts, async () => { await fs.unlink(hookPath); }),
      (err: unknown) => err instanceof GitIntegrityError && err.category === 'hooks',
    );

    // 3. Config modification detected even when stage command throws an error (security error takes priority!)
    const configPath = path.join(common, 'config');
    const originalConfig = await fs.readFile(configPath, 'utf8');
    await assert.rejects(
      GitIntegrity.guard(opts, async () => {
        await fs.appendFile(configPath, '\n# tampered\n', 'utf8');
        throw new Error('ordinary command error');
      }),
      (err: unknown) => err instanceof GitIntegrityError && err.category === 'config',
    );
    await fs.writeFile(configPath, originalConfig, 'utf8');

    // 4. Loose base ref tampering detected even when stage is aborted/cancelled
    const looseRef = path.join(common, 'refs', 'heads', 'release', '1.0');
    const originalSha = (await fs.readFile(looseRef, 'utf8')).trim();
    const fakeSha = '0'.repeat(40);
    await assert.rejects(
      GitIntegrity.guard(opts, async () => {
        await fs.writeFile(looseRef, fakeSha + '\n', 'utf8');
        throw new DOMException('Aborted', 'AbortError');
      }),
      (err: unknown) => err instanceof GitIntegrityError && err.category === 'baseRef' && err.message.includes('release/1.0'),
    );
    await fs.writeFile(looseRef, originalSha + '\n', 'utf8');

    // 5. Packed base ref tampering detected
    await git(['pack-refs', '--all'], mainCheckout);
    const packedPath = path.join(common, 'packed-refs');
    const originalPacked = await fs.readFile(packedPath, 'utf8');
    await assert.rejects(
      GitIntegrity.guard(opts, async () => {
        await fs.writeFile(packedPath, originalPacked.replace(originalSha, fakeSha), 'utf8');
      }),
      (err: unknown) => err instanceof GitIntegrityError && err.category === 'baseRef',
    );
    await fs.writeFile(packedPath, originalPacked, 'utf8');

    // 6. Pending marker without verifyOptions blocks resume as unverified
    await assert.rejects(
      GitIntegrity.assertNoPendingMarker(common, 'run-1', 'resume'),
      (err: unknown) => err instanceof GitIntegrityError && err.category === 'unverified',
    );

    // 7. SAT-135: Pending marker with baseline and tampered .git/hooks still blocks resume
    const hookFile = path.join(common, 'hooks', 'pre-commit');
    await fs.writeFile(hookFile, '#!/bin/sh\necho tampered\n', 'utf8');
    await assert.rejects(
      GitIntegrity.assertNoPendingMarker(common, 'run-1', 'resume', { executor, worktree }),
      (err: unknown) => err instanceof GitIntegrityError && err.category === 'hooks',
    );
    await fs.rm(hookFile, { force: true });

    // 8. SAT-135: Pending marker with baseline and intact .git recovers safely and clears marker
    await GitIntegrity.assertNoPendingMarker(common, 'run-1', 'resume', { executor, worktree });
    await GitIntegrity.assertNoPendingMarker(common, 'run-1', 'resume');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
