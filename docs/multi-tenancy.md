# Multi-tenancy and database privileges

Storage for tickets, orders, notes, approvals, the refund queue and the money ledger is PostgreSQL 16 (`docker-compose.yml`, `postgres:16-alpine`). Schema changes are plain SQL files in `migrations/`, applied by `npm run db:migrate`.

## Tenant isolation

Every tenant-owned table has a `tenant_id` column and is part of the primary key, so ticket `T-1001` can exist in two tenants. Each table has row-level security enabled and forced (the table owner is subject to it too) with one policy:

```sql
USING (tenant_id = current_setting('app.tenant_id', true))
WITH CHECK (tenant_id = current_setting('app.tenant_id', true))
```

The application opens every transaction with `set_config('app.tenant_id', $1, true)`, the parameterized form of `SET LOCAL`, so the setting disappears at commit or rollback and cannot leak to the next user of a pooled connection. The value is the `tenant_id` claim of the verified OAuth token (remote MCP) or the configured default tenant (local console). With no setting, the comparison is `NULL` and no row matches.

## Roles

The application never connects as the superuser that runs migrations or as `cd_owner`, which owns the tables. None of the four roles can create roles or databases, and none has `BYPASSRLS`.

| Role | Used for | Can write | Cannot |
|---|---|---|---|
| `cd_readonly` | Order lookup reads, ticket view, approval list | nothing (SELECT only) | read `ledger_entries`, `refund_jobs`, `orders`, `lookups` directly |
| `cd_ticket` | The agent's tools: notes, refund and deletion requests, lookup records, idempotency records | `notes`, `approvals` (INSERT), `lookups`, `responses` | read or write `ledger_entries` or `refund_jobs`; update or delete approvals, tickets, orders |
| `cd_reviewer` | The human-approval console | approval decisions, `refund_jobs` (enqueue, resume), notes, account deletion | write `ledger_entries` |
| `cd_worker` | The refund worker | `refund_jobs`, approval status, notes, **`ledger_entries` (INSERT only)** | update or delete ledger rows |
| `cd_usage` | Model usage per agent turn and the operator's per-tenant cost totals | `usage_events` (INSERT only) | read or write anything else; update or delete usage rows |

`order_balances` is a view over `orders` and the ledger. Roles that may not read the ledger read balances through it. It runs with the owner's rights, and the owner is subject to the same row policies, so it does not widen tenant access.

The ledger is append-only for everyone, and `UNIQUE (tenant_id, approval_id)` allows at most one debit per approval no matter what application code does.

`cd_worker` and `cd_usage` each have one deliberate exception, a policy that lets them read rows of every tenant (`refund_jobs` for the worker pool, `usage_events` for the cost report). A worker switches the transaction to the claimed job's tenant before reading approvals, writing notes or appending to the ledger. Usage inserts must still match the transaction's tenant.

## Refund queue

A worker claims a job with `SELECT ... FOR UPDATE SKIP LOCKED` and sets an expiring lease. It settles only if it still holds the lease, and the settlement locks the job row. Provider I/O happens outside any transaction. Lease times come from the application clock, so worker hosts need roughly synchronized clocks.

## Tests

`tests/rls.test.mjs` connects as the application roles and checks what the database refuses. `tests/refund-worker.test.mjs` kills worker processes with SIGKILL at the two dangerous points and checks one debit. Both need PostgreSQL (`docker compose up -d --wait postgres`; `npm test` does this for you). Each test gets its own database cloned from a migrated template.

## What this does not cover

- The trace explorer (`traces.sqlite`) and the console's conversation history and budgets (`conversations.sqlite`) are still local SQLite files and are not tenant-isolated. The console itself serves one tenant.
- The default development passwords (`dev-only-*`) are for the local compose database. `NODE_ENV=production` refuses to start without `DB_PASSWORD_<ROLE>` values.
- The compose database runs with `fsync=off` so tests are fast. Do not reuse that setting.
- There is no importer for v1 SQLite data.
- A bug in the migration role setup, or a superuser connection, bypasses all of this. Row-level security is one layer, not a substitute for network controls and backups.
