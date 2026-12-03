import { fail, HelpdeskError } from './helpdesk-domain.ts';
import type {
  Approval,
  RefundGateway,
  RefundOutcome,
  RefundReceipt,
  RefundAttempt,
} from './helpdesk-domain.ts';
import type { createRefundQueue } from './refund-queue.ts';

interface Deps {
  jobs: ReturnType<typeof createRefundQueue>;
  gateway: RefundGateway;
  paymentIntent?: string;
  leaseMs: number;
  onRefundAttempt?: (attempt: RefundAttempt) => (outcome: RefundOutcome) => void;
  tx<T>(fn: () => T): T;
  getApproval(id: string): Approval;
  save(a: Approval): Approval;
  note(ticket: string, body: string): void;
  creditOrder(ticket: string, orderId: string, cents: number): void;
}

/** Claims queued refunds, calls the payment gateway and settles the receipt. */
export function createRefundProcessor({
  jobs,
  gateway,
  paymentIntent,
  leaseMs,
  onRefundAttempt,
  tx,
  getApproval,
  save,
  note,
  creditOrder,
}: Deps) {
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

  function settleReceipt(latest: Approval, receipt: RefundReceipt) {
    if (!receipt.id || !['pending', 'failed', 'succeeded'].includes(receipt.status)) {
      return fail(502, 'provider_error', 'Unexpected gateway receipt.');
    }
    if (latest.providerId && latest.providerId !== receipt.id) {
      return fail(409, 'reconciliation_required', 'Gateway returned a conflicting refund.');
    }
    latest.providerId = receipt.id;
    if (receipt.status === 'pending') return save(latest);
    if (receipt.status === 'failed') {
      note(latest.ticketId, 'Payment provider marked refund ' + receipt.id + ' failed.');
      return save({ ...latest, status: 'failed' });
    }
    creditOrder(latest.ticketId, latest.orderId!, latest.amountCents!);
    note(
      latest.ticketId,
      'Refunded ' + latest.amountCents + ' USD cents on order ' + latest.orderId + ' (' + receipt.id + ').',
    );
    return save({ ...latest, status: 'approved' });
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
  async function processRefund(id = jobs.next(Date.now()), propagate = false): Promise<boolean> {
    if (!id) return false;
    const work = tx(() => {
      const startedAt = Date.now();
      const lease = jobs.claim(id, startedAt, leaseMs);
      if (!lease) return;
      const approval = getApproval(id);
      // Start the provider idempotency window on the first delivery attempt.
      if (approval.startedAt === undefined) {
        approval.startedAt = Date.now();
        save(approval);
      }
      return { lease, approval, startedAt };
    });
    if (!work) return false;
    const { lease, approval, startedAt } = work;
    const trace = observeRefund(() =>
      onRefundAttempt?.({
        ticketId: approval.ticketId,
        approvalId: id,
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
    function retry(code: string, attention: boolean): RefundOutcome['status'] {
      const state = jobs.retry(lease.id, lease.attempt, code, attention);
      return state === 'attention' ? 'needs_attention' : 'retry_scheduled';
    }
    try {
      const receipt = await dispatchRefund(approval);
      providerEndedAt = Date.now();
      if (['pending', 'failed', 'succeeded'].includes(receipt.status)) providerStatus = receipt.status;
      status = tx(() => {
        if (!jobs.owns(lease.id, lease.token)) return 'fenced';
        const settled = settleReceipt(getApproval(lease.id), receipt);
        if (settled.status === 'processing') return retry('provider_pending', false);
        jobs.finish(lease.id);
        return settled.status === 'approved' ? 'approved' : 'failed';
      });
    } catch (error) {
      providerEndedAt ??= Date.now();
      const code = error instanceof HelpdeskError ? error.code : 'provider_unavailable';
      errorCode = ['provider_error', 'provider_unavailable', 'reconciliation_required'].includes(code)
        ? code
        : 'refund_error';
      status = tx(() =>
        jobs.owns(lease.id, lease.token) ? retry(code, code === 'reconciliation_required') : 'fenced',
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
