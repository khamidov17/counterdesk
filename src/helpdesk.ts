import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { PoolClient } from 'pg';
import { createDb, lockTicket } from './db.ts';
import type { Db } from './db.ts';
import {
  addNote,
  getApproval,
  insertApproval,
  listApprovals as selectApprovals,
  updateApproval,
} from './helpdesk-store.ts';
import { fail, HelpdeskError, parse } from './helpdesk-domain.ts';
import type {
  Action,
  Approval,
  RefundAttempt,
  RefundGateway,
  RefundOutcome,
  RefundReceipt,
  RefundRequest,
  ReviewDecision,
  ReviewEvent,
  ToolContext,
  Order,
} from './helpdesk-domain.ts';
import { createHttpHandler, secureEqual } from './helpdesk-http.ts';
import { createRefundProcessor } from './refund-processor.ts';
import { traceRefundAttempt, traceReview } from './helpdesk-tracing.ts';
import type { Tracer } from './otel.ts';
import { createRefundQueue, DEFAULT_LEASE_MS } from './refund-queue.ts';
import { stripeTestGateway } from './stripe-adapter.ts';

export { HelpdeskError, stripeTestGateway };
export type {
  Approval,
  RefundAttempt,
  RefundGateway,
  RefundOutcome,
  RefundReceipt,
  RefundRequest,
  ReviewEvent,
};

interface Options {
  /** Records spans for tool calls, reviews and refund attempts. Omit to run untraced. */
  tracer?: Tracer;
  /** Database access, one pool per role. Defaults to the roles named by DATABASE_URL and DB_PASSWORD_*. */
  db?: Db;
  /** Tenant for requests that carry no verified tenant (the local console and per-ticket HTTP tools). */
  tenantId?: string;
  agentToken: string;
  agentTicketId?: string;
  reviewerToken: string;
  stripeTestKey?: string;
  stripePaymentIntent?: string;
  refundGateway?: RefundGateway;
  leaseMs?: number;
  /** How long a lookup_order result authorizes a refund request for that ticket and order. */
  lookupWindowMs?: number;
  /** Secret carried by the local console's httpOnly cookie. Lets the console review without exposing the reviewer token. */
  consoleSession?: string;
}

