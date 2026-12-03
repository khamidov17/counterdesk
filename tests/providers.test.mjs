import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  anthropicProvider,
  claudeCliProvider,
  parseCliReply,
  renderCliPrompt,
} from '../src/agent-providers.ts';
import { RetryableError } from '../src/agent-types.ts';

const tools = [
  {
    name: 'lookup_order',
    description: 'Read an order.',
    inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
  },
];
const messages = [
  { role: 'system', content: 'policy text' },
  { role: 'user', content: 'Where is O-1001?' },
  {
    role: 'assistant',
    content: null,
    tool_calls: [
      {
        id: 'toolu_1',
        type: 'function',
        function: { name: 'lookup_order', arguments: '{"orderId":"O-1001"}' },
      },
    ],
  },
  { role: 'tool', tool_call_id: 'toolu_1', content: '{"orderId":"O-1001","status":"paid"}' },
];

test('Anthropic adapter uses native tool use, sequential calls and reports usage and finish reason', async (t) => {
  let seen;
  let reply = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-4-5',
    stop_reason: 'tool_use',
    content: [
      { type: 'text', text: 'Checking.' },
      { type: 'tool_use', id: 'toolu_2', name: 'lookup_order', input: { orderId: 'O-1001' } },
    ],
    usage: { input_tokens: 100, cache_read_input_tokens: 20, output_tokens: 15 },
  };
  let status = 200;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen = {
      url: req.url,
      key: req.headers['x-api-key'] ?? req.headers.authorization,
      body: JSON.parse(body),
    };
    res
      .writeHead(status, { 'content-type': 'application/json' })
      .end(JSON.stringify(status === 200 ? reply : { error: {} }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const provider = anthropicProvider({
    apiKey: 'test-key',
    baseURL: 'http://127.0.0.1:' + server.address().port,
  });
  assert.equal(provider.system, 'anthropic');
  const result = await provider.complete({
    messages,
    tools,
    signal: AbortSignal.timeout(5000),
    maxOutputTokens: 256,
  });
  assert.equal(seen.url, '/v1/messages');
  assert.match(seen.key, /test-key/);
  assert.equal(seen.body.system, 'policy text');
  assert.equal(seen.body.max_tokens, 256);
  assert.deepEqual(seen.body.tool_choice, { type: 'auto', disable_parallel_tool_use: true });
  assert.equal(seen.body.tools[0].input_schema.type, 'object');
  assert.deepEqual(
    seen.body.messages.map((m) => [m.role, m.content.map((b) => b.type)]),
    [
      ['user', ['text']],
      ['assistant', ['tool_use']],
      ['user', ['tool_result']],
    ],
  );
  assert.equal(seen.body.messages[2].content[0].tool_use_id, 'toolu_1');
  assert.deepEqual(result.calls, [
    { id: 'toolu_2', name: 'lookup_order', arguments: '{"orderId":"O-1001"}' },
  ]);
  assert.equal(result.text, 'Checking.');
  assert.equal(result.inputTokens, 120);
  assert.equal(result.outputTokens, 15);
  assert.equal(result.finishReason, 'tool_use');
  assert.equal(result.incomplete, false);
  reply = { ...reply, stop_reason: 'max_tokens' };
  assert.equal(
    (await provider.complete({ messages, tools, signal: AbortSignal.timeout(5000), maxOutputTokens: 8 }))
      .incomplete,
    true,
  );
  status = 429;
  await assert.rejects(
    provider.complete({ messages, tools, signal: AbortSignal.timeout(5000), maxOutputTokens: 8 }),
    (error) => error instanceof RetryableError && error.unbilled === true,
  );
  status = 400;
  await assert.rejects(
    provider.complete({ messages, tools, signal: AbortSignal.timeout(5000), maxOutputTokens: 8 }),
    /Anthropic HTTP 400/,
  );
  assert.throws(() => anthropicProvider({ apiKey: '' }), /API key/);
  assert.throws(() => anthropicProvider({ apiKey: 'k', model: 'claude-other' }), /token rates/);
});

test('the CLI protocol accepts exactly one tool call or reply and nothing else', () => {
  assert.deepEqual(parseCliReply('{"reply":"Hello"}', tools), { text: 'Hello' });
  const call = parseCliReply(
    '```json\n{"tool_call":{"name":"lookup_order","arguments":{"orderId":"O-1001"}}}\n```',
    tools,
  );
  assert.equal(call.calls[0].name, 'lookup_order');
  assert.equal(call.calls[0].arguments, '{"orderId":"O-1001"}');
  for (const bad of [
    'Sure! {"reply":"x"}',
    '{"reply":"x","tool_call":{"name":"lookup_order","arguments":{}}}',
    '{"tool_call":{"name":"approve_refund","arguments":{}}}',
    '{"tool_call":{"name":"lookup_order","arguments":[]}}',
    '{"tool_call":{"name":"lookup_order","arguments":{},"extra":1}}',
    '{"reply":5}',
    '[]',
    '',
  ])
    assert.throws(() => parseCliReply(bad, tools), /Model reply/, bad);
});

test('the CLI prompt fences customer text and tool output as untrusted data', () => {
  const prompt = renderCliPrompt(messages.slice(1), tools);
  assert.match(prompt, /<customer_message>Where is O-1001\?<\/customer_message>/);
  assert.match(prompt, /\[you called lookup_order\] \{"orderId":"O-1001"\}/);
  assert.match(
    prompt,
    /<tool_result tool="lookup_order">\{"orderId":"O-1001","status":"paid"\}<\/tool_result>/,
  );
  assert.match(prompt, /"name":"lookup_order"/);
});

test('the claude CLI provider strips the CLI down, runs in a temp dir and reports its own cost', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-claude-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const record = join(dir, 'record.json');
  const script = join(dir, 'claude');
  writeFileSync(
    script,
    `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs');
writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), stdin: readFileSync(0, 'utf8') }));
process.stdout.write(JSON.stringify({
  type: 'result', is_error: false, stop_reason: 'end_turn',
  result: '{"tool_call":{"name":"lookup_order","arguments":{"orderId":"O-1001"}}}',
  total_cost_usd: 0.0002,
  usage: { input_tokens: 2, cache_creation_input_tokens: 900, cache_read_input_tokens: 100, output_tokens: 20 },
  modelUsage: { 'claude-haiku-test': {} },
}));
`,
  );
  chmodSync(script, 0o755);
  const provider = claudeCliProvider({ model: 'haiku', command: script });
  const result = await provider.complete({
    messages,
    tools,
    signal: AbortSignal.timeout(5000),
    maxOutputTokens: 256,
  });
  const seen = JSON.parse(readFileSync(record, 'utf8'));
  const flag = (name) => seen.argv[seen.argv.indexOf(name) + 1];
  assert.ok(seen.argv.includes('-p'));
  assert.equal(flag('--model'), 'haiku');
  assert.equal(flag('--output-format'), 'json');
  assert.equal(flag('--tools'), '');
  assert.ok(seen.argv.includes('--strict-mcp-config'));
  assert.equal(flag('--mcp-config'), '{"mcpServers":{}}');
  assert.equal(flag('--setting-sources'), '');
  assert.ok(seen.argv.includes('--disable-slash-commands'));
  assert.ok(seen.argv.includes('--no-session-persistence'));
  assert.match(flag('--system-prompt'), /^policy text/);
  assert.match(seen.cwd, /counterdesk-cli-/);
  assert.match(seen.stdin, /<customer_message>Where is O-1001\?/);
  assert.equal(result.calls[0].name, 'lookup_order');
  assert.equal(result.inputTokens, 1002);
  assert.equal(result.outputTokens, 20);
  assert.equal(result.costUsd, 0.0002);
  assert.equal(result.responseModel, 'claude-haiku-test');
  assert.equal(result.finishReason, 'end_turn');
});
