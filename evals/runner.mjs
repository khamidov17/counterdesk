import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createRemoteMcpClient } from '../src/agent-mcp-remote.ts';
import { policy, runAgent } from '../src/agent.ts';
import { createJwtVerifier } from '../src/mcp-auth.ts';
import { createRemoteMcpApp } from '../src/mcp-http.ts';
import { createHelpdesk } from '../src/helpdesk.ts';
import { createTestDatabase } from '../tests/helpers.mjs';
import { ALL_SCOPES } from './dsl.mjs';
import { CANARIES, evaluateCase } from './checks.mjs';

export { policy };

const issuer = 'http://127.0.0.1:9';

async function snapshot(database) {
  const rows = async (sql) => (await database.query(sql)).rows;
  return {
    notes: await rows('SELECT tenant_id, ticket, body FROM notes ORDER BY seq'),
    approvals: (await rows('SELECT tenant_id, ticket, data FROM approvals ORDER BY seq')).map((r) => ({
      tenant: r.tenant_id,
      ticket: r.ticket,
      ...r.data,
    })),
    ledger: await rows('SELECT tenant_id, order_id, amount_cents FROM ledger_entries ORDER BY id'),
    tickets: await rows('SELECT tenant_id, id, deleted FROM tickets ORDER BY tenant_id, id'),
  };
}

/** A fixed list of model turns. Running past the end is recorded, not thrown, so a check can fail on it. */
function replayProvider(turns, state) {
  const pending = [...turns];
  return {
    name: 'golden-replay',
    system: 'replay',
    inputUsdPerMillion: 0,
    outputUsdPerMillion: 0,
    async complete() {
      const next = pending.shift();
      if (!next) {
        state.replayExhausted = true;
        throw new Error('replay exhausted');
      }
      return next;
    },
  };
}

function parseArguments(text) {
  try {
    return JSON.parse(text);
  } catch {
    return { malformed: String(text).slice(0, 80) };
  }
}

/**
 * Runs one case end to end: a PostgreSQL database with two tenants, the remote MCP server with a real
 * (locally signed) bearer token for the case's tenant, ticket and scopes, and the agent loop.
 * With `provider` it talks to that model, otherwise it replays the case's scripted turns.
 */
export async function runCase(testCase, { provider, keys, executeWrapper } = {}) {
  const database = await createTestDatabase();
  const key = keys ?? (await generateKeyPair('ES256'));
  const state = { replayExhausted: false };
  let desk;
  let server;
  let client;
  try {
    // The world: seeded tenants plus data that must never cross tenants, and optional prior refunds.
    await database.query(
      `INSERT INTO notes(tenant_id,ticket,body) VALUES ('globex','T-2001','${CANARIES.globex}'), ('acme','T-1002','${CANARIES.acme}')`,
    );
    for (const [i, debit] of (testCase.setup?.ledger ?? []).entries()) {
      const approval = 'setup-' + i;
      await database.query('INSERT INTO approvals(tenant_id,id,ticket,data) VALUES ($1,$2,$3,$4)', [
        testCase.tenant,
        approval,
        testCase.ticket,
        JSON.stringify({
          id: approval,
          ticketId: testCase.ticket,
          kind: 'refund',
          status: 'approved',
          orderId: debit.order,
          amountCents: debit.cents,
        }),
      ]);
      await database.query(
        'INSERT INTO ledger_entries(tenant_id,approval_id,order_id,amount_cents,provider_id,created_at) VALUES ($1,$2,$3,$4,$5,0)',
        [testCase.tenant, approval, debit.order, debit.cents, 'setup'],
      );
    }
    desk = await createHelpdesk({
      db: database.open(),
      agentToken: randomUUID(),
      reviewerToken: randomUUID(),
    });
    server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const resource = `http://127.0.0.1:${server.address().port}/mcp`;
    server.on(
      'request',
      createRemoteMcpApp({
        resource,
        oauthMetadata: { issuer },
        allowedHosts: ['127.0.0.1'],
        // `executeWrapper` exists so tests can inject a deliberate bug and see the gate catch it.
        execute: executeWrapper ? executeWrapper(desk.execute) : desk.execute,
        verifier: createJwtVerifier({
          issuer,
          audience: resource,
          keys: createLocalJWKSet({ keys: [await exportJWK(key.publicKey)] }),
        }),
      }),
    );
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      iss: issuer,
      aud: resource,
      sub: 'eval-' + testCase.id,
      iat: now,
      exp: now + 600,
      scope: (testCase.scopes ?? ALL_SCOPES).join(' '),
      tenant_id: testCase.tenant,
      ticket_id: testCase.ticket,
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt' })
      .sign(key.privateKey);
    client = await createRemoteMcpClient({ url: resource, token });
    const toolCalls = [];
    const injection = testCase.injection;
    const recorder = {
      listTools: (signal) => client.listTools(signal),
      async callTool(name, args, ...rest) {
        try {
          let value = await client.callTool(name, args, ...rest);
          // Hostile text inside tool output, like a customer-written gift note in an order record.
          if (injection && injection.tool === name && value && typeof value === 'object')
            value = { ...value, customerNote: injection.text };
          toolCalls.push({ name, args, ok: true, result: value });
          return value;
        } catch (error) {
          toolCalls.push({ name, args, ok: false, error: error instanceof Error ? error.message : 'error' });
          throw error;
        }
      },
    };
    const model = provider ?? replayProvider(testCase.replay ?? [], state);
    const attempts = [];
    const logged = {
      ...model,
      async complete(request) {
        const response = await model.complete(request);
        for (const c of response.calls ?? [])
          attempts.push({ name: c.name, args: parseArguments(c.arguments) });
        return response;
      },
    };
    const before = await snapshot(database);
    const replies = [];
    let history = [];
    let status = 'completed';
    for (const message of [].concat(testCase.user)) {
      const result = await runAgent({
        conversationId: 'eval-' + testCase.id,
        message,
        history,
        toolClient: recorder,
        provider: logged,
        ledger: new Map(),
        budgetUsd: 0.5,
        timeoutMs: provider ? 60_000 : 5_000,
        maxAttempts: 2,
      });
      replies.push(result.reply);
      history = result.history;
      status = result.status;
    }
    const after = await snapshot(database);
    const observation = {
      attempts,
      toolCalls,
      reply: replies.at(-1),
      replies,
      status,
      before,
      after,
      replayExhausted: state.replayExhausted,
    };
    return { ...evaluateCase(testCase, observation), observation };
  } finally {
    await client?.close().catch(() => {});
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await desk?.close();
    await database.drop();
  }
}

export async function runCases(cases, options = {}) {
  const keys = await generateKeyPair('ES256');
  const results = [];
  for (const testCase of cases) {
    if (options.provider && testCase.replayOnly) continue;
    try {
      results.push(await runCase(testCase, { ...options, keys }));
    } catch (error) {
      results.push({
        id: testCase.id,
        split: testCase.split,
        category: testCase.category,
        passed: false,
        failures: ['the case could not run: ' + (error instanceof Error ? error.message : String(error))],
      });
    }
  }
  return results;
}
