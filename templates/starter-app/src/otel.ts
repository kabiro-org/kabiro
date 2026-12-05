/**
 * Zero-config OpenTelemetry OTLP/HTTP JSON exporter.
 * Set `OTEL_EXPORTER_OTLP_ENDPOINT` (e.g. a Kabiro project Monitoring hook URL or your OTel Collector)
 * to emit standard HTTP error spans and GenAI agent spans without extra runtime dependencies.
 */

type OtelAttributeValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean };

function toOtelAttributes(record: Record<string, string | number | boolean | undefined>) {
  const attributes: Array<{ key: string; value: OtelAttributeValue }> = [];
  for (const [key, val] of Object.entries(record)) {
    if (val === undefined) continue;
    if (typeof val === "string") attributes.push({ key, value: { stringValue: val } });
    else if (typeof val === "boolean") attributes.push({ key, value: { boolValue: val } });
    else if (Number.isInteger(val)) attributes.push({ key, value: { intValue: String(val) } });
    else if (Number.isFinite(val)) attributes.push({ key, value: { doubleValue: val } });
  }
  return attributes;
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function otlpTracesUrl(): string | null {
  const base = process.env["OTEL_EXPORTER_OTLP_ENDPOINT"]?.trim();
  if (!base) return null;
  const normalized = base.replace(/\/+$/, "");
  return normalized.endsWith("/v1/traces") ? normalized : `${normalized}/v1/traces`;
}

export function exportOtelSpan(input: {
  name: string;
  startMs: number;
  endMs: number;
  errorMessage?: string | undefined;
  attributes?: Record<string, string | number | boolean | undefined> | undefined;
}) {
  const endpoint = otlpTracesUrl();
  if (!endpoint) return;
  const serviceName = process.env["OTEL_SERVICE_NAME"]?.trim() || "kabiro-app";
  const serviceVersion = process.env["APP_VERSION"]?.trim() || "0.1.0";
  const environment = process.env["NODE_ENV"]?.trim() || "development";

  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: toOtelAttributes({
            "service.name": serviceName,
            "service.version": serviceVersion,
            "deployment.environment.name": environment,
          }),
        },
        scopeSpans: [
          {
            scope: { name: "kabiro-starter-otel" },
            spans: [
              {
                traceId: randomHex(16),
                spanId: randomHex(8),
                name: input.name,
                startTimeUnixNano: String(Math.round(input.startMs * 1_000_000)),
                endTimeUnixNano: String(Math.round(input.endMs * 1_000_000)),
                status: input.errorMessage ? { code: 2, message: input.errorMessage } : { code: 1 },
                attributes: toOtelAttributes(input.attributes ?? {}),
              },
            ],
          },
        ],
      },
    ],
  };

  // Fire-and-forget; never block or fail app requests if telemetry is unreachable.
  void fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(3_000),
  }).catch(() => undefined);
}

/** Convenience helper for embedded Mastra or custom AI routes. */
export function exportAgentSpan(input: {
  agentName: string;
  model: string;
  startMs: number;
  endMs: number;
  promptVersion?: string | undefined;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  prompt?: string | undefined;
  completion?: string | undefined;
  feedbackScore?: number | undefined;
  errorMessage?: string | undefined;
}) {
  exportOtelSpan({
    name: `agent.${input.agentName}`,
    startMs: input.startMs,
    endMs: input.endMs,
    errorMessage: input.errorMessage,
    attributes: {
      "gen_ai.operation.name": "chat",
      "gen_ai.agent.name": input.agentName,
      "gen_ai.request.model": input.model,
      "gen_ai.prompt.version": input.promptVersion,
      "gen_ai.usage.input_tokens": input.inputTokens,
      "gen_ai.usage.output_tokens": input.outputTokens,
      "gen_ai.prompt": input.prompt,
      "gen_ai.completion": input.completion,
      "feedback.score": input.feedbackScore,
    },
  });
}
