import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const DEFAULT_LEASE_MS = 30_000;
const MAX_ATTEMPTS = 8;

export function createRefundQueue(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS refund_jobs (
      approval_id TEXT PRIMARY KEY REFERENCES approvals(id),
      created_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('ready','leased','attention','done')),
      due_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      window_attempts INTEGER NOT NULL DEFAULT 0,
      lease TEXT,
      last_error TEXT,
      completed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS refund_due ON refund_jobs(due_at, approval_id)
      WHERE state IN ('ready','leased');
    CREATE INDEX IF NOT EXISTS approvals_by_ticket ON approvals(ticket);
    -- Pre-queue databases can contain previously authorized, unfinished refunds.
    UPDATE approvals SET data=json_set(data,'$.startedAt',0)
      WHERE json_extract(data,'$.kind')='refund' AND json_extract(data,'$.status')='processing'
      AND json_extract(data,'$.startedAt') IS NULL
      AND NOT EXISTS(SELECT 1 FROM refund_jobs j WHERE j.approval_id=approvals.id);
    INSERT OR IGNORE INTO refund_jobs(approval_id,created_at,state,due_at)
      SELECT id, COALESCE(NULLIF(json_extract(data,'$.startedAt'),0),
        CAST(unixepoch(json_extract(data,'$.createdAt'),'subsec')*1000 AS INTEGER),
        unixepoch()*1000), 'ready', 0
      FROM approvals WHERE json_extract(data,'$.kind')='refund'
      AND json_extract(data,'$.status')='processing';
  `);
  const insert = db.prepare(
    "INSERT INTO refund_jobs(approval_id,created_at,state,due_at) VALUES(?,?,'ready',?)",
  );
  const due = db.prepare(
    "SELECT approval_id FROM refund_jobs WHERE state IN ('ready','leased') AND due_at<=? ORDER BY due_at,approval_id LIMIT 1",
  );
  const acquire = db.prepare(`UPDATE refund_jobs SET state='leased', lease=?, due_at=?,
    attempts=attempts+1,window_attempts=window_attempts+1
    WHERE approval_id=? AND state IN ('ready','leased') AND due_at<=? AND window_attempts<?
    RETURNING window_attempts`);
  const exhausted =
    db.prepare(`UPDATE refund_jobs SET state='attention',lease=NULL,last_error='lease_expired'
    WHERE approval_id=? AND state='leased' AND due_at<=? AND window_attempts>=?`);
  const owns = db.prepare(
    "SELECT 1 FROM refund_jobs WHERE approval_id=? AND state='leased' AND lease=? AND due_at>?",
  );
  const finish = db.prepare(
    "UPDATE refund_jobs SET state='done',lease=NULL,last_error=NULL,completed_at=? WHERE approval_id=?",
  );
  const postpone = db.prepare(
    'UPDATE refund_jobs SET state=?,due_at=?,lease=NULL,last_error=? WHERE approval_id=?',
  );
  const resume = db.prepare(
    "UPDATE refund_jobs SET state='ready',window_attempts=0,due_at=? WHERE approval_id=? AND state='attention'",
  );
  const overview = db.prepare(`SELECT j.approval_id AS approvalId, j.state, j.attempts,
    j.last_error AS lastError, j.due_at AS dueAt, j.created_at AS createdAt
    FROM refund_jobs j JOIN approvals a ON a.id=j.approval_id
    WHERE a.ticket=? AND j.state!='done' ORDER BY j.created_at, j.approval_id`);

  const summary = db.prepare(`SELECT count(*) AS outstanding,min(created_at) AS oldestAt,
    coalesce(sum(max(attempts-1,0)),0) AS retries,
    coalesce(sum(state='attention'),0) AS attention FROM refund_jobs WHERE state!='done'`);
  const attention = db.prepare(`SELECT a.ticket,j.approval_id AS approvalId,j.last_error AS lastError
    FROM refund_jobs j JOIN approvals a ON a.id=j.approval_id
    WHERE state='attention' ORDER BY created_at LIMIT 50`);
  return {
    summary() {
      return { ...summary.get(), exceptions: attention.all() };
    },
    enqueue(id: string, now: number) {
      insert.run(id, now, now);
    },
    next(now: number) {
      return due.get(now)?.approval_id as string | undefined;
    },
    claim(id: string, now: number, leaseMs: number) {
      const token = randomUUID();
      const row = acquire.get(token, now + leaseMs, id, now, MAX_ATTEMPTS);
      if (!row) {
        exhausted.run(id, now, MAX_ATTEMPTS);
        return;
      }
      return { id, token, attempt: Number(row.window_attempts) };
    },
    owns(id: string, token: string) {
      return Boolean(owns.get(id, token, Date.now()));
    },
    finish(id: string) {
      finish.run(Date.now(), id);
    },
    retry(id: string, attempt: number, code: string, attention: boolean) {
      const delay = Math.min(60_000, 1000 * 2 ** (attempt - 1));
      const state = attention || attempt >= MAX_ATTEMPTS ? 'attention' : 'ready';
      postpone.run(state, Date.now() + delay, code, id);
      return state;
    },
    resume(id: string) {
      return resume.run(Date.now(), id).changes === 1;
    },
    // The embedded one-shot API explicitly retries an earlier attempt. It may
    // expedite a waiting job, but never take an unexpired lease from a worker.
    expedite(id: string) {
      db.prepare(
        "UPDATE refund_jobs SET due_at=?,state='ready',window_attempts=CASE WHEN state='attention' THEN 0 ELSE window_attempts END WHERE approval_id=? AND state IN ('ready','attention')",
      ).run(Date.now(), id);
    },
    overview(ticket: string) {
      return overview.all(ticket);
    },
  };
}
