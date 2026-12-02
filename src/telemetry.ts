import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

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
}

function otlpAttributes(attributes: Attributes) {
  return Object.entries(attributes).filter(([,v]) => v !== undefined && v !== null).map(([key,v]) => {
    let value;
    if (typeof v === "boolean") value = { boolValue: v };
    else if (typeof v === "number" && Number.isSafeInteger(v)) value = { intValue: String(v) };
    else if (typeof v === "number" && Number.isFinite(v)) value = { doubleValue: v };
    else value = { stringValue: typeof v === "string" ? v : JSON.stringify(v) };
    return { key, value };
  });
}

function otlpBody(trace: TraceRecord) {
  const root: TraceSpan = {
    name: trace.name, spanId: trace.rootSpanId, parentSpanId: "",
    startTime: trace.startTime, endTime: trace.endTime ?? trace.startTime,
    attributes: { "support.conversation.id": trace.conversationId, "support.ticket.id": trace.ticketId, "support.status": trace.status },
  };
  const spans = [root, ...trace.spans].map(s => ({
    traceId: trace.traceId, spanId: s.spanId, ...(s.parentSpanId && { parentSpanId: s.parentSpanId }),
    name: s.name, kind: 1,
    startTimeUnixNano: String(BigInt(Math.trunc(s.startTime)) * 1_000_000n),
    endTimeUnixNano: String(BigInt(Math.trunc(s.endTime)) * 1_000_000n),
    attributes: otlpAttributes(s.attributes),
    status: { code: s.attributes["error.type"] || ["failed","error","timeout","tool_error","provider_error"].includes(String(s.attributes["support.status"])) ? 2 : 0 },
  }));
  return { resourceSpans: [{
    resource: { attributes: otlpAttributes({ "service.name": "support-agent" }) },
    scopeSpans: [{ scope: { name: "support-agent.runtime", version: "1.0.0" }, spans }],
  }] };
}

export function createTraceStore({ file, endpoint }: StoreOptions) {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS traces (
      id TEXT PRIMARY KEY, conversation TEXT NOT NULL, started INTEGER NOT NULL,
      record TEXT NOT NULL, export_pending INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS by_conversation ON traces(conversation, started DESC);
  `);
  const persist = db.prepare(`INSERT INTO traces(id,conversation,started,record,export_pending)
    VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record,export_pending=excluded.export_pending`);
  function save(record: TraceRecord, pending = false) {
    persist.run(record.traceId, record.conversationId, record.startTime, JSON.stringify(record), Number(pending));
  }
  const decode = (row: Record<string, unknown>): TraceRecord => JSON.parse(String(row.record));
  function get(traceId: string) {
    const row = db.prepare("SELECT record FROM traces WHERE id=?").get(traceId);
    return row ? decode(row) : undefined;
  }
  function list(conversationId?: string): TraceRecord[] {
    const rows = conversationId === undefined
      ? db.prepare("SELECT record FROM traces ORDER BY started DESC,rowid DESC").all()
      : db.prepare("SELECT record FROM traces WHERE conversation=? ORDER BY started DESC,rowid DESC").all(conversationId);
    return rows.map(decode);
  }

  // Keep completed traces in a durable outbox until a collector acknowledges receipt.
  let inflight: Promise<void> = Promise.resolve();
  async function drain() {
    if (!endpoint) return;
    const pending = db.prepare("SELECT record FROM traces WHERE export_pending=1 ORDER BY started").all();
    for (const row of pending) {
      const record = decode(row);
      const response = await fetch(endpoint, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(otlpBody(record)), signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`OTLP collector returned HTTP ${response.status}`);
      const body = await response.text();
      const rejected = body ? Number(JSON.parse(body).partialSuccess?.rejectedSpans ?? 0) : 0;
      db.prepare("UPDATE traces SET export_pending=0 WHERE id=?").run(record.traceId);
      // OTLP partial success is terminal. Retrying would duplicate accepted spans.
      if (rejected > 0) process.emitWarning(`OTLP collector rejected ${rejected} spans in trace ${record.traceId}`);
    }
  }
  function flush(): Promise<void> {
    inflight = inflight.catch(() => {}).then(drain);
    return inflight;
  }
  function scheduleExport() {
    if (endpoint) void flush().catch(() => {
      // A subsequent completed trace, explicit flush, or process restart retries the outbox.
    });
  }

  function begin(input: { conversationId: string; ticketId?: string; name?: string; startTime?: number }) {
    const record: TraceRecord = {
      traceId: randomBytes(16).toString("hex"), rootSpanId: randomBytes(8).toString("hex"),
      conversationId: input.conversationId, ticketId: input.ticketId,
      name: input.name ?? "support.conversation", startTime: input.startTime ?? Date.now(), endTime: null,
      status: "running", spans: [], usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, reservedUsd: 0 },
    };
    save(record);
    function onEvent(event: TraceEvent) {
      if (record.endTime !== null) throw new Error("Cannot append to a finished trace");
      const span = { ...event, attributes: { ...event.attributes }, spanId: randomBytes(8).toString("hex"), parentSpanId: record.rootSpanId };
      record.spans.push(span);
      if (event.name === "gen_ai.chat") {
        const amount = (key: string) => {
          const n = event.attributes[key];
          return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0;
        };
        record.usage.inputTokens += amount("gen_ai.usage.input_tokens");
        record.usage.outputTokens += amount("gen_ai.usage.output_tokens");
        record.usage.costUsd += amount("support.cost_usd");
        record.usage.reservedUsd += amount("support.reserved_usd");
      }
      save(record);
    }
    function end(outcome: { status?: string; reply?: string } = {}) {
      if (record.endTime === null) {
        record.endTime = Math.max(Date.now(), record.startTime, ...record.spans.map(s => s.endTime));
        record.status = outcome.status ?? "completed";
        save(record, Boolean(endpoint));
        scheduleExport();
      }
      return structuredClone(record);
    }
    return { traceId: record.traceId, onEvent, end };
  }
  scheduleExport();
  return { begin, get, list, flush, async close() { try { await flush(); } finally { db.close(); } } };
}
