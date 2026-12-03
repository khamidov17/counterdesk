# Tracing with OpenTelemetry

Counterdesk uses the OpenTelemetry SDK (`@opentelemetry/sdk-trace-node`) with `service.name` set to `counterdesk`. Spans follow the [GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/).

## What one trace contains

A customer turn, the tool call it makes, the human review and the refund worker's payment attempts are **one trace**. The W3C `traceparent` travels with the work:

```
invoke_agent counterdesk-support                       console: one customer turn
├── mcp.initialize
├── mcp.list_tools
├── chat {model}                                       gen_ai.operation.name=chat
├── execute_tool lookup_order                          gen_ai.operation.name=execute_tool
│   └── POST /api/tools/lookup_order                   helpdesk, via the MCP stdio hop
├── chat {model}
└── execute_tool request_refund
    └── POST /api/tools/request_refund                 helpdesk, via the MCP stdio hop
        ├── helpdesk.review approve                    the reviewer, hours later if need be
        └── refund.attempt                             refund worker, any process
            ├── refund.claim
            ├── refund.provider
            └── refund.settle
```

How the context moves:

1. The agent puts the `execute_tool` span's `traceparent` into the MCP request's `_meta`.
2. The MCP stdio server (`counterdesk-mcp`, no runtime dependencies) forwards a valid `traceparent` as an HTTP header to the helpdesk.
3. The helpdesk starts a server span from that header and stores its `traceparent` on the approval it creates.
4. The review and every worker attempt, in whichever process runs them, start their spans from the stored value. A refund approved a day later still joins the turn that asked for it.

Model spans carry `gen_ai.operation.name`, `gen_ai.system` (`openai`, `anthropic`, `claude-cli`), `gen_ai.request.model`, `gen_ai.request.max_tokens`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.response.finish_reasons` and `gen_ai.response.model` when the provider reports it. Tool spans carry `gen_ai.tool.name`, `gen_ai.tool.call.id` and `gen_ai.tool.type`. Cost is a `support.cost_usd` attribute: the figure the provider reports (the claude CLI does) or token counts at the configured rates. Customer text and tool arguments are not recorded.

## Local trace explorer

The console's trace explorer reads a SQLite file (`traces.sqlite` in the data directory). It is fed by an SDK span processor, so every span the SDK finishes appears there, with or without a collector. Console and worker processes write to the same file and the explorer groups spans by trace ID.

A worker that dies after claiming a job never ends its `refund.attempt` span. The `refund.claim` span is written at once, so the claim survives. Once the lease and a five-second grace period pass, the explorer shows the attempt as `lease_expired` with an unconfirmed outcome. The queue and the order ledger remain the authority for the money.

## Export to a collector and Jaeger

```sh
docker compose up -d            # OpenTelemetry Collector (4318) -> Jaeger (16686)
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 npm start
```

Open **http://localhost:16686**, choose the service `counterdesk` and find the trace. Set the same variable for `npm run worker` so external workers export their spans too. `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` takes a full traces URL instead. The exporter is the SDK's OTLP/HTTP batch exporter: delivery is best effort and a collector outage drops spans, not refunds. [`deploy/otel-collector.yaml`](../deploy/otel-collector.yaml) is the collector configuration.

![One refund request in Jaeger: model calls, MCP tool call, helpdesk, human review and worker attempt in one trace](jaeger-trace.png)

To check interoperability with an upstream Collector binary, set `OTELCOL_BIN` and run `node --test tests/telemetry.test.mjs`. The test starts the Collector with a debug exporter and checks the decoded spans.
