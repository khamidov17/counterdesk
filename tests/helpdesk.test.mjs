import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { stripeTestGateway } from '../src/helpdesk.ts';
import { initTelemetry } from '../src/otel.ts';
import { createTraceStore } from '../src/telemetry.ts';
import { createHelpdesk } from './helpers.mjs';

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
      metadata: { approval_id: calls[0][1].body.get('metadata[approval_id]') },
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

test('a stale Stripe refund is found across pages after restart and settled once', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const dir = mkdtempSync(join(tmpdir(), 'desk-stripe-reconcile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = {
    ...settings,
    file: join(dir, 'helpdesk.db'),
    stripeTestKey: 'sk_test_mock',
    stripePaymentIntent: 'pi_demo',
  };
  let desk = createHelpdesk(options);
  const approval = await desk.execute('request_refund', request, scope);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    calls.push([init.method, pathname, searchParams.get('starting_after')]);
    if (init.method === 'POST') throw Error('Response lost after refund creation');
    assert.equal(init.headers['Idempotency-Key'], undefined);
    const receipt = {
      id: 're_exact',
      payment_intent: 'pi_demo',
      metadata: { approval_id: approval.id },
      amount: 1200,
      currency: 'usd',
      status: 'pending',
    };
    if (pathname === '/v1/refunds/re_exact') return Response.json({ ...receipt, status: 'succeeded' });
    assert.equal(searchParams.get('payment_intent'), 'pi_demo');
    assert.equal(searchParams.get('limit'), '100');
    const cursor = searchParams.get('starting_after');
    if (!cursor)
      return Response.json({
        has_more: true,
        data: [{ ...receipt, id: 're_other', metadata: { approval_id: 'unrelated' } }],
      });
    assert.equal(cursor, 're_other');
    return Response.json({ has_more: false, data: [receipt] });
  });
  await assert.rejects(desk.decide(approval.id, 'approve'), { code: 'provider_unavailable' });
  desk.close();
  now += 24 * 3600_000;
  desk = createHelpdesk(options);
  t.after(() => desk.close());
  const pending = await desk.decide(approval.id, 'approve');
  assert.equal(pending.status, 'processing');
  assert.equal(pending.providerId, 're_exact');
  assert.equal((await desk.execute('lookup_order', { orderId: request.orderId }, scope)).refundedCents, 0);
  assert.equal((await desk.decide(approval.id, 'approve')).status, 'approved');
  assert.equal((await desk.decide(approval.id, 'approve')).status, 'approved');
  assert.equal((await desk.execute('lookup_order', { orderId: request.orderId }, scope)).refundedCents, 1200);
  assert.equal(desk.getTicket(scope.ticketId).notes.length, 1);
  assert.deepEqual(calls, [
    ['POST', '/v1/refunds', null],
    ['GET', '/v1/refunds', null],
    ['GET', '/v1/refunds', 're_other'],
    ['GET', '/v1/refunds/re_exact', null],
  ]);
});

test('unmatched, conflicting and incomplete Stripe history keeps the stale refund reserved', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const desk = createHelpdesk({ ...settings, stripeTestKey: 'sk_test_mock', stripePaymentIntent: 'pi_demo' });
  t.after(() => desk.close());
  const approval = await desk.execute('request_refund', request, scope);
  const exact = {
    id: 're_exact',
    payment_intent: 'pi_demo',
    metadata: { approval_id: approval.id },
    amount: 1200,
    currency: 'usd',
    status: 'succeeded',
  };
  let creates = 0;
  let pages = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init.method === 'POST') {
      creates++;
      throw Error('Response lost');
    }
    return Response.json(pages.shift());
  });
  await assert.rejects(desk.decide(approval.id, 'approve'), { code: 'provider_unavailable' });
  now += 23 * 3600_000;
  for (const [expected, responsePages] of [
    [
      'reconciliation_required',
      [{ data: [{ ...exact, metadata: { approval_id: 'another-approval' } }], has_more: false }],
    ],
    ['provider_error', [{ data: [{ ...exact, payment_intent: 'pi_other' }], has_more: false }]],
    ['provider_error', [{ data: [{ ...exact, amount: 100 }], has_more: false }]],
    ['provider_error', [{ data: [{ ...exact, currency: 'eur' }], has_more: false }]],
    [
      'reconciliation_required',
      [
        { data: [exact], has_more: true },
        { data: [{ ...exact, id: 're_duplicate' }], has_more: false },
      ],
    ],
    [
      'provider_error',
      [
        { data: [exact], has_more: true },
        { data: [], has_more: true },
      ],
    ],
  ]) {
    pages = responsePages;
    await assert.rejects(desk.decide(approval.id, 'approve'), { code: expected });
    assert.equal(pages.length, 0);
    assert.equal(desk.listApprovals()[0].status, 'processing');
    assert.equal(desk.listApprovals()[0].providerId, undefined);
    assert.equal((await desk.execute('lookup_order', { orderId: request.orderId }, scope)).refundedCents, 0);
    await assert.rejects(desk.execute('request_refund', { ...request, amountCents: 4900 }, scope), {
      code: 'insufficient_balance',
    });
  }
  assert.equal(creates, 1);
  assert.equal(desk.getTicket(scope.ticketId).notes.length, 0);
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
  const traces = createTraceStore({ file: ':memory:' });
  const telemetry = initTelemetry({ processors: [traces.processor] });
  const desk = createHelpdesk({ ...settings, tracer: telemetry.tracer });
  t.after(async () => {
    desk.close();
    await telemetry.shutdown();
    traces.close();
  });
  const approval = await desk.execute('request_refund', request, scope);
  await desk.decide(approval.id, 'deny');
  await assert.rejects(desk.decide(approval.id, 'approve'), { code: 'decision_conflict' });
  const reviews = traces
    .list()
    .flatMap((trace) => trace.spans)
    .filter((span) => span.name.startsWith('helpdesk.review'))
    .sort((a, b) => a.startTime - b.startTime);
  assert.deepEqual(
    reviews.map((e) => [e.name, e.attributes['support.status'], e.status, e.attributes['error.type']]),
    [
      ['helpdesk.review deny', 'denied', 'unset', undefined],
      ['helpdesk.review approve', 'denied', 'error', 'decision_conflict'],
    ],
  );
  assert.equal(reviews[0].attributes['support.approval.id'], approval.id);
  assert.equal(reviews[0].attributes['support.ticket.id'], scope.ticketId);
  assert.ok(reviews[0].endTime >= reviews[0].startTime);
  assert.ok(!JSON.stringify(reviews).includes(request.reason));
});
