export interface StackPreviewPatch {
  runId: string;
  taskId: string;
  branch: string;
  baseSha: string;
  headSha: string;
}

export interface StackPreviewStep {
  runId: string;
  taskId: string;
  branch: string;
  headSha: string;
  baseDrifted: boolean;
  action: 'apply_direct' | 'rebase_and_apply';
}

export interface StackPreviewPlan {
  previewWorktreeName: string;
  baseBranch: string;
  baseHeadSha: string;
  touchesMainCheckout: false;
  steps: StackPreviewStep[];
  driftedCount: number;
}

/**
 * SAT-119: Plan an isolated `_preview` worktree stack preview without dirtying
 * the main checkout, detecting baseBranch drift for each candidate patch.
 */
export function planStackPreview(input: {
  baseBranch: string;
  baseHeadSha: string;
  patches: StackPreviewPatch[];
}): StackPreviewPlan {
  const seen = new Set<string>();
  const steps: StackPreviewStep[] = [];
  for (const patch of input.patches) {
    if (seen.has(patch.runId)) continue;
    seen.add(patch.runId);
    const baseDrifted = patch.baseSha !== input.baseHeadSha;
    steps.push({
      runId: patch.runId,
      taskId: patch.taskId,
      branch: patch.branch,
      headSha: patch.headSha,
      baseDrifted,
      action: baseDrifted ? 'rebase_and_apply' : 'apply_direct',
    });
  }
  return {
    previewWorktreeName: '_preview',
    baseBranch: input.baseBranch,
    baseHeadSha: input.baseHeadSha,
    touchesMainCheckout: false,
    steps,
    driftedCount: steps.filter(s => s.baseDrifted).length,
  };
}
