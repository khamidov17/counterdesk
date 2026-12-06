// Validation, errors and shared types for the helpdesk.
export class HelpdeskError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function fail(status: number, code: string, message: string): never {
  throw new HelpdeskError(status, code, message);
}

export function object(value: unknown, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return fail(400, 'invalid_input', 'Expected a JSON object.');
  }
  if (Object.keys(value).length !== fields.length || fields.some((k) => !Object.hasOwn(value, k))) {
    return fail(400, 'invalid_input', 'Missing or unexpected input fields.');
  }
  return value as Record<string, unknown>;
}

export function string(value: unknown, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
    return fail(400, 'invalid_input', 'Invalid text length.');
  }
  return value.trim();
}

export function orderId(value: unknown): string {
  if (typeof value !== 'string' || !/^O-\d{4,12}$/.test(value)) {
    return fail(400, 'invalid_input', 'Invalid order ID.');
  }
  return value;
}

export function cents(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 1_000_000) {
    return fail(400, 'invalid_input', 'Amount must be 1–1000000 whole cents.');
  }
  return value;
}

export type Action =
  | { name: 'lookup_order'; orderId: string }
  | { name: 'update_ticket'; note: string }
  | { name: 'request_refund'; orderId: string; amountCents: number; reason: string }
  | { name: 'request_account_deletion'; reason: string };

export function parse(name: string, input: unknown): Action {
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
  /** Trace context of the agent request that created this approval. Later steps continue that trace. */
  traceparent?: string;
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

export type ReviewDecision = 'approve' | 'deny' | 'retry';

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
  traceparent?: string;
}

export interface RefundAttempt {
  ticketId: string;
  approvalId: string;
  attempt: number;
  leaseExpiresAt: number;
  startedAt: number;
  traceparent?: string;
}
export interface RefundOutcome {
  status: 'approved' | 'failed' | 'retry_scheduled' | 'needs_attention' | 'fenced';
  providerEndedAt: number;
  providerStatus: 'pending' | 'failed' | 'succeeded' | 'unconfirmed';
  errorCode?: string;
}
export interface ToolContext {
  /** Set by transports that authenticate a tenant (the remote MCP server takes it from the verified token). */
  tenantId?: string;
  ticketId: string;
  idempotencyKey?: string;
  /** W3C trace context of the caller, recorded with any approval this call creates. */
  traceparent?: string;
}
export interface Order {
  orderId: string;
  ticketId: string;
  amountCents: number;
  refundedCents: number;
  currency: string;
  status: string;
}
