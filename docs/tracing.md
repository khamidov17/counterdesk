# Trace storage and OpenTelemetry

Each conversation turn opens a trace. Model attempts, tool discovery, tool calls, and retry events become child spans under a common trace ID. Human review can open a separate trace for the same conversation. The console reads the local SQLite trace records. It can display events without a collector or external credentials.

Every completed event is written synchronously. Reopening the database preserves the events received before a crash. A trace that was interrupted can therefore have a running status and no end time. Token totals come from model response usage. Estimated USD cost uses the model rates configured for the run. Ambiguous requests can carry a separate reserved amount. The offline provider emits simulated usage.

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

Each completed trace enters a SQLite outbox when an endpoint is configured. Delivery uses a five-second timeout. The next completed trace, explicit flush, or restart retries pending exports after transport failures. Delivery is at least once: a crash between the collector's acknowledgement and the local database update can cause duplicates with the same span IDs. A partial-success response terminates delivery and emits a warning about rejected spans.

[OpenTelemetry Protocol specification](https://opentelemetry.io/docs/specs/otlp/)

To run the upstream interoperability check, set `OTELCOL_BIN` to an installed Collector executable and run `node --test tests/telemetry.test.mjs`. The test launches a real collector with a temporary configuration and verifies the decoded spans in its debug output.
