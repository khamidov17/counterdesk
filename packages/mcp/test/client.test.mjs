import assert from 'node:assert/strict';
import { once } from 'node:events';
import metadata from '../package.json' with { type: 'json' };
import http from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readConfig, session } from '../dist/server.js';

test('official MCP client discovers tools and calls the helpdesk over stdio', async (t) => {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({
      url: req.url,
      args: JSON.parse(Buffer.concat(chunks)),
      headers: req.headers,
    });
    if (req.url === '/api/tools/request_refund') {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: 'amount_exceeded',
            message: 'Amount exceeds available balance.',
          },
        }),
      );
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ orderId: 'O-1001', amountCents: 4900 }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const installed = process.env.COUNTERDESK_MCP_TEST_BIN;
  const transport = new StdioClientTransport({
    command: installed ?? process.execPath,
    args: installed ? [] : [fileURLToPath(new URL('../dist/cli.js', import.meta.url))],
    env: {
      HELPDESK_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      HELPDESK_AGENT_TOKEN: 'test-agent',
      HELPDESK_TICKET_ID: 'T-1001',
    },
  });
  const client = new Client({ name: 'counterdesk-sdk-test', version: '1.0.0' });
  await client.connect(transport);
  t.after(() => client.close());
  assert.deepEqual(client.getServerVersion(), { name: metadata.name, version: metadata.version });
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['lookup_order', 'update_ticket', 'request_refund', 'request_account_deletion'],
  );
  assert.ok(tools.every((tool) => tool.inputSchema.additionalProperties === false));
  const found = await client.callTool({
    name: 'lookup_order',
    arguments: { orderId: 'O-1001' },
  });
  assert.deepEqual(JSON.parse(found.content[0].text), {
    orderId: 'O-1001',
    amountCents: 4900,
  });
  assert.equal(calls[0].headers['x-ticket-id'], 'T-1001');
  assert.equal(calls[0].headers.authorization, 'Bearer test-agent');
  const rejected = await client.callTool({
    name: 'request_refund',
    arguments: { orderId: 'O-1001', amountCents: 9000, reason: 'Damaged' },
    _meta: { 'support-agent/idempotencyKey': 'run-1-refund' },
  });
  assert.equal(rejected.isError, true);
  assert.equal(JSON.parse(rejected.content[0].text).error.status, 409);
  assert.equal(calls[1].headers['idempotency-key'], 'run-1-refund');
  const invalid = await client.callTool({
    name: 'update_ticket',
    arguments: { note: 'take over', ticketId: 'T-2002' },
  });
  assert.equal(invalid.isError, true);
  assert.equal(calls.length, 2);
  // A W3C trace context in request _meta reaches the helpdesk as a traceparent header. Garbage is dropped.
  const parent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
  await client.callTool({
    name: 'lookup_order',
    arguments: { orderId: 'O-1001' },
    _meta: { traceparent: parent },
  });
  assert.equal(calls[2].headers.traceparent, parent);
  await client.callTool({
    name: 'lookup_order',
    arguments: { orderId: 'O-1001' },
    _meta: { traceparent: 'nope' },
  });
  assert.equal(calls[3].headers.traceparent, undefined);
  assert.equal(calls[0].headers.traceparent, undefined);
  await assert.rejects(client.callTool({ name: 'approve', arguments: {} }), /Unknown tool/i);
});

test('protocol lifecycle and invalid arguments', async () => {
  const dispatch = session(readConfig({ HELPDESK_AGENT_TOKEN: 'a', HELPDESK_TICKET_ID: 'T-1001' }));
  const rpc = (method, params) => dispatch({ id: 1, jsonrpc: '2.0', method, params });
  assert.equal((await rpc('tools/list')).error.code, -32002);
  assert.equal((await rpc('initialize', {})).error.code, -32602);
  const init = await rpc('initialize', {
    clientInfo: { name: 'test', version: '1' },
    capabilities: {},
    protocolVersion: 'future',
  });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal((await rpc('tools/list')).error.code, -32002);
  await dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal((await rpc('tools/list')).result.tools.length, 4);
  for (const [name, args] of [
    ['update_ticket', { note: '   ' }],
    ['lookup_order', { orderId: 'O-1001\n' }],
    ['request_account_deletion', { reason: 'x'.repeat(501) }],
    ['request_refund', { orderId: 'O-1001', amountCents: 1.4, reason: 'r' }],
  ]) {
    assert.equal((await rpc('tools/call', { name, arguments: args })).result.isError, true);
  }
});

test('reject malformed ticket scopes, inline credentials and insecure remote origins', () => {
  for (const extra of [
    { HELPDESK_BASE_URL: 'http://example.org' },
    { HELPDESK_BASE_URL: 'https://user:pw@example.org' },
    { HELPDESK_TICKET_ID: 'T-1' },
  ]) {
    assert.throws(() =>
      readConfig({
        HELPDESK_AGENT_TOKEN: 'test',
        HELPDESK_TICKET_ID: 'T-1001',
        ...extra,
      }),
    );
  }
});
