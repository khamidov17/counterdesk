import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createHelpdesk } from './helpdesk.ts';
import { runRefundWorker } from './refund-worker.ts';
import { createTraceStore } from './telemetry.ts';

const traces = createTraceStore({
  file: resolve(process.env.DATA_DIR ?? '.data', 'traces.sqlite'),
  writerOnly: true,
});
const desk = createHelpdesk({
  onRefundAttempt: traces.onRefundAttempt,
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
  await traces.close();
}
