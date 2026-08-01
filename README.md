# pi-signoz

A zero-dependency [pi](https://github.com/badlogic/pi-mono) extension that exports agent runs as OpenTelemetry GenAI traces to [SigNoz](https://signoz.io).

By default it sends metadata-only OTLP/HTTP traces to `http://localhost:4318/v1/traces` with `service.name=pi-coding-agent`.

## Install

```sh
pi install https://github.com/markacianfrani/pi-signoz
```

Restart pi after installation, or run `/reload` in an existing session.

## Commands

- `/signoz-status` — show configuration, trace state, counters, and the last error
- `/signoz-open-trace` — show the current trace in SigNoz
- `/signoz-test` — export a synthetic trace

## Configuration

### Local SigNoz

Paste this into your shell or a project `.envrc`:

```sh
export SIGNOZ_ENABLE=true
export OTEL_EXPORTER_OTLP_ENDPOINT="http://localhost:4318"
export SIGNOZ_TRACE_UI="http://localhost:3301"
export OTEL_SERVICE_NAME="pi-coding-agent"
export SIGNOZ_CAPTURE_CONTENT=false
```

If you use direnv, run `direnv allow`. Otherwise restart pi after exporting the variables.

### Remote or SigNoz Cloud

Replace the URLs and ingestion key supplied by your SigNoz instance:

```sh
export SIGNOZ_ENABLE=true
export OTEL_EXPORTER_OTLP_ENDPOINT="https://YOUR-OTLP-ENDPOINT"
export OTEL_EXPORTER_OTLP_HEADERS="signoz-ingestion-key=YOUR-INGESTION-KEY"
export SIGNOZ_TRACE_UI="https://YOUR-SIGNOZ-UI"
export OTEL_SERVICE_NAME="pi-coding-agent"
export SIGNOZ_CAPTURE_CONTENT=false
```

`SIGNOZ_CAPTURE_CONTENT=false` exports metadata and token counts without prompts or completions. Set it to `true` only if your telemetry backend is approved to store that content.

The extension appends `/v1/traces` to the OTLP endpoint. Use `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` instead when you already have the full traces URL. Every variable also accepts a `PI_` prefix.

Advanced overrides: `OTEL_SERVICE_VERSION`, `SIGNOZ_HOST_NAME`, `DEPLOYMENT_ENVIRONMENT`, `SIGNOZ_BATCH_SIZE`, `SIGNOZ_FLUSH_INTERVAL_MS`, `SIGNOZ_EXPORT_TIMEOUT_MS`, `SIGNOZ_EXPORT_RETRIES`, `SIGNOZ_EXPORT_BACKOFF_MS`, and `SIGNOZ_EXPORT_MAX_BACKOFF_MS`.

Run `/signoz-status` to confirm the resolved values.
