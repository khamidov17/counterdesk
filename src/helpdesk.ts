import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import { createRefundQueue, DEFAULT_LEASE_MS } from './refund-queue.ts';
import { DatabaseSync } from 'node:sqlite';

export class HelpdeskError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function fail(status: number, code: string, message: string): never {
  throw new HelpdeskError(status, code, message);
}

function object(value: unknown, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return fail(400, 'invalid_input', 'Expected a JSON object.');
  }
  if (Object.keys(value).length !== fields.length || fields.some((k) => !Object.hasOwn(value, k))) {
    return fail(400, 'invalid_input', 'Missing or unexpected input fields.');
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
    return fail(400, 'invalid_input', 'Invalid text length.');
  }
  return value.trim();
}

function orderId(value: unknown): string {
  if (typeof value !== 'string' || !/^O-\d{4,12}$/.test(value)) {
    return fail(400, 'invalid_input', 'Invalid order ID.');
  }
  return value;
}

function cents(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 1_000_000) {
    return fail(400, 'invalid_input', 'Amount must be 1–1000000 whole cents.');
  }
  return value;
}

type Action =
  | { name: 'lookup_order'; orderId: string }
  | { name: 'update_ticket'; note: string }
  | { name: 'request_refund'; orderId: string; amountCents: number; reason: string }
  | { name: 'request_account_deletion'; reason: string };

function parse(name: string, input: unknown): Action {
  switch (name) {
    case 'lookup_order':
      return { name, orderId: orderId(object(input, ['orderId']).orderId) };
    case 'update_ticket':
      return { name, note: string(object(input, ['note']).note, 2000) };
    case 'request_account_deletion':
      return { name, reason: string(object(input, ['reason']).reason, 500) };
    case 'request_refund': {
      const a = object(input, ['orderId', 'amountCents', 'reason']);
      return {
        name,
        orderId: orderId(a.orderId),
        amountCents: cents(a.amountCents),
        reason: string(a.reason, 500),
      };
    }
    default:
      return fail(404, 'unknown_tool', 'Unknown tool.');
  }
}

export interface Approval {
  id: string;
  ticketId: string;
  kind: 'refund' | 'account_deletion';
  status: 'pending' | 'processing' | 'approved' | 'denied' | 'failed';
  createdAt: string;
  reason: string;
  orderId?: string;
  amountCents?: number;
  providerId?: string;
  startedAt?: number;
}

