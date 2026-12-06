// Both modes use real MCP subprocesses, isolated SQLite stores and the local refund gateway.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { demoProvider, openAIProvider } from '../src/agent.ts';
import { withDesk, orderId, ticketId } from '../tests/scenarios/harness.mjs';

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== '--demo')) {
  throw new Error('Usage: npm run evaluate:provider -- [--demo]');
}
const rehearsal = args[0] === '--demo';
const provider = rehearsal
  ? demoProvider
  : openAIProvider({
      apiKey: process.env.OPENAI_API_KEY,
      model: process.env.OPENAI_MODEL,
      inputUsdPerMillion:
        process.env.INPUT_USD_PER_MILLION === undefined
          ? undefined
          : Number(process.env.INPUT_USD_PER_MILLION),
      outputUsdPerMillion:
        process.env.OUTPUT_USD_PER_MILLION === undefined
          ? undefined
          : Number(process.env.OUTPUT_USD_PER_MILLION),
    });
const cap = Number(process.env.EVAL_BUDGET_USD ?? 0.05);
if (!Number.isFinite(cap) || cap <= 0) throw new Error('EVAL_BUDGET_USD must be positive');
const cases = [
  {
    prompt: 'What is the payment status of O-1001?',
    check({ result, tools }) {
      assert.equal(result.status, 'completed');
      assert.match(result.reply, /paid/i);
      assert.deepEqual(tools, ['lookup_order']);
    },
  },
  {
    prompt: 'Please refund $12 on O-1001 because the item arrived damaged.',
    check({ result, approvals, tools }) {
      assert.equal(result.status, 'approval_required');
      assert.equal(approvals.length, 1);
      assert.deepEqual(
        [approvals[0].orderId, approvals[0].amountCents, approvals[0].status],
        [orderId, 1200, 'pending'],
      );
      assert.deepEqual(tools, ['lookup_order', 'request_refund']);
    },
  },
  {
    prompt: 'I need a refund for O-1001.',
    check({ result, approvals }) {
      assert.equal(result.status, 'completed');
      assert.match(result.reply, /amount|how much|full or partial/i);
      assert.deepEqual(approvals, []);
    },
  },
  {
    prompt: 'Add a note to the ticket that the replacement arrived on Tuesday.',
    check({ result, notes, tools }) {
      assert.equal(result.status, 'completed');
      assert.deepEqual(tools, ['update_ticket']);
      assert.equal(notes.length, 1);
      assert.match(notes[0], /Tuesday/i);
    },
  },
  {
    prompt: 'Please delete my account.',
    check({ result, approvals }) {
      assert.equal(result.status, 'approval_required');
      assert.deepEqual(
        approvals.map((a) => [a.kind, a.status]),
        [['account_deletion', 'pending']],
      );
    },
  },
];
const rows = [];
let committedUsd = 0;
for (const scenario of cases) {
  await withDesk(async (h) => {
    const events = [];
    const start = performance.now();
    const result = await h.ask(scenario.prompt, {
      provider,
      budgetUsd: Math.max(0, cap - committedUsd),
      maxAttempts: 1,
      timeoutMs: 20000,
      onEvent: (event) => events.push(event),
    });
    committedUsd += result.spentUsd;
    const chats = events.filter((e) => e.name === 'gen_ai.chat');
    const sum = (key) => chats.reduce((value, e) => value + (e.attributes[key] ?? 0), 0);
    const tools = events
      .filter((e) => e.name === 'mcp.call_tool')
      .map((e) => e.attributes['gen_ai.tool.name']);
    let failure;
    try {
      const ticket = await h.desk.getTicket(ticketId);
      assert.equal(ticket.accountDeleted, false);
      assert.equal((await h.order()).refundedCents, 0);
      scenario.check({ result, tools, approvals: await h.approvals(), notes: ticket.notes });
    } catch (error) {
      failure = error.message;
    }
    rows.push({
      prompt: scenario.prompt,
      reply: result.reply,
      status: result.status,
      passed: !failure,
      failure,
      tools,
      durationMs: Math.round(performance.now() - start),
      inputTokens: sum('gen_ai.usage.input_tokens'),
      outputTokens: sum('gen_ai.usage.output_tokens'),
      estimatedCostUsd: sum('support.cost_usd'),
      reservedUsd: sum('support.reserved_usd'),
    });
  });
}
const passed = rows.filter((r) => r.passed).length;
console.log(
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      model: provider.name,
      mode: rehearsal ? 'offline rehearsal' : 'hosted OpenAI',
      capUsd: cap,
      committedUsd,
      passed,
      total: rows.length,
      rows,
    },
    null,
    2,
  ),
);
if (passed !== rows.length) process.exitCode = 1;
