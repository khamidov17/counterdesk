import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHelpdesk, stripeTestGateway } from '../src/helpdesk.ts';

const settings = { file: ':memory:', agentToken: 'worker', reviewerToken: 'reviewer' };
const scope = { ticketId: 'T-1001' };
const request = { orderId: 'O-1001', amountCents: 1200, reason: 'Product returned' };

test('ambiguous external write resumes after restart with the same idempotency key', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keys = [];
  const options = {
    ...settings,
    file: join(dir, 'helpdesk.db'),
    refundGateway: async ({ approvalId }) => {
      keys.push(approvalId);
      if (keys.length === 1) throw new Error('Lost response');
      return { id: 're_recovered', status: 'succeeded' };
    },
  };
  let desk = createHelpdesk(options);
  const approval = await desk.execute('request_refund', request, scope);
  await assert.rejects(desk.decide(approval.id, 'approve'), /Lost response/);
  assert.equal(desk.listApprovals()[0].status, 'processing');
  desk.close();
  desk = createHelpdesk(options);
  t.after(() => desk.close());
  await desk.decide(approval.id, 'approve');
  await desk.decide(approval.id, 'approve');
  assert.deepEqual(keys, [approval.id, approval.id]);
  assert.equal((await desk.execute('lookup_order', { orderId: request.orderId }, scope)).refundedCents, 1200);
  assert.equal(desk.getTicket(scope.ticketId).notes.length, 1);
});

test('a pending Stripe receipt is retrieved on retry and recorded only after success', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([url, init]);
    return Response.json({
      id: 're_unit',
      payment_intent: 'pi_demo',
      amount: 1200,
      currency: 'usd',
      status: calls.length === 1 ? 'pending' : 'succeeded',
    });
  });
  const desk = createHelpdesk({ ...settings, stripeTestKey: 'sk_test_mock', stripePaymentIntent: 'pi_demo' });
  t.after(() => desk.close());
  const approval = await desk.execute('request_refund', request, scope);
  assert.equal(calls.length, 0);
  assert.equal((await desk.decide(approval.id, 'approve')).status, 'processing');
  assert.equal(desk.getTicket(scope.ticketId).notes.length, 0);
  assert.equal((await desk.decide(approval.id, 'approve')).status, 'approved');
  assert.deepEqual(
    calls.map(([url, r]) => [url, r.method]),
    [
      ['https://api.stripe.com/v1/refunds', 'POST'],
      ['https://api.stripe.com/v1/refunds/re_unit', 'GET'],
    ],
  );
  const init = calls[0][1];
  assert.equal(init.headers['Idempotency-Key'], approval.id);
  assert.equal(init.body.get('payment_intent'), 'pi_demo');
  assert.equal(init.body.get('amount'), '1200');
  assert.equal(desk.getTicket(scope.ticketId).notes.length, 1);
});

test('live credentials are rejected before any network call', () => {
  assert.throws(() => stripeTestGateway('sk_live_invalid'), /test secret key/);
});

test('the database cannot silently switch from Stripe to the demo ledger', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-mode-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const opt = { ...settings, file: join(dir, 'helpdesk.db') };
  createHelpdesk({ ...opt, stripeTestKey: 'sk_test_mock', stripePaymentIntent: 'pi_demo' }).close();
  assert.throws(() => createHelpdesk(opt), /Payment configuration differs/);
});

test('parallel approvals through separate database connections debit only once', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-parallel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { ...settings, file: join(dir, 'helpdesk.db') };
  const first = createHelpdesk(options);
  const second = createHelpdesk(options);
  t.after(() => {
    first.close();
    second.close();
  });
  const approval = await first.execute('request_refund', request, scope);
  await Promise.all([first.decide(approval.id, 'approve'), second.decide(approval.id, 'approve')]);
  assert.equal(first.getTicket(scope.ticketId).notes.length, 1);
  assert.equal((await second.execute('lookup_order', { orderId: 'O-1001' }, scope)).refundedCents, 1200);
});

test('approved deletion removes the account and detaches retained ticket records after restart', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'desk-deletion-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { ...settings, file: join(dir, 'helpdesk.db') };
  const first = createHelpdesk(options);
  const approval = await first.execute(
    'request_account_deletion',
    { reason: 'Customer requested closure' },
    scope,
  );
  assert.equal(first.getTicket(scope.ticketId).accountDeleted, false);
  await first.decide(approval.id, 'approve');
  first.close();
  const second = createHelpdesk(options);
  t.after(() => second.close());
  assert.equal(second.getTicket(scope.ticketId).accountDeleted, true);
  assert.notEqual(second.getTicket(scope.ticketId).customerId, 'C-1001');
  assert.equal(second.getTicket('T-1002').accountDeleted, false);
  const db = new DatabaseSync(options.file, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT id FROM accounts WHERE id=?').get('C-1001'), undefined);
    assert.equal(db.prepare('SELECT id FROM accounts WHERE id=?').get('C-1002').id, 'C-1002');
  } finally {
    db.close();
  }
});

test('review tracing records settlement and sanitized failure metadata', async (t) => {
  const events = [];
  const desk = createHelpdesk({ ...settings, onReview: (e) => events.push(e) });
  t.after(() => desk.close());
  const approval = await desk.execute('request_refund', request, scope);
  assert.equal(events.length, 0);
  await desk.decide(approval.id, 'deny');
  await assert.rejects(desk.decide(approval.id, 'approve'), { code: 'decision_conflict' });
  assert.deepEqual(
    events.map((e) => [e.action, e.decision, e.status, e.ok, e.errorCode]),
    [
      ['refund', 'deny', 'denied', true, undefined],
      ['refund', 'approve', 'denied', false, 'decision_conflict'],
    ],
  );
  assert.equal(events[0].approvalId, approval.id);
  assert.equal(events[0].ticketId, scope.ticketId);
  assert.ok(events[0].durationMs >= 0);
  assert.ok(!JSON.stringify(events).includes(request.reason));
});
