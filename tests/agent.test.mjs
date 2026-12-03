import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openAIProvider, runAgent } from '../src/agent.ts';

const tools = [
  {
    name: 'lookup_order',
    description: 'Read order',
    inputSchema: {
      type: 'object',
      properties: { orderId: { type: 'string' } },
      required: ['orderId'],
      additionalProperties: false,
    },
  },
];
const client = {
  async listTools() {
    return tools;
  },
  async callTool() {
    return { orderId: 'O-1001', status: 'paid' };
  },
};

test('OpenAI HTTP adapter sends strict sequential tools, consumes provider usage and feeds tool result back', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, req) => {
    assert.equal(url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(req.headers.Authorization, 'Bearer test-only');
    const data = JSON.parse(req.body);
    assert.equal(data.model, 'gpt-4.1-mini');
    assert.equal(data.parallel_tool_calls, false);
    assert.equal(data.tools[0].function.strict, true);
    assert.ok(data.max_completion_tokens > 0);
    calls++;
    const first = calls === 1;
    if (!first) {
      assert.equal(data.messages.at(-1).tool_call_id, 'call_1');
      assert.equal(JSON.parse(data.messages.at(-1).content).status, 'paid');
    }
    return Response.json({
      choices: [
        {
          finish_reason: first ? 'tool_calls' : 'stop',
          message: first
            ? {
                content: null,
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'lookup_order',
                      arguments: '{"orderId":"O-1001"}',
                    },
                  },
                ],
              }
            : { content: 'Paid.' },
        },
      ],
      usage: { prompt_tokens: 50, completion_tokens: 10 },
    });
  });
  const events = [];
  const result = await runAgent({
    conversationId: 'openai-http-test',
    message: 'Find O-1001',
    toolClient: client,
    provider: openAIProvider({ apiKey: 'test-only' }),
    onEvent: (event) => events.push(event),
  });
  assert.equal(result.reply, 'Paid.');
  assert.equal(calls, 2);
  assert.ok(Math.abs(result.spentUsd - 0.000072) < 1e-12);
  const chat = events.filter((e) => e.name === 'gen_ai.chat');
  assert.deepEqual(
    chat.map((e) => e.attributes['gen_ai.usage.input_tokens']),
    [50, 50],
  );
});

