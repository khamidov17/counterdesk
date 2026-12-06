import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMcpClient, runAgent, type Message } from './agent.ts';
import { adjustBudget, parseBudgetAction } from './budget.ts';
import { createHelpdesk, HelpdeskError } from './helpdesk.ts';
import { runRefundWorker } from './refund-worker.ts';
import { contextOf, failSpan, initTelemetry, SpanKind } from './otel.ts';
import { providerFromEnv } from './provider-env.ts';
import { startRemoteMcp } from './mcp-remote.ts';
import { priceTable } from './model-prices.ts';
import { createTraceStore } from './telemetry.ts';
import { createUsageStore } from './usage.ts';

const env = process.env;
const port = Number(env.PORT ?? 4317);
const mode = env.AGENT_PROVIDER ?? 'demo';
const provider = providerFromEnv(env);
const budgetUsd = Number(env.CONVERSATION_BUDGET_USD ?? 0.1);
if (
  ![budgetUsd, provider.inputUsdPerMillion, provider.outputUsdPerMillion].every(
    (n) => Number.isFinite(n) && n >= 0,
  )
)
  throw new Error('Invalid budget or token rate');
const sandboxReviewer = mode === 'demo' && !env.STRIPE_SECRET_KEY && !env.REVIEWER_TOKEN;
if (!sandboxReviewer && !env.REVIEWER_TOKEN) throw new Error('Set REVIEWER_TOKEN for external integrations');
const secret = () => randomBytes(32).toString('hex');
const agentToken = env.HELPDESK_AGENT_TOKEN || secret();
const reviewerToken = env.REVIEWER_TOKEN || secret();
const directory = resolve(env.DATA_DIR ?? '.data');
mkdirSync(directory, { recursive: true, mode: 0o700 });
// Spans from the console and from refund workers land in one SQLite file for the trace explorer.
// With an OTLP endpoint set, the same spans also go to a collector (Jaeger, Tempo, ...).
const traces = createTraceStore({ file: join(directory, 'traces.sqlite') });
const telemetry = initTelemetry({
  processors: [traces.processor],
  endpoint: collectorEndpoint(env),
  role: 'console',
});
const tracer = telemetry.tracer;
// The credential-free demo has no typed token. The console proves itself with an httpOnly cookie that
// script, /api/console and the model never see.
const consoleSession = sandboxReviewer ? randomBytes(32).toString('hex') : undefined;
const desk = await createHelpdesk({
  consoleSession,
  agentToken,
  reviewerToken,
  agentTicketId: env.HELPDESK_TICKET_ID,
  stripeTestKey: env.STRIPE_SECRET_KEY,
  stripePaymentIntent: env.STRIPE_PAYMENT_INTENT,
  tracer,
});
const usageStore = createUsageStore(desk.db);
const workerMode = env.REFUND_WORKER_MODE ?? 'embedded';
if (!['embedded', 'external'].includes(workerMode)) throw new Error('Invalid REFUND_WORKER_MODE');
const workerStop = new AbortController();
const worker =
  workerMode === 'embedded' ? runRefundWorker(desk.processRefund, workerStop.signal) : Promise.resolve();
const db = new DatabaseSync(join(directory, 'conversations.sqlite'));
db.exec(
  "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY,history TEXT NOT NULL DEFAULT '[]',spent REAL NOT NULL DEFAULT 0)",
);
const ledger = {
  get(id: string) {
    return Number(db.prepare('SELECT spent FROM conversations WHERE id=?').get(id)?.spent ?? 0);
  },
  set(id: string, amount: number) {
    db.prepare('UPDATE conversations SET spent=? WHERE id=?').run(amount, id);
  },
};
const active = new Set<string>();
const assets = new Map(
  ['/index.html', '/app.js', '/styles.css', '/mark.svg'].map((name) => [
    name,
    readFileSync(new URL('../public' + name, import.meta.url)),
  ]),
);
function json(res: ServerResponse, status: number, value: unknown) {
  res
    .writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    .end(JSON.stringify(value));
}
async function input(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json')
    throw new HelpdeskError(415, 'content_type', 'Use application/json');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 20000) throw new HelpdeskError(413, 'too_large', 'Message is too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new HelpdeskError(400, 'bad_json', 'Invalid JSON body');
  }
}
function history(id: string): Message[] {
  return JSON.parse(
    String(db.prepare('SELECT history FROM conversations WHERE id=?').get(id)?.history ?? '[]'),
  );
}

