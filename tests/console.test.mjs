import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createTestDatabase } from './helpers.mjs';

test(
  'console routes share a durable ticket, trace and review history across restarts',
  { timeout: 25000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'counterdesk-console-'));
    const database = await createTestDatabase();
    let child;
    let base;
    async function start(workerMode = 'embedded') {
      child = spawn(process.execPath, ['src/server.ts'], {
        env: {
          PATH: process.env.PATH,
          DATABASE_URL: database.baseUrl,
          REFUND_WORKER_MODE: workerMode,
          PORT: '0',
          DATA_DIR: directory,
          HELPDESK_AGENT_TOKEN: 'external-test-token',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      for await (const line of createInterface({ input: child.stdout })) {
        const match = line.match(/ready at (http:\/\/127\.0\.0\.1:\d+)/);
        if (match) {
          base = match[1];
          return;
        }
      }
      throw Error('Server exited during startup');
    }
    async function stop() {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
      }
    }
    const post = (path, data, headers = {}) =>
      fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(data),
      });
    const state = async () => (await fetch(base + '/api/console')).json();
    try {
      await start('external');
      const index = await fetch(base + '/');
      assert.equal(index.status, 200);
      const setCookie = index.headers.getSetCookie()[0];
      assert.match(setCookie, /^counterdesk_console=[0-9a-f]{64}; HttpOnly; SameSite=Strict/);
      const cookie = setCookie.split(';')[0];
      assert.equal((await post('/api/run', {}, { Origin: 'https://example.org' })).status, 403);
      const scopedHeaders = { Authorization: 'Bearer external-test-token', 'X-Ticket-Id': 'T-1001' };
      assert.equal((await post('/api/tools/lookup_order', { orderId: 'O-1001' }, scopedHeaders)).status, 200);
      assert.equal(
        (
          await post(
            '/api/tools/lookup_order',
            { orderId: 'O-1002' },
            { ...scopedHeaders, 'X-Ticket-Id': 'T-1002' },
          )
        ).status,
        401,
      );
      const other = await post('/api/run', { ticketId: 'T-1002', message: 'Look up O-1002' });
      assert.match((await other.json()).reply, /paid/);
      const run = await post('/api/run', { ticketId: 'T-1001', message: 'Please refund $7 on O-1001.' });
      assert.equal((await run.json()).status, 'approval_required');
      const before = await state();
      // The reviewer credential never appears in a response body or reaches the browser's scripts.
      assert.equal(before.reviewerSession, false);
      assert.equal(
        (await (await fetch(base + '/api/console', { headers: { Cookie: cookie } })).json()).reviewerSession,
        true,
      );
      // Cost tracing: the turn span carries tenant, model, token counts and an estimated cost, and the
      // per-tenant totals are available to the reviewer only.
      const turnSpan = before.traces
        .flatMap((t) => t.spans)
        .find(
          (s) =>
            s.name === 'invoke_agent counterdesk-support' && s.attributes['support.ticket.id'] === 'T-1001',
        );
      assert.equal(turnSpan.attributes['support.tenant.id'], 'acme');
      assert.equal(turnSpan.attributes['gen_ai.request.model'], 'demo-scripted');
      assert.ok(turnSpan.attributes['gen_ai.usage.input_tokens'] > 0);
      assert.ok(turnSpan.attributes['gen_ai.usage.output_tokens'] > 0);
      assert.equal(turnSpan.attributes['support.cost_usd'], 0);
      assert.equal(turnSpan.attributes['support.cost.estimated'], true);
      assert.equal((await fetch(base + '/api/usage')).status, 401);
      const usage = await (await fetch(base + '/api/usage', { headers: { Cookie: cookie } })).json();
      const acme = usage.tenants.find((t) => t.tenantId === 'acme');
      assert.equal(acme.turns, 2);
      assert.equal(acme.models[0].model, 'demo-scripted');
      assert.ok(acme.inputTokens > 0 && acme.outputTokens > 0);
      assert.match(usage.estimate.asOf, /^\d{4}-\d{2}-\d{2}$/);
      const everything = JSON.stringify(before);
      assert.ok(!/reviewerToken/.test(everything));
      const approval = before.approvals[0];
      assert.equal(approval.amountCents, 700);
      const path = '/api/approvals/' + approval.id;
      assert.equal((await post(path, { decision: 'approve' })).status, 401);
      const approved = await post(path, { decision: 'approve' }, { Cookie: cookie });
      assert.equal(approved.status, 202);
      assert.equal((await approved.json()).status, 'processing');
      assert.equal((await state()).queue.outstanding, 1);
      // Budget changes are reviewer-only. A reset restores the full budget for the ticket.
      assert.equal((await post('/api/budget', { ticketId: 'T-1001', action: 'reset' })).status, 401);
      const tooMuch = { ticketId: 'T-1001', action: 'topup', amountUsd: 99 };
      assert.equal((await post('/api/budget', tooMuch, { Cookie: cookie })).status, 400);
      const reset = await post('/api/budget', { ticketId: 'T-1001', action: 'reset' }, { Cookie: cookie });
      assert.equal(reset.status, 200);
      assert.equal((await reset.json()).spentUsd, 0);
      await stop();
      await start();
      let restored;
      for (let i = 0; i < 100; i++) {
        restored = await state();
        if (!restored.queue.outstanding) break;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      // The console reads its sections one after another, so take a fresh snapshot after the queue drained.
      restored = await state();
      assert.equal(restored.approvals[0].status, 'approved');
      assert.equal(restored.messages.length, 2);
      assert.ok(restored.ticket.notes.length > 0);
      assert.ok(restored.traces.some((t) => t.spans.some((s) => s.name === 'helpdesk.review approve')));
      // The agent turn, tool call, review and worker attempt are one trace.
      const turn = restored.traces.find(
        (t) =>
          t.name === 'invoke_agent counterdesk-support' && t.spans.some((s) => s.name === 'refund.attempt'),
      );
      assert.ok(turn, 'refund steps continue the agent trace');
      assert.ok(
        restored.traces.some(
          (t) => t.usage.inputTokens > 0 && t.spans.some((s) => s.name === 'mcp.initialize'),
        ),
      );
    } finally {
      await stop();
      await rm(directory, { recursive: true, force: true });
      await database.drop();
    }
  },
);
