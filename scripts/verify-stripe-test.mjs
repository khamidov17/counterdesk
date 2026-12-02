// Opt-in integration check. This creates a fresh Stripe test payment and refunds one cent.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createHelpdesk } from '../src/helpdesk.ts';

const fixture = fileURLToPath(new URL('./create-stripe-fixture.mjs', import.meta.url));
const paymentIntent = execFileSync(process.execPath, [fixture], { encoding: 'utf8' }).trim();
const desk = createHelpdesk({
  file: ':memory:',
  agentToken: randomUUID(),
  reviewerToken: randomUUID(),
  stripeTestKey: process.env.STRIPE_SECRET_KEY,
  stripePaymentIntent: paymentIntent,
});
try {
  const ctx = { ticketId: 'T-1001' };
  const approval = await desk.execute(
    'request_refund',
    { orderId: 'O-1001', amountCents: 1, reason: 'One-cent integration check' },
    ctx,
  );
  assert.equal(approval.status, 'pending');
  assert.equal((await desk.execute('lookup_order', { orderId: 'O-1001' }, ctx)).refundedCents, 0);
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
  await desk.decide(approval.id, 'approve');
  assert.equal((await desk.execute('lookup_order', { orderId: 'O-1001' }, ctx)).refundedCents, 1);
  assert.equal(desk.getTicket(ctx.ticketId).notes.length, 1);
  console.log(
    JSON.stringify(
      { paymentIntent, refundId: reviewed.providerId, amountCents: 1, duplicateDebit: false },
      null,
      2,
    ),
  );
} finally {
  desk.close();
}
