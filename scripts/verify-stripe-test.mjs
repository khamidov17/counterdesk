// Opt-in integration check. This creates a fresh Stripe test payment and refunds one cent.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createHelpdesk } from '../tests/helpers.mjs';

const fixture = fileURLToPath(new URL('./create-stripe-fixture.mjs', import.meta.url));
const paymentIntent = execFileSync(process.execPath, [fixture], { encoding: 'utf8' }).trim();
async function listProviderRefunds() {
  // Two entries are enough to disprove uniqueness on this newly created payment.
  const query = new URLSearchParams({ payment_intent: paymentIntent, limit: '2' });
  const response = await fetch('https://api.stripe.com/v1/refunds?' + query, {
    headers: { Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY },
    signal: AbortSignal.timeout(10000),
    redirect: 'error',
  });
  assert.ok(response.ok, 'Stripe refund list returned HTTP ' + response.status);
  const page = await response.json();
  assert.equal(page.object, 'list');
  assert.ok(Array.isArray(page.data));
  assert.equal(page.has_more, false, 'The test payment has additional refunds.');
  return page.data;
}

function verifyProviderReceipt(refunds, approvalId, providerId) {
  assert.equal(refunds.length, 1, 'Expected exactly one refund on the Stripe test payment.');
  const [refund] = refunds;
  assert.equal(refund.id, providerId);
  assert.equal(refund.metadata?.approval_id, approvalId);
  assert.equal(refund.payment_intent, paymentIntent);
  assert.equal(refund.status, 'succeeded');
  assert.equal(refund.amount, 1);
  assert.equal(refund.currency, 'usd');
}

const desk = await createHelpdesk({
  agentToken: randomUUID(),
  reviewerToken: randomUUID(),
  stripeTestKey: process.env.STRIPE_SECRET_KEY,
  stripePaymentIntent: paymentIntent,
});
try {
  const ctx = { ticketId: 'T-1001' };
  await desk.execute('lookup_order', { orderId: 'O-1001' }, ctx);
  const approval = await desk.execute(
    'request_refund',
    { orderId: 'O-1001', amountCents: 1, reason: 'One-cent integration check' },
    ctx,
  );
  assert.equal(approval.status, 'pending');
  assert.equal((await desk.execute('lookup_order', { orderId: 'O-1001' }, ctx)).refundedCents, 0);
  const beforeApproval = await listProviderRefunds();
  assert.equal(beforeApproval.length, 0, 'Stripe already has a refund before review.');
  const deadline = Date.now() + 30000;
  let reviewed = await desk.decide(approval.id, 'approve');
  while (reviewed.status === 'processing' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    reviewed = await desk.decide(approval.id, 'approve');
  }
  assert.equal(
    reviewed.status,
    'approved',
    'Inspect test payment ' + paymentIntent + ' in the Stripe dashboard.',
  );
  assert.match(reviewed.providerId, /^re_/);
  const afterApproval = await listProviderRefunds();
  verifyProviderReceipt(afterApproval, approval.id, reviewed.providerId);
  await desk.decide(approval.id, 'approve');
  const afterReplay = await listProviderRefunds();
  verifyProviderReceipt(afterReplay, approval.id, reviewed.providerId);
  assert.equal((await desk.execute('lookup_order', { orderId: 'O-1001' }, ctx)).refundedCents, 1);
  assert.equal((await desk.getTicket(ctx.ticketId)).notes.length, 1);
  console.log(
    JSON.stringify(
      {
        paymentIntent,
        refundId: afterReplay[0].id,
        amountCents: afterReplay[0].amount,
        providerRefundCounts: {
          beforeApproval: beforeApproval.length,
          afterApproval: afterApproval.length,
          afterReplay: afterReplay.length,
        },
        duplicateDebit: afterReplay.length > afterApproval.length,
      },
      null,
      2,
    ),
  );
} finally {
  await desk.close();
}
