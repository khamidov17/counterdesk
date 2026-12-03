import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Context,
  type Span,
  type SpanContext,
  type Tracer,
} from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, NodeTracerProvider, type SpanProcessor } from '@opentelemetry/sdk-trace-node';

export const SERVICE_NAME = 'counterdesk';
export { ROOT_CONTEXT, SpanKind, SpanStatusCode, trace };
export type { Context, Span, SpanContext, Tracer };

export interface Telemetry {
  tracer: Tracer;
  /** Delivers pending spans to the collector. */
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

/**
 * Builds a tracer provider with service.name "counterdesk". Finished spans go to every processor given
 * (the local trace explorer) and, when an endpoint is set, to an OTLP/HTTP collector.
 */
export function initTelemetry(options: {
  processors?: SpanProcessor[];
  endpoint?: string;
  /** Distinguishes processes of the same service, e.g. "console" or "refund-worker". */
  role?: string;
}): Telemetry {
  const spanProcessors = [...(options.processors ?? [])];
  if (options.endpoint) {
    spanProcessors.push(
      new BatchSpanProcessor(new OTLPTraceExporter({ url: options.endpoint }), { scheduledDelayMillis: 500 }),
    );
  }
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({
      'service.name': SERVICE_NAME,
      ...(options.role && { 'service.namespace': options.role }),
    }),
    spanProcessors,
  });
  return {
    tracer: provider.getTracer('counterdesk', '1.0.0'),
    flush: () => provider.forceFlush(),
    shutdown: () => provider.shutdown(),
  };
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

export function formatTraceparent(span: SpanContext): string {
  return `00-${span.traceId}-${span.spanId}-${span.traceFlags.toString(16).padStart(2, '0')}`;
}

/** Parses a W3C traceparent header into a context that new spans can be parented to. */
export function contextFromTraceparent(header: unknown): Context | undefined {
  if (typeof header !== 'string') return undefined;
  const match = TRACEPARENT.exec(header);
  if (!match || /^0+$/.test(match[1]!) || /^0+$/.test(match[2]!)) return undefined;
  return trace.setSpanContext(ROOT_CONTEXT, {
    traceId: match[1]!,
    spanId: match[2]!,
    traceFlags: Number.parseInt(match[3]!, 16) & TraceFlags.SAMPLED ? TraceFlags.SAMPLED : TraceFlags.NONE,
    isRemote: true,
  });
}

export function contextOf(span: Span): Context {
  return trace.setSpan(ROOT_CONTEXT, span);
}

export function failSpan(span: Span, error: unknown, type?: string) {
  const name = type ?? (error instanceof Error ? error.name : 'Error');
  span.setAttribute('error.type', name);
  span.setStatus({ code: SpanStatusCode.ERROR, message: name });
}
