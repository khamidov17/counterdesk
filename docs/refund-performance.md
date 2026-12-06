# Refund throughput and crash recovery

> These are **v1 measurements, taken with the SQLite queue**. v2 keeps the queue in PostgreSQL (claims use `FOR UPDATE SKIP LOCKED`, see [multi-tenancy](multi-tenancy.md)). The benchmark script has been ported, but the numbers below have not been re-measured on PostgreSQL and should not be read as v2 results.

This benchmark measures the path from an HTTP reviewer decision to a settled refund on one Linux host. The payment simulator uses a separate SQLite ledger, honors the approval UUID as its idempotency key, and delays each HTTP response by 10 ms. Jobs use the same approval handler, local review and worker tracing, storage transactions, polling loop and lease settings as the console. The benchmark excludes model calls, trace export and Stripe's network latency.

## Workload and results

Each trial begins with a fresh database and 250 one-cent refund proposals against one order. Eight concurrent clients submit reviewer decisions. One or two worker processes drain the queue. Three trials per configuration alternate in order. The table gives the **median of three trial results** in each column. HTTP p95 measures the client's wait for the acceptance response. Settlement p95 measures the time between enqueuing and completing a job, including time waiting behind earlier refunds.

| Worker processes | Settled refunds/s | HTTP acceptance p95 | Enqueue to settlement p95 |
|---|---:|---:|---:|
| 1 | 74.20 | 13.52 ms | 2.935 s |
| 2 | 114.52 | 9.63 ms | 1.813 s |

Across all six trials, 1,500 approvals produced 1,500 receipts and 1,500 provider requests. The harness checks the order balance, approval status and one ticket note per refund. The two-worker throughput target was at least 50 refunds/s in every two-worker trial. The HTTP acceptance p95 target was at most 150 ms in every trial. Both targets passed.

## A worker dies during payment

The harness sends SIGKILL at a controlled point, waits for that process to exit, starts a replacement, and measures until local settlement is observable. Each fault position was measured once with the default 30-second lease and 250 ms poll interval.

| Killed worker's last operation | Time from exit to observed settlement | Provider requests | Unique receipts | Local debit |
|---|---:|---:|---:|---:|
| Claimed job, before sending the payment | 30.075 s | 1 | 1 | 1¢ |
| Received payment confirmation, before local commit | 30.094 s | 2 | 1 | 1¢ |

The second run captures the ambiguous outcome that matters for a payment system. The provider had already recorded the refund. The replacement repeated the request with the same key, received the existing receipt and recorded the local debit once. Both observations met the 31.5-second benchmark target. Host loss, disk failure, real provider outages and delays restarting a process are outside this measurement.

## Reproduce it

```sh
npm run benchmark:refunds -- /tmp/refund-benchmark.json
```

The [manual GitHub Actions workflow](https://github.com/khamidov17/counterdesk/actions/workflows/refund-benchmark.yml) runs the same script on a fresh hosted runner and publishes the full JSON in its run summary. A missed target produces a failing run.

The measured host reported Linux 6.18.64 x64, Node 24.22.3, SQLite 3.54.1, an Intel Xeon Platinum 8370C, nine available CPUs and 9.7 GiB of visible memory. The runtime exposed no cgroup quota readings. SQLite used WAL journaling and FULL synchronous commits. Filesystem and host caches affect results. Review and worker spans are written to disk. The benchmark isolates the refund path from the UI and agent. It reports observed targets in the JSON alongside all individual measurements.

[Raw measurements](../reports/refund-benchmark.json) · [Benchmark source](../scripts/benchmark-refunds.mjs) · [Payment simulator and invariant checks](../tests/workers/fixture.mjs)

## v1 decision: why the queue was in SQLite (superseded in v2)

The intended deployment has one operator console on one host. Keeping the approval and job in the same database lets one transaction commit both. A second worker can use time spent waiting on the provider, since the first releases its database transaction before network I/O. In this workload, two workers reduced the median settlement p95 by 1.122 s. The 30-second lease sets a visible cost for process-crash recovery in exchange for tolerating brief stalls.

A single disk and host still share a failure domain, and SQLite serializes writers. If independent hosts must serve approvals, failover must survive host loss, or an expected workload repeatedly misses the acceptance or backlog targets, measure lock wait and provider latency separately. A shared PostgreSQL deployment could keep the approval and job in one transaction and claim rows with `FOR UPDATE SKIP LOCKED`. The approval's provider idempotency key and read-only reconciliation would still be necessary after a lost payment response.
