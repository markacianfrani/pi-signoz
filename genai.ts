/**
 * genai.ts — OpenTelemetry GenAI semantic-convention helpers.
 *
 * These attributes support LLM analysis in SigNoz's Traces Explorer,
 * Query Builder, dashboards, and alerts.
 * Spec: https://github.com/open-telemetry/semantic-conventions-genai
 *
 * We emit both the widely-deployed `gen_ai.system` (what most instrumentation
 * and SigNoz's dashboards read today) and the newer `gen_ai.provider.name`
 * with the same value — extra attributes are free in ClickHouse's attribute map.
 */

/**
 * Map a pi provider id (e.g. "anthropic", "openai", "openrouter") to a
 * well-known GenAI system value. Falls back to the lowercased provider.
 */
export function genAiSystem(provider: string | undefined | null): string {
  const p = String(provider ?? "").toLowerCase();
  if (!p) return "unknown";
  if (p.includes("anthropic") || p.includes("claude")) return "anthropic";
  if (p.includes("openrouter")) return "openrouter";
  if (p.includes("openai")) return "openai";
  if (p.includes("vertex")) return "gcp.vertex_ai";
  if (p.includes("gemini") || p.includes("generativelanguage")) return "gcp.gen_ai";
  if (p.includes("gcp") || p.includes("google")) return "gcp.gen_ai";
  if (p.includes("bedrock") || p.includes("aws")) return "aws.bedrock";
  if (p.includes("groq")) return "groq";
  if (p.includes("mistral")) return "mistral";
  if (p.includes("deepseek")) return "deepseek";
  if (p.includes("xai") || p.includes("grok")) return "xai";
  if (p.includes("ollama")) return "ollama";
  if (p.includes("together")) return "together";
  if (p.includes("fireworks")) return "fireworks";
  return p;
}

/** Map pi's StopReason onto the OTel GenAI finish_reason enum values. */
export function mapFinishReason(stop?: string | undefined | null): string {
  switch (stop) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "toolUse":
      return "tool_calls";
    case "error":
    case "aborted":
    default:
      return "error";
  }
}
