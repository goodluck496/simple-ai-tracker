import fs from 'node:fs/promises';
import path from 'node:path';
import type { CheckCommand } from '../../../../shared/automation/contracts.js';
import { MILESTONE_LIMITS, Milestones, type Milestone, type MilestoneMark, type MilestoneVerdict } from '../../../../shared/automation/milestones.js';
import { STAGE_NOTE_LIMITS, StageNotes } from '../../../../shared/automation/stage-note.js';

/** A word that only asserts success without naming any artifact. */
const PLACEHOLDER = /^(?:ok|okay|done|yes|ready|passed|all good|готово|выполнено|сделано|норм)[.!]?$/i;
/** Repository paths an evidence line may reference. */
const EVIDENCE_PATH = /[\w./@-]+\.(?:ts|tsx|js|mjs|cjs|json|md|scss|css|html|sql|yml|yaml|png|txt)\b/g;
const IGNORED_DIRS = new Set(['node_modules', '.git', '.sat', '.codegraph', 'dist', 'coverage', '.angular', '.nx', '.cache']);

async function hasWorktreeSuffixMatch(cwd: string, suffixes: readonly string[]): Promise<boolean> {
  if (!suffixes.length) return false;
  const normalized = suffixes.map(entry => entry.replace(/\\/g, '/').replace(/^\.?\//, '').toLowerCase());
  const queue: { dir: string; prefix: string }[] = [{ dir: cwd, prefix: '' }];
  let visitedDirs = 0;
  while (queue.length && visitedDirs < 4000) {
    const current = queue.shift()!;
    visitedDirs++;
    let entries;
    try { entries = await fs.readdir(current.dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          queue.push({ dir: path.join(current.dir, entry.name), prefix: current.prefix ? `${current.prefix}/${entry.name}` : entry.name });
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = (current.prefix ? `${current.prefix}/${entry.name}` : entry.name).toLowerCase();
      if (normalized.some(candidate => rel === candidate || rel.endsWith(`/${candidate}`))) return true;
    }
  }
  return false;
}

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

  /**
   * An evidence line counts only when it names something the worker can see: a file that exists in
   * the worktree or a configured check command. "ok" and "done" are claims, not proof.
   */
  public static async proven(cwd: string, evidence: string, checks: readonly CheckCommand[] = []): Promise<boolean> {
    const text = evidence.trim();
    if (!text || PLACEHOLDER.test(text)) return false;
    const lower = text.toLowerCase();
    for (const check of checks) {
      const command = `${check.command} ${check.args.join(' ')}`.trim().toLowerCase();
      if (command && lower.includes(command)) return true;
      const args = check.args.join(' ').trim().toLowerCase();
      if (args.length >= 4 && lower.includes(args)) return true;
    }
    const referenced = [...new Set(text.match(EVIDENCE_PATH) ?? [])].filter(entry => !/[#*?]/.test(entry));
    for (const entry of referenced) {
      try {
        await fs.access(path.join(cwd, entry.replace(/^\.?\//, '')));
        return true;
      } catch { /* try the next referenced path */ }
    }
    return await hasWorktreeSuffixMatch(cwd, referenced);
  }

  /** Verification with evidence checked against the worktree and the configured checks. */
  public static async verifyMarks(cwd: string, checklist: readonly Milestone[], checks: readonly CheckCommand[] = []): Promise<MilestoneVerdict> {
    const marks = await StageMilestones.read(cwd);
    const accepted: MilestoneMark[] = [];
    for (const mark of marks) {
      // A claim that names nothing keeps its step open, but stays a claim: it is reported as
      // "unproven" rather than "missing", which is what the planner has to fix.
      const proven = await StageMilestones.proven(cwd, mark.evidence, checks);
      accepted.push(proven ? mark : { ...mark, evidence: '' });
    }
    return Milestones.verify(checklist, accepted);
  }

  /** Verifies the plan checklist against the marks found in the worktree. */
  public static async verify(cwd: string, plan: unknown, checks: readonly CheckCommand[] = []): Promise<MilestoneVerdict> {
    return StageMilestones.verifyMarks(cwd, await StageMilestones.checklist(cwd, plan), checks);
  }
}
