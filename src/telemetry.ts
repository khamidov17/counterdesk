import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { RefundAttempt, RefundOutcome, ReviewEvent } from './helpdesk.ts';

type Attributes = Record<string, unknown>;

export interface TraceEvent {
  name: string;
  startTime: number;
  endTime: number;
  attributes: Attributes;
}

export interface TraceSpan extends TraceEvent {
  spanId: string;
  parentSpanId: string;
}

export interface TraceRecord {
  traceId: string;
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

interface StoreOptions {
  file: string;
  /** Full OTLP/HTTP traces URL, normally ending in /v1/traces. */
  endpoint?: string;
  /** Workers enqueue completed spans. Only the console delivers the shared OTLP outbox. */
  writerOnly?: boolean;
}

function otlpAttributes(attributes: Attributes) {
  return Object.entries(attributes)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([key, v]) => {
      let value;
      if (typeof v === 'boolean') value = { boolValue: v };
      else if (typeof v === 'number' && Number.isSafeInteger(v)) value = { intValue: String(v) };
      else if (typeof v === 'number' && Number.isFinite(v)) value = { doubleValue: v };
      else value = { stringValue: typeof v === 'string' ? v : JSON.stringify(v) };
      return { key, value };
    });
}

function otlpBody(trace: TraceRecord) {
  const root: TraceSpan = {
    name: trace.name,
    spanId: trace.rootSpanId,
    parentSpanId: '',
    startTime: trace.startTime,
    endTime: trace.endTime ?? trace.startTime,
    attributes: {
      'support.conversation.id': trace.conversationId,
      'support.ticket.id': trace.ticketId,
      'support.status': trace.status,
    },
  };
  const spans = [root, ...trace.spans].map((s) => ({
    traceId: trace.traceId,
    spanId: s.spanId,
    ...(s.parentSpanId && { parentSpanId: s.parentSpanId }),
    name: s.name,
    kind: 1,
    startTimeUnixNano: String(BigInt(Math.trunc(s.startTime)) * 1_000_000n),
    endTimeUnixNano: String(BigInt(Math.trunc(s.endTime)) * 1_000_000n),
    attributes: otlpAttributes(s.attributes),
    status: {
      code:
        s.attributes['error.type'] ||
        ['failed', 'error', 'timeout', 'tool_error', 'provider_error'].includes(
          String(s.attributes['support.status']),
        )
          ? 2
          : 0,
    },
  }));
  return {
    resourceSpans: [
      {
        resource: { attributes: otlpAttributes({ 'service.name': 'support-agent' }) },
        scopeSpans: [{ scope: { name: 'support-agent.runtime', version: '1.0.0' }, spans }],
      },
    ],
  };
}

