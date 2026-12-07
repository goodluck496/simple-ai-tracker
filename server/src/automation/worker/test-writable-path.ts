import fs from 'node:fs/promises';
import path from 'node:path';

const FORBIDDEN_SEGMENTS = new Set(['.git', '.sat', '.codegraph', 'node_modules']);

export interface GitStatusPorcelainEntry {
  xy: string;
  indexStatus: string;
  worktreeStatus: string;
  path: string;
  origPath?: string;
}

/**
 * Normalizes a relative POSIX-style path and rejects absolute paths, traversal segments,
 * NUL bytes, and reserved Git/worker/dependency directories.
 */
export function normalizeRelativePath(input: string): string | null {
  if (typeof input !== 'string' || !input.trim() || input.includes('\0')) return null;
  if (path.isAbsolute(input) || /^[a-zA-Z]:/.test(input) || input.startsWith('/') || input.startsWith('\\')) {
    return null;
  }
  const normalized = input.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return null;
  const parts = normalized.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || FORBIDDEN_SEGMENTS.has(part)) {
      return null;
    }
  }
  return parts.join('/');
}

/**
 * Shared TEST_WRITABLE path policy for ModelApiRunner and PipelineWorker:
 * allows regular files matching `**\/*.spec.ts`, `**\/*.test.ts`, or rooted `e2e/**`.
 * Rejects nested false `src/e2e/...` unless the filename itself ends with `.spec.ts`/`.test.ts`.
 */
export function isTestWritableRelativePath(input: string): boolean {
  const normalized = normalizeRelativePath(input);
  if (!normalized) return false;
  if (normalized.endsWith('.spec.ts') || normalized.endsWith('.test.ts')) {
    const base = normalized.slice(normalized.lastIndexOf('/') + 1);
    return base !== '.spec.ts' && base !== '.test.ts';
  }
  if (normalized.startsWith('e2e/') && normalized.length > 'e2e/'.length) {
    return true;
  }
  return false;
}

/**
 * Validates that `relative` resolves to a regular (or not-yet-created) file inside `root`
 * permitted by TEST_WRITABLE, rejecting symlinks anywhere along the path (including internal symlinks).
 */
export async function assertTestWritableTarget(
  root: string,
  relative: string,
  options: { allowMissing?: boolean } = {},
): Promise<{ normalized: string; absolutePath: string }> {
  const normalized = normalizeRelativePath(relative);
  if (!normalized || !isTestWritableRelativePath(normalized)) {
    throw new Error(`TEST_WRITABLE policy rejects path "${relative}": only **/*.spec.ts, **/*.test.ts, and root e2e/** are writable.`);
  }
  const resolvedRoot = await fs.realpath(root);
  const target = path.resolve(resolvedRoot, normalized);
  if (!target.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`TEST_WRITABLE policy rejects path escaping worktree: "${relative}".`);
  }

  const parts = normalized.split('/');
  let current = resolvedRoot;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i]);
    const isLeaf = i === parts.length - 1;
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) {
        throw new Error(`TEST_WRITABLE policy rejects symbolic link at "${parts.slice(0, i + 1).join('/')}".`);
      }
      if (!isLeaf && !stat.isDirectory()) {
        throw new Error(`TEST_WRITABLE policy expects directory at "${parts.slice(0, i + 1).join('/')}".`);
      }
      if (isLeaf && !stat.isFile()) {
        throw new Error(`TEST_WRITABLE policy requires a regular file at "${normalized}".`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (!options.allowMissing) throw error;
        break;
      }
      throw error;
    }
  }

  return { normalized, absolutePath: target };
}

/**
 * Parses `git status --porcelain=v1 -z -uall` output, preserving both new and old paths
 * for renames/copies (`R` / `C`) and exact index/worktree status codes.
 */
export function parseGitStatusPorcelainZ(raw: string): GitStatusPorcelainEntry[] {
  const entries: GitStatusPorcelainEntry[] = [];
  if (!raw) return entries;
  const tokens = raw.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    i += 1;
    if (!token) continue;
    if (token.length < 4) continue;
    const xy = token.slice(0, 2);
    const indexStatus = xy[0];
    const worktreeStatus = xy[1];
    const filePath = token.slice(3);
    const isRenameOrCopy = indexStatus === 'R' || indexStatus === 'C' || worktreeStatus === 'R' || worktreeStatus === 'C';
    let origPath: string | undefined;
    if (isRenameOrCopy && i < tokens.length) {
      origPath = tokens[i];
      i += 1;
    }
    entries.push({ xy, indexStatus, worktreeStatus, path: filePath, ...(origPath !== undefined ? { origPath } : {}) });
  }
  return entries;
}
