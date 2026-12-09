import fs from 'node:fs/promises';
import path from 'node:path';
import { MILESTONE_LIMITS, Milestones, type MilestoneMark, type MilestoneVerdict } from '../../../../shared/automation/milestones.js';

/**
 * Reads the agent's traffic-light marks from the worktree. The file is a mailbox like stage-note.json:
 * the agent writes it, the worker decides whether the stage may pass.
 */
export class StageMilestones {
  public static file(cwd: string): string { return path.join(cwd, MILESTONE_LIMITS.file); }

  public static async read(cwd: string): Promise<MilestoneMark[]> {
    const file = StageMilestones.file(cwd);
    let text: string;
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink()) return [];
      text = await fs.readFile(file, 'utf8');
    } catch {
      return [];
    }
    try {
      return Milestones.parse(JSON.parse(text.replace(/^\uFEFF/, '')));
    } catch {
      return [];
    }
  }

  /** Verifies the plan checklist against the marks found in the worktree. */
  public static async verify(cwd: string, plan: unknown): Promise<MilestoneVerdict> {
    return Milestones.verify(Milestones.fromPlan(plan), await StageMilestones.read(cwd));
  }
}
