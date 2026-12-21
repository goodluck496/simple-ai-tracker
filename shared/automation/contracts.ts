import { TaskStatus } from '../tasks/status.js';
import type { RunPhase } from './queue.js';

export const AgentRole = { Router: 'router', Analyst: 'analyst', PlanReviewer: 'plan-reviewer', Developer: 'developer', Saboteur: 'saboteur', Tester: 'tester', Reviewer: 'reviewer', Designer: 'designer', VisualValidator: 'visual-validator', Doctor: 'doctor' } as const;
export type AgentRole = typeof AgentRole[keyof typeof AgentRole];
export const AGENT_ROLES = Object.values(AgentRole);
export const RunnerId = { Codex: 'codex', ClaudeCode: 'claude-code', OpenCode: 'opencode', DeepSeekHarness: 'deepseek-harness', Antigravity: 'antigravity', ModelApi: 'model-api', Custom: 'custom' } as const;
export type RunnerId = typeof RunnerId[keyof typeof RunnerId];
export const RUNNER_IDS = Object.values(RunnerId);
export const ProviderKind = { Native: 'native', Ollama: 'ollama', OpenAICompatible: 'openai-compatible' } as const;
export type ProviderKind = typeof ProviderKind[keyof typeof ProviderKind];
export const PROVIDER_KINDS = Object.values(ProviderKind);
export const ReasoningEffort = { None: 'none', Low: 'low', Medium: 'medium', High: 'high' } as const;
export type ReasoningEffort = typeof ReasoningEffort[keyof typeof ReasoningEffort];
export const REASONING_EFFORTS = Object.values(ReasoningEffort);
export const MergePolicy = { Manual: 'manual', Local: 'local' } as const;
export type MergePolicy = typeof MergePolicy[keyof typeof MergePolicy];
export const MERGE_POLICIES = Object.values(MergePolicy);
export const RunStatus = { Queued: 'queued', Running: 'running', Integrating: 'integrating', MergeBlocked: 'merge_blocked', Waiting: 'waiting', Review: 'review', Failed: 'failed', Cancelled: 'cancelled', Interrupted: 'interrupted', Merged: 'merged' } as const;
export type RunStatus = typeof RunStatus[keyof typeof RunStatus];
export const AgentVerdict = { Pass: 'pass', ChangesRequested: 'changes_requested', Questions: 'questions', Blocked: 'blocked' } as const;
export type AgentVerdict = typeof AgentVerdict[keyof typeof AgentVerdict];
export const AGENT_VERDICTS = Object.values(AgentVerdict);
export const AUTOMATION_START_TASK_STATUSES: readonly TaskStatus[] = [TaskStatus.Backlog, TaskStatus.Planning, TaskStatus.Ready];
export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = [RunStatus.Queued, RunStatus.Running, RunStatus.Integrating, RunStatus.Waiting];
export const RESUMABLE_RUN_STATUSES: readonly RunStatus[] = [RunStatus.Waiting, RunStatus.Failed, RunStatus.Interrupted, RunStatus.Cancelled, RunStatus.MergeBlocked];
export const OWNED_RUN_STATUSES: readonly RunStatus[] = [RunStatus.Running, RunStatus.Integrating, RunStatus.Review];
export const RunAction = { Cancel: 'cancel', Resume: 'resume', Restart: 'restart' } as const;
export type RunAction = typeof RunAction[keyof typeof RunAction];
export const WRITABLE_AGENT_ROLES: readonly AgentRole[] = [AgentRole.Developer];
export const TEST_WRITABLE_AGENT_ROLES: readonly AgentRole[] = [AgentRole.Saboteur];
export const READ_ONLY_AGENT_ROLES: readonly AgentRole[] = [AgentRole.Router, AgentRole.Analyst, AgentRole.PlanReviewer, AgentRole.Designer, AgentRole.Tester, AgentRole.Reviewer, AgentRole.VisualValidator, AgentRole.Doctor];
export const EVIDENCE_AGENT_ROLES: readonly AgentRole[] = [AgentRole.Tester, AgentRole.Reviewer, AgentRole.VisualValidator];
export const REQUIRED_PIPELINE_ROLES: readonly AgentRole[] = [AgentRole.Developer, AgentRole.Reviewer];
export const AUTOMATION_LIMITS = { timeoutMinutes: { min: 1, max: 240, default: 30 }, revisions: { min: 0, max: 10, default: 1 }, modelToolTurns: 40, imageBytes: 4 * 1024 * 1024, eventTextLength: 12000 } as const;
/** Longest accepted CLI override (command name on PATH or absolute path) for a native connection, in characters. */
export const NATIVE_COMMAND_LIMIT = 260;
/**
 * `leaseMs` is a liveness window, not a step timeout: the worker renews it every `heartbeatMs`.
 * It must stay longer than the slowest non-agent step that blocks progress reporting — dependency
 * installation, project checks and the publish/merge checkout routinely take one to three minutes —
 * otherwise a healthy worker loses the lease mid-step and its run is cancelled.
 */
