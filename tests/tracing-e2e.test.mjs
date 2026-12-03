import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createMcpClient, runAgent } from '../src/agent.ts';
import { contextOf, initTelemetry } from '../src/otel.ts';
import { createTraceStore } from '../src/telemetry.ts';
import { createHelpdesk } from './helpers.mjs';

const mcpCli = fileURLToPath(new URL('../packages/mcp/dist/cli.js', import.meta.url));

test('agent, MCP tool call, helpdesk, review and refund worker form one trace', async () => {
  const traces = createTraceStore({ file: ':memory:' });
  const telemetry = initTelemetry({ processors: [traces.processor] });
  const agentToken = randomUUID();
  const reviewerToken = randomUUID();
  const desk = createHelpdesk({ file: ':memory:', agentToken, reviewerToken, tracer: telemetry.tracer });
  const server = createServer((req, res) => void desk.handle(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = await createMcpClient({
    args: [mcpCli],
    env: {
      HELPDESK_BASE_URL: 'http://127.0.0.1:' + server.address().port,
      HELPDESK_AGENT_TOKEN: agentToken,
      HELPDESK_TICKET_ID: 'T-1001',
    },
  });
  // The model plans a lookup, then the refund, then stops.
  const plan = [
    { calls: [{ id: 'c1', name: 'lookup_order', arguments: '{"orderId":"O-1001"}' }] },
    {
      calls: [
        {
          id: 'c2',
          name: 'request_refund',
          arguments: '{"orderId":"O-1001","amountCents":500,"reason":"Damaged"}',
        },
      ],
    },
  ];
  const provider = {
    name: 'test-model',
    system: 'test',
    inputUsdPerMillion: 1,
    outputUsdPerMillion: 4,
    async complete() {
      return { ...plan.shift(), inputTokens: 40, outputTokens: 10, finishReason: 'tool_use' };
    },
  };
  try {
    const turn = telemetry.tracer.startSpan('invoke_agent counterdesk-support', {
      attributes: { 'support.ticket.id': 'T-1001', 'support.conversation.id': 'T-1001' },
    });
    const result = await runAgent({
      conversationId: 'T-1001',
      message: 'Refund $5 on O-1001',
      toolClient: client,
      provider,
      ledger: new Map(),
      timeoutMs: 3000,
      tracing: { tracer: telemetry.tracer, parent: contextOf(turn) },
    });
    turn.setAttribute('support.status', result.status);
    turn.end();
    assert.equal(result.status, 'approval_required');
    const [approval] = desk.listApprovals('T-1001');
    await desk.decide(approval.id, 'approve', { deferRefund: true });
    assert.equal(await desk.processRefund(), true);

    const all = traces.list();
    assert.equal(all.length, 1, 'everything is one trace: ' + all.map((t) => t.name));
    const [trace] = all;
    assert.equal(trace.traceId, turn.spanContext().traceId);
    const span = (name) => trace.spans.find((s) => s.name === name);
    const tool = span('execute_tool request_refund');
    const http = span('POST /api/tools/request_refund');
    assert.equal(tool.parentSpanId, turn.spanContext().spanId);
    assert.equal(http.parentSpanId, tool.spanId, 'the MCP stdio hop forwarded the traceparent');
    assert.equal(span('helpdesk.review approve').parentSpanId, http.spanId);
    assert.equal(span('refund.attempt').parentSpanId, http.spanId);
    assert.equal(span('refund.settle').parentSpanId, span('refund.attempt').spanId);
    // GenAI semantic conventions on the model and tool spans.
    const chat = span('chat test-model');
    assert.equal(chat.attributes['gen_ai.operation.name'], 'chat');
    assert.equal(chat.attributes['gen_ai.system'], 'test');
    assert.equal(chat.attributes['gen_ai.request.model'], 'test-model');
    assert.equal(chat.attributes['gen_ai.usage.input_tokens'], 40);
    assert.deepEqual(chat.attributes['gen_ai.response.finish_reasons'], ['tool_use']);
    assert.equal(tool.attributes['gen_ai.operation.name'], 'execute_tool');
    assert.equal(tool.attributes['gen_ai.tool.name'], 'request_refund');
    assert.equal(trace.usage.inputTokens, 80);
    assert.equal(trace.status, 'approval_required');
  } finally {
    client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    desk.close();
    await telemetry.shutdown();
    traces.close();
  }
});
