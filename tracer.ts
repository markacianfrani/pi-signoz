/**
 * tracer.ts — minimal zero-dependency OTLP/HTTP trace exporter.
 *
 * No @opentelemetry/* packages, no AsyncLocalStorage reliance. Parent/child
 * relationships are managed explicitly via the `parent` argument to
 * startSpan(), so span trees stay correct regardless of how pi dispatches
 * its async event handlers (including parallel tool execution).
 *
 * Emits the OTLP/HTTP JSON encoding of traces, which SigNoz's collector
 * accepts on the same /v1/traces endpoint as protobuf.
 *
 * Resilience: exports are retried with exponential backoff on transient
 * failures (socket timeout, connection reset, DNS hiccup, HTTP 429/5xx),
 * flushes are serialized so a stall can't pile up concurrent requests, and
 * repeated identical errors are debounced so a flaky link doesn't spam
 * stderr. Mirrors the behavior of the official OTel OTLP exporters.
 */
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { hostname as osHostname } from "node:os";
import { URL } from "node:url";

export enum SpanKind {
  UNSPECIFIED = 0,
  INTERNAL = 1,
  SERVER = 2,
  CLIENT = 3,
  PRODUCER = 4,
  CONSUMER = 5,
}

export enum StatusCode {
  UNSET = 0,
  OK = 1,
  ERROR = 2,
}

export type AttrVal = string | number | boolean | Array<string | number | boolean> | object;

/** Cap any single stringified attribute to avoid multi-MB spans on content capture. */
const MAX_ATTR_CHARS = 8192;

/** Debounce window for repeated identical export errors (stderr spam guard). */
const ERROR_DEBOUNCE_MS = 15_000;

/** Substrings (in the error message) that mark a failure as worth retrying. */
const RETRYABLE_NET = [
  "timeout",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNABORTED",
  "socket hang up",
];

