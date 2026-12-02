import { fail, type RefundGateway, type RefundReceipt, type RefundRequest } from './helpdesk-domain.ts';

export function isRecord(value: unknown): value is Record<string, unknown> {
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