export const AUTOMATION_TIMING = { pollMs: 5000, heartbeatMs: 15000, leaseMs: 240000 } as const;

export interface ModelConnection {
  nativeRunner?: RunnerId;
  /**
   * Executable that runs the native runner instead of the default CLI name
   * (for example `subcodex`, a wrapper script that sets its own proxy environment).
   * A bare name resolves through PATH on the worker; an absolute path must exist there.
   */
  nativeCommand?: string;
  id: string;
  label: string;
  kind: ProviderKind;
  baseUrl?: string;
  /** Environment variable on the worker, never the credential itself. */
  credentialEnv?: string;
  supportsImages: boolean;
  reasoningEffort?: ReasoningEffort;
  isLocal?: boolean;
}

export interface AgentProfile {
  id: string;
  name?: string;
  role: AgentRole;
  runner: RunnerId;
  connectionId: string;
  model: string;
  instructions: string;
  /** Native profile configured on the worker (e.g. DeepSeek Harness). */
  nativeProfile?: string;
  /** Provider id inside that native profile; together with `model` it pins what the agent really runs. */
  nativeProvider?: string;
  /** Custom bridge executable and argv; placeholders are individual argv values. */
  command?: string;
  args?: string[];
}

export interface CheckCommand { command: string; args: string[]; }
export interface PostOperation extends CheckCommand { background?: boolean; }

export interface AutomationSettings {
  mcpServers?: import('./project-mcp.js').ProjectMcp[];
  skillBindings?: import('./skills.js').SkillBinding[];
  /** Selected application directory or package.json on the worker. Git operations resolve the enclosing repository. */
  repositoryPath: string;
  baseBranch: string;
  connections: ModelConnection[];
  agents: AgentProfile[];
  /** Saved provider bindings (connection + runner + model) applied to the whole team in one action. */
  providerPresets?: import('./provider-presets.js').ProviderPreset[];
  /** Preset the team is expected to run on; roles with another binding are reported as overrides. */
  activePresetId?: string;
  /** Explicit allowlist for model-selected replacements; empty preserves configured profiles. */
  routingProfileIds?: string[];
  browser?: CheckCommand & { readyPath: string };
  pipeline: string[];
  workflowGraph?: import('./workflow-graph.js').WorkflowGraph;
  workflowGraphHistory?: import('./workflow-graph.js').WorkflowGraphSnapshot[];
  /** User-owned named graphs; applying one replaces the live workflowGraph and records history. */
  workflowGraphs?: import('./workflow-graph.js').SavedWorkflowGraph[];
  checks: CheckCommand[];
  /** Optional targeted typecheck command for Saboteur tests (uses `{files}` placeholder). */
  saboteurTypecheck?: CheckCommand;
  /** Optional targeted test runner command for Saboteur tests (uses `{files}` placeholder). */
  saboteurTestRun?: CheckCommand;
  setup: CheckCommand[];
  postOperations?: PostOperation[];
  artifactPaths: string[];
  timeoutMinutes: number;
  maxRevisions: number;
  maxAgentCalls?: number;
  /** Hard limit for Antigravity and Model API, advisory for Codex. */
  maxStageToolCalls?: number;
  maxInputTokens?: number;
  maxRunMinutes?: number;
  maxParallelRuns?: number;
  dependencyMode?: 'isolated' | 'linked';
  maxMergeAttempts?: number;
  resolveConflicts?: boolean;
  maxResolverCalls?: number;
  resolverTimeoutMinutes?: number;
  maxResolverToolCalls?: number;
  mergePolicy: MergePolicy;
  doctorConnectionId?: string;
  doctorModel?: string;
  doctorAgent?: AgentProfile;
  auditAgent?: Pick<AgentProfile, 'id' | 'runner' | 'connectionId' | 'model' | 'instructions' | 'nativeProfile' | 'command' | 'args'> & { role: 'stage-audit'; enabled?: boolean };
  observerAgent?: import('./observer.js').ObserverAgentProfile;
  /** Automatically resume a Waiting run when all open questions on its task are answered. */
  autoResumeOnAnswer?: boolean;
  /** Target feature ID for automatic improvement cards in this workspace. */
  improvementFeatureId?: string;
  /** Event-driven auto-enqueue triggers (disabled by default). */
  autoEnqueue?: {
    enabled: boolean;
    onReady?: boolean;
    onUnblocked?: boolean;
    triggerTag?: string;
  };
  /** Allow automatic local squash merge for trustedExecution tasks with 0 manual criteria. */
  autoMergeTrusted?: boolean;
  /** Automatic self-improvement meta-graph trigger policy (disabled by default). */
  selfImprovement?: {
    enabled: boolean;
    minRepeats?: number;
    autoEnqueueMeta?: boolean;
  };
  /** Autonomous night-run safety guardrails: Circuit Breaker, daily caps, and stale-run watchdog. */
  autonomySafety?: AutonomySafetyPolicy;
}

