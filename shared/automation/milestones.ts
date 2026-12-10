import { WorkOrder, type WorkStep } from './work-order.js';

/** One verifiable traffic light of the plan: a numbered work-order step the agent must close. */
export interface Milestone {
  id: string;
  title: string;
  /** Full step text, bounded; the agent reads it instead of re-deriving the plan. */
  hint: string;
}

export interface MilestoneMark {
  stepId: string;
  status: 'done';
  /** Command, file or check that proves the step; an empty value never counts. */
  evidence: string;
}

export interface MilestoneVerdict {
  milestones: Milestone[];
  closed: string[];
  /** Steps without any mark. */
  missing: string[];
  /** Steps marked done without usable evidence. */
  unproven: string[];
  ok: boolean;
}

export const MILESTONE_LIMITS = {
  /** One prompt checklist stays readable and cheap; longer plans become phases or subtasks. */
  maxMilestones: 12,
  /** A checklist of one step is not a sequence: fewer numbered steps means no checklist at all. */
  minMilestones: 2,
  titleChars: 72,
  hintChars: 450,
  evidenceChars: 300,
  /** Worker-owned file; written atomically by the agent like stage-note.json. */
  file: '.sat/milestones.json',
  maxMarks: 64,
} as const;

/**
 * Plan steps as an enforced checklist. The plan is already the lossless work order,
 * so milestones are derived from it instead of being another model-written document.
 */
export class Milestones {
  public static fromPlan(plan: unknown): Milestone[] {
    let steps: WorkStep[];
    try {
      steps = WorkOrder.from(plan)?.steps ?? [];
    } catch {
      return [];
    }
    return Milestones.fromSteps(steps);
  }

  /** Same checklist built from already parsed work-order steps (the worker has them in the packet). */
  public static fromSteps(steps: readonly WorkStep[]): Milestone[] {
    const numbered = steps.filter(step => step.kind === 'step');
    // A plan without a real sequence gets no checklist: one step is not a process and would turn
    // every trivial task into a formality the agent must satisfy.
    if (numbered.length < MILESTONE_LIMITS.minMilestones) return [];
    return numbered
      .slice(0, MILESTONE_LIMITS.maxMilestones)
      .map(step => {
        const headline = step.text.replace(/^\s*\d+[.)]\s+/, '').split('\n')[0].trim();
        return {
          id: step.id,
          title: (headline || step.id).slice(0, MILESTONE_LIMITS.titleChars),
          hint: step.text.trim().slice(0, MILESTONE_LIMITS.hintChars),
        };
      });
  }

  /** Tolerant reader: accepts a bare array or `{ milestones: [...] }`, drops unusable entries. */
  public static parse(raw: unknown): MilestoneMark[] {
    const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' && Array.isArray((raw as { milestones?: unknown }).milestones)
      ? (raw as { milestones: unknown[] }).milestones : []);
    const marks: MilestoneMark[] = [];
    const seen = new Set<string>();
    for (const entry of list.slice(0, MILESTONE_LIMITS.maxMarks)) {
      if (!entry || typeof entry !== 'object') continue;
      const value = entry as { stepId?: unknown; status?: unknown; evidence?: unknown };
      const stepId = typeof value.stepId === 'string' ? value.stepId.trim().toUpperCase() : '';
      if (!stepId || seen.has(stepId)) continue;
      if (value.status !== undefined && value.status !== 'done') continue;
      seen.add(stepId);
      marks.push({
        stepId,
        status: 'done',
        evidence: typeof value.evidence === 'string' ? value.evidence.trim().slice(0, MILESTONE_LIMITS.evidenceChars) : '',
      });
    }
    return marks;
  }

  /** Compares the plan checklist with the marks the agent left in the worktree. */
  public static verify(milestones: readonly Milestone[], marks: readonly MilestoneMark[]): MilestoneVerdict {
    const byStep = new Map(marks.map(mark => [mark.stepId, mark]));
    const closed: string[] = [];
    const missing: string[] = [];
    const unproven: string[] = [];
    for (const milestone of milestones) {
      const mark = byStep.get(milestone.id.toUpperCase());
      if (!mark) { missing.push(milestone.id); continue; }
      if (!mark.evidence) { unproven.push(milestone.id); continue; }
      closed.push(milestone.id);
    }
    return { milestones: [...milestones], closed, missing, unproven, ok: !missing.length && !unproven.length };
  }

  /** Verified step ids only: the playbook visualization must show facts, not claims. */
  public static completedIds(milestones: readonly Milestone[], marks: readonly MilestoneMark[]): string[] {
    const verdict = Milestones.verify(milestones, marks);
    return verdict.closed;
  }

  /** Prompt block: the ordered checklist plus the exact file the agent must write. */
  public static promptBlock(milestones: readonly Milestone[]): string {
    if (!milestones.length) return '';
    const lines = milestones.map((milestone, index) =>
      `${index + 1}. [${milestone.id}] ${milestone.title}\n   ${milestone.hint.replace(/\n/g, ' ').slice(0, MILESTONE_LIMITS.hintChars)}`);
    return `\nPLAN TRAFFIC LIGHTS (выполняй по порядку и закрывай каждый шаг):\n${lines.join('\n')}\n`
      + `After each step, append a mark to ${MILESTONE_LIMITS.file} — JSON {"milestones":[{"stepId":"S1","status":"done","evidence":"<команда, файл или проверка, доказывающая шаг>"}]}. `
      + `Keep every previous mark, write the file atomically (temp file + rename), never mark a step done without real evidence: the worker verifies the marks and returns the stage when steps are missing or unproven. `
      + `Evidence must name a file you changed, an existing path, or a configured check command (for example "npm test: exit 0"). "ok" or "done" alone is not evidence and the worker will return the stage.`;
  }

  /** Feedback for a returned stage: names the exact traffic lights that are not closed. */
  public static feedback(verdict: MilestoneVerdict): string {
    const parts: string[] = [];
    if (verdict.missing.length) parts.push(`не закрыты светофоры: ${verdict.missing.join(', ')}`);
    if (verdict.unproven.length) parts.push(`без доказательства: ${verdict.unproven.join(', ')}`);
    const titles = verdict.milestones
      .filter(milestone => verdict.missing.includes(milestone.id) || verdict.unproven.includes(milestone.id))
      .map(milestone => `- [${milestone.id}] ${milestone.title}`)
      .join('\n');
    return `Светофоры плана не закрыты (${parts.join('; ')}). Закрой шаги и запиши отметки в ${MILESTONE_LIMITS.file}:\n${titles}`;
  }
}
