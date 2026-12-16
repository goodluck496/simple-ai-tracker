import { randomUUID } from 'node:crypto';
import type { SqlDatabase } from '../db/sql-database.js';

export type NotificationEventKind =
  | 'task.questions_asked'
  | 'run.review_ready'
  | 'run.base_conflict'
  | 'run.failed'
  | 'run.budget_exhausted'
  | 'autonomy.circuit_breaker'
  | 'worker.offline';

export interface NotificationEvent {
  id: string;
  kind: NotificationEventKind;
  taskId?: string;
  runId?: string;
  title: string;
  body: string;
  link?: string;
  createdAt: string;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  lastError?: string;
  deliveredAt?: string;
}

export interface NotificationChannel {
  readonly name: string;
  readonly target: string;
  send(event: NotificationEvent, idempotencyKey: string): Promise<void>;
}

export interface DispatchOptions {
  now?: Date;
  maxAttempts?: number;
  quietHours?: { startHour: number; endHour: number };
}

const COALESCE_WINDOW_MS = 60_000;

export function isInQuietHours(date: Date, quietHours?: { startHour: number; endHour: number }): boolean {
  if (!quietHours) return false;
  const hour = date.getUTCHours();
  const { startHour, endHour } = quietHours;
  if (startHour === endHour) return false;
  if (startHour < endHour) return hour >= startHour && hour < endHour;
  return hour >= startHour || hour < endHour;
}

/**
 * SAT-120: Transactional Notification Outbox with 60s coalescing,
 * quiet hours support, and idempotent channel delivery.
 */
export class NotificationOutbox {
  public constructor(private readonly db: SqlDatabase) {}

  public async ensureSchema(): Promise<void> {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS notification_outbox (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        task_id TEXT,
        run_id TEXT,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        link TEXT,
        created_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        delivered_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_notification_outbox_status
        ON notification_outbox(status, created_at);
    `);
  }

  public async enqueue(input: {
    kind: NotificationEventKind;
    taskId?: string;
    runId?: string;
    title: string;
    body: string;
    link?: string;
    now?: string;
  }): Promise<NotificationEvent> {
    await this.ensureSchema();
    const nowIso = input.now ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);

    // Coalesce pending events of the same (kind, taskId) within 60 seconds
    if (input.taskId) {
      const existing = (await this.db.prepare(
        `SELECT * FROM notification_outbox WHERE status = 'pending' AND kind = ? AND task_id = ? ORDER BY created_at DESC LIMIT 1`,
      ).get([input.kind, input.taskId])) as {
        id: string; kind: NotificationEventKind; task_id: string | null; run_id: string | null;
        title: string; body: string; link: string | null; created_at: string;
        status: 'pending' | 'delivered' | 'failed'; attempts: number; last_error: string | null; delivered_at: string | null;
      } | undefined;
      if (existing && nowMs - Date.parse(existing.created_at) <= COALESCE_WINDOW_MS) {
        await this.db.prepare(
          `UPDATE notification_outbox SET title = ?, body = ?, link = ?, run_id = ? WHERE id = ?`,
        ).run([input.title, input.body, input.link ?? existing.link, input.runId ?? existing.run_id, existing.id]);
        return {
          id: existing.id,
          kind: existing.kind,
          taskId: existing.task_id ?? undefined,
          runId: (input.runId ?? existing.run_id) ?? undefined,
          title: input.title,
          body: input.body,
          link: (input.link ?? existing.link) ?? undefined,
          createdAt: existing.created_at,
          status: existing.status,
          attempts: existing.attempts,
        };
      }
    }

    const event: NotificationEvent = {
      id: randomUUID(),
      kind: input.kind,
      taskId: input.taskId,
      runId: input.runId,
      title: input.title,
      body: input.body,
      link: input.link,
      createdAt: nowIso,
      status: 'pending',
      attempts: 0,
    };
    await this.db.prepare(
      `INSERT INTO notification_outbox (id, kind, task_id, run_id, title, body, link, created_at, status, attempts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0)`,
    ).run([event.id, event.kind, event.taskId ?? null, event.runId ?? null, event.title, event.body, event.link ?? null, event.createdAt]);
    return event;
  }

  public async listPending(): Promise<NotificationEvent[]> {
    await this.ensureSchema();
    const rows = (await this.db.prepare(
      `SELECT * FROM notification_outbox WHERE status = 'pending' ORDER BY created_at ASC`,
    ).all()) as {
      id: string; kind: NotificationEventKind; task_id: string | null; run_id: string | null;
      title: string; body: string; link: string | null; created_at: string;
      status: 'pending' | 'delivered' | 'failed'; attempts: number; last_error: string | null; delivered_at: string | null;
    }[];
    return rows.map(r => ({
      id: r.id,
      kind: r.kind,
      taskId: r.task_id ?? undefined,
      runId: r.run_id ?? undefined,
      title: r.title,
      body: r.body,
      link: r.link ?? undefined,
      createdAt: r.created_at,
      status: r.status,
      attempts: r.attempts,
      lastError: r.last_error ?? undefined,
      deliveredAt: r.delivered_at ?? undefined,
    }));
  }

  public async dispatchPending(
    channel: NotificationChannel,
    options: DispatchOptions = {},
  ): Promise<{ delivered: number; failed: number; skippedQuietHours: boolean }> {
    const now = options.now ?? new Date();
    if (isInQuietHours(now, options.quietHours)) {
      return { delivered: 0, failed: 0, skippedQuietHours: true };
    }
    const maxAttempts = options.maxAttempts ?? 3;
    const pending = await this.listPending();
    let delivered = 0;
    let failed = 0;

    for (const event of pending) {
      const idempotencyKey = `${event.id}:${channel.name}:${channel.target}`;
      try {
        await channel.send(event, idempotencyKey);
        await this.db.prepare(
          `UPDATE notification_outbox SET status = 'delivered', attempts = attempts + 1, delivered_at = ?, last_error = NULL WHERE id = ?`,
        ).run([now.toISOString(), event.id]);
        delivered++;
      } catch (err) {
        const nextAttempts = event.attempts + 1;
        const nextStatus = nextAttempts >= maxAttempts ? 'failed' : 'pending';
        const msg = err instanceof Error ? err.message : String(err);
        await this.db.prepare(
          `UPDATE notification_outbox SET status = ?, attempts = ?, last_error = ? WHERE id = ?`,
        ).run([nextStatus, nextAttempts, msg.slice(0, 1000), event.id]);
        failed++;
      }
    }
    return { delivered, failed, skippedQuietHours: false };
  }
}
