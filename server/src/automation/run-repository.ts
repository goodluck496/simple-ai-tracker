import { createHash } from 'node:crypto';
import { RunStatus, ACTIVE_RUN_STATUSES, AUTOMATION_LIMITS, type AgentRun, type RunEvent } from '../../../shared/automation/contracts.js';
import type { SqlDatabase } from '../db/sql-database.js';
import { QUEUE_LIMITS } from '../../../shared/automation/queue.js';
import type { CheckEvidence, CheckExecution, ImprovementOccurrence, ImprovementPeriod } from '../../../shared/automation/improvement-metrics.js';

export class AgentRunRepository {
  public constructor(public readonly db: SqlDatabase) {}
  public list(taskId?: string, limit = 100): AgentRun[] {
    const rows = taskId ? this.db.prepare('SELECT payload FROM agent_runs WHERE task_id = ? AND id NOT IN (SELECT run_id FROM archived_agent_runs) ORDER BY updated_at DESC LIMIT ?').all<{ payload: string }>([taskId, limit])
      : this.db.prepare('SELECT payload FROM agent_runs WHERE id NOT IN (SELECT run_id FROM archived_agent_runs) ORDER BY updated_at DESC LIMIT ?').all<{ payload: string }>([limit]);
    return rows.map(({ payload }) => JSON.parse(payload) as AgentRun);
  }
  public get(id: string): AgentRun | undefined {
    const row = this.db.prepare('SELECT payload FROM agent_runs WHERE id = ?').get<{ payload: string }>([id]);
    return row ? JSON.parse(row.payload) as AgentRun : undefined;
  }
  public cohort(period: ImprovementPeriod): AgentRun[] {
    return this.db.prepare(`SELECT payload FROM agent_runs WHERE started_at >= ?
      AND started_at < ?`).all<{ payload: string }>([period.from, period.to])
      .map(row => JSON.parse(row.payload) as AgentRun);
  }
  public taskHistory(taskId: string): AgentRun[] {
    return this.db.prepare('SELECT payload FROM agent_runs WHERE task_id = ?').all<{ payload: string }>([taskId])
      .map(row => JSON.parse(row.payload) as AgentRun);
  }
  public acceptedByUser(taskId: string): { id: number; at: string } | undefined {
    const transition = this.db.prepare(`SELECT id, actor, created_at AS at FROM task_events WHERE task_id = ?
      AND type IN ('status_changed', 'moved') AND status_to = 'done'
      AND status_from <> 'done' ORDER BY id DESC LIMIT 1`)
      .get<{ id: number; actor: string; at: string }>([taskId]);
    return transition?.actor === 'user' ? { id: transition.id, at: transition.at } : undefined;
  }
  public check(runId: string, id: string): CheckEvidence | undefined {
    const row = this.db.prepare('SELECT event_id, payload FROM automation_check_executions WHERE run_id = ? AND id = ?')
      .get<{ event_id: number; payload: string }>([runId, id]);
    return row && { ...JSON.parse(row.payload) as CheckExecution, eventId: row.event_id };
  }
  public checks(runId: string): CheckEvidence[] {
    return this.db.prepare('SELECT event_id, payload FROM automation_check_executions WHERE run_id = ? ORDER BY event_id')
      .all<{ event_id: number; payload: string }>([runId]).map(row => ({ ...JSON.parse(row.payload) as CheckExecution, eventId: row.event_id }));
  }
  public recordCheck(check: CheckExecution): CheckEvidence {
    const eventId = this.event(check.runId, 'check_execution',
      JSON.stringify({ id: check.id, phase: check.phase, attempt: check.attempt, revision: check.revision, sha: check.sha,
        position: check.position, outcome: check.outcome }), check.at);
    this.db.prepare('INSERT INTO automation_check_executions(id, run_id, event_id, payload) VALUES (?, ?, ?, ?)')
      .run([check.id, check.runId, eventId, JSON.stringify(check)]);
    return { ...check, eventId };
  }
  public occurrence(runId: string, eventId: number): ImprovementOccurrence | undefined {
    const row = this.db.prepare('SELECT payload FROM automation_occurrences WHERE run_id = ? AND event_id = ?')
      .get<{ payload: string }>([runId, eventId]);
    return row && JSON.parse(row.payload) as ImprovementOccurrence;
  }
  public latestOccurrence(runId: string): ImprovementOccurrence | undefined {
    const row = this.db.prepare('SELECT payload FROM automation_occurrences WHERE run_id = ? ORDER BY event_id DESC LIMIT 1')
      .get<{ payload: string }>([runId]);
    return row && JSON.parse(row.payload) as ImprovementOccurrence;
  }
  public occurrences(runId: string): ImprovementOccurrence[] {
    return this.db.prepare('SELECT payload FROM automation_occurrences WHERE run_id = ? ORDER BY event_id DESC')
      .all<{ payload: string }>([runId]).map(row => JSON.parse(row.payload) as ImprovementOccurrence);
  }
  public history(taskId?: string, limit = 200): AgentRun[] {
    const rows = taskId
      ? this.db.prepare('SELECT payload FROM agent_runs WHERE task_id=? ORDER BY updated_at DESC, id ASC LIMIT ?').all<{ payload: string }>([taskId, limit])
      : this.db.prepare('SELECT payload FROM agent_runs ORDER BY updated_at DESC, id ASC LIMIT ?').all<{ payload: string }>([limit]);
    return rows.map(row => JSON.parse(row.payload) as AgentRun);
  }
  public delete(id: string): void {
    this.db.prepare('DELETE FROM agent_run_events WHERE run_id=?').run([id]);
    this.db.prepare('DELETE FROM archived_agent_runs WHERE run_id=?').run([id]);
    this.db.prepare('DELETE FROM agent_runs WHERE id=?').run([id]);
  }
  public queue(): AgentRun[] {
    const placeholders = ACTIVE_RUN_STATUSES.map(() => '?').join(',');
    return this.db.prepare(`SELECT payload FROM agent_runs WHERE status IN (${placeholders}) OR id IN
      (SELECT id FROM agent_runs WHERE status NOT IN (${placeholders}) AND id NOT IN (SELECT run_id FROM archived_agent_runs) ORDER BY updated_at DESC LIMIT ?)
      AND id NOT IN (SELECT run_id FROM archived_agent_runs)
      ORDER BY updated_at DESC`).all<{ payload: string }>([...ACTIVE_RUN_STATUSES, ...ACTIVE_RUN_STATUSES, QUEUE_LIMITS.recent]).map(({ payload }) => JSON.parse(payload) as AgentRun);
  }
  public archived(): AgentRun[] {
    return this.db.prepare('SELECT r.payload FROM agent_runs r JOIN archived_agent_runs a ON a.run_id = r.id ORDER BY a.archived_at DESC').all<{ payload: string }>().map(({ payload }) => JSON.parse(payload) as AgentRun);
  }
  public archive(id: string, at: string): void { this.db.prepare('INSERT INTO archived_agent_runs(run_id, archived_at) VALUES(?, ?) ON CONFLICT(run_id) DO NOTHING').run([id, at]); }
  public restore(id: string): void { this.db.prepare('DELETE FROM archived_agent_runs WHERE run_id = ?').run([id]); }
  public running(): AgentRun[] {
    return this.db.prepare('SELECT payload FROM agent_runs WHERE status IN (?,?)').all<{ payload: string }>([RunStatus.Running, RunStatus.Integrating]).map(({ payload }) => JSON.parse(payload) as AgentRun);
  }
  public nextQueued(): AgentRun | undefined {
    const row = this.db.prepare('SELECT payload FROM agent_runs WHERE status = ? ORDER BY updated_at ASC, id ASC LIMIT 1' + (this.db.location === 'postgres' ? ' FOR UPDATE SKIP LOCKED' : '')).get<{ payload: string }>([RunStatus.Queued]);
    return row ? JSON.parse(row.payload) as AgentRun : undefined;
  }
  public dagParentsActive(): AgentRun[] {
    return this.db.prepare(`SELECT payload FROM agent_runs WHERE status = ? AND dag_phase IN ('confirmed', 'running') ORDER BY updated_at ASC, id ASC`)
      .all<{ payload: string }>([RunStatus.Waiting])
      .map(({ payload }) => JSON.parse(payload) as AgentRun);
  }
  public dagChildren(parentRunId: string): AgentRun[] {
    return this.db.prepare(`SELECT payload FROM agent_runs WHERE dag_parent_run_id = ? ORDER BY updated_at ASC, id ASC`)
      .all<{ payload: string }>([parentRunId])
      .map(({ payload }) => JSON.parse(payload) as AgentRun);
  }
  public latestTaskDagRun(taskId: string): AgentRun | undefined {
    const row = this.db.prepare(`SELECT payload FROM agent_runs WHERE task_id = ? AND dag_version = 2 ORDER BY updated_at DESC, id DESC LIMIT 1`)
      .get<{ payload: string }>([taskId]);
    return row ? JSON.parse(row.payload) as AgentRun : undefined;
  }
  public hasActive(taskId: string): boolean {
    const placeholders = ACTIVE_RUN_STATUSES.map(() => '?').join(',');
    return !!this.db.prepare(`SELECT id FROM agent_runs WHERE task_id = ? AND status IN (${placeholders}) LIMIT 1`).get([taskId, ...ACTIVE_RUN_STATUSES]);
  }
  public activeTaskIds(): string[] {
    const placeholders = ACTIVE_RUN_STATUSES.map(() => '?').join(',');
    return this.db.prepare(`SELECT DISTINCT task_id FROM agent_runs WHERE status IN (${placeholders})`).all<{ task_id: string }>([...ACTIVE_RUN_STATUSES]).map((row) => row.task_id);
  }
  public save(run: AgentRun): void {
    const hash = run.leaseToken ? createHash('sha256').update(run.leaseToken).digest('hex') : null;
    this.db.prepare(`INSERT INTO agent_runs(id, task_id, status, payload, updated_at, lease_token_hash)
      VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, payload=excluded.payload,
      updated_at=excluded.updated_at, lease_token_hash=excluded.lease_token_hash`)
      .run([run.id, run.taskId, run.status, JSON.stringify(run), run.updatedAt, hash]);
  }
  public event(runId: string, kind: string, text: string, at: string): number {
    const insert = this.db.prepare('INSERT INTO agent_run_events(run_id, at, kind, text) VALUES(?,?,?,?)');
    if (kind !== 'progress') return insert.run([runId, at, kind, text.slice(0, AUTOMATION_LIMITS.eventTextLength)]).lastInsertRowId;
    let first = 0;
    for (let offset = 0; offset < text.length;) {
      const limit = offset + AUTOMATION_LIMITS.eventTextLength;
      const newline = limit < text.length ? text.lastIndexOf('\n', limit - 1) : -1;
      const end = newline >= offset ? newline + 1 : limit;
      const id = insert.run([runId, at, kind, text.slice(offset, end)]).lastInsertRowId;
      if (!offset) first = id;
      offset = end;
    }
    return first;
  }
  public eventById(runId: string, eventId: number): RunEvent | undefined {
    return this.db.prepare('SELECT id, run_id AS runId, at, kind, text FROM agent_run_events WHERE run_id = ? AND id = ?')
      .get<RunEvent>([runId, eventId]);
  }
  public eventPage(runId: string, after: number): RunEvent[] {
    return this.db.prepare('SELECT id, run_id AS runId, at, kind, text FROM agent_run_events WHERE run_id = ? AND id > ? ORDER BY id ASC LIMIT 200')
      .all<RunEvent>([runId, after]);
  }
  public events(runId: string): RunEvent[] {
    return this.db.prepare('SELECT id, run_id AS runId, at, kind, text FROM agent_run_events WHERE run_id = ? ORDER BY id DESC LIMIT 200')
      .all<RunEvent>([runId]).reverse();
  }
  public recordStageAudit(record: import('../../../shared/automation/improvement-metrics.js').StageAuditRecord): void {
    this.db.prepare(`INSERT INTO automation_stage_audits(id, run_id, task_id, stage, role, model, at, repeated_reads, repeated_checks, input_growth, elapsed_ms, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, repeated_reads = excluded.repeated_reads,
      repeated_checks = excluded.repeated_checks, input_growth = excluded.input_growth, elapsed_ms = excluded.elapsed_ms`)
      .run([
        record.id, record.runId, record.taskId, record.stage, record.role, record.model, record.at,
        record.repeatedReads, record.repeatedChecks, record.inputGrowth, record.elapsedMs, JSON.stringify(record),
      ]);
  }
  public stageAudits(period: import('../../../shared/automation/improvement-metrics.js').ImprovementPeriod): import('../../../shared/automation/improvement-metrics.js').StageAuditRecord[] {
    return this.db.prepare('SELECT payload FROM automation_stage_audits WHERE at >= ? AND at < ? ORDER BY at DESC LIMIT 500')
      .all<{ payload: string }>([period.from, period.to])
      .map(({ payload }) => JSON.parse(payload) as import('../../../shared/automation/improvement-metrics.js').StageAuditRecord);
  }
}