function nowNs(): string {
  // ms resolution is plenty for agent observability; stored as ns for OTel.
  return String(Date.now() * 1_000_000);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function encodeValue(v: AttrVal): unknown {
  if (typeof v === "boolean") return { boolValue: v };
  if (typeof v === "number") {
    return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  }
  if (typeof v === "string") {
    return { stringValue: v.length > MAX_ATTR_CHARS ? v.slice(0, MAX_ATTR_CHARS) + "…[truncated]" : v };
  }
  if (Array.isArray(v)) {
    return { arrayValue: { values: v.map((el) => encodeValue(el as AttrVal)) } };
  }
  // object → JSON string (keeps ClickHouse schema happy and is what the
  // GenAI visualizers expect for gen_ai.input.messages etc.)
  const json = JSON.stringify(v);
  return { stringValue: json.length > MAX_ATTR_CHARS ? json.slice(0, MAX_ATTR_CHARS) + "…[truncated]" : json };
}

/** Error thrown by the exporter; carries whether the cause is worth retrying. */
export class ExportError extends Error {
  readonly retryable: boolean;
  readonly status?: number;
  constructor(message: string, opts: { retryable?: boolean; status?: number } = {}) {
    super(message);
    this.name = "ExportError";
    this.retryable = opts.retryable ?? false;
    this.status = opts.status;
  }
}

export class Span {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  name: string;
  readonly kind: SpanKind;
  readonly startUnixNs: string;
  endUnixNs?: string;
  private attrs = new Map<string, unknown>();
  private statusCode: StatusCode = StatusCode.UNSET;
  private statusMessage?: string;
  private events: Array<{ timeUnixNano: string; name: string; attributes: Array<{ key: string; value: unknown }> }> = [];
  ended = false;

  constructor(opts: {
    traceId: string;
    spanId: string;
    name: string;
    kind: SpanKind;
    parentSpanId?: string;
    startUnixNs?: string;
  }) {
    this.traceId = opts.traceId;
    this.spanId = opts.spanId;
    this.name = opts.name;
    this.kind = opts.kind;
    this.parentSpanId = opts.parentSpanId;
    this.startUnixNs = opts.startUnixNs ?? nowNs();
  }

  setAttribute(key: string, value: AttrVal | undefined | null): this {
    if (value === undefined || value === null) return this;
    this.attrs.set(key, encodeValue(value));
    return this;
  }

  setStatus(code: StatusCode, message?: string): this {
    // First ERROR wins; never downgrade an explicit status back to UNSET.
    if (this.statusCode === StatusCode.ERROR && code !== StatusCode.ERROR) return this;
    this.statusCode = code;
    if (message) this.statusMessage = message;
    return this;
  }

  recordException(message: string): this {
    this.events.push({
      timeUnixNano: nowNs(),
      name: "exception",
      attributes: [{ key: "exception.message", value: { stringValue: message } }],
    });
    if (this.statusCode === StatusCode.UNSET) this.setStatus(StatusCode.ERROR, message);
    return this;
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.endUnixNs = nowNs();
  }

  toOtlp(): Record<string, unknown> {
    const span: Record<string, unknown> = {
      traceId: this.traceId,
      spanId: this.spanId,
      name: this.name,
      kind: this.kind,
      startTimeUnixNano: this.startUnixNs,
      endTimeUnixNano: this.endUnixNs ?? nowNs(),
      attributes: Array.from(this.attrs.entries()).map(([key, value]) => ({ key, value })),
      flags: 256, // sampled
      status: { code: this.statusCode, ...(this.statusMessage ? { message: this.statusMessage } : {}) },
    };
    if (this.parentSpanId) span.parentSpanId = this.parentSpanId;
    if (this.events.length) span.events = this.events;
    return span;
  }
}

export interface TracerOptions {
  endpoint: string;
  headers?: Record<string, string>;
  serviceName: string;
  serviceVersion: string;
  environment?: string;
  /** Stable machine identity for the host.name resource attr. Defaults to os.hostname(). */
  hostName?: string;
  spanDefaults?: Record<string, AttrVal>;
  batchSize?: number;
  flushIntervalMs?: number;
  /** Per-attempt socket inactivity timeout (ms). Default 15000. */
  timeoutMs?: number;
  /** Extra attempts after the first on a retryable failure. Default 2 (3 total). */
  retries?: number;
  /** Base backoff (ms), doubled each retry. Default 500. */
  backoffMs?: number;
  /** Backoff cap (ms). Default 5000. */
  maxBackoffMs?: number;
  onError?: (e: unknown) => void;
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class Tracer {
  private readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly serviceVersion: string;
  private readonly resourceAttrs: Array<{ key: string; value: unknown }>;
  private readonly spanDefaults: Record<string, AttrVal>;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly backoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly onError?: (e: unknown) => void;
  private pending: Span[] = [];
  private timer?: NodeJS.Timeout;
  private inflight = false;
  private flushQueued = false;
  private lastLoggedError?: string;
  private lastLoggedAt?: number;
  spansStarted = 0;
  spansExported = 0;
  spansDropped = 0;
  /** Batches that failed end-to-end since the last successful flush. */
  consecutiveFailures = 0;
  lastError?: string;
  lastExportAt?: number;

  constructor(opts: TracerOptions) {
    this.endpoint = opts.endpoint;
    this.headers = opts.headers ?? {};
    this.serviceVersion = opts.serviceVersion;
    this.batchSize = opts.batchSize ?? 64;
    this.flushIntervalMs = opts.flushIntervalMs ?? 5000;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.retries = Math.max(0, opts.retries ?? 2);
    this.backoffMs = opts.backoffMs ?? 500;
    this.maxBackoffMs = opts.maxBackoffMs ?? 5_000;
    this.onError = opts.onError;
    this.spanDefaults = opts.spanDefaults ?? {};
    this.resourceAttrs = Object.entries({
      "service.name": opts.serviceName,
      "service.version": this.serviceVersion,
      "deployment.environment": opts.environment ?? "production",
      "host.name": opts.hostName ?? osHostname(),
      "telemetry.sdk.name": "pi-signoz",
      "telemetry.sdk.language": "typescript",
    }).map(([key, value]) => ({ key, value: { stringValue: String(value) } }));
  }

  setSpanDefaults(attrs: Record<string, AttrVal>): void {
    Object.assign(this.spanDefaults, attrs);
  }

  startSpan(
    name: string,
    opts: { kind?: SpanKind; parent?: Span; startUnixNs?: string; attrs?: Record<string, AttrVal> } = {},
  ): Span {
    const parent = opts.parent;
    const span = new Span({
      traceId: parent ? parent.traceId : randomBytes(16).toString("hex"),
      spanId: randomBytes(8).toString("hex"),
      name,
      kind: opts.kind ?? SpanKind.INTERNAL,
      parentSpanId: parent?.spanId,
      startUnixNs: opts.startUnixNs,
    });
    for (const [k, v] of Object.entries(this.spanDefaults)) span.setAttribute(k, v);
    if (opts.attrs) for (const [k, v] of Object.entries(opts.attrs)) span.setAttribute(k, v);
    this.spansStarted++;
    return span;
  }

  /** End a span and queue it for export. Safe to call on an already-ended span. */
  endSpan(span: Span | undefined, attrs?: Record<string, AttrVal>): void {
    if (!span || span.ended) return;
    if (attrs) for (const [k, v] of Object.entries(attrs)) span.setAttribute(k, v);
    span.end();
    this.pending.push(span);
    if (this.pending.length >= this.batchSize) void this.flush();
  }

  start(): void {
    if (this.timer || this.flushIntervalMs <= 0) return;
    this.timer = setInterval(() => void this.flush(), this.flushIntervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.flush();
  }

  /**
   * Drain pending spans to the collector. Serialized: if a flush is already in
   * flight, later callers set a flag and the running flush loops once more
   * instead of firing a second concurrent request. On a retryable failure the
   * batch is retried with exponential backoff before being dropped.
   */
  async flush(): Promise<void> {
    if (this.inflight) {
      this.flushQueued = true;
      return;
    }
    this.inflight = true;
    try {
      while (this.pending.length > 0) {
        const batch = this.pending.splice(0, this.pending.length);
        const body = JSON.stringify({
          resourceSpans: [
            {
              resource: { attributes: this.resourceAttrs },
              scopeSpans: [
                {
                  scope: { name: "pi-signoz", version: this.serviceVersion },
                  spans: batch.map((s) => s.toOtlp()),
                },
              ],
            },
          ],
        });
        try {
          await this.postWithRetry(body);
          this.spansExported += batch.length;
          this.lastExportAt = Date.now();
          this.lastError = undefined;
          this.consecutiveFailures = 0;
        } catch (e) {
          // Final, non-recoverable failure. Drop the batch to avoid unbounded
          // requeue growth (losing one batch under collector outage beats a
          // memory leak) and stop draining so a dead endpoint isn't hammered
          // on every accumulated span.
          this.spansDropped += batch.length;
          this.consecutiveFailures++;
          this.recordError(e);
          break;
        }
      }
    } catch (e) {
      // Telemetry must never throw at the host. flush() is invoked
      // fire-and-forget from the interval timer and span-end paths, so any
      // escaping error becomes an unhandled rejection that kills pi. Record
      // it and return normally; the drain loop's own catch already handles
      // export failures.
      this.recordError(e);
    } finally {
      this.inflight = false;
      if (this.flushQueued) {
        this.flushQueued = false;
        void this.flush();
      }
    }
  }

  /** POST with exponential-backoff retry on transient failures. */
  private async postWithRetry(body: string): Promise<void> {
    const maxAttempts = 1 + this.retries;
    let lastErr: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        await postJson(this.endpoint, body, this.headers, this.timeoutMs);
        return;
      } catch (e) {
        lastErr = e;
        const retryable = e instanceof ExportError ? e.retryable : RETRYABLE_NET.some((s) => msg(e).includes(s));
        if (!retryable || attempt === maxAttempts - 1) throw e;
        await sleep(Math.min(this.backoffMs * 2 ** attempt, this.maxBackoffMs));
      }
    }
    throw lastErr;
  }

  /** Update lastError always; surface to onError but debounce identical repeats. */
  private recordError(e: unknown): void {
    const m = msg(e);
    this.lastError = m;
    const now = Date.now();
    const same = this.lastLoggedError === m;
    const recent = this.lastLoggedAt !== undefined && now - this.lastLoggedAt < ERROR_DEBOUNCE_MS;
    if (!(same && recent)) {
      this.lastLoggedError = m;
      this.lastLoggedAt = now;
      // onError must never take the host down: a throwing callback (e.g. a
      // stale extension ctx in the escalator) would escape flush() as an
      // unhandled rejection and kill pi. The failure is already recorded in
      // lastError and consecutiveFailures.
      try {
        this.onError?.(e);
      } catch (cbErr) {
        // The error reporter itself failed. Report that on stderr instead of
        // propagating — an escape here surfaces as an unhandled rejection
        // from the flush timer and kills pi. stderr never reaches the model.
        console.error(`[pi-signoz] onError callback failed: ${msg(cbErr)}`);
      }
    }
  }
}

function postJson(
  endpoint: string,
  body: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch (e) {
      reject(e);
      return;
    }
    const lib = url.protocol === "http:" ? httpRequest : httpsRequest;
    const req = lib(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: url.pathname + url.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume(); // drain so the socket can be reused
        const code = res.statusCode ?? 0;
        if (code >= 200 && code < 300) resolve();
        else {
          const retryable = code === 429 || code >= 500;
          reject(new ExportError(`OTLP export failed: HTTP ${code}`, { retryable, status: code }));
        }
      },
    );
    req.on("error", (e: NodeJS.ErrnoException) => {
      const retryable = !e.code || RETRYABLE_NET.some((s) => (e.code ?? e.message).includes(s));
      reject(new ExportError(`${e.code ?? "ERR"} ${e.message}`, { retryable }));
    });
    req.on("timeout", () => req.destroy(new Error("OTLP export timeout")));
    req.write(body);
    req.end();
  });
}
