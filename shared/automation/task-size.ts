import { WorkOrder } from './work-order.js';

export interface TaskSizeInput {
  title?: string;
  description?: string;
  /** Approved plan (string or `{content}`); its numbered steps are the strongest size signal. */
  plan?: unknown;
  /** Explicit acceptance-criteria count when the caller already knows it. */
  criteriaCount?: number;
}

export interface TaskSizeSignals {
  /** Distinct paths in the card and the implementation scope of the plan. */
  paths: number;
  criteria: number;
  descriptionChars: number;
  planSteps: number;
}

export interface TaskSizeEstimate {
  large: boolean;
  score: number;
  signals: TaskSizeSignals;
  reasons: string[];
}

/**
 * Thresholds for "this task is too big for one pass". Units are explicit because the estimate
 * must be reproducible: paths (count), criteria (count), description (characters), plan steps (count).
 */
export const TASK_SIZE_LIMITS = {
  /** Files mentioned by path: 5+ distinct paths means the change spans several modules. */
  paths: 5,
  /** Acceptance criteria: 6+ criteria rarely fit one development pass. */
  criteria: 6,
  /** Description length: 4000 characters is roughly a page of requirements. */
  descriptionChars: 4000,
  /** Plan steps: 6+ numbered steps of the approved plan. */
  planSteps: 6,
  /** Independent signals needed before a task is called large without a hard signal. */
  minSignals: 2,
} as const;

const PATH_PATTERN = /(?:^|[\s(`"'[])((?:apps|libs|shared|server|web|src|e2e|docs|scripts)\/[\w./@-]*[\w]|[\w.-]+\/[\w./@-]*\.(?:ts|tsx|js|mjs|json|md|scss|html|sql))\b/g;

/**
 * Deterministic task size estimate. It exists so a large task is decomposed even when the route has
 * no Router: the decision must not depend on a model opinion that may be absent.
 */
export class TaskSize {
  public static estimate(input: TaskSizeInput): TaskSizeEstimate {
    const description = typeof input.description === 'string' ? input.description : '';
    const title = typeof input.title === 'string' ? input.title : '';
    const planText = TaskSize.planText(input.plan);
    const implementation = TaskSize.implementationText(planText);
    const planSteps = TaskSize.planSteps(implementation);
    const paths = TaskSize.paths(`${title}\n${description}\n${implementation}`);
    const criteria = input.criteriaCount ?? TaskSize.criteriaCount(`${description}\n${planText}`);
    const signals: TaskSizeSignals = { paths, criteria, descriptionChars: description.length, planSteps };

    const reasons: string[] = [];
    let score = 0;
    if (paths >= TASK_SIZE_LIMITS.paths) { score += 1; reasons.push(`затронуто путей: ${paths} (порог ${TASK_SIZE_LIMITS.paths})`); }
    if (criteria >= TASK_SIZE_LIMITS.criteria) { score += 1; reasons.push(`критериев приёмки: ${criteria} (порог ${TASK_SIZE_LIMITS.criteria})`); }
    if (description.length >= TASK_SIZE_LIMITS.descriptionChars) {
      score += 1; reasons.push(`описание: ${description.length} символов (порог ${TASK_SIZE_LIMITS.descriptionChars})`);
    }
    if (planSteps >= TASK_SIZE_LIMITS.planSteps) { score += 1; reasons.push(`шагов плана: ${planSteps} (порог ${TASK_SIZE_LIMITS.planSteps})`); }

    const hard = paths >= TASK_SIZE_LIMITS.paths * 2 || planSteps >= TASK_SIZE_LIMITS.planSteps + 4;
    const large = hard || score >= TASK_SIZE_LIMITS.minSignals;
    if (hard && !reasons.length) reasons.push('оценка размера выше жёсткого порога');
    return { large, score, signals, reasons };
  }

  /** A numbered diagnosis or acceptance checklist is not a second implementation plan.
   * Keep the complete text for unstructured plans and headings without numbered work. */
  private static implementationText(text: string): string {
    const work: string[] = [];
    let depth = 0;
    for (const line of text.split('\n')) {
      const heading = /^(#{1,6})\s+(.+)$/.exec(line.trim());
      if (heading && (!depth || heading[1].length <= depth)) {
        const title = heading[2].replace(/^\d+[.)]\s+/, '').replace(/:$/, '').trim();
        depth = /^(?:реализация|шаги реализации|план реализации|implementation(?: steps| plan)?)$/i.test(title)
          ? heading[1].length : 0;
      }
      if (depth) work.push(line);
    }
    return work.some(line => /^\s*\d+[.)]\s+/.test(line)) ? work.join('\n') : text;
  }

  /** Count work-order steps without modifying the plan used by the milestone checklist. */
  private static planSteps(plan: unknown): number {
    try {
      return WorkOrder.from(plan)?.steps.filter(step => step.kind === 'step').length ?? 0;
    } catch {
      return 0;
    }
  }

  private static planText(plan: unknown): string {
    if (typeof plan === 'string') return plan;
    const content = plan && typeof plan === 'object' ? (plan as { content?: unknown }).content : undefined;
    return typeof content === 'string' ? content : '';
  }

  private static paths(text: string): number {
    const found = new Set<string>();
    for (const match of text.matchAll(PATH_PATTERN)) {
      const value = (match[1] ?? '').replace(/[.,;:]+$/, '');
      if (value) found.add(value.toLowerCase());
    }
    return found.size;
  }

  /** Counts `AC-*` identifiers once each: they are the project's acceptance convention. */
  private static criteriaCount(text: string): number {
    const found = new Set<string>();
    for (const match of text.matchAll(/\bAC[-_ ]?(\d+)\b/gi)) found.add(String(match[1]));
    return found.size;
  }
}
