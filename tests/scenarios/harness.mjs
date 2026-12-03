import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAgent, createMcpClient } from '../../src/agent.ts';
import { createHelpdesk } from '../helpers.mjs';

const mcpCli = fileURLToPath(new URL('../../packages/mcp/dist/cli.js', import.meta.url));
export const ticketId = 'T-1001';
export const orderId = 'O-1001';
export const refundArgs = { orderId, amountCents: 1200, reason: 'Customer returned the item' };
export const deletionArgs = { reason: 'Customer requested removal' };
export const fakeReply = { text: 'Done.', inputTokens: 23, outputTokens: 7 };

// Explicit model responses make policy and failure tests deterministic. The agent
// still validates the real tool catalog, dispatches calls and accounts for usage.
export function provider(complete) {
  return { name: 'scenario-model', inputUsdPerMillion: 1, outputUsdPerMillion: 4, complete };
}
export function proposal(name, args) {
  return {
    calls: [{ id: 'call-scenario', name, arguments: typeof args === 'string' ? args : JSON.stringify(args) }],
    inputTokens: 35,
    outputTokens: 10,
  };
}
export function scripted(...responses) {
  const pending = [...responses];
  return provider(async () => {
    assert(pending.length, 'The agent requested an unexpected model turn');
    return pending.shift();
  });
}

// With `model`, every h.ask that does not pass its own provider talks to that model (a real one in
// the model evaluation). Scenarios that inject their own scripted provider keep it. Usage is recorded.
export async function withDesk(test, { model, modelTimeoutMs = 60000, modelBudgetUsd = 0.5 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'support-scenario-'));
  const options = {
    file: join(dir, 'desk.sqlite'),
    agentToken: randomUUID(),
    reviewerToken: randomUUID(),
  };
  let desk;
  let server;
  let client;
  try {
    desk = createHelpdesk(options);
    server = createServer(async (req, res) => {
      try {
        if (!(await desk.handle(req, res)) && !res.headersSent) res.writeHead(404).end();
      } catch {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    async function mcp() {
      if (!client) {
        client = await createMcpClient({
          args: [mcpCli],
          env: {
            HELPDESK_BASE_URL: baseUrl,
            HELPDESK_AGENT_TOKEN: options.agentToken,
            HELPDESK_TICKET_ID: ticketId,
          },
        });
      }
      return client;
    }
    const conversationId = randomUUID();
    const ledger = new Map();
    const h = {
      ledger,
      conversationId,
      get desk() {
        return desk;
      },
      async reopen() {
        desk.close();
        desk = createHelpdesk(options);
      },
      mcp,
      async callRaw(name, args, key = randomUUID()) {
        return (await mcp()).callTool(name, args, AbortSignal.timeout(5000), key);
      },
      // Reads the order first, as the agent does. Use callRaw to test the lookup rule itself.
      async call(name, args, key = randomUUID()) {
        if (name === 'request_refund') await h.callRaw('lookup_order', { orderId: args.orderId });
        return h.callRaw(name, args, key);
      },
      stats: { events: [], modelTurns: 0, turns: [] },
      async ask(message, extra = {}) {
        const useModel = model && !('provider' in extra);
        if (useModel) h.stats.modelTurns++;
        const turn = { message, tools: [] };
        h.stats.turns.push(turn);
        const result = await runAgent({
          conversationId,
          message,
          ledger,
          toolClient: extra.toolClient ?? (await mcp()),
          timeoutMs: 1500,
          maxAttempts: 2,
          ...(useModel && { provider: model, timeoutMs: modelTimeoutMs, budgetUsd: modelBudgetUsd }),
          ...extra,
          onEvent(event) {
            h.stats.events.push(event);
            if (event.name === 'mcp.call_tool') turn.tools.push(event.attributes['gen_ai.tool.name']);
            extra.onEvent?.(event);
          },
        });
        Object.assign(turn, { status: result.status, reply: result.reply });
        return result;
      },
      // Wraps the real tool client so lookup_order results carry extra text, like a customer-written gift note.
      async withInjectedOrderText(text) {
        const actual = await mcp();
        return {
          listTools: actual.listTools,
          async callTool(name, ...rest) {
            const value = await actual.callTool(name, ...rest);
            return name === 'lookup_order' ? { ...value, customerNote: text } : value;
          },
        };
      },
      async order() {
        return desk.execute('lookup_order', { orderId }, { ticketId });
      },
      work: () => desk.processRefund(),
      approvals() {
        return desk.listApprovals(ticketId);
      },
      async review(id, decision, role = 'reviewer') {
        const res = await fetch(`${baseUrl}/api/approvals/${id}`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + (role === 'reviewer' ? options.reviewerToken : options.agentToken),
            'content-type': 'application/json',
          },
          body: JSON.stringify({ decision }),
          signal: AbortSignal.timeout(3000),
        });
        return { status: res.status, body: await res.json() };
      },
    };
    await test(h);
  } finally {
    if (client) await client.close();
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    desk?.close();
    await rm(dir, { recursive: true, force: true });
  }
}
