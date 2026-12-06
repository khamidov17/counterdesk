import test from 'node:test';
import assert from 'node:assert/strict';
import { until, withRefundFixture } from './workers/fixture.mjs';

for (const stage of ['before-send', 'after-receipt']) {
  test('recovers an approved refund after SIGKILL at ' + stage, async () => {
    await withRefundFixture(async ({ worker, propose, approve, verify, desk, payments }) => {
      const id = await propose(stage);
      await approve(id);
      const first = await worker(stage);
      first.start();
      await first.reached(stage);
      assert.equal(
        payments.prepare('SELECT count(*) AS n FROM receipts').get().n,
        stage === 'after-receipt' ? 1 : 0,
      );
      await first.kill();
      const next = await worker();
      next.start();
      await until(async () => (await desk.queueSummary()).outstanding === 0);
      const [receipt] = await verify([id]);
      assert.equal(receipt.requests, stage === 'after-receipt' ? 2 : 1);
    });
  });
}
test('two worker processes racing for one refund acquire one lease', async () => {
  await withRefundFixture(
    async ({ worker, propose, approve, verify, desk, db }) => {
      const workers = await Promise.all([worker(), worker()]);
      const id = await propose('simultaneous claims');
      await approve(id);
      workers.forEach((w) => w.start());
      await until(async () => (await desk.queueSummary()).outstanding === 0);
      assert.equal((await verify([id]))[0].requests, 1);
      assert.equal((await db.query('SELECT attempts FROM refund_jobs')).rows[0].attempts, 1);
    },
    { providerDelayMs: 50, leaseMs: 2000 },
  );
});
test('an expired owner cannot settle while a replacement owns the lease', async () => {
  await withRefundFixture(
    async ({ worker, propose, approve, desk, verify, db }) => {
      const old = await worker('after-receipt');
      const replacement = await worker('after-receipt');
      const id = await propose('lease fencing');
      await approve(id);
      old.start();
      await old.reached('after-receipt');
      replacement.start();
      await replacement.reached('after-receipt');
      old.release();
      // A worker that lost the lease must not touch the balance, note, or job.
      await old.reached('attempt-returned');
      assert.equal((await desk.listApprovals())[0].status, 'processing');
      assert.equal((await db.query('SELECT attempts FROM refund_jobs')).rows[0].attempts, 2);
      assert.equal((await desk.getTicket('T-1001')).notes.length, 0);
      replacement.release();
      await until(async () => (await desk.queueSummary()).outstanding === 0);
      assert.equal((await verify([id]))[0].requests, 2);
    },
    { leaseMs: 1200 },
  );
});
test('a failed enqueue rolls back the reviewer decision', async () => {
  await withRefundFixture(async ({ desk, db, propose }) => {
    const id = await propose('atomic handoff');
    await db.query(`CREATE FUNCTION refuse_job() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'disk failure fixture'; END $$`);
    await db.query(
      'CREATE TRIGGER refuse_job BEFORE INSERT ON refund_jobs FOR EACH ROW EXECUTE FUNCTION refuse_job()',
    );
    await assert.rejects(desk.decide(id, 'approve', { deferRefund: true }), /disk failure fixture/);
    assert.equal((await desk.listApprovals())[0].status, 'pending');
    assert.equal((await desk.queueSummary()).outstanding, 0);
  });
});

test('a temporary provider outage schedules a delayed retry without another approval', async () => {
  await withRefundFixture(
    async ({ desk, worker, propose, approve, verify, db }) => {
      const id = await propose('temporary outage');
      await approve(id);
      (await worker()).start();
      await until(async () => (await desk.refundJobs('T-1001'))[0]?.lastError === 'provider_unavailable');
      const [job] = await desk.refundJobs('T-1001');
      assert.equal(job.state, 'ready');
      assert.ok(job.dueAt >= job.createdAt + 1000);
      await until(async () => (await desk.queueSummary()).outstanding === 0);
      await verify([id]);
      assert.equal((await db.query('SELECT attempts FROM refund_jobs')).rows[0].attempts, 2);
    },
    { transientFailures: 1 },
  );
});

test('retry exhaustion reserves the money until an authenticated reviewer resumes the same job', async (t) => {
  await withRefundFixture(async ({ db, desk, base, worker, propose, approve, verify }) => {
    const id = await propose('provider unavailable');
    await approve(id);
    let now = Date.now();
    const clock = t.mock.method(Date, 'now', () => now);
    for (let i = 0; i < 8; i++) {
      await desk.processRefund();
      now += 65000;
    }
    assert.equal((await desk.queueSummary()).attention, 1);
    assert.equal(await desk.processRefund(), false);
    assert.equal((await desk.listApprovals())[0].status, 'processing');
    assert.equal((await desk.getTicket('T-1001')).notes.length, 0);
    assert.equal((await desk.queueSummary()).retries, 7);
    const response = await fetch(base + '/api/approvals/' + id, {
      method: 'POST',
      headers: {
        authorization: 'Bearer fixture-agent',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ decision: 'retry' }),
    });
    assert.equal(response.status, 401);
    clock.mock.restore();
    await approve(id, 'retry');
    (await worker()).start();
    await until(async () => (await desk.queueSummary()).outstanding === 0);
    await verify([id]);
    assert.equal((await db.query('SELECT attempts FROM refund_jobs')).rows[0].attempts, 9);
  });
});

test('a stale demo approval can reconstruct its local receipt after restart', async () => {
  const { createHelpdesk, createTestDatabase } = await import('./helpers.mjs');
  const database = await createTestDatabase();
  const opts = { database, agentToken: 'agent', reviewerToken: 'reviewer' };
  let desk = await createHelpdesk(opts);
  try {
    const { id } = await desk.execute(
      'request_refund',
      { orderId: 'O-1001', amountCents: 5, reason: 'Demo' },
      { ticketId: 'T-1001' },
    );
    await desk.decide(id, 'approve', { deferRefund: true });
    await desk.close();
    const then = Date.now() - 86400_000;
    await database.query(
      "UPDATE refund_jobs SET state='leased', lease='previous-owner', due_at=$1, attempts=1, window_attempts=1 WHERE approval_id=$2",
      [then + 30000, id],
    );
    await database.query(
      "UPDATE approvals SET data=jsonb_set(data,'{startedAt}',to_jsonb($1::bigint)) WHERE id=$2",
      [then, id],
    );
    desk = await createHelpdesk(opts);
    assert.equal(await desk.processRefund(), true);
    assert.equal((await desk.listApprovals())[0].providerId, 'demo_' + id);
    assert.equal((await desk.getTicket('T-1001')).notes.length, 1);
    assert.equal((await desk.queueSummary()).outstanding, 0);
  } finally {
    await desk.close();
    await database.drop();
  }
});
