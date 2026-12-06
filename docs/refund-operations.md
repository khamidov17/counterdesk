# Operating the refund worker

A reviewer approves a specific refund amount on a specific order. The HTTP response is `202 Accepted` once a single PostgreSQL transaction has saved the decision and enqueued the refund. The approval stays `processing` and the amount stays reserved while the worker contacts the payment provider. The ticket receives a receipt when the provider confirms success.

## Run it

The default `npm start` runs the console and a worker in one process. To let the worker restart independently, start these commands in separate terminals from the same checkout on one machine. Set the same absolute `DATA_DIR` and Stripe test settings in both environments. The defaults run the local demo.

```sh
# Terminal 1, the console and reviewer API
REFUND_WORKER_MODE=external npm start

# Terminal 2, a refund worker
npm run worker
```

Start a second `npm run worker` against the same directory to process a second job concurrently. Run one console per directory because conversation turns are serialized inside that process. Configure your process supervisor to restart failed workers. With every worker stopped, the API can continue accepting approvals and the oldest outstanding job will age.

## Read the queue

Open **Approvals**. The top line covers all tickets. It shows outstanding jobs, oldest job age, cumulative retries on currently outstanding jobs and the number requiring reconciliation. Up to 50 exceptions link to their tickets. Each ticket lists the job's state, attempt count, last error and next eligible time or lease expiry. The view refreshes every two seconds while open.

![The Approvals view showing an accepted refund waiting for a worker](refund-queue.png)

| What you see | What to do |
|---|---|
| `ready`, zero attempts, oldest age rising | Check that a worker is running against the console's data directory. Compare payment configuration and inspect worker startup errors. |
| `leased` | One worker has claimed the job for 30 seconds. After a process dies, a surviving or restarted worker can reclaim it when the lease expires. |
| `provider_pending` | A provider receipt exists. The worker polls its status using the saved refund ID. Check that ID in the Stripe test dashboard if it remains pending. |
| `provider_unavailable` or `provider_error` | Check provider connectivity, test payment and credentials. The worker backs off for 1, 2, 4, 8, 16, 32 and 60 seconds between attempts. |
| `attention` with `lease_expired` | The final allowed lease expired before settlement. Check worker restarts and database availability. Compare the approval UUID against the provider ledger. |
| `attention` with `reconciliation_required` | Inspect the PaymentIntent, approval UUID, amount, currency and refund ID in the provider ledger. Preserve the reservation while the outcome is uncertain. |

After eight attempts in a retry window, or immediately on an ambiguous reconciliation, the job waits for a reviewer. Once you have investigated and there is a recoverable outcome, select **Resume retries** on the original approval. This starts a fresh retry window and preserves the original provider key, first-attempt time and lifetime attempt count. With no provider ID and an attempt at least 23 hours old, the worker uses read-only reconciliation. An unmatched or ambiguous result stays reserved for investigation. Issuing a separate refund during this investigation could pay twice.

A confirmed provider failure closes the approval as `failed`, releases the reservation and adds a failure note. A confirmed success appends one ledger entry (the database allows one per approval), closes the approval, completes the job and appends one receipt note in one transaction. Only the `cd_worker` database role can write the ledger. An expired worker cannot settle over its replacement.

## Restart and restore

Use SIGTERM for a planned stop. A worker finishes its current attempt before exiting. To drain before maintenance, stop accepting new approvals and keep a worker running until the outstanding count is zero. Resolve any jobs awaiting reconciliation. For a backup, use `pg_dump` of the helpdesk database (or a base backup) and keep the payment configuration associated with it. The console's trace explorer and conversation history are separate SQLite files in the data directory (`traces.sqlite`, `conversations.sqlite`) and are not part of that dump.

v2 starts from an empty PostgreSQL schema. There is no importer for the v1 SQLite helpdesk file, so finish or settle v1 refunds before switching. A backup restore can move local state behind the payment provider: reconcile refunds made since the backup with the provider ledger before reopening approvals.

[Process-crash and concurrent-worker tests](../tests/refund-worker.test.mjs) · [Measured recovery time](refund-performance.md) · [Stripe sandbox setup](stripe.md)