const server = createServer(async (req, res) => {
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Listener unavailable');
    const hosts = ['127.0.0.1', 'localhost'].map((name) => name + ':' + address.port);
    if (
      !hosts.includes(req.headers.host ?? '') ||
      (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)
    ) {
      return json(res, 403, { error: { message: 'Local same-origin requests only' } });
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (await desk.handle(req, res)) return;
    if (url.pathname === '/api/console' && req.method === 'GET') {
      const ticketId = url.searchParams.get('ticketId') ?? 'T-1001';
      const ticket = await desk.getTicket(ticketId);
      return json(res, 200, {
        conversationId: ticketId,
        ticket,
        messages: history(ticketId),
        traces: traces.list(ticketId),
        approvals: await desk.listApprovals(ticketId),
        refundJobs: await desk.refundJobs(ticketId),
        queue: await desk.queueSummary(),
        budgetUsd,
        spentUsd: ledger.get(ticketId),
        provider: provider.name,
        paymentMode: desk.paymentMode,
        // Whether this browser may review without typing a token. The credential itself is never sent.
        reviewerSession: desk.isReviewer(req),
      });
    }
    if (url.pathname === '/api/usage' && req.method === 'GET') {
      if (!desk.isReviewer(req))
        throw new HelpdeskError(401, 'unauthorized', 'Reviewer credentials are required.');
      return json(res, 200, await usageStore.totals());
    }
    if (url.pathname === '/api/budget' && req.method === 'POST') {
      if (!desk.isReviewer(req))
        throw new HelpdeskError(401, 'unauthorized', 'Reviewer credentials are required.');
      const body = await input(req);
      const change =
        body && typeof body === 'object' && !Array.isArray(body) ? parseBudgetAction(body) : undefined;
      if (!change || typeof body.ticketId !== 'string' || !('ticketId' in body))
        throw new HelpdeskError(
          400,
          'invalid_input',
          'Supply ticketId and action reset, or topup with amountUsd 0-10.',
        );
      await desk.getTicket(body.ticketId);
      if (active.has(body.ticketId))
        throw new HelpdeskError(409, 'turn_running', 'A turn is running for this ticket.');
      const spent = adjustBudget(ledger, body.ticketId, change);
      return json(res, 200, { ticketId: body.ticketId, budgetUsd, spentUsd: spent });
    }
    if (url.pathname === '/api/run' && req.method === 'POST') {
      const body = await input(req);
      if (
        !body ||
        typeof body !== 'object' ||
        Object.keys(body).some((k) => !['ticketId', 'message'].includes(k)) ||
        typeof body.ticketId !== 'string' ||
        typeof body.message !== 'string' ||
        !body.message.trim() ||
        body.message.length > 4000
      ) {
        throw new HelpdeskError(400, 'invalid_input', 'Supply ticketId and a message of 1–4000 characters');
      }
      const { ticketId, message } = body;
      await desk.getTicket(ticketId);
      if (active.has(ticketId))
        return json(res, 409, { error: { message: 'A turn is already running for this ticket' } });
      active.add(ticketId);
      let client: Awaited<ReturnType<typeof createMcpClient>> | undefined;
      try {
        db.prepare('INSERT OR IGNORE INTO conversations(id) VALUES(?)').run(ticketId);
        const turn = tracer.startSpan('invoke_agent counterdesk-support', {
          kind: SpanKind.INTERNAL,
          attributes: {
            'gen_ai.operation.name': 'invoke_agent',
            'gen_ai.agent.name': 'counterdesk-support',
            'gen_ai.system': provider.system,
            'gen_ai.request.model': provider.name,
            'support.tenant.id': desk.tenantId,
            'support.ticket.id': ticketId,
            'support.conversation.id': ticketId,
          },
        });
        const parent = contextOf(turn);
        try {
          const usage = { input: 0, output: 0, cost: 0 };
          const started = Date.now();
          client = await createMcpClient({
            env: {
              HELPDESK_BASE_URL: 'http://127.0.0.1:' + address.port,
              HELPDESK_AGENT_TOKEN: desk.tokenForTicket(ticketId),
              HELPDESK_TICKET_ID: ticketId,
            },
          });
          tracer
            .startSpan(
              'mcp.initialize',
              { startTime: started, attributes: { 'support.conversation.id': ticketId } },
              parent,
            )
            .end();
          const result = await runAgent({
            conversationId: ticketId,
            message,
            history: history(ticketId),
            toolClient: client,
            provider,
            budgetUsd,
            ledger,
            tracing: { tracer, parent },
            onEvent(event) {
              if (event.name !== 'gen_ai.chat' || event.attributes['error.type']) return;
              usage.input += Number(event.attributes['gen_ai.usage.input_tokens'] ?? 0);
              usage.output += Number(event.attributes['gen_ai.usage.output_tokens'] ?? 0);
              usage.cost += Number(event.attributes['support.cost_usd'] ?? 0);
            },
          });
          db.prepare('UPDATE conversations SET history=? WHERE id=?').run(
            JSON.stringify(result.history),
            ticketId,
          );
          turn.setAttribute('support.status', result.status);
          turn.setAttribute('support.balance_usd', result.spentUsd);
          // Totals for the whole turn, so a trace list shows what a conversation cost without opening every call.
          turn.setAttributes({
            'gen_ai.usage.input_tokens': usage.input,
            'gen_ai.usage.output_tokens': usage.output,
            'support.cost_usd': usage.cost,
            // The cost is an estimate from the price table (or the provider's own report), not an invoice.
            'support.cost.estimated': true,
            'support.cost.price_table_as_of': priceTable.asOf,
          });
          turn.end();
          try {
            await usageStore.record({
              tenantId: desk.tenantId,
              ticketId,
              model: provider.name,
              inputTokens: usage.input,
              outputTokens: usage.output,
              costUsd: usage.cost,
              traceId: turn.spanContext().traceId,
            });
          } catch {
            // A failed usage write must not change the reply the customer already earned.
            console.error('Could not record model usage for the tenant totals');
          }
          return json(res, 200, {
            reply: result.reply,
            status: result.status,
            traceId: turn.spanContext().traceId,
          });
        } catch (error) {
          turn.setAttribute('support.status', 'failed');
          failSpan(turn, error);
          turn.end();
          throw error;
        }
      } finally {
        client?.close();
        active.delete(ticketId);
      }
    }
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    const asset = assets.get(path);
    if (req.method === 'GET' && asset) {
      const mime = path.endsWith('.html')
        ? 'text/html'
        : path.endsWith('.css')
          ? 'text/css'
          : path.endsWith('.js')
            ? 'text/javascript'
            : 'image/svg+xml';
      const headers: Record<string, string> = { 'Content-Type': mime, 'Cache-Control': 'no-cache' };
      if (path === '/index.html' && consoleSession)
        headers['Set-Cookie'] = `counterdesk_console=${consoleSession}; HttpOnly; SameSite=Strict; Path=/`;
      res.writeHead(200, headers).end(asset);
      return;
    }
    json(res, 404, { error: { message: 'Route not found' } });
  } catch (error) {
    const known = error instanceof HelpdeskError;
    json(res, known ? error.status : 500, {
      error: { message: known ? error.message : 'Request failed. See the local trace for this turn.' },
    });
  }
});
server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  if (address && typeof address === 'object')
    console.log('Counterdesk ready at http://127.0.0.1:' + address.port);
});
// Optional remote MCP endpoint (Streamable HTTP, OAuth 2.1 resource server). Off unless MCP_HTTP_PORT is set.
const remote = env.MCP_HTTP_PORT ? await startRemoteMcp(env, desk.execute) : undefined;
function stop() {
  workerStop.abort();
  void remote?.close();
  server.close(async () => {
    await worker;
    try {
      await telemetry.shutdown();
      traces.close();
    } finally {
      await desk.close();
      db.close();
    }
  });
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);

function collectorEndpoint(vars: NodeJS.ProcessEnv): string | undefined {
  if (vars.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) return vars.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  const base = vars.OTEL_EXPORTER_OTLP_ENDPOINT;
  return base ? base.replace(/\/$/, '') + '/v1/traces' : undefined;
}
