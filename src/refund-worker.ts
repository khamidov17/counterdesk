import { setTimeout as delay } from 'node:timers/promises';

export async function runRefundWorker(
  processOne: () => Promise<boolean>,
  signal: AbortSignal,
  idleMs = 250,
) {
  while (!signal.aborted) {
    try {
      if (await processOne()) continue;
    } catch (error) {
      // A database failure must not terminate the poller or expose provider payloads.
      console.error(
        'Refund worker could not access queue:',
        error instanceof Error ? error.name : 'Error',
      );
    }
    try {
      await delay(idleMs, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
