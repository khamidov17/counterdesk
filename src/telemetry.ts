import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SpanStatusCode } from '@opentelemetry/api';
import type { ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace-node';

type Attributes = Record<string, unknown>;

export interface TraceSpan {
  name: string;
  spanId: string;
  parentSpanId: string;
  startTime: number;
  endTime: number;
  status: 'ok' | 'error' | 'unset';
  attributes: Attributes;
}

export interface TraceRecord {
  traceId: string;
  /** Empty while the root span is still open. */
  rootSpanId: string;
  conversationId: string;
  ticketId?: string;
  name: string;
  startTime: number;
  endTime: number | null;
  status: string;
  spans: TraceSpan[];
  usage: { inputTokens: number; outputTokens: number; costUsd: number; reservedUsd: number };
}

/** How long after its lease expires a claimed refund attempt without an outcome counts as lost. */
const LEASE_GRACE_MS = 5000;

const ms = (time: [number, number]) => time[0] * 1000 + time[1] / 1e6;

function plain(attributes: Attributes): Attributes {
  return Object.fromEntries(Object.entries(attributes).filter(([, v]) => v !== undefined && v !== null));
}

/**
 * The local trace explorer's store. It is fed by the OpenTelemetry SDK: every finished span from any
 * process of the service (console, MCP-driven helpdesk calls, refund workers) lands in one SQLite file
 * and is grouped by W3C trace ID.
 */
export function createTraceStore({ file }: { file: string }) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS spans (
      seq INTEGER PRIMARY KEY,
      trace_id TEXT NOT NULL,
      span_id TEXT NOT NULL,
      conversation TEXT NOT NULL,
      started REAL NOT NULL,
      record TEXT NOT NULL,
      UNIQUE(trace_id, span_id)
    );
    CREATE INDEX IF NOT EXISTS spans_by_conversation ON spans(conversation, trace_id);
    CREATE INDEX IF NOT EXISTS spans_by_trace ON spans(trace_id, started);
  `);
  const insert = db.prepare(
    'INSERT OR REPLACE INTO spans(trace_id,span_id,conversation,started,record) VALUES(?,?,?,?,?)',
  );
  let warned = false;

  const processor: SpanProcessor = {
    onStart() {},
    onEnd(span: ReadableSpan) {
      try {
        const context = span.spanContext();
        const attributes = plain({ ...span.attributes });
        const record: TraceSpan = {
          name: span.name,
          spanId: context.spanId,
          parentSpanId: span.parentSpanContext?.spanId ?? '',
          startTime: ms(span.startTime),
          endTime: ms(span.endTime),
          status:
            span.status.code === SpanStatusCode.ERROR
              ? 'error'
              : span.status.code === SpanStatusCode.OK
                ? 'ok'
                : 'unset',
          attributes,
        };
        insert.run(
          context.traceId,
          context.spanId,
          String(attributes['support.conversation.id'] ?? attributes['support.ticket.id'] ?? ''),
          record.startTime,
          JSON.stringify(record),
        );
      } catch {
        // The explorer is not the system of record. Never let it break a refund or a customer turn.
        if (!warned) {
          warned = true;
          process.emitWarning('Could not record a span for the trace explorer.', {
            code: 'TRACE_STORE_UNAVAILABLE',
          });
        }
      }
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  };

  function assemble(traceId: string): TraceRecord | undefined {
    const rows = db.prepare('SELECT record FROM spans WHERE trace_id=? ORDER BY started, seq').all(traceId);
    if (!rows.length) return undefined;
    const spans: TraceSpan[] = rows.map((row) => JSON.parse(String(row.record)));
    const ids = new Set(spans.map((s) => s.spanId));
    // A worker that dies after claiming a job never ends its attempt span. The claim span, written at
    // once, remains. Once the lease and a grace period pass, show the attempt as an unconfirmed outcome.
    const now = Date.now();
    let lost = false;
    for (const claim of [...spans]) {
      const expires = Number(claim.attributes['support.lease.expires_at']);
      if (claim.name !== 'refund.claim' || ids.has(claim.parentSpanId) || !(expires <= now - LEASE_GRACE_MS))
        continue;
      lost = true;
      spans.push({
        name: 'refund.lease_expired',
        spanId: createHash('sha256').update(claim.spanId).digest('hex').slice(0, 16),
        parentSpanId: claim.parentSpanId,
        startTime: expires,
        endTime: expires,
        status: 'error',
        attributes: {
          ...claim.attributes,
          'support.status': 'lease_expired',
          'error.type': 'outcome_unconfirmed',
        },
      });
    }
    const root = spans.find((s) => !s.parentSpanId);
    const first = root ?? spans[0]!;
    const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, reservedUsd: 0 };
    const amount = (span: TraceSpan, key: string) => {
      const n = span.attributes[key];
      return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;
    };
    for (const span of spans) {
      if (span.attributes['gen_ai.operation.name'] !== 'chat') continue;
      usage.inputTokens += amount(span, 'gen_ai.usage.input_tokens');
      usage.outputTokens += amount(span, 'gen_ai.usage.output_tokens');
      usage.costUsd += amount(span, 'support.cost_usd');
      usage.reservedUsd += amount(span, 'support.reserved_usd');
    }
    const conversation = String(
      first.attributes['support.conversation.id'] ?? first.attributes['support.ticket.id'] ?? '',
    );
    return {
      traceId,
      rootSpanId: root?.spanId ?? '',
      conversationId: conversation,
      ticketId: first.attributes['support.ticket.id'] as string | undefined,
      name: root ? root.name : first.name.startsWith('refund.') ? 'Refund worker attempt' : first.name,
      startTime: Math.min(...spans.map((s) => s.startTime)),
      endTime: root ? root.endTime : null,
      status: root
        ? String(root.attributes['support.status'] ?? (root.status === 'error' ? 'failed' : 'completed'))
        : lost
          ? 'lease_expired'
          : 'running',
      spans: spans.sort((a, b) => a.startTime - b.startTime),
      usage,
    };
  }

  function list(conversationId?: string): TraceRecord[] {
    const rows =
      conversationId === undefined
        ? db
            .prepare(
              'SELECT trace_id FROM spans GROUP BY trace_id ORDER BY min(started) DESC, max(seq) DESC LIMIT 100',
            )
            .all()
        : db
            .prepare(
              `SELECT trace_id FROM spans WHERE trace_id IN (SELECT trace_id FROM spans WHERE conversation=?)
               GROUP BY trace_id ORDER BY min(started) DESC, max(seq) DESC LIMIT 100`,
            )
            .all(conversationId);
    return rows.map((row) => assemble(String(row.trace_id))!);
  }

  return {
    processor,
    get: assemble,
    list,
    close() {
      db.close();
    },
  };
}
