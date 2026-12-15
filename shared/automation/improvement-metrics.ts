/** Cohort: first startedAt in [from, to); outcomes reflect the time of reading. */
export interface ImprovementPeriod { from: string; to: string; }

export interface ImprovementRatio { numerator: number; denominator: number; }

export type CheckOutcome =
  | { kind: 'exit'; code: number }
  | { kind: 'launch_error' }
  | { kind: 'cancelled' }
  | { kind: 'unknown' };

export interface BrowserCheckResult {
  criterionId: string;
  action: string;
  assertion: string;
  actual: string;
  screenshot: string;
  imageDigest: string;
}

export interface CheckExecution {
  id: string;
  runId: string;
  attempt: number;
  stage: number;
  phase: 'stage' | 'candidate';
  revision: number;
  sha: string;
  fingerprint: string;
  position: number;
  command: string;
  args: string[];
  outcome: CheckOutcome;
  at: string;
  browserResults?: BrowserCheckResult[];
}

export interface CheckEvidence extends CheckExecution {
  eventId: number;
}

/** A safe summary; the source event remains authoritative evidence. */
export interface ImprovementOccurrence {
  id: string;
  runId: string;
  eventId: number;
  /** Context of the source event, never inferred from the run's current revision. */
  attempt?: number;
  revision?: number;
  sha?: string;
  taskId: string;
  at: string;
  phase: string;
  role?: string;
  executor?: string;
  fact: string;
  confirmedCause?: string;
  recommendation?: string;
  improvementTaskId?: string;
  reviewState: 'new' | 'repeated' | 'repeated_after_done';
  technicalRejection?: boolean;
  /** Only a fingerprint is retained, never the raw CLI diagnostic. */
  signalKey?: string;
  journalOnly?: boolean;
}

export interface StageAuditFinding {
  signal: 'repeatedReads' | 'repeatedChecks' | 'inputGrowth';
  observed: number;
  suggestion: string;
}

export interface StageAuditRecord {
  id: string;
  runId: string;
  taskId: string;
  stage: number;
  role: string;
  model: string;
  at: string;
  repeatedReads: number;
  repeatedChecks: number;
  inputGrowth: number;
  elapsedMs: number;
  findings?: StageAuditFinding[];
}

export interface StageAuditSummary {
  totalAudits: number;
  repeatedReads: number;
  repeatedChecks: number;
  avgInputGrowth: number;
  topFindings: { signal: string; suggestion: string; count: number }[];
}

export interface WorkflowVersionMetrics {
  version: string;
  runs: number;
  technical: ImprovementRatio;
  acceptedTasks: number;
  acceptedFirstAttempt: number;
  failures: number;
}

export interface SkillVersionMetrics {
  skillId: string;
  version: string;
  runs: number;
  technical: ImprovementRatio;
}

export interface ImprovementProposal {
  kind: 'code_fix' | 'skill_update' | 'workflow_tweak';
  causeKey: string;
  occurrences: number;
  title: string;
  rationale: string;
  targetId?: string;
}

export interface ImprovementMetrics {
  period: ImprovementPeriod;
  asOf: string;
  runs: number;
  tasks: number;
  technical: ImprovementRatio;
  acceptance: ImprovementRatio;
  awaitingAcceptance: number;
  acceptedFirstAttempt: number;
  active: number;
  stopped: number;
  noRequiredChecks: number;
  unknown: number;
  occurrences: ImprovementOccurrence[];
  taskRuns?: { taskId: string; runIds: string[] }[];
  stageAudit?: StageAuditSummary;
  byWorkflowVersion?: WorkflowVersionMetrics[];
  bySkillVersion?: SkillVersionMetrics[];
  proposals?: ImprovementProposal[];
}
