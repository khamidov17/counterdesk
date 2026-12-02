# Counterdesk

[![Verify](https://github.com/khamidov17/counterdesk/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/khamidov17/counterdesk/actions/workflows/ci.yml)

A TypeScript support agent that can look up orders, update tickets, and request refunds through MCP. A human approves each refund in a separate console. The reviewer gets a durable acknowledgement before the worker contacts the payment provider. If the worker dies after payment, its replacement can recover the receipt and update the ticket once.

![A $5 refund in the local demo, from the customer request through tool calls, human approval and the ticket receipt](docs/refund-walkthrough.gif)

**Try it in one minute:** clone the repository and run `npm start` with Node.js 24. The default demo works offline. The hosted integrations use OpenAI tool calling, Stripe test payments and an OpenTelemetry collector.

| Engineering decision | Where to inspect it |
|---|---|
| A refund needs a matching order lookup, a ticket-scoped credential and a human decision. | [Agent runtime](src/agent.ts) · [Helpdesk and reviewer API](src/helpdesk.ts) |
| One transaction accepts the approval and enqueues the refund. An expired lease lets a replacement finish the job. | [Queue implementation](src/refund-queue.ts) · [Process-crash and concurrency tests](tests/refund-worker.test.mjs) |
| Two workers settled a median 114.52 simulated refunds/s. Killing a worker after payment resulted in two provider requests and one receipt. | [Benchmark, limitations and database choice](docs/refund-performance.md) · [Raw measurements](reports/refund-benchmark.json) |
| The operator can locate blocked payments, investigate an ambiguous outcome and resume the same job. | [Worker runbook and console screenshot](docs/refund-operations.md) |
| Model attempts reserve budget before sending. A timeout retains the reservation when usage is unknown. | [Billing policy](docs/agent-runtime.md) · [Runtime tests](tests/agent.test.mjs) |
| The regression suite measures workflow state, including balances and ticket notes. | [30-scenario scorecard](reports/evaluation.md) · [CI runs](https://github.com/khamidov17/counterdesk/actions/workflows/ci.yml) |

## Run the demo

Install Node.js 24 or newer, then run these commands from a checkout:

```sh
git clone https://github.com/khamidov17/counterdesk.git
cd counterdesk
npm start
```

Open **http://127.0.0.1:4317**. The demo uses Node's built-in SQLite and a scripted planner, so the app and MCP server run without installing dependencies or supplying credentials.

1. Send **“What's the status of O-1001?”** on ticket T-1001. The seeded order totals $49.
2. Send **“Please refund $12 on O-1001.”** Open **Approvals** and inspect the amount and reason. The proposed action has not yet moved money.
3. Approve the request. The worker settles it and adds a receipt to the ticket. Look at the new note, then open **Trace explorer** to inspect the agent turn and the human review.
4. Try **“Please add a note that the replacement arrived”** or **“Delete my account.”** Account deletion deactivates the local customer record. Transaction and review records remain available for audit.

The default refund gateway uses a local ledger. To issue a refund against a Stripe test payment, configure a test key, its PaymentIntent and a private reviewer credential. For natural-language planning with a hosted model, set the OpenAI configuration below.

## How a refund travels

| Component | Responsibility |
|---|---|
| Operator console | Submits a customer turn and displays review decisions and traces. The loopback listener accepts same-origin browser traffic. |
| Agent runtime | Loads conversation history, reserves the next model call's maximum estimated cost and exposes a four-tool allowlist. |
| MCP subprocess | Discovers tools and translates strict, ticket-scoped stdio calls into authenticated helpdesk HTTP requests. The child receives only its agent credential and selected ticket context. |
| Helpdesk | Validates inputs again, records proposals, reserves refundable balances and enforces the separate reviewer credential. SQLite transactions protect local mutations. |
| Refund worker | Claims a time-limited lease, calls the provider outside the transaction and commits the receipt, balance and ticket note together. |
| Payment adapter | Uses Stripe test-mode refunds and a stable provider idempotency key. A lost response can be reconciled with the same approval. |
| Trace store | Persists each step and its token/cost attributes. An optional OTLP/HTTP exporter forwards completed traces to a collector. |

![Recorded model and tool calls in the trace explorer](docs/trace.png)

## Configure integrations

Copy `.env.example` to `.env`. The server reads it on startup. Use a separate data directory for each payment fixture.

| Setting | Purpose |
|---|---|
| `AGENT_PROVIDER=openai`, `OPENAI_API_KEY` | Enable the OpenAI Chat Completions tool-calling adapter. |
| `OPENAI_MODEL`, `INPUT_USD_PER_MILLION`, `OUTPUT_USD_PER_MILLION` | Set the model and token rates. Both rates are required for custom models. Costs are estimates using the configured rates. |
| `CONVERSATION_BUDGET_USD` | Cumulative budget per ticket conversation, persisted across restarts. Default $0.10. |
| `REVIEWER_TOKEN` | Enter this private reviewer credential in the console. Required for either external integration. Only the credential-free local demo supplies a token to the UI. |
| `STRIPE_SECRET_KEY`, `STRIPE_PAYMENT_INTENT` | Bind a test payment to the seeded order. The Stripe adapter rejects live keys. |
| `HELPDESK_AGENT_TOKEN` | External MCP credential bound to `HELPDESK_TICKET_ID` (default `T-1001`). Other console tickets receive separate process-local credentials. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Full collector traces URL, e.g. `http://localhost:4318/v1/traces`. |
| `REFUND_WORKER_MODE` | Default `embedded`. Use `external` and start one or more workers with `npm run worker` on the same host. |
| `DATA_DIR`, `PORT` | SQLite directory and local listener port. Defaults are `.data` and `4317`. |

The console is designed for a trusted operator on one machine. Ticket selection is an operator control. A customer-facing deployment would need customer authentication, reviewer identity and authorization, and an appropriate retention policy. Use one console process per data directory. Refund workers can share its local database.

## Verify the project

```sh
npm ci
npm ci --prefix packages/mcp
npm run typecheck
npm test
npm run evaluate
```

The [30-scenario report](reports/evaluation.md) and [machine-readable results](reports/evaluation.json) cover customer workflows, attempts to bypass approval or cross ticket boundaries, and broken tools or providers. Assertions inspect ticket state, refunds, approvals, and accounting. The deterministic suite measures these specified cases. Hosted-model accuracy and external sandbox results require separate evaluation.

The package tests use the official MCP SDK as an independent client. The console integration test runs the HTTP server, submits a refund through MCP, reviews it, restarts the server, and checks persisted state. The optional collector test sends traces to a real OpenTelemetry Collector binary.

### Evaluate hosted tool calling

`npm run evaluate:provider` runs five synthetic support conversations through OpenAI, the MCP subprocess and an isolated local payment ledger. Set `OPENAI_API_KEY` in your environment or local `.env`. The runner checks the resulting tool calls, approvals and ticket state and prints a JSON report with the model, UTC timestamp, token counts, latency and estimated cost. `EVAL_BUDGET_USD` sets a shared cap across all five cases (default $0.05 at the configured token rates). No Stripe key is used.

To check the harness without making a paid request, run `npm run evaluate:provider -- --demo`. Its report explicitly identifies the offline rehearsal.

## Package and integration guides

- [MCP tools, inputs and client configuration](packages/mcp/README.md)
- [Stripe sandbox setup and one-cent verification](docs/stripe.md)
- [Runtime, retries and spending limits](docs/agent-runtime.md)
- [OpenTelemetry collector verification](docs/tracing.md)
- [Versioning and npm release](docs/releasing.md)

MIT licensed. Contributions can be checked locally with the same verification commands used by CI.
