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
import { initTelemetry } from '../src/otel.ts';
import { traceRefundAttempt } from '../src/helpdesk-tracing.ts';
import { createTraceStore } from '../src/telemetry.ts';
import { createHelpdesk, createTestDatabase } from './helpers.mjs';

for (const workerMode of ['embedded', 'external'])
  test(
    workerMode + ' worker continues the request trace in the console and the OTLP collector',
    { timeout: 15000 },
    async (t) => {
      const dir = await mkdtemp(join(tmpdir(), 'counterdesk-external-trace-'));
      const database = await createTestDatabase();
      const batches = [];
      const services = new Set();
      const collector = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        for (const resource of JSON.parse(body).resourceSpans) {
          services.add(resource.resource.attributes.find((a) => a.key === 'service.name').value.stringValue);
          batches.push(...resource.scopeSpans.flatMap((scope) => scope.spans));
        }
        res.end('{}');
      });
      collector.listen(0, '127.0.0.1');
      await once(collector, 'listening');
      const env = {
        PATH: process.env.PATH,
        DATABASE_URL: database.baseUrl,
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
        await database.drop();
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
      // A traceparent such as the one the agent forwards through MCP. The refund steps must join it.
      const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
      const traceparent = '00-' + traceId + '-00f067aa0ba902b7-01';
      assert.equal((await post('/api/tools/lookup_order', { orderId: 'O-1001' }, agent)).status, 200);
      const res = await post(
        '/api/tools/request_refund',
        { orderId: 'O-1001', amountCents: 1, reason: 'sensitive-ticket-text' },
        { ...agent, traceparent },
      );
      assert.equal(res.status, 200);
      const { id } = await res.json();
      assert.equal(
        (await post('/api/approvals/' + id, { decision: 'approve' }, { cookie: session })).status,
        202,
      );
      if (workerMode === 'external') start('src/worker-main.ts');
      let trace;
      for (let i = 0; i < 300; i++) {
        trace = (await state()).traces.find((t) => t.traceId === traceId);
        if (
          trace?.spans.some(
            (s) => s.name === 'refund.attempt' && s.attributes['support.status'] === 'approved',
          ) &&
          batches.some((s) => s.traceId === traceId && s.name === 'refund.attempt')
        )
          break;
        await delay(30);
      }
      assert.ok(trace, 'the trace is visible in the explorer');
      const names = trace.spans.map((s) => s.name);
      for (const expected of [
        'POST /api/tools/request_refund',
        'helpdesk.review approve',
        'refund.attempt',
        'refund.claim',
        'refund.provider',
        'refund.settle',
      ])
        assert.ok(names.includes(expected), expected + ' in ' + names);
      const byName = (name) => trace.spans.find((s) => s.name === name);
      // One trace, correct parentage: request -> review -> attempt -> claim/provider/settle.
      assert.equal(byName('POST /api/tools/request_refund').parentSpanId, '00f067aa0ba902b7');
      assert.equal(
        byName('helpdesk.review approve').parentSpanId,
        byName('POST /api/tools/request_refund').spanId,
      );
      assert.equal(byName('refund.attempt').parentSpanId, byName('POST /api/tools/request_refund').spanId);
      for (const name of ['refund.claim', 'refund.provider', 'refund.settle'])
        assert.equal(byName(name).parentSpanId, byName('refund.attempt').spanId);
      assert.equal(byName('refund.provider').attributes['support.provider.status'], 'succeeded');
      const exported = batches.filter((s) => s.traceId === traceId);
      assert.ok(exported.some((s) => s.name === 'refund.attempt'));
      assert.ok(exported.some((s) => s.name === 'POST /api/tools/request_refund'));
      assert.deepEqual([...services], ['counterdesk']);
      assert.ok(!JSON.stringify([exported, trace]).includes('sensitive-ticket-text'));
    },
  );

function telemetryFor(file) {
  const traces = createTraceStore({ file });
  return { traces, telemetry: initTelemetry({ processors: [traces.processor] }) };
}

test('an expired lease retains its durable claim after reopening the worker trace store', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'counterdesk-orphan-trace-'));
  const file = join(dir, 'traces.sqlite');
  const startedAt = Date.now() - 10000;
  try {
    const writer = telemetryFor(file);
    // The worker claims the job and is killed: the attempt span is never ended.
    traceRefundAttempt(writer.telemetry.tracer, {
      ticketId: 'T-1001',
      approvalId: 'example',
      attempt: 3,
      startedAt,
      leaseExpiresAt: startedAt + 100,
    });
    await writer.telemetry.shutdown();
    writer.traces.close();
    const reader = createTraceStore({ file });
    const [trace] = reader.list('T-1001');
    assert.equal(trace.status, 'lease_expired');
    assert.equal(trace.spans[0].attributes['support.approval.id'], 'example');
    assert.equal(trace.spans.at(-1).attributes['error.type'], 'outcome_unconfirmed');
    reader.close();
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test('a failed gateway and a late receipt expose retry and fencing outcomes', async () => {
  const { traces, telemetry } = telemetryFor(':memory:');
  let deliver;
  let fail = true;
  const desk = await createHelpdesk({
    agentToken: 'agent',
    reviewerToken: 'reviewer',
    leaseMs: 20,
    tracer: telemetry.tracer,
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
    for (let i = 0; i < 200 && traces.list()[0].status !== 'running'; i++) await delay(10);
    assert.equal(traces.list()[0].status, 'running');
    await delay(40);
    deliver({ id: 'receipt', status: 'succeeded' });
    await slow;
    assert.equal(traces.list()[0].status, 'fenced');
    assert.ok(!JSON.stringify(traces.list()).includes('secret provider payload'));
  } finally {
    await desk.close();
    await telemetry.shutdown();
    traces.close();
  }
});

test('trace failures at claim and settlement preserve committed refunds and bound warnings', async (t) => {
  let mode = 'start';
  let providerCalls = 0;
  const crash = () => {
    throw new Error('sensitive-hook-error');
  };
  const warnings = t.mock.method(process, 'emitWarning', () => {});
  const span = (name) => ({
    spanContext: () => ({ traceId: '0'.repeat(31) + '1', spanId: '0'.repeat(15) + '1', traceFlags: 1 }),
    setAttribute() {},
    setStatus() {},
    end: name === 'refund.settle' ? crash : () => {},
  });
  const tracer = {
    startSpan(name) {
      if (mode === 'start') crash();
      return span(name);
    },
  };
  const desk = await createHelpdesk({
    agentToken: 'agent',
    reviewerToken: 'reviewer',
    tracer,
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
    assert.equal((await desk.queueSummary()).outstanding, 0);
    const order = await desk.execute('lookup_order', { orderId: 'O-1001' }, { ticketId: 'T-1001' });
    assert.equal(order.refundedCents, 2);
    assert.equal((await desk.getTicket('T-1001')).notes.length, 2);
    assert.equal(providerCalls, 2);
    assert.equal(warnings.mock.calls.length, 1);
    assert.deepEqual(warnings.mock.calls[0].arguments, [
      'Could not record refund worker telemetry.',
      { code: 'REFUND_TRACE_UNAVAILABLE' },
    ]);
  } finally {
    await desk.close();
  }
});
