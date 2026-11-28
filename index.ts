/**
 * pi-signoz — emit pi agent telemetry as OpenTelemetry GenAI spans to SigNoz.
 *
 * One trace per agent run (one user prompt → settled). Each LLM call is a
 * `chat {model}` CLIENT span carrying gen_ai.* attributes for SigNoz's Traces
 * Explorer, LLM dashboards, and alerts; tool calls nest under the chat that invoked them.
 * All spans carry gen_ai.conversation.id = pi session id so a whole session
 * groups together in SigNoz regardless of how many traces it produced.
 *
 * Zero runtime npm dependencies — imports only node builtins plus type-only
 * imports from @earendil-works/pi-coding-agent.
 *
 * Config (env, PI_ prefix also accepted):
 *   SIGNOZ_ENABLE                  default true
 *   OTEL_EXPORTER_OTLP_ENDPOINT    default http://localhost:4318 (OTel canonical collector port)
 *                                  Leaving it unset is LOUD: the default only works
 *                                  with a local collector, so pi-signoz warns at
 *                                  session start and escalates export failures.
 *   OTEL_EXPORTER_OTLP_TRACES_ENDPOINT  overrides endpoint fully
 *   OTEL_EXPORTER_OTLP_HEADERS     "k=v,k2=v2" (ingestion key if you add one)
 *   OTEL_SERVICE_NAME              default pi-coding-agent
 *   SIGNOZ_CAPTURE_CONTENT         default false (prompts/completions)
 *   SIGNOZ_TRACE_UI                default http://localhost:3301 (SigNoz self-hosted UI)
 *
 * Commands:
 *   /signoz-status   telemetry runtime + counters + last error
 *   /signoz-open-trace   prints/opens the current trace URL in SigNoz
 *   /signoz-test     emit a synthetic GenAI trace to verify the pipeline
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { genAiSystem, mapFinishReason } from "./genai.js";
import { Span, SpanKind, StatusCode, Tracer } from "./tracer.js";

const VERSION = "0.2.0";

/** Minimum gap between UI notifications about failing exports. */
const FAILURE_NOTIFY_COOLDOWN_MS = 5 * 60_000;

