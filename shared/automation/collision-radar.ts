export interface RunFootprint {
  runId?: string;
  taskId: string;
  files: string[];
}

export interface CollisionWarning {
  candidateTaskId: string;
  conflictingTaskId: string;
  conflictingRunId?: string;
  overlappingFiles: string[];
  severity: 'high' | 'medium';
  message: string;
}

const FILE_PATH_RE = /(?:^|[\s`(["'])((?:server|shared|web|scripts|docs)\/[\w./-]+\.(?:ts|tsx|js|mjs|html|scss|css|json|sql|md))(?=$|[\s`)\]"',:;])/g;

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

/**
 * SAT-121: Extract planned file intent footprint from an Analyst plan or WorkOrder markdown.
 */
export function extractIntentFootprint(planContent: string): string[] {
  if (!planContent) return [];
  const found = new Set<string>();
  let match: RegExpExecArray | null;
  FILE_PATH_RE.lastIndex = 0;
  while ((match = FILE_PATH_RE.exec(planContent)) !== null) {
    if (match[1]) found.add(normalizePath(match[1]));
  }
  return [...found].sort();
}

function isHighImpactFile(filePath: string): boolean {
  return /(^|\/)(shared\/|migrations\/|.*contracts\.ts$|.*routes\.ts$|.*schema\.ts$)/i.test(filePath);
}

/**
 * SAT-121: Mid-Flight Collision Radar — detect overlapping files between a candidate task
 * and already active (running/review) runs.
 */
export function detectRunCollisions(
  candidate: RunFootprint,
  activeRuns: RunFootprint[],
): CollisionWarning[] {
  const candidateSet = new Set(candidate.files.map(normalizePath).filter(Boolean));
  if (!candidateSet.size) return [];

  const warnings: CollisionWarning[] = [];
  for (const active of activeRuns) {
    if (active.taskId === candidate.taskId) continue;
    const overlapping = [...new Set(active.files.map(normalizePath).filter(f => candidateSet.has(f)))].sort();
    if (!overlapping.length) continue;

    const severity: 'high' | 'medium' =
      overlapping.length >= 3 || overlapping.some(isHighImpactFile) ? 'high' : 'medium';
    warnings.push({
      candidateTaskId: candidate.taskId,
      conflictingTaskId: active.taskId,
      conflictingRunId: active.runId,
      overlappingFiles: overlapping,
      severity,
      message: `${candidate.taskId} пересекается с активной задачей ${active.taskId} по ${overlapping.length} файлам (${overlapping.slice(0, 3).join(', ')}${overlapping.length > 3 ? '…' : ''}).`,
    });
  }
  return warnings;
}
