import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fail, HelpdeskError, object } from './helpdesk-domain.ts';
import type { Approval, ReviewDecision, ToolContext } from './helpdesk-domain.ts';
import {
  contextFromTraceparent,
  failSpan,
  formatTraceparent,
  SpanKind,
  type Span,
  type Tracer,
} from './otel.ts';

export function secureEqual(x: string, y: string): boolean {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(x), digest(y));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let bytes = 0;
  const parts: Buffer[] = [];
  for await (const part of req) {
    const chunk = Buffer.from(part);
    bytes += chunk.length;
    if (bytes > 16384) return fail(413, 'body_too_large', 'Request body exceeds 16 KiB.');
    parts.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString());
  } catch {
    return fail(400, 'invalid_json', 'Expected valid JSON.');
  }
}

interface Deps {
  isReviewer(req: IncomingMessage): boolean;
  tokenForTicket(ticketId: string): string;
  execute(name: string, input: unknown, context: ToolContext): Promise<unknown>;
  decide(id: string, decision: ReviewDecision, options?: { deferRefund?: boolean }): Promise<Approval>;
  listApprovals(ticketId?: string): Promise<Approval[]>;
  tracer?: Tracer;
}

/** HTTP routes: agent tool calls (per-ticket credential) and reviewer decisions (reviewer credential). */
export function createHttpHandler({
  isReviewer,
  tokenForTicket,
  execute,
  decide,
  listApprovals,
  tracer,
}: Deps) {
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const tool = /^\/api\/tools\/([a-z_]+)$/.exec(url.pathname);
    const review = /^\/api\/approvals\/([\w-]+)$/.exec(url.pathname);
    const queue = url.pathname === '/api/approvals';
    if (!tool && !review && !queue) return false;
    let data: unknown;
    let status = 200;
    let span: Span | undefined;
    try {
      const ticketId = String(req.headers['x-ticket-id'] ?? '');
      const authorized = tool
        ? secureEqual(req.headers.authorization ?? '', 'Bearer ' + tokenForTicket(ticketId))
        : isReviewer(req);
      if (!authorized) {
        fail(401, 'unauthorized', 'Valid credentials are required.');
      }
      if (tool && req.method === 'POST') {
        // Server span, child of the agent's execute_tool span when the MCP server forwarded its traceparent.
        span = tracer?.startSpan(
          'POST /api/tools/' + tool[1],
          {
            kind: SpanKind.SERVER,
            attributes: {
              'http.request.method': 'POST',
              'url.path': url.pathname,
              'gen_ai.tool.name': tool[1]!,
              'support.ticket.id': ticketId,
              'support.conversation.id': ticketId,
            },
          },
          contextFromTraceparent(req.headers.traceparent),
        );
        data = await execute(tool[1]!, await readBody(req), {
          ticketId,
          idempotencyKey: req.headers['idempotency-key'] as string | undefined,
          traceparent: span ? formatTraceparent(span.spanContext()) : undefined,
        });
      } else if (review && req.method === 'POST') {
        const { decision } = object(await readBody(req), ['decision']);
        if (decision !== 'approve' && decision !== 'deny' && decision !== 'retry')
          return fail(400, 'invalid_input', 'Invalid review decision.');
        const approval = await decide(review[1]!, decision, { deferRefund: true });
        data = approval;
        if (approval.status === 'processing') status = 202;
      } else if (queue && req.method === 'GET') {
        data = await listApprovals(url.searchParams.get('ticketId') ?? undefined);
      } else fail(405, 'method_not_allowed', 'Unsupported HTTP method.');
    } catch (err) {
      const e =
        err instanceof HelpdeskError
          ? err
          : new HelpdeskError(500, 'internal_error', 'Helpdesk request failed.');
      status = e.status;
      data = { error: { code: e.code, message: e.message } };
      if (span) {
        span.setAttribute('error.type', e.code);
        if (status >= 500) failSpan(span, e, e.code);
      }
    }
    span?.setAttribute('http.response.status_code', status);
    span?.end();
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(JSON.stringify(data));
    return true;
  }
  return handle;
}
