import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createTraceStore } from '../src/telemetry.ts';
import { createHelpdesk } from './helpers.mjs';

for (const workerMode of ['embedded', 'external'])
  test(
    workerMode + ' worker makes a correlated attempt visible through the console and its OTLP exporter',
    { timeout: 15000 },
    async (t) => {
      const dir = await mkdtemp(join(tmpdir(), 'counterdesk-external-trace-'));
      const batches = [];
      const collector = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        batches.push(JSON.parse(body).resourceSpans[0].scopeSpans[0].spans);
        res.end('{}');
      });
      collector.listen(0, '127.0.0.1');
      await once(collector, 'listening');
      const env = {
        PATH: process.env.PATH,
        PORT: '0',
        DATA_DIR: dir,
        REFUND_WORKER_MODE: workerMode,
        HELPDESK_AGENT_TOKEN: 'worker-test-only',
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://127.0.0.1:' + collector.address().port,
      };
      const children = [];
      function start(script) {
        const child = spawn(process.execPath, [script], { env, stdio: ['ignore', 'pipe', 'inherit'] });
        children.push(child);
        return child;
      }
      t.after(async () => {
        for (const child of children.reverse()) {
          if (child.exitCode === null && !child.signalCode) {
            const done = once(child, 'exit');
            child.kill();
            await done;
          }
        }
        const done = once(collector, 'close');
        collector.close();
        collector.closeAllConnections();
        await done;
        await rm(dir, { force: true, recursive: true });
      });
      const api = start('src/server.ts');
      let origin;
      for await (const line of createInterface({ input: api.stdout })) {
        origin = line.match(/ready at (http:\/\/\S+)/)?.[1];
        if (origin) break;
      }
      assert.ok(origin);
      const post = (url, data, headers) =>
        fetch(origin + url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(data),
        });
      const state = async () => (await fetch(origin + '/api/console')).json();
      const session = (await fetch(origin + '/')).headers.getSetCookie()[0].split(';')[0];
      const agent = { authorization: 'Bearer ' + env.HELPDESK_AGENT_TOKEN, 'x-ticket-id': 'T-1001' };
      assert.equal((await post('/api/tools/lookup_order', { orderId: 'O-1001' }, agent)).status, 200);
      const res = await post(
        '/api/tools/request_refund',
        { orderId: 'O-1001', amountCents: 1, reason: 'sensitive-ticket-text' },
        { authorization: 'Bearer ' + env.HELPDESK_AGENT_TOKEN, 'x-ticket-id': 'T-1001' },
      );
      assert.equal(res.status, 200);
      const { id } = await res.json();
      assert.equal(
        (await post('/api/approvals/' + id, { decision: 'approve' }, { cookie: session })).status,
        202,
      );
      if (workerMode === 'external') start('src/worker-main.ts');
      let traces;
      for (let i = 0; i < 200; i++) {
        traces = (await state()).traces.filter((trace) => trace.name === 'Refund worker attempt');
        if (
          traces[0]?.status === 'approved' &&
          batches.some((batch) => batch[0].traceId === traces[0].traceId)
        )
          break;
        await delay(30);
      }
      assert.equal(traces.length, 1);
      const [trace] = traces;
      assert.equal(trace.ticketId, 'T-1001');
      assert.equal(trace.status, 'approved');
      assert.deepEqual(
        trace.spans.map((s) => s.name),
        ['refund.claim', 'refund.provider', 'refund.settle'],
      );
      for (const span of trace.spans) {
        assert.equal(span.attributes['support.approval.id'], id);
        assert.equal(span.attributes['support.attempt'], 1);
      }
      assert.equal(trace.spans[1].attributes['support.provider.status'], 'succeeded');
      const exports = batches.filter((batch) => batch[0].traceId === trace.traceId);
      assert.equal(exports.length, 1);
      assert.equal(exports[0].length, 4);
      assert.ok(!JSON.stringify(exports).includes('sensitive-ticket-text'));
    },
  );

