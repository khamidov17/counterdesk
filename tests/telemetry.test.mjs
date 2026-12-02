import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createTraceStore } from '../src/telemetry.ts';

const sample = (name, attributes) => ({ name, startTime: Date.now(), endTime: Date.now(), attributes });

test('completed spans and usage survive restarts, with per-conversation retrieval', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'support-traces-'));
  const file = join(dir, 'traces.sqlite');
  try {
    const first = createTraceStore({ file });
    const trace = first.begin({ conversationId: 'a', ticketId: 'T-1001' });
    trace.onEvent(
      sample('gen_ai.chat', {
        'gen_ai.usage.input_tokens': 9,
        'gen_ai.usage.output_tokens': 3,
        'support.cost_usd': 0.001,
        'support.reserved_usd': 0.01,
      }),
    );
    trace.onEvent(sample('mcp.call_tool', { 'gen_ai.tool.name': 'lookup_order' }));
    assert.equal(first.get(trace.traceId).status, 'running');
    assert.equal(first.get(trace.traceId).spans.length, 2);
    const final = trace.end({ status: 'completed' });
    assert.equal(trace.end({ status: 'failed' }).status, 'completed');
    assert.throws(() => trace.onEvent(sample('late', {})));
    assert.deepEqual(final.usage, { inputTokens: 9, outputTokens: 3, costUsd: 0.001, reservedUsd: 0.01 });
    first.begin({ conversationId: 'b' }).end();
    await first.close();

    const reopened = createTraceStore({ file });
    assert.deepEqual(reopened.list('a'), [final]);
    assert.equal(reopened.list().length, 2);
    assert.equal(reopened.get('unknown'), undefined);
    await reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OTLP exports valid IDs, parentage, typed values, and retries unacknowledged batches', async (t) => {
  let failure = true;
  const payloads = [];
  const receiver = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/traces');
    assert.equal(req.headers['content-type'], 'application/json');
    let body = '';
    for await (const chunk of req) body += chunk;
    payloads.push(JSON.parse(body));
    res.writeHead(failure ? 503 : 200, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => receiver.close(resolve)));
  const endpoint = `http://127.0.0.1:${receiver.address().port}/v1/traces`;
  const store = createTraceStore({ file: ':memory:', endpoint });
  const trace = store.begin({ conversationId: 'export' });
  trace.onEvent(sample('mcp.call_tool', { 'error.type': 'timeout', 'support.attempt': 2 }));
  const saved = trace.end({ status: 'failed' });
  await assert.rejects(store.flush(), /503/);
  assert.equal(store.get(saved.traceId).spans.length, 1);
  failure = false;
  await store.flush();
  const count = payloads.length;
  await store.flush();
  assert.equal(payloads.length, count);
  const [root, child] = payloads.at(-1).resourceSpans[0].scopeSpans[0].spans;
  assert.match(root.traceId, /^[0-9a-f]{32}$/);
  assert.match(root.spanId, /^[0-9a-f]{16}$/);
  assert.equal(child.traceId, root.traceId);
  assert.equal(child.parentSpanId, root.spanId);
  assert.equal(root.status.code, 2);
  assert.equal(child.status.code, 2);
  assert.equal(child.startTimeUnixNano, String(BigInt(saved.spans[0].startTime) * 1000000n));
  assert.deepEqual(child.attributes.find((a) => a.key === 'support.attempt').value, { intValue: '2' });
  await store.close();
});

test(
  'upstream Collector decodes exported parent and child spans',
  {
    skip: !process.env.OTELCOL_BIN,
    timeout: 15000,
  },
  async (t) => {
    const { spawn } = await import('node:child_process');
    const { once } = await import('node:events');
    const { writeFileSync } = await import('node:fs');
    const { setTimeout: delay } = await import('node:timers/promises');
    const dir = mkdtempSync(join(tmpdir(), 'support-otelcol-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const socket = createServer();
    await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
    const port = socket.address().port;
    await new Promise((resolve) => socket.close(resolve));
    const config = join(dir, 'collector.yaml');
    writeFileSync(
      config,
      `receivers:
  otlp:
    protocols:
      http:
        endpoint: 127.0.0.1:${port}
exporters:
  debug:
    verbosity: detailed
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [debug]
`,
    );
    const child = spawn(process.env.OTELCOL_BIN, ['--config', config], { stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stderr.on('data', (chunk) => {
      log += chunk;
    });
    child.stdout.on('data', (chunk) => {
      log += chunk;
    });
    const done = once(child, 'exit');
    t.after(async () => {
      child.kill();
      await done;
    });
    async function waitFor(phrase) {
      for (let i = 0; i < 100; i++) {
        if (log.includes(phrase)) return;
        if (child.exitCode !== null) break;
        await delay(50);
      }
      assert.fail(`Missing collector output '${phrase}': ${log}`);
    }
    await waitFor('Everything is ready');
    const store = createTraceStore({ file: ':memory:', endpoint: `http://127.0.0.1:${port}/v1/traces` });
    const run = store.begin({ conversationId: 'collector-smoke-test', ticketId: 'T-1001' });
    run.onEvent(sample('gen_ai.chat', { 'gen_ai.usage.input_tokens': 12, 'support.cost_usd': 0.001 }));
    const record = run.end();
    await store.close();
    await waitFor('Double(0.001)');
    assert.ok(log.includes('gen_ai.usage.input_tokens: Int(12)'));
    assert.equal(log.split(record.traceId).length - 1, 2);
    assert.ok(log.includes(record.rootSpanId));
    assert.ok(log.includes(record.spans[0].spanId));
  },
);
