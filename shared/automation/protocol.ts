export const AUTOMATION_TOOL_PREFIX = 'tracker_automation_';
export const AutomationTool = {
  Configure: `${AUTOMATION_TOOL_PREFIX}configure`, Settings: `${AUTOMATION_TOOL_PREFIX}settings`,
  TaskTeam: `${AUTOMATION_TOOL_PREFIX}task_team`,
  ListRuns: `${AUTOMATION_TOOL_PREFIX}list_runs`, GetRun: `${AUTOMATION_TOOL_PREFIX}get_run`,
  History: `${AUTOMATION_TOOL_PREFIX}history`, Archive: `${AUTOMATION_TOOL_PREFIX}archive`, Cleanup: `${AUTOMATION_TOOL_PREFIX}cleanup`, Delete: `${AUTOMATION_TOOL_PREFIX}delete`,
  Enqueue: `${AUTOMATION_TOOL_PREFIX}enqueue`, EnqueueBatch: `${AUTOMATION_TOOL_PREFIX}enqueue_batch`, Claim: `${AUTOMATION_TOOL_PREFIX}claim`,
  Heartbeat: `${AUTOMATION_TOOL_PREFIX}heartbeat`, Progress: `${AUTOMATION_TOOL_PREFIX}progress`,
  Usage: `${AUTOMATION_TOOL_PREFIX}usage`,
  Checkpoint: `${AUTOMATION_TOOL_PREFIX}checkpoint`,
  CheckExecution: `${AUTOMATION_TOOL_PREFIX}check_execution`,
  BeginStage: `${AUTOMATION_TOOL_PREFIX}begin_stage`, CompleteStage: `${AUTOMATION_TOOL_PREFIX}complete_stage`,
  CompleteWorkflowNode: `${AUTOMATION_TOOL_PREFIX}complete_workflow_node`,
  Fail: `${AUTOMATION_TOOL_PREFIX}fail`, Cancel: `${AUTOMATION_TOOL_PREFIX}cancel`,
  Resume: `${AUTOMATION_TOOL_PREFIX}resume`, Merged: `${AUTOMATION_TOOL_PREFIX}merged`,
  ExtendBudget: `${AUTOMATION_TOOL_PREFIX}extend_budget`,
  Checkout: `${AUTOMATION_TOOL_PREFIX}checkout`, Integration: `${AUTOMATION_TOOL_PREFIX}integration`,
  ReviewEvidence: `${AUTOMATION_TOOL_PREFIX}review_evidence`,
  StageSkills: `${AUTOMATION_TOOL_PREFIX}stage_skills`,
  StageAudit: `${AUTOMATION_TOOL_PREFIX}stage_audit`,
  StageObserver: `${AUTOMATION_TOOL_PREFIX}stage_observer`,
  HostPoll: `${AUTOMATION_TOOL_PREFIX}host_poll`, HostComplete: `${AUTOMATION_TOOL_PREFIX}host_complete`,
  HostStatus: `${AUTOMATION_TOOL_PREFIX}host_status`, WorkerStart: `${AUTOMATION_TOOL_PREFIX}worker_start`, WorkerStop: `${AUTOMATION_TOOL_PREFIX}worker_stop`,
} as const;
export type AutomationTool = typeof AutomationTool[keyof typeof AutomationTool];
export const AUTOMATION_TOOLS = Object.values(AutomationTool);