test('an expired lease retains its durable claim after reopening the worker trace store', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'counterdesk-orphan-trace-'));
  const file = join(dir, 'traces.sqlite');
  const startedAt = Date.now() - 10000;
  try {
    const writer = createTraceStore({ file, writerOnly: true });
    writer.onRefundAttempt({
      ticketId: 'T-1001',
      approvalId: 'example',
      attempt: 3,
      startedAt,
      leaseExpiresAt: startedAt + 100,
    });
    await writer.close();
    const reader = createTraceStore({ file });
    const [trace] = reader.list('T-1001');
    assert.equal(trace.status, 'lease_expired');
    assert.equal(trace.spans[0].attributes['support.approval.id'], 'example');
    assert.equal(trace.spans.at(-1).attributes['error.type'], 'outcome_unconfirmed');
    await reader.close();
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test('a failed gateway and a late receipt expose retry and fencing outcomes', async () => {
  const traces = createTraceStore({ file: ':memory:' });
  let deliver;
  let fail = true;
  const desk = createHelpdesk({
    file: ':memory:',
    agentToken: 'agent',
    reviewerToken: 'reviewer',
    leaseMs: 20,
    onRefundAttempt: traces.onRefundAttempt,
    refundGateway: async () => {
      if (fail) throw new Error('secret provider payload');
      return new Promise((resolve) => {
        deliver = resolve;
      });
    },
  });
  try {
    const request = () =>
      desk.execute(
        'request_refund',
        { orderId: 'O-1001', amountCents: 1, reason: 'sensitive' },
        { ticketId: 'T-1001' },
      );
    const { id } = await request();
    await desk.decide(id, 'approve', { deferRefund: true });
    await desk.processRefund();
    assert.equal(traces.list()[0].status, 'retry_scheduled');
    fail = false;
    const second = await desk.execute(
      'request_refund',
      { orderId: 'O-1001', amountCents: 2, reason: 'another' },
      { ticketId: 'T-1001' },
    );
    await desk.decide(second.id, 'approve', { deferRefund: true });
    const slow = desk.processRefund();
    assert.equal(traces.list()[0].status, 'running');
    await delay(40);
    deliver({ id: 'receipt', status: 'succeeded' });
    await slow;
    assert.equal(traces.list()[0].status, 'fenced');
    assert.ok(!JSON.stringify(traces.list()).includes('secret provider payload'));
  } finally {
    desk.close();
    await traces.close();
  }
});

test('overlapping console exporters lease each pending record once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'counterdesk-export-leases-'));
  const file = join(dir, 'traces.sqlite');
  const sent = [];
  const collector = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    sent.push(JSON.parse(body).resourceSpans[0].scopeSpans[0].spans[0].traceId);
    await delay(50);
    res.end('{}');
  });
  collector.listen(0, '127.0.0.1');
  await once(collector, 'listening');
  const endpoint = 'http://127.0.0.1:' + collector.address().port;
  try {
    const writer = createTraceStore({ file, writerOnly: true });
    const trace = writer.begin({ conversationId: 'T-1001' });
    trace.end();
    await writer.close();
    const one = createTraceStore({ file, endpoint }),
      two = createTraceStore({ file, endpoint });
    try {
      await Promise.all([one.flush(), two.flush()]);
      assert.deepEqual(sent, [trace.traceId]);
    } finally {
      await Promise.all([one.close(), two.close()]);
    }
  } finally {
    const done = once(collector, 'close');
    collector.close();
    collector.closeAllConnections();
    await done;
    await rm(dir, { force: true, recursive: true });
  }
});

test('trace failures at claim and settlement preserve committed refunds and bound warnings', async (t) => {
  let mode = 'start';
  let providerCalls = 0;
  const crash = () => {
    throw new Error('sensitive-hook-error');
  };
  const warnings = t.mock.method(process, 'emitWarning', () => {});
  const desk = createHelpdesk({
    file: ':memory:',
    agentToken: 'agent',
    reviewerToken: 'reviewer',
    onRefundAttempt() {
      if (mode === 'start') crash();
      return crash;
    },
    refundGateway: async ({ approvalId }) => {
      providerCalls++;
      return { id: 'receipt_' + approvalId, status: 'succeeded' };
    },
  });
  try {
    for (mode of ['start', 'finish']) {
      const { id } = await desk.execute(
        'request_refund',
        { orderId: 'O-1001', amountCents: 1, reason: mode },
        { ticketId: 'T-1001' },
      );
      assert.equal((await desk.decide(id, 'approve')).status, 'approved');
    }
    assert.equal(await desk.processRefund(), false);
    assert.equal(desk.queueSummary().outstanding, 0);
    const order = await desk.execute('lookup_order', { orderId: 'O-1001' }, { ticketId: 'T-1001' });
    assert.equal(order.refundedCents, 2);
    assert.equal(desk.getTicket('T-1001').notes.length, 2);
    assert.equal(providerCalls, 2);
    assert.equal(warnings.mock.calls.length, 1);
    assert.deepEqual(warnings.mock.calls[0].arguments, [
      'Could not record refund worker telemetry.',
      { code: 'REFUND_TRACE_UNAVAILABLE' },
    ]);
  } finally {
    desk.close();
  }
});
