export const version = 7;
export const name = 'agent-context';
export const sql = String.raw`
CREATE TABLE agent_contexts (
  attempt_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  note TEXT,
  report TEXT
);
CREATE INDEX agent_context_history ON agent_contexts(task_id, repository);
CREATE INDEX agent_context_run ON agent_contexts(run_id);
`;
