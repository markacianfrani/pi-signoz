# pi-signoz

A zero-dependency [pi](https://github.com/badlogic/pi-mono) extension that exports agent runs as OpenTelemetry GenAI traces to [SigNoz](https://signoz.io).

By default it sends metadata-only OTLP/HTTP traces to `http://localhost:4318/v1/traces` with `service.name=pi-coding-agent`.

## Commands

- `/signoz-status` — show configuration, trace state, counters, and the last error
- `/signoz-open-trace` — show the current trace in SigNoz
- `/signoz-test` — export a synthetic trace

## Configuration

Set variables in your shell or a local `.envrc`. Every name also accepts a `PI_` prefix.

- Export: `SIGNOZ_ENABLE`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`
- Identity: `OTEL_SERVICE_NAME`, `OTEL_SERVICE_VERSION`, `SIGNOZ_HOST_NAME`, `DEPLOYMENT_ENVIRONMENT`
- Content/UI: `SIGNOZ_CAPTURE_CONTENT` (default `false`), `SIGNOZ_TRACE_UI` (default `http://localhost:3301`)
- Tuning: `SIGNOZ_BATCH_SIZE`, `SIGNOZ_FLUSH_INTERVAL_MS`, `SIGNOZ_EXPORT_TIMEOUT_MS`, `SIGNOZ_EXPORT_RETRIES`, `SIGNOZ_EXPORT_BACKOFF_MS`, `SIGNOZ_EXPORT_MAX_BACKOFF_MS`

Run `/signoz-status` to confirm the resolved values. Restart pi after changing environment variables or extension code.