export interface AutonomySafetyPolicy {
  /** Auto-pause auto-enqueue after N consecutive failed runs (default 3; 0 disables). */
  circuitBreakerMaxConsecutiveFailures?: number;
  /** Cap on total runs created in the last 24h before pausing auto-enqueue (0 disables). */
  maxDailyAutoRuns?: number;
  /** Cap on input tokens consumed across runs in the last 24h (0 disables). */
  maxDailyInputTokens?: number;
  /** Minutes without heartbeat/progress before watchdog considers a running stage stalled (0 disables). */
  watchdogStaleMinutes?: number;
  /** Max automatic watchdog re-queues per run before failing (default 1). */
  watchdogMaxRecoveries?: number;
  /** Tripped/paused state blocking auto-enqueue until reset. */
  paused?: boolean;
  pauseReason?: string;
}

export interface AutonomySafetyStatus {
  allowed: boolean;
  paused: boolean;
  tripped?: 'paused' | 'circuit_breaker' | 'daily_runs' | 'daily_tokens';
  reason?: string;
  consecutiveFailures: number;
  dailyRuns: number;
  dailyInputTokens: number;
  staleRunIds: string[];
}

export const DEFAULT_AUTOMATION_SETTINGS: AutomationSettings = {
  repositoryPath: '', baseBranch: 'main', connections: [], agents: [], pipeline: [], checks: [], setup: [], postOperations: [],
  artifactPaths: [], timeoutMinutes: AUTOMATION_LIMITS.timeoutMinutes.default, maxRevisions: 1, maxAgentCalls: 20, maxInputTokens: 5000000, maxRunMinutes: 60, mergePolicy: MergePolicy.Manual,
  maxStageToolCalls: 60, maxParallelRuns: 2, dependencyMode: 'isolated', maxMergeAttempts: 2, resolveConflicts: true,
  maxResolverCalls: 1, resolverTimeoutMinutes: 3, maxResolverToolCalls: 16,
};
export const DEFAULT_CHECK_COMMAND: CheckCommand = { command: 'npm', args: ['test'] };
export const DEFAULT_SETUP_COMMAND: CheckCommand = { command: 'npm', args: ['ci'] };
export const DEFAULT_POST_OPERATION: CheckCommand = { command: 'npm', args: ['run', 'build'] };

export interface ProposedFix {
  diagnosis?: { confidence: 'confirmed' | 'hypothesis' | 'unknown'; evidence: string[]; steps: string[] };
  applyLabel?: string;
  occurrenceEventId?: number;
  id: string;
  title: string;
  explanation: string;
  diff: string;
  files: string[];
  createdAt: string;
  scope?: 'worktree' | 'repository';
  action?: 'commit_dirty_repo' | 'patch_code' | 'switch_branch' | 'retry_stage' | 'advice_only' | 'repair_stage' | 'accept_risk';
  model?: string;
}

export interface AgentThread {
  binding: string;
  conversationId?: string;
  turns: { node: string; verdict: AgentVerdict; summary: string; plan?: string }[];
}

