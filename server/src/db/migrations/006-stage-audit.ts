export const version = 6;
export const name = 'stage_audit_records';
export const sql = String.raw`
CREATE TABLE automation_stage_audits (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  stage INTEGER NOT NULL,
  role TEXT NOT NULL,
  model TEXT NOT NULL,
  at TEXT NOT NULL,
  repeated_reads INTEGER NOT NULL DEFAULT 0,
  repeated_checks INTEGER NOT NULL DEFAULT 0,
  input_growth INTEGER NOT NULL DEFAULT 0,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL
);
CREATE INDEX idx_stage_audits_at ON automation_stage_audits(at);
CREATE INDEX idx_stage_audits_run ON automation_stage_audits(run_id);
`;
