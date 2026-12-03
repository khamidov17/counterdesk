import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createHelpdesk } from './helpdesk.ts';
import { initTelemetry } from './otel.ts';
import { runRefundWorker } from './refund-worker.ts';
import { createTraceStore } from './telemetry.ts';

// Worker spans continue the trace of the agent turn that requested the refund (the traceparent is stored
// with the approval). They share the explorer's SQLite file and, if configured, the OTLP collector.
const traces = createTraceStore({ file: resolve(process.env.DATA_DIR ?? '.data', 'traces.sqlite') });
const base = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
const telemetry = initTelemetry({
  processors: [traces.processor],
  endpoint:
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ??
    (base ? base.replace(/\/$/, '') + '/v1/traces' : undefined),
  role: 'refund-worker',
});
const desk = createHelpdesk({
  tracer: telemetry.tracer,
  file: resolve(process.env.DATA_DIR ?? '.data', 'helpdesk.sqlite'),
  agentToken: randomUUID(),
  reviewerToken: randomUUID(),
  stripeTestKey: process.env.STRIPE_SECRET_KEY,
  stripePaymentIntent: process.env.STRIPE_PAYMENT_INTENT,
});
const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
try {
  await runRefundWorker(desk.processRefund, controller.signal);
} finally {
  desk.close();
  await telemetry.shutdown();
  traces.close();
}
