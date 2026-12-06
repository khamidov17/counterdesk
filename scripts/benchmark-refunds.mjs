import { availableParallelism, cpus, release, totalmem } from 'node:os';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { until, withRefundFixture } from '../tests/workers/fixture.mjs';
import { DEFAULT_LEASE_MS } from '../src/refund-queue.ts';

const workload = {
  jobs: 250,
  concurrency: 8,
  providerDelayMs: 10,
  pollMs: 250,
  leaseMs: DEFAULT_LEASE_MS,
  repetitions: 3,
  localReviewAndWorkerTracing: true,
};
const targets = {
  twoWorkerMinimumRefundsPerSecond: 50,
  maximumP95ApprovalMs: 150,
  maximumRecoveryMs: DEFAULT_LEASE_MS + 1500,
};
const round = (n) => Math.round(n * 100) / 100;
function percentile(values, p) {
  return round([...values].sort((a, b) => a - b)[Math.ceil(p * values.length) - 1]);
}
function cgroup(name) {
  try {
    return readFileSync('/sys/fs/cgroup/' + name, 'utf8').trim();
  } catch {
    return null;
  }
}
const runs = [];
for (let repetition = 1; repetition <= workload.repetitions; repetition++) {
  for (const count of repetition % 2 ? [1, 2] : [2, 1]) {
    const run = await withRefundFixture(async ({ worker, propose, approve, verify, db }) => {
      const workers = await Promise.all(Array.from({ length: count }, () => worker()));
      const ids = [];
      for (let i = 0; i < workload.jobs; i++) ids.push(await propose('Benchmark item ' + i));
      workers.forEach((w) => w.start());
      const ack = [];
      let cursor = 0;
      const start = performance.now();
      await Promise.all(
        Array.from({ length: workload.concurrency }, async () => {
          while (cursor < ids.length) {
            const id = ids[cursor++];
            const before = performance.now();
            await approve(id);
            ack.push(performance.now() - before);
          }
        }),
      );
      await until(
        async () =>
          (await db.query("SELECT count(*)::int AS n FROM refund_jobs WHERE state='done'")).rows[0].n ===
          ids.length,
        60000,
      );
      const elapsed = performance.now() - start;
      const rows = await verify(ids);
      const latencies = (await db.query('SELECT completed_at-created_at AS ms FROM refund_jobs')).rows.map(
        (r) => r.ms,
      );
      return {
        repetition,
        workers: count,
        jobs: ids.length,
        elapsedMs: round(elapsed),
        refundsPerSecond: round((ids.length * 1000) / elapsed),
        approvalP95Ms: percentile(ack, 0.95),
        settlementP95Ms: percentile(latencies, 0.95),
        receipts: rows.length,
        providerRequests: rows.reduce((sum, r) => sum + r.requests, 0),
      };
    }, workload);
    runs.push(run);
    console.error('Completed', run.workers, 'worker(s), trial', repetition);
  }
}
const recovery = [];
for (const phase of ['before-send', 'after-receipt']) {
  recovery.push(
    await withRefundFixture(async ({ worker, propose, approve, verify, desk }) => {
      const id = await propose('Recovery measurement');
      const original = await worker(phase);
      await approve(id);
      original.start();
      await original.reached(phase);
      await original.kill();
      const start = performance.now();
      const replacement = await worker();
      replacement.start();
      await until(async () => (await desk.queueSummary()).outstanding === 0, workload.leaseMs + 10000);
      const elapsed = performance.now() - start;
      const rows = await verify([id]);
      return {
        phase,
        killToObservedSettlementMs: round(elapsed),
        providerRequests: rows[0].requests,
        receipts: rows.length,
      };
    }, workload),
  );
}
const report = {
  measuredAt: new Date().toISOString(),
  node: process.version,
  postgres: 'postgres:16-alpine',
  platform: process.platform,
  architecture: process.arch,
  kernel: release(),
  cpu: cpus()[0].model,
  availableParallelism: availableParallelism(),
  hostMemoryBytes: totalmem(),
  cpuQuota: cgroup('cpu.max'),
  memoryLimit: cgroup('memory.max'),
  workload,
  targets,
  runs,
  recovery,
  targetsMet:
    runs.every(
      (r) =>
        r.approvalP95Ms <= targets.maximumP95ApprovalMs &&
        (r.workers !== 2 || r.refundsPerSecond >= targets.twoWorkerMinimumRefundsPerSecond),
    ) && recovery.every((r) => r.killToObservedSettlementMs <= targets.maximumRecoveryMs),
};
const json = JSON.stringify(report, null, 2) + '\n';
if (process.argv[2]) await writeFile(process.argv[2], json);
else process.stdout.write(json);
if (!report.targetsMet) process.exitCode = 1;