// ── config ──────────────────────────────────────────────────────────────────
function env(key: string, fallback?: string): string | undefined {
  return process.env[key] ?? process.env["PI_" + key] ?? fallback;
}
function boolEnv(key: string, fallback: boolean): boolean {
  const v = env(key);
  if (v === undefined) return fallback;
  return /^(1|true|yes|on)$/i.test(v);
}
function intEnv(key: string, fallback: number): number {
  const v = env(key);
  if (!v) return fallback;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

function detectProjectName(cwd: string): string {
  let dir = cwd;
  for (let i = 0; i < 10; i++) {
    try {
      const p = join(dir, "package.json");
      if (existsSync(p)) {
        const pkg = JSON.parse(readFileSync(p, "utf8"));
        if (pkg && typeof pkg.name === "string" && pkg.name) return pkg.name;
      }
    } catch {
      /* ignore */
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return basename(cwd) || "pi-agent";
}

/** Where the endpoint came from: an env var, or the built-in localhost default. */
type EndpointSource = "traces_endpoint" | "endpoint" | "default";

function resolveTracesEndpoint(): { url: string; source: EndpointSource } {
  const traces = env("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT");
  const base = env("OTEL_EXPORTER_OTLP_ENDPOINT");
  const source: EndpointSource = traces ? "traces_endpoint" : base ? "endpoint" : "default";
  let ep = traces ?? base ?? "http://localhost:4318";
  if (!/\/v1\/(traces|metrics|logs)(\/|$|\?)/.test(ep)) {
    ep = ep.replace(/\/+$/, "") + "/v1/traces";
  }
  return { url: ep, source };
}

function endpointSourceLabel(source: EndpointSource): string {
  if (source === "traces_endpoint") return "from OTEL_EXPORTER_OTLP_TRACES_ENDPOINT";
  if (source === "endpoint") return "from OTEL_EXPORTER_OTLP_ENDPOINT";
  return "DEFAULT — no endpoint configured";
}

function parseHeaders(): Record<string, string> {
  const raw = env("OTEL_EXPORTER_OTLP_HEADERS") ?? "";
  const out: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const idx = pair.indexOf("=");
    if (idx > 0) out[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  return out;
}

/** Read a single key from OTEL_RESOURCE_ATTRIBUTES ("k=v,k2=v2"). */
function resourceAttr(name: string): string | undefined {
  const raw = env("OTEL_RESOURCE_ATTRIBUTES");
  if (!raw) return undefined;
  for (const pair of raw.split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    if (pair.slice(0, eq).trim().toLowerCase() === name.toLowerCase()) {
      return pair.slice(eq + 1).trim();
    }
  }
  return undefined;
}

function safeSessionId(ctx: ExtensionContext): string {
  try {
    const sm = ctx.sessionManager as { getSessionId?: () => string };
    if (typeof sm.getSessionId === "function") return sm.getSessionId();
  } catch {
    /* ignore */
  }
  return "unknown";
}
function safeSessionFile(ctx: ExtensionContext): string | undefined {
  try {
    const sm = ctx.sessionManager as { getSessionFile?: () => string | undefined };
    if (typeof sm.getSessionFile === "function") return sm.getSessionFile();
  } catch {
    /* ignore */
  }
  return undefined;
}

// ── extension ───────────────────────────────────────────────────────────────
export default function piSigNozExtension(pi: ExtensionAPI): void {
  const enabled = boolEnv("SIGNOZ_ENABLE", true);
  const captureContent = boolEnv("SIGNOZ_CAPTURE_CONTENT", false);
  // service.name is the identity of WHAT is emitting — always the pi agent
  // locally, never the project being edited (else the agent's traffic and an
  // app's own telemetry collide in SigNoz; see pi-ui). Project is an attribute.
  const serviceName = env("OTEL_SERVICE_NAME") ?? "pi-coding-agent";
  const projectName = detectProjectName(process.cwd());
  const { url: endpoint, source: endpointSource } = resolveTracesEndpoint();
  const traceUi = (env("SIGNOZ_TRACE_UI") ?? "http://localhost:3301").replace(/\/+$/, "");

  // Last session context, kept so the exporter (which has no UI of its own) can
  // escalate failures where the operator will actually see them.
  let uiCtx: ExtensionContext | undefined;
  let warnedUnconfigured = false;
  let lastFailureNotifyAt = 0;

  const tracer = enabled
    ? new Tracer({
        endpoint,
        headers: parseHeaders(),
        serviceName,
        serviceVersion: env("OTEL_SERVICE_VERSION") ?? VERSION,
        environment: env("DEPLOYMENT_ENVIRONMENT") ?? resourceAttr("deployment.environment") ?? "production",
        // Stable, friendly per-machine tag. Override ephemeral/default hostnames
        // via env or OTEL_RESOURCE_ATTRIBUTES.
        hostName: env("SIGNOZ_HOST_NAME") ?? resourceAttr("host.name"),
        batchSize: intEnv("SIGNOZ_BATCH_SIZE", 64),
        flushIntervalMs: intEnv("SIGNOZ_FLUSH_INTERVAL_MS", 5000),
        // Transient stalls (wifi/VPN/DNS/collector blips) used to drop a batch
        // and spam stderr; these make the exporter retry like a real OTLP one.
        timeoutMs: intEnv("SIGNOZ_EXPORT_TIMEOUT_MS", 15000),
        retries: intEnv("SIGNOZ_EXPORT_RETRIES", 2),
        backoffMs: intEnv("SIGNOZ_EXPORT_BACKOFF_MS", 500),
        maxBackoffMs: intEnv("SIGNOZ_EXPORT_MAX_BACKOFF_MS", 5000),
        onError: (e) => {
          // stderr stays: it works in every mode (tui/rpc/print/json).
          console.error(`[pi-signoz] export error: ${e instanceof Error ? e.message : String(e)}`);
          escalateExportFailure();
        },
      })
    : undefined;

  let conversationId = "unknown";
  let sessionFile: string | undefined;
  let cwd = process.cwd();

  // Per-agent-run span state. Explicit references → correct parentage even
  // across pi's parallel tool execution without relying on async context.
  let currentProvider = "";
  let currentModel = "";
  let rootSpan: Span | undefined; // per agent run (== one trace)
  let turnSpan: Span | undefined;
  let chatSpan: Span | undefined; // the LLM call; tools parent to this
  const toolSpans = new Map<string, Span>();
  let compacted = false;

  /**
   * An unreachable endpoint used to be stderr-only, and stderr scrolls away in a
   * TUI: a bad or absent OTEL_EXPORTER_OTLP_ENDPOINT lost a day of traces with no
   * visible signal. Surface the first failure, then every 10th, in the UI too.
   */
  function escalateExportFailure(): void {
    const t = tracer;
    if (!t) return;
    const n = t.consecutiveFailures;
    if (n !== 1 && n % 10 !== 0) return;
    const now = Date.now();
    if (now - lastFailureNotifyAt < FAILURE_NOTIFY_COOLDOWN_MS) return;
    lastFailureNotifyAt = now;
    const message =
      `pi-signoz: exports FAILING to ${endpoint} (${n} consecutive, ${t.spansDropped} spans dropped).` +
      (endpointSource === "default" ? " No OTEL_EXPORTER_OTLP_ENDPOINT is set." : "") +
      " See /signoz-status.";
    console.error(`\n[pi-signoz] ${message}\n`);
    // uiCtx can go stale once the session it came from is replaced, reloaded,
    // or torn down — merely reading it then throws. The toast is best-effort;
    // the stderr line above already carries the signal, and escalation must
    // never take the host down.
    try {
      if (uiCtx?.hasUI) uiCtx.ui.notify(message, "error");
    } catch (e) {
      // Stale ctx: the session this came from was replaced, reloaded, or torn
      // down, so the toast is skipped. Say so — the failure line above still
      // printed, and escalation must never take the host down.
      console.error(`[pi-signoz] status toast skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * The localhost:4318 default only helps when a collector is actually listening
   * there, which is not the common case. Say so once per process instead of
   * quietly black-holing spans into ECONNREFUSED.
   */
  function warnUnconfiguredEndpoint(ctx: ExtensionContext): void {
    if (warnedUnconfigured) return;
    warnedUnconfigured = true;
    const message =
      `No OTLP endpoint configured — exporting to ${endpoint} and dropping spans if nothing listens there. ` +
      "Set OTEL_EXPORTER_OTLP_ENDPOINT, or disable with SIGNOZ_ENABLE=false.";
    console.warn(`\n[pi-signoz] ${message}\n`);
    if (ctx.hasUI) ctx.ui.notify(message, "warning");
  }

  // ── commands (registered even when disabled, so /signoz-status reports) ──
  pi.registerCommand("signoz-status", {
    description: "Show pi-signoz telemetry runtime status",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const lines = [
        `enabled:        ${enabled ? "yes" : "no"}`,
        `service.name:   ${serviceName}`,
        `endpoint:       ${endpoint}  (${endpointSourceLabel(endpointSource)})`,
        `captureContent: ${captureContent ? "yes (prompts/completions)" : "no (metadata only)"}`,
        `conversationId: ${conversationId}`,
        `model:          ${currentProvider || "?"}/${currentModel || "?"}`,
        `traceId (current run): ${rootSpan?.traceId ?? "(none)"}`,
        `spans started/exported/dropped: ${tracer?.spansStarted ?? 0}/${tracer?.spansExported ?? 0}/${tracer?.spansDropped ?? 0}`,
        `consecutive export failures: ${tracer?.consecutiveFailures ?? 0}`,
        `last export:    ${tracer?.lastExportAt ? new Date(tracer.lastExportAt).toISOString() : "never"}`,
        `last error:     ${tracer?.lastError ?? "none"}`,
      ];
      if (endpointSource === "default") {
        lines.push("warning:      no OTEL_EXPORTER_OTLP_ENDPOINT set — using the localhost default");
      }
      if (tracer && tracer.spansExported === 0 && tracer.spansDropped > 0) {
        lines.push(`warning:      nothing has ever reached ${endpoint}`);
      }
      const text = lines.join("\n");
      console.log(`\n[pi-signoz]\n${text}\n`); // visible in every mode
      if (ctx.hasUI) ctx.ui.notify(text, "info");
    },
  });

  pi.registerCommand("signoz-open-trace", {
    description: "Print the current SigNoz trace URL",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const traceId = rootSpan?.traceId;
      if (!traceId) {
        const m = "No active trace yet (run something, then retry).";
        if (ctx.hasUI) ctx.ui.notify(m, "info");
        return;
      }
      const url = `${traceUi}/trace/${traceId}`;
      console.log(`\n[pi-signoz] Trace: ${url}\n`);
      if (ctx.hasUI) ctx.ui.notify(`Trace: ${url}`, "info");
    },
  });

  pi.registerCommand("signoz-test", {
    description: "Emit a synthetic GenAI trace to verify the SigNoz pipeline",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      if (!tracer) {
        if (ctx.hasUI) ctx.ui.notify("pi-signoz is disabled (SIGNOZ_ENABLE).", "info");
        return;
      }
      const root = tracer.startSpan("pi agent (self-test)", { kind: SpanKind.INTERNAL });
      root.setAttribute("pi.self_test", true);

      const chat = tracer.startSpan("chat self-test-model", {
        kind: SpanKind.CLIENT,
        parent: root,
        attrs: {
          "gen_ai.system": "anthropic",
          "gen_ai.provider.name": "anthropic",
          "gen_ai.operation.name": "chat",
          "gen_ai.request.model": "self-test-model",
          "gen_ai.request.stream": true,
          "gen_ai.request.temperature": 0.2,
          "gen_ai.usage.input_tokens": 42,
          "gen_ai.usage.output_tokens": 128,
          "gen_ai.usage.cost_usd": 0.001337,
          "gen_ai.response.model": "self-test-model",
          "gen_ai.response.finish_reason": "stop",
        },
      });
      chat.setStatus(StatusCode.OK);

      const tool = tracer.startSpan("tool read", {
        kind: SpanKind.CLIENT,
        parent: chat,
        attrs: { "gen_ai.tool.name": "read", "gen_ai.operation.name": "execute_tool", "gen_ai.system": "anthropic" },
      });
      tool.setStatus(StatusCode.OK);

      tracer.endSpan(tool);
      tracer.endSpan(chat);
      tracer.endSpan(root);
      await tracer.flush();

      const url = `${traceUi}/trace/${root.traceId}`;
      const msg = tracer.lastError
        ? `Self-test FAILED: ${tracer.lastError}`
        : `Self-test emitted → ${url}`;
      // stdout works in every mode (tui/rpc/print/json); notify only in tui/rpc.
      console.log(`\n[pi-signoz] ${msg}\n`);
      if (ctx.hasUI) ctx.ui.notify(msg, tracer.lastError ? "error" : "info");
    },
  });

  if (!tracer) return;

  // ── session ──────────────────────────────────────────────────────────────
  pi.on("session_start", async (_event, ctx) => {
    cwd = ctx.cwd ?? cwd;
    uiCtx = ctx;
    conversationId = safeSessionId(ctx);
    sessionFile = safeSessionFile(ctx);
    tracer.setSpanDefaults({ "gen_ai.conversation.id": conversationId });
    tracer.start();
    const model = ctx.model;
    if (model) {
      currentProvider = String(model.provider ?? currentProvider);
      currentModel = model.id ?? currentModel;
    }
    if (endpointSource === "default") warnUnconfiguredEndpoint(ctx);
    const host = endpoint.replace(/^https?:\/\//, "");
    if (ctx.hasUI) {
      ctx.ui.setStatus("pi-signoz", endpointSource === "default" ? `signoz ⚠ ${host} (no endpoint set)` : `signoz → ${host}`);
    }
  });

  pi.on("session_shutdown", async () => {
    // Close any spans still open at teardown so the trace flushes complete.
    for (const span of toolSpans.values()) tracer.endSpan(span);
    toolSpans.clear();
    tracer.endSpan(chatSpan);
    chatSpan = undefined;
    tracer.endSpan(turnSpan);
    turnSpan = undefined;
    tracer.endSpan(rootSpan);
    rootSpan = undefined;
    await tracer.stop();
  });

  pi.on("model_select", async (event) => {
    currentProvider = String(event.model?.provider ?? currentProvider);
    currentModel = event.model?.id ?? currentModel;
  });

  // ── agent run (one trace per prompt → settled) ───────────────────────────
  pi.on("agent_start", async () => {
    rootSpan = tracer.startSpan("pi agent", {
      kind: SpanKind.INTERNAL,
      attrs: {
        "pi.cwd": cwd,
        "pi.project": projectName,
        "pi.session.file": sessionFile ?? "",
        "gen_ai.workflow.name": "pi",
      },
    });
    if (compacted) {
      rootSpan.setAttribute("gen_ai.conversation.compacted", true);
      compacted = false;
    }
  });

  pi.on("agent_end", async () => {
    for (const span of toolSpans.values()) tracer.endSpan(span);
    toolSpans.clear();
    tracer.endSpan(chatSpan);
    chatSpan = undefined;
    tracer.endSpan(turnSpan);
    turnSpan = undefined;
    tracer.endSpan(rootSpan);
    rootSpan = undefined;
    void tracer.flush();
  });

  pi.on("turn_start", async (event) => {
    turnSpan = tracer.startSpan(`turn ${event.turnIndex}`, {
      kind: SpanKind.INTERNAL,
      parent: rootSpan,
      attrs: { "pi.turn.index": event.turnIndex },
    });
  });

  pi.on("turn_end", async () => {
    // chatSpan may linger if message_end didn't fire (e.g. steer); close it.
    tracer.endSpan(chatSpan);
    chatSpan = undefined;
    tracer.endSpan(turnSpan);
    turnSpan = undefined;
  });

  // ── LLM call (queried by SigNoz LLM dashboards/alerts) ───────────────────
  pi.on("before_provider_request", async (event) => {
    // If a chat span is still open this is a retry/replace — seal it first.
    if (chatSpan) tracer.endSpan(chatSpan);

    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const provider = currentProvider || String(payload.provider ?? "");
    const model = currentModel || String(payload.model ?? "");

    chatSpan = tracer.startSpan(`chat ${model}`.trim(), {
      kind: SpanKind.CLIENT,
      parent: turnSpan ?? rootSpan,
      attrs: {
        "gen_ai.system": genAiSystem(provider),
        "gen_ai.provider.name": genAiSystem(provider),
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": model,
        "gen_ai.request.stream": true,
      },
    });

    if (typeof payload.temperature === "number") chatSpan.setAttribute("gen_ai.request.temperature", payload.temperature);
    if (typeof payload.max_tokens === "number") chatSpan.setAttribute("gen_ai.request.max_tokens", payload.max_tokens);

    if (captureContent) {
      try {
        if (payload.system != null) chatSpan.setAttribute("gen_ai.system_instructions", payload.system);
        if (Array.isArray(payload.messages)) chatSpan.setAttribute("gen_ai.input.messages", payload.messages);
      } catch {
        /* best-effort */
      }
    }
  });

  pi.on("after_provider_response", async (event) => {
    if (!chatSpan) return;
    if (typeof event.status === "number") chatSpan.setAttribute("pi.provider.http_status", event.status);
    if (event.status === 429 || event.status >= 500) chatSpan.setStatus(StatusCode.ERROR, `HTTP ${event.status}`);
  });

  pi.on("message_end", async (event) => {
    if (!chatSpan) return;
    const msg = event.message as
      | {
          role?: string;
          provider?: string;
          model?: string;
          responseModel?: string;
          stopReason?: string;
          errorMessage?: string;
          content?: unknown;
          usage?: {
            input?: number;
            output?: number;
            cacheRead?: number;
            cacheWrite?: number;
            reasoning?: number;
            totalTokens?: number;
            cost?: { total?: number };
          };
        }
      | undefined;
    if (!msg || msg.role !== "assistant") return;

    const span = chatSpan;
    chatSpan = undefined;

    const provider = String(msg.provider ?? currentProvider ?? "");
    const model = String(msg.model ?? currentModel ?? "");
    span.setAttribute("gen_ai.system", genAiSystem(provider));
    span.setAttribute("gen_ai.provider.name", genAiSystem(provider));
    span.setAttribute("gen_ai.response.model", String(msg.responseModel ?? model));

    const u = msg.usage;
    if (u) {
      span.setAttribute("gen_ai.usage.input_tokens", Number(u.input) || 0);
      span.setAttribute("gen_ai.usage.output_tokens", Number(u.output) || 0);
      if (u.cacheRead) span.setAttribute("gen_ai.usage.cache_read_input_tokens", u.cacheRead);
      if (u.cacheWrite) span.setAttribute("gen_ai.usage.cache_creation_input_tokens", u.cacheWrite);
      if (typeof u.reasoning === "number") span.setAttribute("gen_ai.usage.reasoning_tokens", u.reasoning);
      span.setAttribute("gen_ai.usage.total_tokens", Number(u.totalTokens) || 0);
      if (u.cost && typeof u.cost.total === "number") span.setAttribute("gen_ai.usage.cost_usd", u.cost.total);
    }

    span.setAttribute("gen_ai.response.finish_reason", mapFinishReason(msg.stopReason));

    if (captureContent) {
      try {
        if (Array.isArray(msg.content)) span.setAttribute("gen_ai.output.messages", [{ role: "assistant", content: msg.content }]);
      } catch {
        /* best-effort */
      }
    }

    if (msg.stopReason === "error" || msg.stopReason === "aborted") {
      span.recordException(msg.errorMessage || msg.stopReason || "error");
    } else {
      span.setStatus(StatusCode.OK);
    }
    tracer.endSpan(span);
  });

  // ── tools (nested under the chat that invoked them) ──────────────────────
  pi.on("tool_call", async (event) => {
    const parent = chatSpan ?? turnSpan ?? rootSpan;
    const span = tracer.startSpan(`tool ${event.toolName}`, {
      kind: SpanKind.CLIENT,
      parent,
      attrs: {
        "gen_ai.tool.name": event.toolName,
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.system": genAiSystem(currentProvider),
      },
    });
    if (captureContent) {
      try {
        span.setAttribute("gen_ai.tool.input", (event as { input?: unknown }).input ?? {});
      } catch {
        /* best-effort */
      }
    }
    toolSpans.set(event.toolCallId, span);
  });

  pi.on("tool_result", async (event) => {
    const span = toolSpans.get(event.toolCallId);
    if (!span) return;
    toolSpans.delete(event.toolCallId);
    span.setAttribute("gen_ai.tool.success", !event.isError);
    if (captureContent) {
      try {
        span.setAttribute("gen_ai.tool.output", event.content ?? {});
      } catch {
        /* best-effort */
      }
    }
    span.setStatus(event.isError ? StatusCode.ERROR : StatusCode.OK, event.isError ? "tool error" : undefined);
    tracer.endSpan(span);
  });

  pi.on("session_compact", async () => {
    compacted = true;
  });
}
