import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  file: string;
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

export function createHelpdesk(options: Options) {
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
  if (options.file !== ':memory:') mkdirSync(dirname(options.file), { recursive: true });
  const db = new DatabaseSync(options.file);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS config(mode TEXT PRIMARY KEY, intent TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tickets(id TEXT PRIMARY KEY, customer TEXT UNIQUE, deleted INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, ticket TEXT REFERENCES tickets, amount INTEGER, refunded INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS notes(seq INTEGER PRIMARY KEY, ticket TEXT REFERENCES tickets, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY, ticket TEXT REFERENCES tickets, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS lookups(ticket TEXT REFERENCES tickets, order_id TEXT, at INTEGER NOT NULL, PRIMARY KEY(ticket,order_id));
    CREATE TABLE IF NOT EXISTS responses(ticket TEXT REFERENCES tickets, key TEXT, action TEXT, data TEXT, PRIMARY KEY(ticket,key));
    INSERT OR IGNORE INTO tickets(id, customer) VALUES ('T-1001','C-1001'), ('T-1002','C-1002');
    INSERT OR IGNORE INTO accounts SELECT customer FROM tickets WHERE deleted=0;
    INSERT OR IGNORE INTO orders(id,ticket,amount) VALUES ('O-1001','T-1001',4900), ('O-1002','T-1002',2500);
  `);
  db.prepare('INSERT INTO config SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM config)').run(
    paymentMode,
    options.stripePaymentIntent ?? '',
  );
  const config = db.prepare('SELECT * FROM config').get()!;
  if (config.mode !== paymentMode || config.intent !== (options.stripePaymentIntent ?? '')) {
    db.close();
    throw new Error(
      'Payment configuration differs from this database. Use a separate database for each payment environment.',
    );
  }

  const jobs = createRefundQueue(db);
  const lookupWindowMs = options.lookupWindowMs ?? 30 * 60_000;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new Error('Invalid lease duration');

  function tx<T>(fn: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  function ticketRow(id: string) {
    if (typeof id !== 'string' || !/^T-\d{4,12}$/.test(id))
      return fail(400, 'invalid_context', 'A valid ticket scope is required.');
    return (
      db.prepare('SELECT * FROM tickets WHERE id=?').get(id) ?? fail(404, 'not_found', 'Ticket not found.')
    );
  }
  function getTicket(id: string) {
    const t = ticketRow(id);
    return {
      ticketId: id,
      customerId: String(t.customer),
      accountDeleted: !!t.deleted,
      notes: db
        .prepare('SELECT body FROM notes WHERE ticket=? ORDER BY seq')
        .all(id)
        .map((n) => String(n.body)),
    };
  }
  function lookup(id: string, ticket: string): Order {
    const o = db.prepare('SELECT * FROM orders WHERE id=? AND ticket=?').get(id, ticket);
    if (!o) return fail(404, 'not_found', 'Order not found.');
    return {
      orderId: id,
      ticketId: ticket,
      amountCents: Number(o.amount),
      refundedCents: Number(o.refunded),
      currency: 'usd',
      status: !o.refunded ? 'paid' : o.refunded === o.amount ? 'refunded' : 'partially_refunded',
    };
  }
  function listApprovals(ticketId?: string): Approval[] {
    const rows =
      ticketId === undefined
        ? db.prepare('SELECT data FROM approvals ORDER BY rowid').all()
        : db.prepare('SELECT data FROM approvals WHERE ticket=? ORDER BY rowid').all(ticketId);
    return rows.map((row) => JSON.parse(String(row.data)) as Approval);
  }
  function getApproval(id: string): Approval {
    const row = db.prepare('SELECT data FROM approvals WHERE id=?').get(id);
    return row ? JSON.parse(String(row.data)) : fail(404, 'not_found', 'Approval not found.');
  }
  function save(a: Approval): Approval {
    db.prepare('INSERT INTO approvals VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(
      a.id,
      a.ticketId,
      JSON.stringify(a),
    );
    return a;
  }
  function note(ticket: string, body: string) {
    db.prepare('INSERT INTO notes(ticket,body) VALUES(?,?)').run(ticket, body);
  }
  function act(action: Action, ticket: string, traceparent?: string) {
    const customer = ticketRow(ticket);
    if (action.name === 'lookup_order') {
      const order = lookup(action.orderId, ticket);
      db.prepare(
        'INSERT INTO lookups VALUES(?,?,?) ON CONFLICT(ticket,order_id) DO UPDATE SET at=excluded.at',
      ).run(ticket, order.orderId, Date.now());
      return order;
    }
    if (action.name === 'update_ticket') {
      note(ticket, action.note);
      return { ticketId: ticket, note: action.note };
    }
    if (customer.deleted) return fail(409, 'account_deleted', 'Account is deleted.');
    const active = listApprovals(ticket).filter((a) => a.status === 'pending' || a.status === 'processing');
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
      const order = lookup(action.orderId, ticket);
      if (stripe && order.orderId !== 'O-1001')
        return fail(409, 'payment_unavailable', 'Order has no configured Stripe test payment.');
      // The model must have read this order for this ticket recently. The agent enforces the same rule
      // client-side, but the server does not rely on its callers.
      const seen = db
        .prepare('SELECT at FROM lookups WHERE ticket=? AND order_id=?')
        .get(ticket, order.orderId);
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
    return save(a);
  }

  async function execute(name: string, input: unknown, context: ToolContext): Promise<unknown> {
    // The local SQLite fixture belongs to one tenant. Refuse foreign principals before any query.
    if (context.tenantId !== undefined && context.tenantId !== 'acme')
      return fail(403, 'tenant_denied', 'This database is unavailable to the tenant.');
    const action = parse(name, input);
    const { ticketId, idempotencyKey: key } = context;
    if (key !== undefined && (typeof key !== 'string' || !/^[\w.:/-]{1,200}$/.test(key))) {
      return fail(400, 'invalid_input', 'Invalid idempotency key.');
    }
    return tx(() => {
      if (!key || action.name === 'lookup_order') return act(action, ticketId, context.traceparent);
      const encoded = JSON.stringify(action);
      const replay = db.prepare('SELECT * FROM responses WHERE ticket=? AND key=?').get(ticketId, key);
      if (replay) {
        if (replay.action !== encoded)
          return fail(409, 'idempotency_conflict', 'Key already used with different arguments.');
        const saved = JSON.parse(String(replay.data));
        return saved.id ? getApproval(saved.id) : saved;
      }
      const result = act(action, ticketId, context.traceparent);
      db.prepare('INSERT INTO responses VALUES(?,?,?,?)').run(ticketId, key, encoded, JSON.stringify(result));
      return result;
    });
  }
  function recordDecision(id: string, decision: ReviewDecision): Approval {
    if (decision !== 'approve' && decision !== 'deny' && decision !== 'retry')
      return fail(400, 'invalid_input', 'Invalid review decision.');
    return tx(() => {
      const item = getApproval(id);
      if (decision === 'retry') {
        if (!jobs.resume(id))
          return fail(409, 'decision_conflict', 'Only a job awaiting reconciliation can be resumed.');
        return item;
      }
      if (decision === 'deny') {
        if (item.status === 'denied') return item;
        if (item.status !== 'pending')
          return fail(409, 'decision_conflict', 'This action can no longer be denied.');
        note(item.ticketId, 'Reviewer denied ' + item.kind + ' request ' + item.id + '.');
        return save({ ...item, status: 'denied' });
      }
      if (item.status === 'denied' || item.status === 'failed')
        return fail(409, 'decision_conflict', 'This request is closed.');
      if (item.status === 'approved') return item;
      if (item.kind === 'account_deletion') {
        // Remove the account row and detach its retained accounting and support records.
        db.prepare('DELETE FROM accounts WHERE id=(SELECT customer FROM tickets WHERE id=?)').run(
          item.ticketId,
        );
        db.prepare('UPDATE tickets SET deleted=1,customer=? WHERE id=?').run(
          'deleted-' + item.ticketId,
          item.ticketId,
        );
        note(item.ticketId, 'Reviewer approved account deletion. Account identity removed.');
        return save({ ...item, status: 'approved' });
      }
      if (item.status === 'processing') return item;
      // Conditions can change while a request waits. Check them again at the moment of approval.
      const ticket = ticketRow(item.ticketId);
      if (ticket.deleted)
        return fail(409, 'account_deleted', 'The account was deleted after this request was made.');
      const order = lookup(item.orderId!, item.ticketId);
      const reservedElsewhere = listApprovals(item.ticketId)
        .filter((x) => x.id !== item.id && x.orderId === item.orderId && x.status === 'processing')
        .reduce((sum, x) => sum + x.amountCents!, 0);
      if (item.amountCents! > order.amountCents - order.refundedCents - reservedElsewhere)
        return fail(
          409,
          'order_changed',
          'The order balance no longer covers this refund. Deny the request.',
        );
      jobs.enqueue(item.id, Date.now());
      return save({ ...item, status: 'processing' });
    });
  }
  const { processRefund } = createRefundProcessor({
    jobs,
    gateway,
    paymentIntent: options.stripePaymentIntent,
    leaseMs,
    onRefundAttempt: options.tracer ? (attempt) => traceRefundAttempt(options.tracer!, attempt) : undefined,
    tx,
    getApproval,
    save,
    note,
    creditOrder(ticket, orderId, cents) {
      db.prepare('UPDATE orders SET refunded=refunded+? WHERE ticket=? AND id=?').run(cents, ticket, orderId);
    },
  });

  async function decide(
    id: string,
    decision: ReviewDecision,
    { deferRefund = false } = {},
  ): Promise<Approval> {
    const before = getApproval(id);
    const startedAt = Date.now();
    let errorCode: string | undefined;
    let latest = before;
    try {
      latest = recordDecision(id, decision);
      if (!deferRefund && latest.status === 'processing') {
        jobs.expedite(id);
        await processRefund(id, true);
        latest = getApproval(id);
      }
      return latest;
    } catch (error) {
      latest = getApproval(id);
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
    refundJobs: jobs.overview,
    queueSummary: jobs.summary,
    handle,
    isReviewer,
    tokenForTicket,
    getTicket,
    listApprovals,
    close: () => db.close(),
    paymentMode,
  };
}
