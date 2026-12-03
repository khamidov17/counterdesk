// Child process for crash tests and the benchmark. Only the gateway is substituted.
import { once } from 'node:events';
import { initTelemetry } from '../../src/otel.ts';
import { createTraceStore } from '../../src/telemetry.ts';
import { createHelpdesk } from '../helpers.mjs';
import { runRefundWorker } from '../../src/refund-worker.ts';

const { file, traceFile, providerUrl, leaseMs, pauseAt, pollMs } = JSON.parse(process.argv[2]);
async function checkpoint(stage) {
  if (stage !== pauseAt) return;
  const resumed = once(process, 'message');
  process.send(stage);
  await resumed;
}
const traces = createTraceStore({ file: traceFile });
const telemetry = initTelemetry({ processors: [traces.processor] });
const desk = createHelpdesk({
  tracer: telemetry.tracer,
  file,
  leaseMs,
  agentToken: 'fixture-agent',
  reviewerToken: 'fixture-reviewer',
  refundGateway: async (request) => {
    await checkpoint('before-send');
    const res = await fetch(providerUrl, {
      method: 'POST',
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error('Simulator unavailable');
    const receipt = await res.json();
    await checkpoint('after-receipt');
    return receipt;
  },
});
const stop = new AbortController();
process.on('SIGTERM', () => stop.abort());
const start = once(process, 'message');
process.send('ready');
await start;
async function processOne() {
  const processed = await desk.processRefund();
  if (processed && pauseAt) process.send('attempt-returned');
  return processed;
}
try {
  await runRefundWorker(processOne, stop.signal, pollMs);
} finally {
  desk.close();
  await telemetry.shutdown();
  traces.close();
  process.disconnect();
}