export interface AgentRun {
  codeMap?: import('./code-map.js').CodeMap & { taskId: string; requirements: string; nodeId: string };
  agentThreads?: AgentThread[];
  workflowVersion?: string;
  workflowState?: import('./workflow-graph.js').WorkflowRunState;
  skillVersions?: (import('./skills.js').SkillReference & { name?: string; description?: string })[];
  planAttempt?: { nodeId: string; taskKey: string };
  planGate?: { nodeId: string; rounds: number; steps: number; reviews: string[]; completedSteps?: string[]; nextReviewer?: string; approvedKey?: string; };
  planProposal?: { plan: string; decomposition?: AgentOutcome['decomposition']; taskKey: string; feedback?: string; /** Stage of the planning role that produced this proposal. */ stage?: number };
  decompositionAllowed?: boolean;
  stageChecks?: { stage: number; revision: number; sha: string; ids: string[] }[];
  userCancelledAt?: string;
  manualAcceptance?: { at: string; sha: string; stage: number };
  routing?: import('./task-routing.js').RoutingSnapshot;
  mcpSelection?: import('./mcp-selection.js').McpSelectionSnapshot;
  routingInputDescription?: string;
  profileOverrides?: number[];
  acceptance?: { sha: string; results: import('./task-routing.js').AcceptanceResult[] };
  /** Persisted Saboteur adversarial test manifest, attack report and repair state across retries/resume. */
  saboteur?: SaboteurRunState;

  /** A user-requested single check retry must stop on failure instead of routing back to a writer. */
  retryCurrentStage?: number;
  routeRetries?: Record<number, number>;
  lastRoute?: { from: number; to: number; kind: 'pass' | 'retry' | 'exhausted' };
  proposedFix?: ProposedFix | null;
  doctorRepair?: { stage: number; failedStage: number; revision: number; diagnostic: string };
  trustedExecution?: boolean;
  workPlan?: { taskId: string; version: number; contentHash: string; stage: number; revision: number };
  stageMemory?: import('./stage-note.js').StageMemory;
  cleanup?: import('./cleanup.js').CleanupState;
  budgetApproval?: { requiredCalls: number; currentCalls: number };
  checkpointBudgets?: Pick<AutomationSettings, 'maxAgentCalls' | 'maxInputTokens' | 'maxRunMinutes' | 'maxStageToolCalls' | 'timeoutMinutes'> & { maxRevisions?: number };
  feature?: import('./decomposition.js').FeatureExecution;
  dag?: import('./decomposition.js').TaskDagState;
  dagParentRunId?: string;
  dagNodeKey?: string;
  dagPredecessors?: { key: string; title: string; taskId?: string; mergedSha?: string }[];
  integrationSourceSha?: string;
  mergeReviewRequired?: boolean;
  acceptedSha?: string;
  reviewFeedback?: string;
  checkout?: { repositoryRoot: string; worktreePath: string; baseSha: string; dependencyMode: 'isolated' | 'linked'; dependencyKey?: string; dependencyNote?: string };
  integration?: IntegrationInfo;
  mergeMessage?: string;
  budgetElapsedMs?: number;
  budgetUpdatedAt?: string;
  usageAttempts?: import('./token-usage.js').UsageAttempt[];
  usageIncomplete?: boolean;
  attemptStartedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  phase?: RunPhase;
  phaseStartedAt?: string;
  heartbeatAt?: string;
  progressAt?: string;
  lastMessage?: string;
  restartedFromId?: string;
  id: string;
  taskId: string;
  status: RunStatus;
  stage: number;
  revision: number;
  workerId: string | null;
  leaseToken: string | null;
  leaseUntil: string | null;
  settings: AutomationSettings;
  createdAt: string;
  updatedAt: string;
  branch: string | null;
  commitSha: string | null;
  summary: string;
  /** Number of automatic watchdog recoveries applied to this run. */
  watchdogRecoveries?: number;
  /** Latest status from the parallel development observer (green/yellow/red). */
  observerState?: import('./observer.js').ObserverRunState;
}
export interface IntegrationInfo {
  state: 'preparing' | 'resolving' | 'checking' | 'ready' | 'publishing' | 'merged' | 'blocked';
  sourceSha: string; baseSha: string; candidateSha?: string; targetBranch: string;
  worktreePath: string; attempt: number; error?: string; noChanges?: boolean;
  checkIds?: string[];
  checkFingerprint?: string;
}
export interface RunEvent { id: number; runId: string; at: string; kind: string; text: string; }

