export const version = 10;
export const name = 'run-columns';

export const sql = `
DROP INDEX idx_agent_runs_started;
ALTER TABLE agent_runs ADD COLUMN stage INTEGER GENERATED ALWAYS AS (payload ->> '$.stage');
ALTER TABLE agent_runs ADD COLUMN worker_id TEXT GENERATED ALWAYS AS (payload ->> '$.workerId');
ALTER TABLE agent_runs ADD COLUMN lease_token_hash TEXT;
ALTER TABLE agent_runs ADD COLUMN lease_until TEXT GENERATED ALWAYS AS (payload ->> '$.leaseUntil');
ALTER TABLE agent_runs ADD COLUMN started_at TEXT GENERATED ALWAYS AS (payload ->> '$.startedAt');
ALTER TABLE agent_runs ADD COLUMN base_sha TEXT GENERATED ALWAYS AS (payload ->> '$.checkout.baseSha');
ALTER TABLE agent_runs ADD COLUMN commit_sha TEXT GENERATED ALWAYS AS (payload ->> '$.commitSha');
ALTER TABLE agent_runs ADD COLUMN accepted_sha TEXT GENERATED ALWAYS AS (payload ->> '$.acceptedSha');
ALTER TABLE agent_runs ADD COLUMN dag_version INTEGER GENERATED ALWAYS AS (payload ->> '$.dag.version');
ALTER TABLE agent_runs ADD COLUMN dag_phase TEXT GENERATED ALWAYS AS (payload ->> '$.dag.phase');
ALTER TABLE agent_runs ADD COLUMN dag_parent_run_id TEXT GENERATED ALWAYS AS (payload ->> '$.dagParentRunId');
CREATE INDEX idx_agent_runs_started ON agent_runs(started_at);
CREATE INDEX idx_agent_runs_lease ON agent_runs(status,lease_until);
CREATE INDEX idx_agent_runs_parent ON agent_runs(dag_parent_run_id);
CREATE INDEX idx_agent_runs_phase ON agent_runs(status,dag_phase);
CREATE INDEX idx_agent_runs_version ON agent_runs(task_id,dag_version,updated_at);
ALTER TABLE task_events ADD COLUMN status_from TEXT GENERATED ALWAYS AS (payload ->> '$.from');
ALTER TABLE task_events ADD COLUMN status_to TEXT GENERATED ALWAYS AS (payload ->> '$.to');
CREATE INDEX idx_event_acceptance ON task_events(task_id,status_to,id DESC,status_from);
`;

export const postgres = `
ALTER TABLE task_events ADD COLUMN status_from TEXT GENERATED ALWAYS AS (payload->>'from') STORED,
  ADD COLUMN status_to TEXT GENERATED ALWAYS AS (payload->>'to') STORED;
CREATE INDEX idx_event_acceptance ON task_events(task_id,status_to,id DESC,status_from);
CREATE INDEX idx_agent_runs_version ON agent_runs(task_id,dag_version,updated_at);
`;
