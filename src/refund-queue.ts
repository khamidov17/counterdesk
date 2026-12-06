import { randomUUID } from 'node:crypto';
import { setTenant } from './db.ts';
import type { Queryable } from './db.ts';

export const DEFAULT_LEASE_MS = 30_000;
const MAX_ATTEMPTS = 8;

export interface Lease {
  id: string;
  tenantId: string;
  token: string;
  attempt: number;
}

/**
 * Durable refund queue in the refund_jobs table. A job is claimed with SELECT ... FOR UPDATE SKIP LOCKED
 * and an expiring lease. A worker may settle only while it still holds the lease (fencing).
 * Lease times use the application clock, so hosts running workers need reasonably synchronized clocks.
 */
export function createRefundQueue() {
  return {
    async enqueue(c: Queryable, tenantId: string, id: string, now: number) {
      await c.query(
        "INSERT INTO refund_jobs(tenant_id,approval_id,created_at,state,due_at) VALUES($1,$2,$3,'ready',$3)",
        [tenantId, id, now],
      );
    },
    /**
     * Claims one due job of any tenant (the worker role's policy allows reading the queue across tenants),
     * then switches the transaction to that job's tenant. Concurrent claimers skip rows another claimer holds.
     */
    async claim(
      c: Queryable,
      now: number,
      leaseMs: number,
      only?: { id?: string; tenantId?: string },
    ): Promise<Lease | undefined> {
      const params: unknown[] = [now];
      let filter = '';
      if (only?.id) filter += ' AND approval_id=$' + params.push(only.id);
      if (only?.tenantId) filter += ' AND tenant_id=$' + params.push(only.tenantId);
      const { rows } = await c.query(
        `SELECT tenant_id, approval_id FROM refund_jobs
         WHERE state IN ('ready','leased') AND due_at<=$1${filter}
         ORDER BY due_at, approval_id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        params,
      );
      if (!rows[0]) return undefined;
      const tenantId = rows[0].tenant_id as string;
      const id = rows[0].approval_id as string;
      await setTenant(c, tenantId);
      const token = randomUUID();
      const acquired = await c.query(
        `UPDATE refund_jobs SET state='leased', lease=$1, due_at=$2,
           attempts=attempts+1, window_attempts=window_attempts+1
         WHERE tenant_id=$3 AND approval_id=$4 AND state IN ('ready','leased') AND due_at<=$5 AND window_attempts<$6
         RETURNING window_attempts`,
        [token, now + leaseMs, tenantId, id, now, MAX_ATTEMPTS],
      );
      if (!acquired.rows[0]) {
        await c.query(
          `UPDATE refund_jobs SET state='attention', lease=NULL, last_error='lease_expired'
           WHERE tenant_id=$1 AND approval_id=$2 AND state='leased' AND due_at<=$3 AND window_attempts>=$4`,
          [tenantId, id, now, MAX_ATTEMPTS],
        );
        return undefined;
      }
      return { id, tenantId, token, attempt: Number(acquired.rows[0].window_attempts) };
    },
    /** True while this worker still holds the lease. Locks the row so the lease cannot be taken mid-settlement. */
    async owns(c: Queryable, lease: Lease) {
      const { rowCount } = await c.query(
        "SELECT 1 FROM refund_jobs WHERE tenant_id=$1 AND approval_id=$2 AND state='leased' AND lease=$3 AND due_at>$4 FOR UPDATE",
        [lease.tenantId, lease.id, lease.token, Date.now()],
      );
      return rowCount === 1;
    },
    async finish(c: Queryable, lease: Lease) {
      await c.query(
        "UPDATE refund_jobs SET state='done',lease=NULL,last_error=NULL,completed_at=$1 WHERE tenant_id=$2 AND approval_id=$3",
        [Date.now(), lease.tenantId, lease.id],
      );
    },
    async retry(c: Queryable, lease: Lease, code: string, attention: boolean) {
      const delay = Math.min(60_000, 1000 * 2 ** (lease.attempt - 1));
      const state = attention || lease.attempt >= MAX_ATTEMPTS ? 'attention' : 'ready';
      await c.query(
        'UPDATE refund_jobs SET state=$1,due_at=$2,lease=NULL,last_error=$3 WHERE tenant_id=$4 AND approval_id=$5',
        [state, Date.now() + delay, code, lease.tenantId, lease.id],
      );
      return state;
    },
    async resume(c: Queryable, id: string) {
      const { rowCount } = await c.query(
        "UPDATE refund_jobs SET state='ready',window_attempts=0,due_at=$1 WHERE approval_id=$2 AND state='attention'",
        [Date.now(), id],
      );
      return rowCount === 1;
    },
    // The embedded one-shot API explicitly retries an earlier attempt. It may
    // expedite a waiting job, but never take an unexpired lease from a worker.
    async expedite(c: Queryable, id: string) {
      await c.query(
        "UPDATE refund_jobs SET due_at=$1,state='ready',window_attempts=CASE WHEN state='attention' THEN 0 ELSE window_attempts END WHERE approval_id=$2 AND state IN ('ready','attention')",
        [Date.now(), id],
      );
    },
    async overview(c: Queryable, ticket: string) {
      const { rows } = await c.query(
        `SELECT j.approval_id AS "approvalId", j.state, j.attempts, j.last_error AS "lastError",
                j.due_at AS "dueAt", j.created_at AS "createdAt"
         FROM refund_jobs j JOIN approvals a ON a.tenant_id=j.tenant_id AND a.id=j.approval_id
         WHERE a.ticket=$1 AND j.state!='done' ORDER BY j.created_at, j.approval_id`,
        [ticket],
      );
      return rows;
    },
    async summary(c: Queryable) {
      const { rows } = await c.query(
        `SELECT count(*)::int AS outstanding, min(created_at) AS "oldestAt",
                coalesce(sum(greatest(attempts-1,0)),0)::int AS retries,
                count(*) FILTER (WHERE state='attention')::int AS attention
         FROM refund_jobs WHERE state!='done'`,
      );
      const exceptions = await c.query(
        `SELECT a.ticket, j.approval_id AS "approvalId", j.last_error AS "lastError"
         FROM refund_jobs j JOIN approvals a ON a.tenant_id=j.tenant_id AND a.id=j.approval_id
         WHERE j.state='attention' ORDER BY j.created_at LIMIT 50`,
      );
      return { ...rows[0], exceptions: exceptions.rows };
    },
  };
}
