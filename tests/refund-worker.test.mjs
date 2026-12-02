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
      await until(() => desk.queueSummary().outstanding === 0);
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
      await until(() => desk.queueSummary().outstanding === 0);
      assert.equal((await verify([id]))[0].requests, 1);
      assert.equal(db.prepare('SELECT attempts FROM refund_jobs').get().attempts, 1);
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
      assert.equal(desk.listApprovals()[0].status, 'processing');
      assert.equal(db.prepare('SELECT attempts FROM refund_jobs').get().attempts, 2);
      assert.equal(desk.getTicket('T-1001').notes.length, 0);
      replacement.release();
      await until(() => desk.queueSummary().outstanding === 0);
      assert.equal((await verify([id]))[0].requests, 2);
    },
    { leaseMs: 1200 },
  );
});
test('a failed enqueue rolls back the reviewer decision', async () => {
  await withRefundFixture(async ({ desk, db, propose }) => {
    const id = await propose('atomic handoff');
    db.exec(
      "CREATE TRIGGER refuse_job BEFORE INSERT ON refund_jobs BEGIN SELECT RAISE(ABORT,'disk failure fixture'); END;",
    );
    await assert.rejects(desk.decide(id, 'approve', { deferRefund: true }), /disk failure fixture/);
    assert.equal(desk.listApprovals()[0].status, 'pending');
    assert.equal(desk.queueSummary().outstanding, 0);
  });
});

test('a temporary provider outage schedules a delayed retry without another approval', async () => {
  await withRefundFixture(
    async ({ desk, worker, propose, approve, verify, db }) => {
      const id = await propose('temporary outage');
      await approve(id);
      (await worker()).start();
      await until(() => desk.refundJobs('T-1001')[0]?.lastError === 'provider_unavailable');
      const [job] = desk.refundJobs('T-1001');
      assert.equal(job.state, 'ready');
      assert.ok(job.dueAt >= job.createdAt + 1000);
      await until(() => desk.queueSummary().outstanding === 0);
      await verify([id]);
      assert.equal(db.prepare('SELECT attempts FROM refund_jobs').get().attempts, 2);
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
    assert.equal(desk.queueSummary().attention, 1);
    assert.equal(await desk.processRefund(), false);
    assert.equal(desk.listApprovals()[0].status, 'processing');
    assert.equal(desk.getTicket('T-1001').notes.length, 0);
    assert.equal(desk.queueSummary().retries, 7);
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
    await until(() => desk.queueSummary().outstanding === 0);
    await verify([id]);
    assert.equal(db.prepare('SELECT attempts FROM refund_jobs').get().attempts, 9);
  });
});

test('upgrade backfills only previously authorized refunds and preserves the original safety window', async () => {
  const { createHelpdesk } = await import('../src/helpdesk.ts');
  await withRefundFixture(async ({ file, db, propose, approve }) => {
    const old = await propose('legacy processing');
    await approve(old);
    await propose('awaiting review');
    // A pre-outbox database has approval records and no jobs table.
    db.exec('DROP TABLE refund_jobs');
    let writes = 0,
      reads = 0;
    const gateway = async () => {
      writes++;
      throw new Error('Unexpected create');
    };
    gateway.reconcile = async () => {
      reads++;
      return { id: 're_legacy', status: 'succeeded' };
    };
    const upgraded = createHelpdesk({
      file,
      agentToken: 'test',
      reviewerToken: 'review',
      refundGateway: gateway,
    });
    try {
      assert.equal(upgraded.queueSummary().outstanding, 1);
      assert.ok(upgraded.queueSummary().oldestAt > Date.now() - 60_000);
      await upgraded.processRefund();
      assert.equal(writes, 0);
      assert.equal(reads, 1);
      assert.equal(upgraded.queueSummary().outstanding, 0);
      assert.equal(upgraded.listApprovals().filter((x) => x.status === 'pending').length, 1);
    } finally {
      upgraded.close();
    }
  });
});

test('a stale demo approval can reconstruct its local receipt after restart', async () => {
  const { createHelpdesk } = await import('../src/helpdesk.ts');
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'counterdesk-stale-demo-'));
  const file = join(directory, 'demo.sqlite');
  const opts = { file, agentToken: 'agent', reviewerToken: 'reviewer' };
  let desk = createHelpdesk(opts);
  try {
    const { id } = await desk.execute(
      'request_refund',
      { orderId: 'O-1001', amountCents: 5, reason: 'Demo' },
      { ticketId: 'T-1001' },
    );
    await desk.decide(id, 'approve', { deferRefund: true });
    desk.close();
    const db = new DatabaseSync(file);
    try {
      const then = Date.now() - 86400_000;
      db.prepare(
        "UPDATE refund_jobs SET state='leased', lease='previous-owner', due_at=?, attempts=1, window_attempts=1 WHERE approval_id=?",
      ).run(then + 30000, id);
      db.prepare("UPDATE approvals SET data=json_set(data,'$.startedAt',?) WHERE id=?").run(then, id);
    } finally {
      db.close();
    }
    desk = createHelpdesk(opts);
    assert.equal(await desk.processRefund(), true);
    assert.equal(desk.listApprovals()[0].providerId, 'demo_' + id);
    assert.equal(desk.getTicket('T-1001').notes.length, 1);
    assert.equal(desk.queueSummary().outstanding, 0);
  } finally {
    desk.close();
    await rm(directory, { recursive: true, force: true });
  }
});
