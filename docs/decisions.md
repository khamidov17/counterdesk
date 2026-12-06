# Engineering decisions

Where to look for the reasoning behind the main design choices.

| Engineering decision | Where to inspect it |
|---|---|
| A refund needs a matching order lookup (checked by the agent and again by the server), a ticket-scoped credential and a human decision. Approval re-checks the account and the order balance. | [Agent runtime](../src/agent.ts) · [Helpdesk](../src/helpdesk.ts) · [HTTP routes](../src/helpdesk-http.ts) · [Rule tests](../tests/rules.test.mjs) |
| One transaction accepts the approval and enqueues the refund. An expired lease lets a replacement finish the job. Tenant isolation and least privilege are enforced by PostgreSQL ([multi-tenancy](multi-tenancy.md), [database tests](../tests/rls.test.mjs)). | [Queue implementation](../src/refund-queue.ts) · [Refund processor](../src/refund-processor.ts) · [Process-crash and concurrency tests](../tests/refund-worker.test.mjs) |
| Two workers settled a median 114.52 simulated refunds/s. Killing a worker after payment resulted in two provider requests and one receipt. | [Benchmark, limitations and database choice](refund-performance.md) · [Raw measurements](../reports/refund-benchmark.json) · [GitHub benchmark run](https://github.com/khamidov17/counterdesk/actions/runs/46942781575) |
| The operator can locate blocked payments, investigate an ambiguous outcome and resume the same job. | [Worker runbook and console screenshot](refund-operations.md) |
| Model attempts reserve budget before sending. A timeout retains the reservation when usage is unknown. History is capped so the reservation cannot grow without bound. A reviewer can top up or reset a ticket's budget. | [Billing policy](agent-runtime.md) · [Runtime tests](../tests/agent.test.mjs) · [Budget and history tests](../tests/rules.test.mjs) |
| The console never receives the reviewer token. A local demo session proves itself with an httpOnly cookie. Other setups type the token. | [Server](../src/server.ts) · [Console test](../tests/console.test.mjs) |
| Agent turn, tool call, review and refund worker are one OpenTelemetry trace, using GenAI semantic conventions and W3C trace context through MCP and HTTP. | [Tracing guide](tracing.md) · [End-to-end test](../tests/tracing-e2e.test.mjs) |
| The regression suite measures workflow state, including balances and ticket notes. A real model runs the same scenarios plus prompt-injection cases. | [30-scenario scorecard](../reports/evaluation.md) · [Real-model comparison](../reports/evaluation-real-model.md) · [CI runs](https://github.com/khamidov17/counterdesk/actions/workflows/ci.yml) |

## Module map

| Module | Responsibility |
|---|---|
| `src/helpdesk-domain.ts` | Errors, input validation, shared types |
| `src/helpdesk.ts` | Tool actions, approvals and reviewer decisions over PostgreSQL, one database role per capability |
| `src/db.ts`, `src/db-admin.ts`, `migrations/` | Role-scoped connection pools, per-transaction tenant setting, migrations and role setup |
| `src/helpdesk-store.ts` | Approval and note SQL shared by the roles |
| `src/helpdesk-http.ts` | HTTP routes and credential checks |
| `src/refund-processor.ts` | Claims a queued refund, calls the gateway, settles the receipt |
| `src/refund-queue.ts` | Durable queue with expiring leases |
| `src/stripe-adapter.ts` | Stripe test-mode gateway with idempotency and read-only reconciliation |
| `src/agent.ts`, `src/agent-providers.ts`, `src/agent-mcp.ts` | Agent loop, model providers (scripted, OpenAI, Anthropic, claude CLI) and the MCP client |
| `src/otel.ts`, `src/telemetry.ts` | OpenTelemetry SDK setup, trace-context helpers and the local trace explorer's store |