export function createTraceStore({ file, endpoint, writerOnly = false }: StoreOptions) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS traces (
      id TEXT PRIMARY KEY, conversation TEXT NOT NULL, started INTEGER NOT NULL,
      record TEXT NOT NULL, export_pending INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS trace_export_leases (trace_id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS pending_trace_exports ON traces(started) WHERE export_pending=1;
    CREATE INDEX IF NOT EXISTS open_refund_traces ON traces(json_extract(record,'$.spans[0].attributes."support.lease.expires_at"'))
      WHERE json_extract(record,'$.name')='Refund worker attempt' AND json_extract(record,'$.endTime') IS NULL;
    CREATE INDEX IF NOT EXISTS by_conversation ON traces(conversation, started DESC);
  `);
  const persist = db.prepare(`INSERT INTO traces(id,conversation,started,record,export_pending)
    VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record,export_pending=excluded.export_pending
    WHERE json_extract(traces.record,'$.endTime') IS NULL`);
  function save(record: TraceRecord, pending = false) {
    persist.run(
      record.traceId,
      record.conversationId,
      record.startTime,
      JSON.stringify(record),
      Number(pending),
    );
  }
  const decode = (row: Record<string, unknown>): TraceRecord => JSON.parse(String(row.record));
  function expireWorkerTraces() {
    // Leave a grace period for a live, fenced worker to report a late response.
    const rows = db
      .prepare(
        `SELECT record FROM traces WHERE json_extract(record,'$.name')='Refund worker attempt'
      AND json_extract(record,'$.endTime') IS NULL
      AND json_extract(record,'$.spans[0].attributes."support.lease.expires_at"') <= ?`,
      )
      .all(Date.now() - 5000);
    for (const row of rows) {
      const record = decode(row);
      const claimed = record.spans[0];
      record.status = 'lease_expired';
      record.endTime = Number(claimed.attributes['support.lease.expires_at']);
      record.spans.push({
        name: 'refund.lease_expired',
        startTime: record.endTime,
        endTime: record.endTime,
        parentSpanId: record.rootSpanId,
        spanId: randomBytes(8).toString('hex'),
        attributes: {
          ...claimed.attributes,
          'support.status': 'lease_expired',
          'error.type': 'outcome_unconfirmed',
        },
      });
      save(record, writerOnly || Boolean(endpoint));
    }
  }
  function get(traceId: string) {
    const row = db.prepare('SELECT record FROM traces WHERE id=?').get(traceId);
    return row ? decode(row) : undefined;
  }
  function list(conversationId?: string): TraceRecord[] {
    expireWorkerTraces();
    const rows =
      conversationId === undefined
        ? db.prepare('SELECT record FROM traces ORDER BY started DESC,rowid DESC').all()
        : db
            .prepare('SELECT record FROM traces WHERE conversation=? ORDER BY started DESC,rowid DESC')
            .all(conversationId);
    return rows.map(decode);
  }

  // Keep completed traces in a durable outbox until a collector acknowledges receipt.
  let inflight: Promise<void> = Promise.resolve();
  async function drain() {
    if (writerOnly || !endpoint) return;
    expireWorkerTraces();
    const pending = db.prepare('SELECT record FROM traces WHERE export_pending=1 ORDER BY started').all();
    for (const row of pending) {
      const record = decode(row);
      const owner = randomBytes(16).toString('hex');
      const now = Date.now();
      // A second console may share the database during a restart. Recheck pending and claim atomically.
      const lease = db
        .prepare(
          `INSERT INTO trace_export_leases(trace_id,owner,expires)
        SELECT id,?,? FROM traces WHERE id=? AND export_pending=1
        ON CONFLICT(trace_id) DO UPDATE SET owner=excluded.owner,expires=excluded.expires
        WHERE trace_export_leases.expires<=?`,
        )
        .run(owner, now + 15000, record.traceId, now);
      if (!lease.changes) continue;
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(otlpBody(record)),
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`OTLP collector returned HTTP ${response.status}`);
        }
        const body = await response.text();
        const rejected = body ? Number(JSON.parse(body).partialSuccess?.rejectedSpans ?? 0) : 0;
        db.prepare(
          `UPDATE traces SET export_pending=0 WHERE id=? AND EXISTS
          (SELECT 1 FROM trace_export_leases WHERE trace_id=traces.id AND owner=?)`,
        ).run(record.traceId, owner);
        // OTLP partial success is terminal. Retrying would duplicate accepted spans.
        if (rejected > 0)
          process.emitWarning(`OTLP collector rejected ${rejected} spans in trace ${record.traceId}`);
      } finally {
        db.prepare('DELETE FROM trace_export_leases WHERE trace_id=? AND owner=?').run(record.traceId, owner);
      }
    }
  }
  function flush(): Promise<void> {
    inflight = inflight.catch(() => {}).then(drain);
    return inflight;
  }
  function scheduleExport() {
    if (!writerOnly && endpoint)
      void flush().catch(() => {
        // A subsequent completed trace, explicit flush, or process restart retries the outbox.
      });
  }

  function begin(input: {
    conversationId: string;
    ticketId?: string;
    name?: string;
    startTime?: number;
    firstEvent?: TraceEvent;
  }) {
    const record: TraceRecord = {
      traceId: randomBytes(16).toString('hex'),
      rootSpanId: randomBytes(8).toString('hex'),
      conversationId: input.conversationId,
      ticketId: input.ticketId,
      name: input.name ?? 'support.conversation',
      startTime: input.startTime ?? Date.now(),
      endTime: null,
      status: 'running',
      spans: [],
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, reservedUsd: 0 },
    };
    if (input.firstEvent) onEvent(input.firstEvent);
    else save(record);
    function onEvent(event: TraceEvent) {
      if (record.endTime !== null) throw new Error('Cannot append to a finished trace');
      const span = {
        ...event,
        attributes: { ...event.attributes },
        spanId: randomBytes(8).toString('hex'),
        parentSpanId: record.rootSpanId,
      };
      record.spans.push(span);
      if (event.name === 'gen_ai.chat') {
        const amount = (key: string) => {
          const n = event.attributes[key];
          return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;
        };
        record.usage.inputTokens += amount('gen_ai.usage.input_tokens');
        record.usage.outputTokens += amount('gen_ai.usage.output_tokens');
        record.usage.costUsd += amount('support.cost_usd');
        record.usage.reservedUsd += amount('support.reserved_usd');
      }
      save(record);
    }
    function end(outcome: { status?: string; reply?: string } = {}) {
      if (record.endTime === null) {
        record.endTime = Math.max(Date.now(), record.startTime, ...record.spans.map((s) => s.endTime));
        record.status = outcome.status ?? 'completed';
        save(record, writerOnly || Boolean(endpoint));
        scheduleExport();
      }
      return structuredClone(record);
    }
    return { traceId: record.traceId, onEvent, end };
  }
  function onReview(event: ReviewEvent) {
    const trace = begin({
      conversationId: event.ticketId,
      ticketId: event.ticketId,
      name: 'Human review',
      startTime: event.startedAt,
    });
    trace.onEvent({
      name: 'helpdesk.' + event.action,
      startTime: event.startedAt,
      endTime: event.startedAt + event.durationMs,
      attributes: {
        'support.approval.id': event.approvalId,
        'support.decision': event.decision,
        'support.status': event.status,
        ...(event.errorCode && { 'error.type': event.errorCode }),
      },
    });
    trace.end({ status: event.ok ? event.status : 'failed' });
  }
  function onRefundAttempt(input: RefundAttempt) {
    const attrs = {
      'support.approval.id': input.approvalId,
      'support.attempt': input.attempt,
      'support.lease.expires_at': input.leaseExpiresAt,
    };
    const trace = begin({
      conversationId: input.ticketId,
      ticketId: input.ticketId,
      name: 'Refund worker attempt',
      startTime: input.startedAt,
      firstEvent: {
        name: 'refund.claim',
        startTime: input.startedAt,
        endTime: input.startedAt,
        attributes: attrs,
      },
    });
    return (outcome: RefundOutcome) => {
      trace.onEvent({
        name: 'refund.provider',
        startTime: input.startedAt,
        endTime: outcome.providerEndedAt,
        attributes: {
          ...attrs,
          'support.provider.status': outcome.providerStatus,
          ...(outcome.providerStatus === 'unconfirmed' && { 'error.type': 'provider_unconfirmed' }),
        },
      });
      trace.onEvent({
        name: 'refund.settle',
        startTime: outcome.providerEndedAt,
        endTime: Date.now(),
        attributes: {
          ...attrs,
          'support.status': outcome.status,
          ...(outcome.errorCode && { 'error.type': outcome.errorCode }),
        },
      });
      trace.end({ status: outcome.status });
    };
  }
  scheduleExport();
  // Worker processes cannot wake the console's in-memory exporter. Poll only while it is idle.
  let polling = false;
  const timer =
    !writerOnly && endpoint
      ? setInterval(() => {
          if (!polling) {
            polling = true;
            void flush()
              .catch(() => {})
              .finally(() => {
                polling = false;
              });
          }
        }, 1000).unref()
      : undefined;
  return {
    begin,
    get,
    list,
    flush,
    onReview,
    onRefundAttempt,
    async close() {
      clearInterval(timer);
      try {
        await flush();
      } finally {
        db.close();
      }
    },
  };
}
