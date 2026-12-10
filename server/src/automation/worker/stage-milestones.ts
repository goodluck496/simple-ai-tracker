import fs from 'node:fs/promises';
import path from 'node:path';
import { MILESTONE_LIMITS, Milestones, type Milestone, type MilestoneMark, type MilestoneVerdict } from '../../../../shared/automation/milestones.js';
import { STAGE_NOTE_LIMITS, StageNotes } from '../../../../shared/automation/stage-note.js';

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

  /**
   * The plan the agent saved itself through the stage note. A developer working without an analyst
   * writes `implementationPlan` before touching sources, so this is the work order of a single-session
   * route — and the checklist has to come from it, not from an absent card plan.
   */
  public static async readNotePlan(cwd: string): Promise<string | undefined> {
    const file = path.join(cwd, '.sat', 'stage-note.json');
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > STAGE_NOTE_LIMITS.fileBytes) return undefined;
      const parsed = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')) as { note?: unknown };
      return StageNotes.plan(StageNotes.parse(parsed.note));
    } catch {
      return undefined;
    }
  }

  /** Checklist of the supplied plan, falling back to the plan the agent saved in its own note. */
  public static async checklist(cwd: string, plan: unknown): Promise<Milestone[]> {
    const fromPlan = Milestones.fromPlan(plan);
    if (fromPlan.length) return fromPlan;
    return Milestones.fromPlan(await StageMilestones.readNotePlan(cwd));
  }

  /** Verifies the plan checklist against the marks found in the worktree. */
  public static async verify(cwd: string, plan: unknown): Promise<MilestoneVerdict> {
    return Milestones.verify(await StageMilestones.checklist(cwd, plan), await StageMilestones.read(cwd));
  }
}