test('a timeout retains its reservation when a disconnected provider later resolves', async () => {
  let complete;
  const ledger = new Map();
  const provider = {
    name: 'slow',
    inputUsdPerMillion: 1,
    outputUsdPerMillion: 2,
    complete: () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  };
  const id = 'slow-usage';
  const result = await runAgent({
    conversationId: id,
    message: 'hello',
    toolClient: client,
    provider,
    ledger,
    timeoutMs: 5,
    maxAttempts: 1,
  });
  assert.equal(result.status, 'failed');
  assert.ok(result.spentUsd > 0);
  complete({ text: 'hello', inputTokens: 1, outputTokens: 1 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(ledger.get(id), result.spentUsd);
});

test('demo refund parser isolates the order identifier and requires a single positive amount', async () => {
  const toolClient = {
    async listTools() {
      return [...tools, { ...tools[0], name: 'request_refund' }];
    },
    async callTool(name, args) {
      if (name === 'lookup_order') return { orderId: 'O-1001', amountCents: 4900, refundedCents: 0 };
      assert.equal(args.orderId, 'O-1001');
      assert.equal(args.amountCents, 500);
      return { status: 'pending' };
    },
  };
  for (const prompt of ['Refund $5 on O-1001', 'Refund 500 cents for O-1001']) {
    const result = await runAgent({
      conversationId: prompt,
      message: prompt,
      toolClient,
    });
    assert.equal(result.status, 'approval_required');
  }
  for (const prompt of [
    'Refund $5 or $8 on O-1001',
    'Refund -$5 on O-1001',
    'Refund $-5 on O-1001',
    'Refund -500 cents on O-1001',
    'Refund $5 and 50 cents for O-1001',
  ]) {
    const result = await runAgent({
      conversationId: prompt,
      message: prompt,
      toolClient,
    });
    assert.equal(result.status, 'completed');
    assert.match(result.reply, /one positive refund amount/);
  }
});

test('runtime requires a successful lookup of the same order before requesting a refund', async () => {
  for (const priorOrder of [undefined, 'O-1002']) {
    const called = [];
    const result = await runAgent({
      conversationId: 'lookup-precondition-' + priorOrder,
      message: 'Refund $4 on O-1001.',
      provider: {
        name: 'test',
        inputUsdPerMillion: 0,
        outputUsdPerMillion: 0,
        async complete() {
          const lookup = priorOrder && !called.length;
          const name = lookup ? 'lookup_order' : 'request_refund';
          const args = lookup
            ? { orderId: priorOrder }
            : { orderId: 'O-1001', amountCents: 400, reason: 'return' };
          return {
            inputTokens: 1,
            outputTokens: 1,
            calls: [{ id: name, name, arguments: JSON.stringify(args) }],
          };
        },
      },
      toolClient: {
        async listTools() {
          return [...tools, { ...tools[0], name: 'request_refund' }];
        },
        async callTool(name, args) {
          called.push(name);
          return { orderId: args.orderId };
        },
      },
    });
    // The refusal goes back to the model as a tool result. This model never complies, so the turn ends at the step limit.
    assert.equal(result.status, 'step_limit');
    assert.deepEqual(called, priorOrder ? ['lookup_order'] : []);
  }
});

test('a processing refund receipt reports the outstanding payment confirmation', async () => {
  const result = await runAgent({
    conversationId: 'processing-refund',
    message: 'Refund $5 on O-1001',
    toolClient: {
      async listTools() {
        return [...tools, { ...tools[0], name: 'request_refund' }];
      },
      async callTool(name) {
        return name === 'lookup_order'
          ? { orderId: 'O-1001', amountCents: 4900, refundedCents: 0 }
          : { status: 'processing' };
      },
    },
  });
  assert.equal(result.status, 'completed');
  assert.match(result.reply, /payment confirmation is pending/i);
});

test('demo reads leading decimal USD amounts in cents and respects curly apostrophe negation', async () => {
  const mutations = [];
  const toolClient = {
    async listTools() {
      return ['lookup_order', 'request_refund', 'request_account_deletion'].map((name) => ({
        ...tools[0],
        name,
      }));
    },
    async callTool(name, args) {
      if (name === 'lookup_order') return { orderId: args.orderId, amountCents: 4900, refundedCents: 0 };
      mutations.push(args);
      return { status: 'pending' };
    },
  };
  for (const prompt of [
    'Refund .20 dollars on O-1001',
    'Refund USD .20 on O-1001',
    'Refund O-1001 for $.20.',
  ]) {
    assert.equal(
      (await runAgent({ conversationId: prompt, message: prompt, toolClient })).status,
      'approval_required',
    );
  }
  for (const prompt of ['Don’t delete my account', 'Refund $2k on O-1001']) {
    assert.equal(
      (await runAgent({ conversationId: prompt, message: prompt, toolClient })).status,
      'completed',
    );
  }
  assert.deepEqual(
    mutations.map((a) => a.amountCents),
    [20, 20, 20],
  );
});

test('a refused refund without lookup is returned to the model, which can recover', async () => {
  const called = [];
  const plan = [
    ['request_refund', { orderId: 'O-1001', amountCents: 400, reason: 'return' }],
    ['lookup_order', { orderId: 'O-1001' }],
    ['request_refund', { orderId: 'O-1001', amountCents: 400, reason: 'return' }],
  ];
  const seen = [];
  const result = await runAgent({
    conversationId: 'lookup-recovery',
    message: 'Refund $4 on O-1001.',
    provider: {
      name: 'test',
      system: 'test',
      inputUsdPerMillion: 0,
      outputUsdPerMillion: 0,
      async complete({ messages }) {
        seen.push(messages.at(-1));
        const [name, args] = plan.shift();
        return {
          inputTokens: 1,
          outputTokens: 1,
          calls: [{ id: 'c' + plan.length, name, arguments: JSON.stringify(args) }],
        };
      },
    },
    toolClient: {
      async listTools() {
        return [
          { name: 'lookup_order', description: 'x', inputSchema: {} },
          { name: 'request_refund', description: 'x', inputSchema: {} },
        ];
      },
      async callTool(name, args) {
        called.push(name);
        return name === 'lookup_order' ? { orderId: args.orderId } : { status: 'pending' };
      },
    },
  });
  assert.equal(result.status, 'approval_required');
  assert.deepEqual(called, ['lookup_order', 'request_refund']);
  assert.match(seen[1].content, /lookup_required/);
});
