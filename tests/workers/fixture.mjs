import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { initTelemetry } from '../../src/otel.ts';
import { createTraceStore } from '../../src/telemetry.ts';
import { createHelpdesk } from '../helpers.mjs';

export async function until(check, timeoutMs = 10000) {
  const deadline = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > deadline) throw new Error('Timed out waiting for queue state');
    await sleep(10);
  }
}
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}
export async function withRefundFixture(
  fn,
  { providerDelayMs = 0, transientFailures = 0, leaseMs = 500, pollMs = 10 } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'counterdesk-worker-'));
  const file = join(dir, 'desk.sqlite');
  const traceFile = join(dir, 'traces.sqlite');
  const traces = createTraceStore({ file: traceFile });
  const telemetry = initTelemetry({ processors: [traces.processor] });
  const payments = new DatabaseSync(join(dir, 'provider.sqlite'));
  payments.exec(
    'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE receipts(id TEXT PRIMARY KEY,cents INTEGER,intent TEXT,requests INTEGER)',
  );
  const provider = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { approvalId, amountCents, paymentIntent } = JSON.parse(body);
    await sleep(providerDelayMs);
    if (transientFailures > 0) {
      transientFailures--;
      res.writeHead(503).end();
      return;
    }
    const row = payments
      .prepare(
        `INSERT INTO receipts VALUES(?,?,?,1)
      ON CONFLICT(id) DO UPDATE SET requests=requests+1 RETURNING *`,
      )
      .get(approvalId, amountCents, paymentIntent);
    if (row.cents !== amountCents || row.intent !== paymentIntent) {
      res.writeHead(409).end();
      return;
    }
    res.end(JSON.stringify({ id: 'sim_' + approvalId, status: 'succeeded' }));
  });
  const providerUrl = await listen(provider);
  const desk = createHelpdesk({
    file,
    tracer: telemetry.tracer,
    agentToken: 'fixture-agent',
    reviewerToken: 'fixture-reviewer',
    refundGateway: async () => {
      throw new Error('Payment reached API process');
    },
  });
  const http = createServer((req, res) => {
    void desk.handle(req, res);
  });
  const base = await listen(http);
  const db = new DatabaseSync(file);
  const children = [];
  async function worker(pauseAt) {
    const child = fork(
      new URL('./fixture-process.mjs', import.meta.url),
      [JSON.stringify({ file, traceFile, providerUrl, leaseMs, pauseAt, pollMs })],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
    );
    children.push(child);
    const messages = new Set();
    child.on('message', (message) => messages.add(message));
    async function reached(stage) {
      await until(() => {
        if (child.exitCode !== null || child.signalCode) throw new Error('Worker exited before ' + stage);
        return messages.has(stage);
      });
    }
    await reached('ready');
    return {
      start: () => child.send('start'),
      release: () => child.send('resume'),
      reached,
      async kill() {
        const exit = once(child, 'exit');
        child.kill('SIGKILL');
        await exit;
      },
    };
  }
  const scope = { ticketId: 'T-1001' };
  async function propose(reason, amountCents = 1) {
    return (await desk.execute('request_refund', { orderId: 'O-1001', amountCents, reason }, scope)).id;
  }
  async function approve(id, decision = 'approve') {
    const res = await fetch(base + '/api/approvals/' + id, {
      method: 'POST',
      headers: { authorization: 'Bearer fixture-reviewer', 'content-type': 'application/json' },
      body: JSON.stringify({ decision }),
    });
    assert.equal(res.status, 202);
    assert.equal((await res.json()).status, 'processing');
  }
  async function verify(ids) {
    const rows = payments.prepare('SELECT * FROM receipts ORDER BY id').all();
    assert.deepEqual(
      rows.map((row) => row.id),
      [...ids].sort(),
    );
    assert.equal(
      rows.reduce((sum, row) => sum + row.cents, 0),
      ids.length,
    );
    assert.equal(
      (await desk.execute('lookup_order', { orderId: 'O-1001' }, scope)).refundedCents,
      ids.length,
    );
    const notes = desk.getTicket(scope.ticketId).notes;
    assert.equal(notes.length, ids.length);
    const approvals = desk.listApprovals(scope.ticketId);
    assert.equal(approvals.length, ids.length);
    for (const item of approvals) {
      assert.equal(item.status, 'approved');
      assert.equal(item.providerId, 'sim_' + item.id);
      assert.equal(notes.filter((note) => note.includes(item.providerId)).length, 1);
    }
    assert.equal(db.prepare("SELECT count(*) AS n FROM refund_jobs WHERE state='done'").get().n, ids.length);
    return rows;
  }
  try {
    return await fn({ desk, db, payments, worker, propose, approve, verify, base, file });
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode) return;
        const exit = once(child, 'exit');
        child.kill('SIGKILL');
        await exit;
      }),
    );
    for (const server of [provider, http]) {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
    desk.close();
    await telemetry.shutdown();
    traces.close();
    db.close();
    payments.close();
    await rm(dir, { recursive: true, force: true });
  }
}