export async function createHelpdesk(options: Options) {
  if (!options.agentToken || !options.reviewerToken || options.agentToken === options.reviewerToken) {
    throw new Error('Helpdesk requires distinct agent and reviewer credentials.');
  }
  // The configured credential belongs to one external MCP host. Other tickets use
  // process-local credentials minted by the console, outside the model's tool surface.
  const externalTicket = options.agentTicketId ?? 'T-1001';
  if (!/^T-\d{4,12}$/.test(externalTicket)) throw new Error('Invalid configured agent ticket');
  const signingKey = randomBytes(32);
  function tokenForTicket(ticketId: string): string {
    if (ticketId === externalTicket) return options.agentToken;
    return createHmac('sha256', signingKey).update(ticketId).digest('hex');
  }
  const stripe = options.stripeTestKey;
  if (
    Boolean(stripe) !== Boolean(options.stripePaymentIntent) ||
    (options.stripePaymentIntent && !/^pi_[a-zA-Z0-9]+$/.test(options.stripePaymentIntent))
  ) {
    throw new Error('Configure both the Stripe test key and the seeded order payment intent.');
  }
  // The demo's receipt is a pure function of the approval ID. Reconstructing it
  // after a long outage has no external side effect.
  const demoReceipt = async (r: RefundRequest): Promise<RefundReceipt> => ({
    id: 'demo_' + r.approvalId,
    status: 'succeeded',
  });
  const gateway =
    options.refundGateway ??
    (stripe ? stripeTestGateway(stripe) : Object.assign(demoReceipt, { reconcile: demoReceipt }));
  const paymentMode = stripe ? 'stripe-test' : options.refundGateway ? 'custom' : 'demo';
  const db = options.db ?? createDb();
  const defaultTenant = options.tenantId ?? 'acme';
  const jobs = createRefundQueue();
  const lookupWindowMs = options.lookupWindowMs ?? 30 * 60_000;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new Error('Invalid lease duration');
  try {
    const stored = await db.tx('worker', undefined, async (c) => {
      await c.query('INSERT INTO config SELECT $1, $2 WHERE NOT EXISTS (SELECT 1 FROM config)', [
        paymentMode,
        options.stripePaymentIntent ?? '',
      ]);
      return (await c.query('SELECT mode, intent FROM config')).rows[0];
    });
    if (stored.mode !== paymentMode || stored.intent !== (options.stripePaymentIntent ?? '')) {
      throw new Error(
        'Payment configuration differs from this database. Use a separate database for each payment environment.',
      );
    }
  } catch (error) {
    await db.close();
    throw error;
  }

  function tenantOf(context?: { tenantId?: string }): string {
    return context?.tenantId ?? defaultTenant;
  }
  // Which database role runs a statement is chosen here, not by the caller:
  //   readonly: reads.   ticket: what agent tools may write.   reviewer: decisions.   worker: ledger.
  async function ticketRow(c: PoolClient, id: string) {
    if (typeof id !== 'string' || !/^T-\d{4,12}$/.test(id))
      return fail(400, 'invalid_context', 'A valid ticket scope is required.');
    const { rows } = await c.query('SELECT id, customer, deleted FROM tickets WHERE id=$1', [id]);
    return rows[0] ?? fail(404, 'not_found', 'Ticket not found.');
  }
  async function getTicket(id: string, tenantId = defaultTenant) {
    return db.tx('readonly', tenantId, async (c) => {
      const t = await ticketRow(c, id);
      const notes = await c.query('SELECT body FROM notes WHERE ticket=$1 ORDER BY seq', [id]);
      return {
        ticketId: id,
        customerId: String(t.customer),
        accountDeleted: !!t.deleted,
        notes: notes.rows.map((n) => String(n.body)),
      };
    });
  }
  async function lookup(c: PoolClient, id: string, ticket: string): Promise<Order> {
    const { rows } = await c.query(
      'SELECT amount_cents, refunded_cents FROM order_balances WHERE id=$1 AND ticket=$2',
      [id, ticket],
    );
    const o = rows[0];
    if (!o) return fail(404, 'not_found', 'Order not found.');
    return {
      orderId: id,
      ticketId: ticket,
      amountCents: o.amount_cents,
      refundedCents: o.refunded_cents,
      currency: 'usd',
      status: !o.refunded_cents
        ? 'paid'
        : o.refunded_cents === o.amount_cents
          ? 'refunded'
          : 'partially_refunded',
    };
  }
  function listApprovals(ticketId?: string, tenantId = defaultTenant): Promise<Approval[]> {
    return db.tx('readonly', tenantId, (c) => selectApprovals(c, ticketId));
  }
  async function lookupOrder(
    action: Extract<Action, { name: 'lookup_order' }>,
    ticket: string,
    tenantId: string,
  ) {
    const order = await db.tx('readonly', tenantId, async (c) => {
      await ticketRow(c, ticket);
      return lookup(c, action.orderId, ticket);
    });
    // The server remembers that this ticket read this order, so a refund request can be required to follow a read.
    await db.tx('ticket', tenantId, (c) =>
      c.query(
        'INSERT INTO lookups(tenant_id,ticket,order_id,at) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,ticket,order_id) DO UPDATE SET at=excluded.at',
        [tenantId, ticket, order.orderId, Date.now()],
      ),
    );
    return order;
  }
  async function act(
    c: PoolClient,
    tenantId: string,
    action: Exclude<Action, { name: 'lookup_order' }>,
    ticket: string,
    traceparent?: string,
  ) {
    const customer = await ticketRow(c, ticket);
    if (action.name === 'update_ticket') {
      await addNote(c, tenantId, ticket, action.note);
      return { ticketId: ticket, note: action.note };
    }
    if (customer.deleted) return fail(409, 'account_deleted', 'Account is deleted.');
    const active = (await selectApprovals(c, ticket)).filter(
      (a) => a.status === 'pending' || a.status === 'processing',
    );
    const a: Approval = {
      id: randomUUID(),
      ticketId: ticket,
      kind: 'account_deletion',
      status: 'pending',
      createdAt: new Date().toISOString(),
      reason: action.reason,
      ...(traceparent && { traceparent }),
    };
    if (action.name === 'request_refund') {
      const order = await lookup(c, action.orderId, ticket);
      if (stripe && order.orderId !== 'O-1001')
        return fail(409, 'payment_unavailable', 'Order has no configured Stripe test payment.');
      // The model must have read this order for this ticket recently. The agent enforces the same rule
      // client-side, but the server does not rely on its callers.
      const seen = (
        await c.query('SELECT at FROM lookups WHERE ticket=$1 AND order_id=$2', [ticket, order.orderId])
      ).rows[0];
      if (!seen || Date.now() - Number(seen.at) > lookupWindowMs)
        return fail(409, 'lookup_required', 'Look up this order on this ticket before requesting a refund.');
      const pending = active.filter((x) => x.orderId === order.orderId);
      // Same ticket, order and amount is the same request, whatever the reason text says.
      const same = pending.find((x) => x.amountCents === action.amountCents);
      if (same) return same;
      const reserved = pending.reduce((sum, x) => sum + x.amountCents!, 0);
      if (action.amountCents > order.amountCents - order.refundedCents - reserved) {
        return fail(409, 'insufficient_balance', 'Refund exceeds the unreserved balance.');
      }
      Object.assign(a, { kind: 'refund', orderId: action.orderId, amountCents: action.amountCents });
    } else {
      const existing = active.find((x) => x.kind === 'account_deletion');
      if (existing) return existing;
    }
    return insertApproval(c, tenantId, a);
  }

  async function execute(name: string, input: unknown, context: ToolContext): Promise<unknown> {
    const action = parse(name, input);
    const tenantId = tenantOf(context);
    const { ticketId, idempotencyKey: key } = context;
    if (key !== undefined && (typeof key !== 'string' || !/^[\w.:/-]{1,200}$/.test(key))) {
      return fail(400, 'invalid_input', 'Invalid idempotency key.');
    }
    if (action.name === 'lookup_order') return lookupOrder(action, ticketId, tenantId);
    return db.tx('ticket', tenantId, async (c) => {
      // One writer per ticket at a time: replay checks and balance reservations rely on it.
      await lockTicket(c, tenantId, ticketId);
      if (!key) return act(c, tenantId, action, ticketId, context.traceparent);
      const encoded = JSON.stringify(action);
      const replay = (
        await c.query('SELECT action, data FROM responses WHERE ticket=$1 AND key=$2', [ticketId, key])
      ).rows[0];
      if (replay) {
        if (replay.action !== encoded)
          return fail(409, 'idempotency_conflict', 'Key already used with different arguments.');
        const saved = replay.data;
        return saved.id ? getApproval(c, saved.id) : saved;
      }
      const result = await act(c, tenantId, action, ticketId, context.traceparent);
      await c.query('INSERT INTO responses(tenant_id,ticket,key,action,data) VALUES($1,$2,$3,$4,$5)', [
        tenantId,
        ticketId,
        key,
        encoded,
        JSON.stringify(result),
      ]);
      return result;
    });
  }
  async function recordDecision(id: string, decision: ReviewDecision, tenantId: string): Promise<Approval> {
    if (decision !== 'approve' && decision !== 'deny' && decision !== 'retry')
      return fail(400, 'invalid_input', 'Invalid review decision.');
    return db.tx('reviewer', tenantId, async (c) => {
      // Same lock order as execute: the ticket lock first, then the approval row.
      await lockTicket(c, tenantId, (await getApproval(c, id)).ticketId);
      const item = await getApproval(c, id, true);
      if (decision === 'retry') {
        if (!(await jobs.resume(c, id)))
          return fail(409, 'decision_conflict', 'Only a job awaiting reconciliation can be resumed.');
        return item;
      }
      if (decision === 'deny') {
        if (item.status === 'denied') return item;
        if (item.status !== 'pending')
          return fail(409, 'decision_conflict', 'This action can no longer be denied.');
        await addNote(
          c,
          tenantId,
          item.ticketId,
          'Reviewer denied ' + item.kind + ' request ' + item.id + '.',
        );
        return updateApproval(c, { ...item, status: 'denied' });
      }
      if (item.status === 'denied' || item.status === 'failed')
        return fail(409, 'decision_conflict', 'This request is closed.');
      if (item.status === 'approved') return item;
      if (item.kind === 'account_deletion') {
        // Remove the account row and detach its retained accounting and support records.
        await c.query('DELETE FROM accounts WHERE id=(SELECT customer FROM tickets WHERE id=$1)', [
          item.ticketId,
        ]);
        await c.query('UPDATE tickets SET deleted=true, customer=$1 WHERE id=$2', [
          'deleted-' + item.ticketId,
          item.ticketId,
        ]);
        await addNote(
          c,
          tenantId,
          item.ticketId,
          'Reviewer approved account deletion. Account identity removed.',
        );
        return updateApproval(c, { ...item, status: 'approved' });
      }
      if (item.status === 'processing') return item;
      // Conditions can change while a request waits. Check them again at the moment of approval.
      const ticket = await ticketRow(c, item.ticketId);
      if (ticket.deleted)
        return fail(409, 'account_deleted', 'The account was deleted after this request was made.');
      const order = await lookup(c, item.orderId!, item.ticketId);
      const reservedElsewhere = (await selectApprovals(c, item.ticketId))
        .filter((x) => x.id !== item.id && x.orderId === item.orderId && x.status === 'processing')
        .reduce((sum, x) => sum + x.amountCents!, 0);
      if (item.amountCents! > order.amountCents - order.refundedCents - reservedElsewhere)
        return fail(
          409,
          'order_changed',
          'The order balance no longer covers this refund. Deny the request.',
        );
      await jobs.enqueue(c, tenantId, item.id, Date.now());
      return updateApproval(c, { ...item, status: 'processing' });
    });
  }
  const { processRefund } = createRefundProcessor({
    db,
    jobs,
    gateway,
    paymentIntent: options.stripePaymentIntent,
    leaseMs,
    onRefundAttempt: options.tracer ? (attempt) => traceRefundAttempt(options.tracer!, attempt) : undefined,
  });

  async function decide(
    id: string,
    decision: ReviewDecision,
    { deferRefund = false, tenantId = defaultTenant } = {},
  ): Promise<Approval> {
    const read = () => db.tx('readonly', tenantId, (c) => getApproval(c, id));
    const before = await read();
    const startedAt = Date.now();
    let errorCode: string | undefined;
    let latest = before;
    try {
      latest = await recordDecision(id, decision, tenantId);
      if (!deferRefund && latest.status === 'processing') {
        await db.tx('reviewer', tenantId, (c) => jobs.expedite(c, id));
        await processRefund(id, true, tenantId);
        latest = await read();
      }
      return latest;
    } catch (error) {
      latest = await read();
      errorCode = error instanceof HelpdeskError ? error.code : 'internal_error';
      throw error;
    } finally {
      try {
        if (options.tracer)
          traceReview(options.tracer, {
            approvalId: before.id,
            ticketId: before.ticketId,
            action: before.kind,
            decision,
            status: latest.status,
            startedAt,
            durationMs: Date.now() - startedAt,
            ok: !errorCode && latest.status !== 'failed',
            traceparent: before.traceparent,
            ...(errorCode ? { errorCode } : {}),
          });
      } catch {
        // Telemetry failures must not change a committed review decision.
      }
    }
  }

  function isReviewer(req: IncomingMessage): boolean {
    if (secureEqual(req.headers.authorization ?? '', 'Bearer ' + options.reviewerToken)) return true;
    if (!options.consoleSession) return false;
    const cookie = /(?:^|;\s*)counterdesk_console=([0-9a-f]+)/.exec(req.headers.cookie ?? '')?.[1];
    return cookie !== undefined && secureEqual(cookie, options.consoleSession);
  }
  const handle = createHttpHandler({
    isReviewer,
    tracer: options.tracer,
    tokenForTicket,
    execute,
    decide,
    listApprovals,
  });

  return {
    execute,
    decide,
    processRefund,
    refundJobs: (ticketId: string, tenantId = defaultTenant) =>
      db.tx('reviewer', tenantId, (c) => jobs.overview(c, ticketId)),
    queueSummary: (tenantId = defaultTenant) => db.tx('reviewer', tenantId, (c) => jobs.summary(c)),
    handle,
    isReviewer,
    tokenForTicket,
    getTicket,
    listApprovals,
    close: () => db.close(),
    /** Pool access for tests and tools that need to inspect the database as a given role. */
    db,
    paymentMode,
    tenantId: defaultTenant,
  };
}
