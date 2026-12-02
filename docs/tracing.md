# Trace storage and OpenTelemetry

Each conversation turn opens a trace. Model attempts, tool discovery, tool calls, and retry events become child spans under a common trace ID. Each human review, including resuming a blocked refund, records a separate trace for the same conversation. Each claimed refund job opens a **Refund worker attempt** trace with its approval ID, ticket, retry-window attempt number and lease expiry. The console reads the local SQLite trace records. It can display events without a collector or external credentials.

Every completed event is written synchronously. Reopening the database preserves the events received before a crash. A trace that was interrupted can therefore have a running status and no end time. Token totals come from model response usage. Estimated USD cost uses the model rates configured for the run. Ambiguous requests can carry a separate reserved amount. The offline provider emits simulated usage.

A worker persists its claim before contacting the provider. Its next spans record the observed payment status and local settlement, retry, reconciliation or loss of the lease. A worker killed during payment can leave only the claim. On a trace list read or export pass after the lease expires and a five-second grace period elapses, the trace records an unconfirmed outcome. A replacement has its own trace with the same approval ID. The queue and order ledger are authoritative for the final financial outcome.

## Export to a collector

Set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4318/v1/traces` before starting the console. The endpoint must accept OTLP/HTTP JSON. A minimal OpenTelemetry Collector configuration:

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 127.0.0.1:4318
exporters:
  debug:
    verbosity: detailed
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [debug]
```

Run `otelcol --config=collector.yaml`, start the app, and complete a support request. The collector's debug output includes the conversation ID, child span names, and usage attributes. The exporter uses the OpenTelemetry wire protocol directly. A transport smoke test with the upstream Collector v0.128.0 verified parentage, trace IDs, integer input tokens, and a double-valued USD cost.

Each completed trace enters a SQLite outbox when an endpoint is configured. Delivery uses a five-second timeout. External workers journal to the same trace database. A console with an endpoint configured polls the export outbox each second. Export leases serialize sends for a trace. The next poll, explicit flush, or restart retries pending exports after transport failures. Delivery is at least once: a crash between the collector's acknowledgement and the local database update can cause duplicates with the same span IDs. A partial-success response terminates delivery and emits a warning about rejected spans.

[OpenTelemetry Protocol specification](https://opentelemetry.io/docs/specs/otlp/)

To run the upstream interoperability check, set `OTELCOL_BIN` to an installed Collector executable and run `node --test tests/telemetry.test.mjs`. The test launches a real collector with a temporary configuration and verifies the decoded spans in its debug output.