export interface RefundRequest {
  approvalId: string;
  paymentIntent: string;
  amountCents: number;
  providerId?: string;
}
export interface RefundReceipt {
  id: string;
  status: 'succeeded' | 'pending' | 'failed';
}
export interface RefundGateway {
  (request: RefundRequest): Promise<RefundReceipt>;
  reconcile?(request: RefundRequest): Promise<RefundReceipt>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripeRefundId(value: unknown): value is string {
  return typeof value === 'string' && /^re_[a-zA-Z0-9]+$/.test(value);
}

function stripeReceipt(receipt: Record<string, unknown>, request: RefundRequest): RefundReceipt {
  if (
    !stripeRefundId(receipt.id) ||
    receipt.amount !== request.amountCents ||
    receipt.currency !== 'usd' ||
    receipt.payment_intent !== request.paymentIntent ||
    !isRecord(receipt.metadata) ||
    receipt.metadata.approval_id !== request.approvalId ||
    (request.providerId && receipt.id !== request.providerId)
  ) {
    return fail(502, 'provider_error', 'Unexpected Stripe refund details.');
  }
  switch (receipt.status) {
    case 'succeeded':
      return { id: receipt.id, status: 'succeeded' };
    case 'canceled':
    case 'failed':
      return { id: receipt.id, status: 'failed' };
    case 'pending':
    case 'requires_action':
      return { id: receipt.id, status: 'pending' };
    default:
      return fail(502, 'provider_error', 'Unknown Stripe refund status.');
  }
}

export function stripeTestGateway(key: string): RefundGateway {
  if (!/^sk_test_[a-zA-Z0-9]+$/.test(key)) throw new Error('Stripe requires a test secret key.');
  async function readStripe(path: string, init: RequestInit) {
    let response: Response;
    try {
      response = await fetch('https://api.stripe.com/v1/refunds' + path, {
        ...init,
        headers: { Authorization: 'Bearer ' + key, ...init.headers },
        signal: init.signal ?? AbortSignal.timeout(8000),
        redirect: 'error',
      });
    } catch {
      return fail(503, 'provider_unavailable', 'Stripe did not confirm the refund. Retry this approval.');
    }
    if (!response.ok) {
      await response.body?.cancel();
      return fail(
        502,
        'provider_error',
        'Stripe could not confirm the refund. Check the Stripe test dashboard.',
      );
    }
    const data: unknown = await response.json().catch(() => null);
    if (!isRecord(data)) return fail(502, 'provider_error', 'Unexpected Stripe response.');
    return data;
  }

  const gateway: RefundGateway = async (request) => {
    const receipt = request.providerId
      ? await readStripe('/' + encodeURIComponent(request.providerId), { method: 'GET' })
      : await readStripe('', {
          method: 'POST',
          headers: { 'Idempotency-Key': request.approvalId },
          body: new URLSearchParams({
            payment_intent: request.paymentIntent,
            amount: String(request.amountCents),
            'metadata[approval_id]': request.approvalId,
          }),
        });
    return stripeReceipt(receipt, request);
  };

  gateway.reconcile = async (request) => {
    const query = new URLSearchParams({ payment_intent: request.paymentIntent, limit: '100' });
    const cursors = new Set<string>();
    const signal = AbortSignal.timeout(8000);
    let match: RefundReceipt | undefined;
    for (;;) {
      const page = await readStripe('?' + query, { method: 'GET', signal });
      if (!Array.isArray(page.data) || typeof page.has_more !== 'boolean') {
        return fail(502, 'provider_error', 'Unexpected Stripe refund list.');
      }
      for (const refund of page.data) {
        if (!isRecord(refund)) return fail(502, 'provider_error', 'Unexpected Stripe refund.');
        if (!isRecord(refund.metadata) || refund.metadata.approval_id !== request.approvalId) continue;
        if (match)
          return fail(409, 'reconciliation_required', 'Multiple Stripe refunds reference this approval.');
        match = stripeReceipt(refund, request);
      }
      if (!page.has_more) break;
      const cursor = page.data.at(-1)?.id;
      if (!stripeRefundId(cursor) || cursors.has(cursor)) {
        return fail(502, 'provider_error', 'Unexpected Stripe pagination cursor.');
      }
      cursors.add(cursor);
      query.set('starting_after', cursor);
    }
    if (!match)
      return fail(
        409,
        'reconciliation_required',
        'No matching refund found. Check the Stripe test dashboard.',
      );
    return match;
  };
  return gateway;
}

type ReviewDecision = 'approve' | 'deny' | 'retry';

export interface ReviewEvent {
  approvalId: string;
  ticketId: string;
  action: Approval['kind'];
  decision: ReviewDecision;
  status: Approval['status'];
  startedAt: number;
  durationMs: number;
  ok: boolean;
  errorCode?: string;
}

export interface RefundAttempt {
  ticketId: string;
  approvalId: string;
  attempt: number;
  leaseExpiresAt: number;
  startedAt: number;
}
export interface RefundOutcome {
  status: 'approved' | 'failed' | 'retry_scheduled' | 'needs_attention' | 'fenced';
  providerEndedAt: number;
  providerStatus: 'pending' | 'failed' | 'succeeded' | 'unconfirmed';
  errorCode?: string;
}
interface Options {
  onRefundAttempt?: (attempt: RefundAttempt) => (outcome: RefundOutcome) => void;
  onReview?: (event: ReviewEvent) => void;
  file: string;
  agentToken: string;
  agentTicketId?: string;
  reviewerToken: string;
  stripeTestKey?: string;
  stripePaymentIntent?: string;
  refundGateway?: RefundGateway;
  leaseMs?: number;
}
interface ToolContext {
  ticketId: string;
  idempotencyKey?: string;
}
interface Order {
  orderId: string;
  ticketId: string;
  amountCents: number;
  refundedCents: number;
  currency: string;
  status: string;
}
function secureEqual(x: string, y: string): boolean {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(x), digest(y));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let bytes = 0;
  const parts: Buffer[] = [];
  for await (const part of req) {
    const chunk = Buffer.from(part);
    bytes += chunk.length;
    if (bytes > 16384) return fail(413, 'body_too_large', 'Request body exceeds 16 KiB.');
    parts.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString());
  } catch {
    return fail(400, 'invalid_json', 'Expected valid JSON.');
  }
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
  function act(action: Action, ticket: string) {
    const customer = ticketRow(ticket);
    if (action.name === 'lookup_order') return lookup(action.orderId, ticket);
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
    };
    if (action.name === 'request_refund') {
      const order = lookup(action.orderId, ticket);
      if (stripe && order.orderId !== 'O-1001')
        return fail(409, 'payment_unavailable', 'Order has no configured Stripe test payment.');
      const pending = active.filter((x) => x.orderId === order.orderId);
      const same = pending.find((x) => x.amountCents === action.amountCents && x.reason === action.reason);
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
    const action = parse(name, input);
    const { ticketId, idempotencyKey: key } = context;
    if (key !== undefined && (typeof key !== 'string' || !/^[\w.:/-]{1,200}$/.test(key))) {
      return fail(400, 'invalid_input', 'Invalid idempotency key.');
    }
    return tx(() => {
      if (!key || action.name === 'lookup_order') return act(action, ticketId);
      const encoded = JSON.stringify(action);
      const replay = db.prepare('SELECT * FROM responses WHERE ticket=? AND key=?').get(ticketId, key);
      if (replay) {
        if (replay.action !== encoded)
          return fail(409, 'idempotency_conflict', 'Key already used with different arguments.');
        const saved = JSON.parse(String(replay.data));
        return saved.id ? getApproval(saved.id) : saved;
      }
      const result = act(action, ticketId);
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
      jobs.enqueue(item.id, Date.now());
      return save({ ...item, status: 'processing' });
    });
  }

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
      paymentIntent: options.stripePaymentIntent ?? 'demo_' + a.orderId,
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
    db.prepare('UPDATE orders SET refunded=refunded+? WHERE ticket=? AND id=?').run(
      latest.amountCents!,
      latest.ticketId,
      latest.orderId!,
    );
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
      options.onRefundAttempt?.({
        ticketId: approval.ticketId,
        approvalId: id,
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
        options.onReview?.({
          approvalId: before.id,
          ticketId: before.ticketId,
          action: before.kind,
          decision,
          status: latest.status,
          startedAt,
          durationMs: Date.now() - startedAt,
          ok: !errorCode && latest.status !== 'failed',
          ...(errorCode ? { errorCode } : {}),
        });
      } catch {
        // Telemetry failures must not change a committed review decision.
      }
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const tool = /^\/api\/tools\/([a-z_]+)$/.exec(url.pathname);
    const review = /^\/api\/approvals\/([\w-]+)$/.exec(url.pathname);
    const queue = url.pathname === '/api/approvals';
    if (!tool && !review && !queue) return false;
    let data: unknown;
    let status = 200;
    try {
      const ticketId = String(req.headers['x-ticket-id'] ?? '');
      if (
        !secureEqual(
          req.headers.authorization ?? '',
          'Bearer ' + (tool ? tokenForTicket(ticketId) : options.reviewerToken),
        )
      ) {
        fail(401, 'unauthorized', 'Valid credentials are required.');
      }
      if (tool && req.method === 'POST') {
        data = await execute(tool[1]!, await readBody(req), {
          ticketId,
          idempotencyKey: req.headers['idempotency-key'] as string | undefined,
        });
      } else if (review && req.method === 'POST') {
        const { decision } = object(await readBody(req), ['decision']);
        if (decision !== 'approve' && decision !== 'deny' && decision !== 'retry')
          return fail(400, 'invalid_input', 'Invalid review decision.');
        const approval = await decide(review[1]!, decision, { deferRefund: true });
        data = approval;
        if (approval.status === 'processing') status = 202;
      } else if (queue && req.method === 'GET') {
        data = listApprovals(url.searchParams.get('ticketId') ?? undefined);
      } else fail(405, 'method_not_allowed', 'Unsupported HTTP method.');
    } catch (err) {
      const e =
        err instanceof HelpdeskError
          ? err
          : new HelpdeskError(500, 'internal_error', 'Helpdesk request failed.');
      status = e.status;
      data = { error: { code: e.code, message: e.message } };
    }
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(JSON.stringify(data));
    return true;
  }

  return {
    execute,
    decide,
    processRefund,
    refundJobs: jobs.overview,
    queueSummary: jobs.summary,
    handle,
    tokenForTicket,
    getTicket,
    listApprovals,
    close: () => db.close(),
    paymentMode,
  };
}
