import { fail, HelpdeskError } from './helpdesk-domain.ts';
import type {
  Approval,
  RefundGateway,
  RefundOutcome,
  RefundReceipt,
  RefundAttempt,
} from './helpdesk-domain.ts';
import type { Db, Queryable } from './db.ts';
import { addNote, getApproval, updateApproval } from './helpdesk-store.ts';
import type { createRefundQueue } from './refund-queue.ts';

interface Deps {
  db: Db;
  jobs: ReturnType<typeof createRefundQueue>;
  gateway: RefundGateway;
  paymentIntent?: string;
  leaseMs: number;
  onRefundAttempt?: (attempt: RefundAttempt) => (outcome: RefundOutcome) => void;
}

/** Claims queued refunds, calls the payment gateway and settles the receipt. */
export function createRefundProcessor({ db, jobs, gateway, paymentIntent, leaseMs, onRefundAttempt }: Deps) {
  async function dispatchRefund(a: Approval) {
    // Once the provider may forget a write, recovery must use reads exclusively.
    const stale =
      !a.providerId && (!Number.isFinite(a.startedAt) || Date.now() - a.startedAt! >= 23 * 3600_000);
    const send = stale ? gateway.reconcile : gateway;
    if (!send)
      return fail(409, 'reconciliation_required', 'Inspect the payment ledger before further action.');
    return send({
      approvalId: a.id,
      amountCents: a.amountCents!,
      paymentIntent: paymentIntent ?? 'demo_' + a.orderId,
      providerId: a.providerId,
    });
  }

  /** Runs as the worker role: the only role that can append to the ledger. */
  async function settleReceipt(c: Queryable, tenantId: string, latest: Approval, receipt: RefundReceipt) {
    if (!receipt.id || !['pending', 'failed', 'succeeded'].includes(receipt.status)) {
      return fail(502, 'provider_error', 'Unexpected gateway receipt.');
    }
    if (latest.providerId && latest.providerId !== receipt.id) {
      return fail(409, 'reconciliation_required', 'Gateway returned a conflicting refund.');
    }
    latest.providerId = receipt.id;
    if (receipt.status === 'pending') return updateApproval(c, latest);
    if (receipt.status === 'failed') {
      await addNote(
        c,
        tenantId,
        latest.ticketId,
        'Payment provider marked refund ' + receipt.id + ' failed.',
      );
      return updateApproval(c, { ...latest, status: 'failed' });
    }
    // The unique (tenant_id, approval_id) constraint makes a second debit for one approval impossible.
    await c.query(
      'INSERT INTO ledger_entries(tenant_id,approval_id,order_id,amount_cents,provider_id,created_at) VALUES($1,$2,$3,$4,$5,$6)',
      [tenantId, latest.id, latest.orderId, latest.amountCents, receipt.id, Date.now()],
    );
    await addNote(
      c,
      tenantId,
      latest.ticketId,
      'Refunded ' + latest.amountCents + ' USD cents on order ' + latest.orderId + ' (' + receipt.id + ').',
    );
    return updateApproval(c, { ...latest, status: 'approved' });
  }

  let nextTraceWarningAt = 0;
  function observeRefund<T>(operation: () => T): T | undefined {
    try {
      return operation();
    } catch {
      // Trace storage is independent of the payments ledger. Do not expose hook errors or flood logs.
      const now = Date.now();
      if (now >= nextTraceWarningAt) {
        nextTraceWarningAt = now + 60_000;
        process.emitWarning('Could not record refund worker telemetry.', {
          code: 'REFUND_TRACE_UNAVAILABLE',
        });
      }
    }
  }

  // Claim and settle in separate transactions. No database lock spans provider I/O.
  async function processRefund(id?: string, propagate = false, tenantId?: string): Promise<boolean> {
    const work = await db.tx('worker', undefined, async (c) => {
      const startedAt = Date.now();
      const lease = await jobs.claim(c, startedAt, leaseMs, { id, tenantId });
      if (!lease) return;
      const approval = await getApproval(c, lease.id);
      // Start the provider idempotency window on the first delivery attempt.
      if (approval.startedAt === undefined) {
        approval.startedAt = Date.now();
        await updateApproval(c, approval);
      }
      return { lease, approval, startedAt };
    });
    if (!work) return false;
    const { lease, approval, startedAt } = work;
    const trace = observeRefund(() =>
      onRefundAttempt?.({
        ticketId: approval.ticketId,
        approvalId: lease.id,
        traceparent: approval.traceparent,
        attempt: lease.attempt,
        startedAt,
        leaseExpiresAt: startedAt + leaseMs,
      }),
    );
    let providerEndedAt: number | undefined;
    let providerStatus: RefundOutcome['providerStatus'] = 'unconfirmed';
    let status: RefundOutcome['status'] = 'failed';
    let errorCode: string | undefined;
    async function retry(c: Queryable, code: string, attention: boolean): Promise<RefundOutcome['status']> {
      const state = await jobs.retry(c, lease, code, attention);
      return state === 'attention' ? 'needs_attention' : 'retry_scheduled';
    }
    try {
      const receipt = await dispatchRefund(approval);
      providerEndedAt = Date.now();
      if (['pending', 'failed', 'succeeded'].includes(receipt.status)) providerStatus = receipt.status;
      status = await db.tx('worker', lease.tenantId, async (c) => {
        if (!(await jobs.owns(c, lease))) return 'fenced';
        const settled = await settleReceipt(c, lease.tenantId, await getApproval(c, lease.id), receipt);
        if (settled.status === 'processing') return retry(c, 'provider_pending', false);
        await jobs.finish(c, lease);
        return settled.status === 'approved' ? 'approved' : 'failed';
      });
    } catch (error) {
      providerEndedAt ??= Date.now();
      const code = error instanceof HelpdeskError ? error.code : 'provider_unavailable';
      errorCode = ['provider_error', 'provider_unavailable', 'reconciliation_required'].includes(code)
        ? code
        : 'refund_error';
      status = await db.tx('worker', lease.tenantId, async (c) =>
        (await jobs.owns(c, lease)) ? retry(c, code, code === 'reconciliation_required') : 'fenced',
      );
      if (propagate) throw error;
    } finally {
      observeRefund(() =>
        trace?.({ status, providerStatus, providerEndedAt: providerEndedAt ?? Date.now(), errorCode }),
      );
    }
    return true;
  }

  return { processRefund };
}