export interface SaboteurAttackScenario {
  file: string;
  testName: string;
  criterionId?: string;
  expectation: string;
  outcome: 'passed' | 'failed' | 'fixed' | 'question' | 'blocked';
  redSha?: string;
  greenSha?: string;
  details?: string;
}

export interface SaboteurProtectedTest {
  file: string;
  sha256: string;
  testNames: string[];
  criterionId?: string;
  expectation?: string;
  redSha: string;
  redAttempt: number;
  commandFingerprint: string;
  greenSha?: string;
}

export interface SaboteurRunState {
  /** Number of typecheck repair attempts already consumed for the current candidate SHA + stage/revision. */
  typecheckRepairKey?: string;
  typecheckRepairUsed?: number;
  /** SHA of the last commit created by Saboteur to prevent duplicate commits on resume. */
  lastCommittedSha?: string;
  lastCommitKey?: string;
  /** Protected tests committed on red failures that Developer must preserve and make green. */
  protectedTests: SaboteurProtectedTest[];
  /** Attack report entries shown on the acceptance card. */
  attacks: SaboteurAttackScenario[];
  /** Command fingerprint used to bind Saboteur evidence to the configured commands. */
  commandFingerprint?: string;
  /** Candidate SHA verified by the latest Saboteur run. */
  verifiedSha?: string;
}
export interface McpCallRecord {
  serverName: string;
  toolName: string;
  ok: boolean;
  durationMs?: number;
}

export interface AgentOutcome {
  codeMap?: import('./code-map.js').CodeMapDraft;
  verifiedMap?: import('./code-map.js').CodeMap;
  /** Populated by the worker after evidence verification, never trusted from the model. */
  workerArtifacts?: { files: string[]; checks: string[]; screenshots: string[] };
  verifiedPlan?: { key: string; steps: string[] };
  screenshots?: string[];
  decomposition?: import('./decomposition.js').DecomposedTask[];
  delivery?: { childKey: string; sourceSha: string; mergedSha: string };
  commitMessage?: string;
  verdict: AgentVerdict;
  summary: string;
  questions?: string[];
  plan?: string;
  mcpSelection?: import('./mcp-selection.js').McpSelectionDraft;
  /** Skill IDs that the agent actually applied during this stage (for usage metrics). */
  usedSkills?: string[];
  /** MCP tool calls observed by the worker stream during this stage. */
  mcpCalls?: McpCallRecord[];
}

export interface AgentJob {
  requireCodeMap?: boolean;
  readOnly?: boolean;
  implementationMemory?: string;
  priorTurns?: AgentThread['turns'];
  worktreeRoot?: string;
  librarySkills?: import('./skills.js').LibrarySkill[];
  auditAttempt?: { id: string; workspace: string; taskId: string; stage: number; revision: number; handoffBytes: number };
  onAudit?: (record: import('./improvement-metrics.js').StageAuditRecord) => Promise<void> | void;
  reviewImageData?: string[];
  visualArtifactData?: string[];
  /** Worker barrier: source reads/planning may run while dependencies are prepared. */
  waitForPreparation?: () => Promise<void>;
  baseSha?: string;
  onCheckpoint?: (note: unknown, milestones?: unknown) => Promise<void>;
  trustedExecution?: boolean;
  sessionId?: string;
  sessionUsage?: import('./token-usage.js').TokenUsage;
  onSession?: (sessionId: string) => void;
  projectMcp?: import('./project-mcp.js').ProjectMcp[];
  maxToolCalls?: number;
  /**
   * Soft ceiling for observed tool calls: the runner asks the agent to finalize instead of
   * stopping it. `maxToolCalls` stays the hard ceiling. Without this field the soft ceiling
   * equals `maxToolCalls` and the previous behaviour is preserved.
   */
  softMaxToolCalls?: number;
  onUsage?: (usage: import('./token-usage.js').TokenUsage, state?: { terminal: boolean }) => void;
  runId: string;
  cwd: string;
  prompt: string;
  profile: AgentProfile;
  connection: ModelConnection;
  settings: AutomationSettings;
  signal: AbortSignal;
}
export interface RunnerResult { text: string; sessionId?: string; usage?: import('./token-usage.js').TokenUsage; mcpCalls?: McpCallRecord[]; }
export interface AgentRunner {
  readonly id: RunnerId;
  run(job: AgentJob, onProgress: (text: string) => void): Promise<RunnerResult>;
}
