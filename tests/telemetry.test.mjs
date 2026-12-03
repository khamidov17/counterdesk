import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { contextFromTraceparent, contextOf, formatTraceparent, initTelemetry } from '../src/otel.ts';
import { createTraceStore } from '../src/telemetry.ts';

test('SDK spans from separate processes share one trace in the explorer store and survive restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'support-traces-'));
  const file = join(dir, 'traces.sqlite');
  try {
    const first = createTraceStore({ file });
    const a = initTelemetry({ processors: [first.processor] });
    const root = a.tracer.startSpan('invoke_agent counterdesk-support', {
      attributes: { 'support.conversation.id': 'a', 'support.ticket.id': 'T-1001' },
    });
    const chat = a.tracer.startSpan(
      'chat haiku',
      {
        attributes: {
          'gen_ai.operation.name': 'chat',
          'gen_ai.usage.input_tokens': 9,
          'gen_ai.usage.output_tokens': 3,
          'support.cost_usd': 0.001,
          'support.reserved_usd': 0.01,
          'support.conversation.id': 'a',
        },
      },
      contextOf(root),
    );
    chat.end();
    assert.equal(first.list('a')[0].status, 'running');
    // A second "process" continues the trace from the traceparent alone.
    const b = createTraceStore({ file });
    const worker = initTelemetry({ processors: [b.processor], role: 'refund-worker' });
    const parent = contextFromTraceparent(formatTraceparent(root.spanContext()));
    worker.tracer
      .startSpan('refund.attempt', { attributes: { 'support.conversation.id': 'a' } }, parent)
      .end();
    root.setAttribute('support.status', 'approval_required');
    root.end();
    const [record] = first.list('a');
    assert.equal(record.traceId, root.spanContext().traceId);
    assert.equal(record.status, 'approval_required');
    assert.deepEqual(record.usage, { inputTokens: 9, outputTokens: 3, costUsd: 0.001, reservedUsd: 0.01 });
    assert.deepEqual(record.spans.map((s) => s.name).sort(), [
      'chat haiku',
      'invoke_agent counterdesk-support',
      'refund.attempt',
    ]);
    assert.equal(
      record.spans.find((s) => s.name === 'refund.attempt').parentSpanId,
      root.spanContext().spanId,
    );
    await a.shutdown();
    await worker.shutdown();
    first.close();
    b.close();

    const reopened = createTraceStore({ file });
    assert.equal(reopened.list('a').length, 1);
    assert.equal(reopened.list('other').length, 0);
    assert.equal(reopened.get('unknown'), undefined);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OTLP export carries service.name, GenAI attributes, parentage and typed values', async (t) => {
  const spans = [];
  let resource;
  const receiver = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/traces');
    assert.equal(req.headers['content-type'], 'application/json');
    let body = '';
    for await (const chunk of req) body += chunk;
    for (const r of JSON.parse(body).resourceSpans) {
      resource = r.resource;
      spans.push(...r.scopeSpans.flatMap((scope) => scope.spans));
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => receiver.close(resolve)));
  const telemetry = initTelemetry({ endpoint: `http://127.0.0.1:${receiver.address().port}/v1/traces` });
  const root = telemetry.tracer.startSpan('invoke_agent counterdesk-support');
  const chat = telemetry.tracer.startSpan(
    'chat claude-haiku-4-5',
    {
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.system': 'anthropic',
        'gen_ai.request.model': 'claude-haiku-4-5',
        'gen_ai.usage.input_tokens': 120,
        'gen_ai.response.finish_reasons': ['tool_use'],
        'support.cost_usd': 0.0004,
      },
    },
    contextOf(root),
  );
  chat.end();
  root.end();
  await telemetry.shutdown();
  assert.equal(resource.attributes.find((a) => a.key === 'service.name').value.stringValue, 'counterdesk');
  const sent = spans.find((s) => s.name === 'chat claude-haiku-4-5');
  assert.match(sent.traceId, /^[0-9a-f]{32}$/);
  assert.equal(sent.parentSpanId, spans.find((s) => s.name === 'invoke_agent counterdesk-support').spanId);
  const value = (key) => sent.attributes.find((a) => a.key === key).value;
  assert.deepEqual(value('gen_ai.usage.input_tokens'), { intValue: 120 });
  assert.deepEqual(value('support.cost_usd'), { doubleValue: 0.0004 });
  assert.deepEqual(value('gen_ai.system'), { stringValue: 'anthropic' });
  assert.deepEqual(value('gen_ai.response.finish_reasons').arrayValue.values, [{ stringValue: 'tool_use' }]);
});

test('traceparent helpers round-trip and reject malformed headers', () => {
  const header = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const context = contextFromTraceparent(header);
  assert.ok(context);
  const telemetry = initTelemetry({});
  const span = telemetry.tracer.startSpan('x', {}, context);
  assert.equal(span.spanContext().traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  assert.equal(formatTraceparent(span.spanContext()).slice(0, 36), header.slice(0, 36));
  for (const bad of [undefined, 'nope', '00-' + '0'.repeat(32) + '-00f067aa0ba902b7-01', header + '-extra'])
    assert.equal(contextFromTraceparent(bad), undefined);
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
    const telemetry = initTelemetry({ endpoint: `http://127.0.0.1:${port}/v1/traces` });
    const root = telemetry.tracer.startSpan('invoke_agent counterdesk-support');
    const chat = telemetry.tracer.startSpan(
      'chat haiku',
      { attributes: { 'gen_ai.usage.input_tokens': 12, 'support.cost_usd': 0.001 } },
      contextOf(root),
    );
    chat.end();
    root.end();
    await telemetry.shutdown();
    await waitFor('Double(0.001)');
    assert.ok(log.includes('gen_ai.usage.input_tokens: Int(12)'));
    assert.ok(log.includes('service.name: Str(counterdesk)'));
    assert.ok(log.includes(root.spanContext().traceId));
    assert.ok(log.includes(chat.spanContext().spanId));
  },
);
