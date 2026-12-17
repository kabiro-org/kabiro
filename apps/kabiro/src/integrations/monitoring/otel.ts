import type { ProjectAgentRunStep } from "#domain/project-agents";
import type { ObservedOtelEdge, ObservedOtelService } from "#domain/system-topology-discovery";
import { type MonitoringSignal, monitoringDigest } from "./payload";

export type OtelServiceTopologyDelta = {
  services: ObservedOtelService[];
  edges: ObservedOtelEdge[];
};

export type OtelAgentTrace = {
  traceId: string;
  entityName: string;
  kind: "chat" | "workflow";
  status: "ok" | "error";
  inputText: string;
  outputText: string;
  errorMessage: string | null;
  modelId: string | null;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  environment: string | null;
  promptVersion: string | null;
  feedbackScore: number | null;
  steps: ProjectAgentRunStep[];
};

type RawRecord = Record<string, unknown>;
type ParsedSpan = {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  durationMs: number;
  error: boolean;
  errorMessage: string | null;
  attrs: RawRecord;
  resourceAttrs: RawRecord;
  events: RawRecord[];
  isGenAi: boolean;
};

const MAX_OBSERVED_SERVICES = 64;
const MAX_OBSERVED_EDGES = 128;
const OBSERVED_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const GENAI_PREFIXES = ["gen_ai.", "llm.", "mastra.", "openinference."];

const asRecord = (v: unknown): RawRecord | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as RawRecord) : null;
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const weightedAvg = (pAvg: number, pN: number, nAvg: number, nN: number, total: number) =>
  total > 0 ? Math.round((pAvg * pN + nAvg * nN) / total) : nAvg;

function mergeEntries<T extends { lastSeenAt: string }>(
  existing: readonly T[],
  incoming: readonly T[],
  cutoff: number,
  max: number,
  keyOf: (entry: T) => string,
  combine: (prev: T, next: T) => T,
): T[] {
  const map = new Map<string, T>();
  for (const entry of existing) {
    const ts = Date.parse(entry.lastSeenAt);
    if (!Number.isFinite(ts) || ts >= cutoff) map.set(keyOf(entry), { ...entry });
  }
  for (const entry of incoming) {
    const key = keyOf(entry);
    const prev = map.get(key);
    map.set(key, prev ? combine(prev, entry) : { ...entry });
  }
  return [...map.values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt)).slice(0, max);
}

export function mergeObservedOtelTopology(
  existing: OtelServiceTopologyDelta | undefined,
  delta: OtelServiceTopologyDelta,
  nowMs = Date.now(),
): OtelServiceTopologyDelta {
  const cutoff = nowMs - OBSERVED_TTL_MS;
  return {
    services: mergeEntries(
      existing?.services ?? [],
      delta.services,
      cutoff,
      MAX_OBSERVED_SERVICES,
      (s) => `${s.name.toLowerCase()}::${(s.environment ?? "").toLowerCase()}`,
      (prev, s) => {
        const runs = Math.min(100_000, prev.runs + s.runs);
        return {
          ...prev,
          ...s,
          version: s.version ?? prev.version,
          environment: s.environment ?? prev.environment,
          runs,
          errors: Math.min(100_000, prev.errors + s.errors),
          avgDurationMs: weightedAvg(prev.avgDurationMs, prev.runs, s.avgDurationMs, s.runs, runs),
        };
      },
    ),
    edges: mergeEntries(
      existing?.edges ?? [],
      delta.edges,
      cutoff,
      MAX_OBSERVED_EDGES,
      (e) => `${e.fromService.toLowerCase()}->${e.targetKind}:${e.toTarget.toLowerCase()}`,
      (prev, e) => {
        const count = Math.min(100_000, prev.count + e.count);
        return {
          ...prev,
          ...e,
          label: e.label ?? prev.label,
          count,
          errors: Math.min(100_000, prev.errors + e.errors),
          avgDurationMs: weightedAvg(
            prev.avgDurationMs,
            prev.count,
            e.avgDurationMs,
            e.count,
            count,
          ),
        };
      },
    ),
  };
}

function unwrapAnyValue(value: unknown): unknown {
  const rec = asRecord(value);
  if (!rec) return value;
  if (typeof rec["stringValue"] === "string") return rec["stringValue"];
  if (typeof rec["boolValue"] === "boolean") return rec["boolValue"];
  if (typeof rec["doubleValue"] === "number") return rec["doubleValue"];
  if (typeof rec["intValue"] === "number" || typeof rec["intValue"] === "string") {
    const num = Number(rec["intValue"]);
    return Number.isFinite(num) ? num : String(rec["intValue"]);
  }
  const arr = asRecord(rec["arrayValue"]);
  if (arr && Array.isArray(arr["values"])) return arr["values"].map(unwrapAnyValue);
  const kv = asRecord(rec["kvlistValue"]);
  if (kv && Array.isArray(kv["values"])) return attributesMap(kv["values"]);
  return undefined;
}

function attributesMap(entries: unknown): RawRecord {
  const out: RawRecord = {};
  for (const item of asArray(entries)) {
    const rec = asRecord(item);
    if (!rec || typeof rec["key"] !== "string") continue;
    const unwrapped = unwrapAnyValue(rec["value"]);
    if (unwrapped !== undefined) out[rec["key"]] = unwrapped;
  }
  return out;
}

function firstString(attrs: RawRecord, ...keys: string[]): string | null {
  for (const key of keys) {
    const v = attrs[key];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return null;
}

function firstNumber(attrs: RawRecord, ...keys: string[]): number | null {
  for (const key of keys) {
    const v = attrs[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim()) {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

export function redactOtelText(raw: string): string {
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted-token]")
    .replace(/\b(?:sk|pk|ghp|gho|xoxb|xoxp|api)[_-][A-Za-z0-9_-]{12,}\b/g, "[redacted-key]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted-email]")
    .replace(/\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,6}(?:\s?[A-Z0-9]{1,4})?\b/g, "[redacted-iban]")
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s#]+/gi, "$1?[redacted-query]");
}

function spanErrorMessage(span: RawRecord, events: RawRecord[]): string | null {
  const status = asRecord(span["status"]);
  if (typeof status?.["message"] === "string" && status["message"].trim()) {
    return redactOtelText(status["message"].trim()).slice(0, 600);
  }
  for (const ev of events) {
    if (ev["name"] !== "exception") continue;
    const msg = firstString(attributesMap(ev["attributes"]), "exception.message", "exception.type");
    if (msg) return redactOtelText(msg).slice(0, 600);
  }
  return null;
}

function parseSingleSpan(span: RawRecord, resourceAttrs: RawRecord): ParsedSpan {
  const attrs = attributesMap(span["attributes"]);
  const events = asArray(span["events"])
    .map(asRecord)
    .filter((e): e is RawRecord => e !== null);
  const startNs = Number(span["startTimeUnixNano"] ?? 0);
  const endNs = Number(span["endTimeUnixNano"] ?? 0);
  const durationMs =
    Number.isFinite(startNs) && Number.isFinite(endNs) && endNs >= startNs && startNs > 0
      ? Math.min(3_600_000, Math.max(0, Math.round((endNs - startNs) / 1_000_000)))
      : 0;
  const code = asRecord(span["status"])?.["code"];
  const str = (key: string, max: number) =>
    typeof span[key] === "string" && span[key].trim() ? span[key].trim().slice(0, max) : "";
  return {
    traceId:
      str("traceId", 64) ||
      monitoringDigest([span["name"], span["startTimeUnixNano"]]).slice(0, 32),
    spanId: str("spanId", 32) || crypto.randomUUID().slice(0, 16),
    parentSpanId: typeof span["parentSpanId"] === "string" ? span["parentSpanId"].trim() : "",
    name: str("name", 200) || "otel.span",
    durationMs,
    error:
      code === 2 ||
      code === "STATUS_CODE_ERROR" ||
      code === "ERROR" ||
      events.some((e) => e["name"] === "exception"),
    errorMessage: spanErrorMessage(span, events),
    attrs,
    resourceAttrs,
    events,
    isGenAi: Object.keys(attrs).some((k) => GENAI_PREFIXES.some((p) => k.startsWith(p))),
  };
}

function extractSpansByTrace(payload: unknown): Map<string, ParsedSpan[]> {
  const root = asRecord(payload);
  if (!root || !Array.isArray(root["resourceSpans"])) {
    throw new Error("Send an OpenTelemetry OTLP/HTTP JSON payload with resourceSpans");
  }
  const byTrace = new Map<string, ParsedSpan[]>();
  for (const rsItem of root["resourceSpans"].slice(0, 40)) {
    const rs = asRecord(rsItem);
    if (!rs) continue;
    const resourceAttrs = attributesMap(asRecord(rs["resource"])?.["attributes"]);
    for (const ssItem of asArray(rs["scopeSpans"]).slice(0, 40)) {
      const ss = asRecord(ssItem);
      if (!ss) continue;
      for (const spanItem of asArray(ss["spans"]).slice(0, 200)) {
        const span = asRecord(spanItem);
        if (!span) continue;
        const parsed = parseSingleSpan(span, resourceAttrs);
        const list = byTrace.get(parsed.traceId);
        if (list) list.push(parsed);
        else byTrace.set(parsed.traceId, [parsed]);
      }
    }
  }
  return byTrace;
}

function normalizeDatastore(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower.includes("postgres") || lower === "pg") return "postgres";
  if (lower.includes("redis") || lower.includes("valkey")) return "redis";
  return lower.slice(0, 60);
}

type SvcAgg = {
  name: string;
  version?: string | undefined;
  environment?: string | undefined;
  runs: number;
  errors: number;
  durationSum: number;
};
type EdgeAgg = {
  fromService: string;
  toTarget: string;
  targetKind: "service" | "datastore";
  kind: "calls" | "uses";
  label: string;
  count: number;
  errors: number;
  durationSum: number;
};

function addTelemetryEdge(
  edgeAgg: Map<string, EdgeAgg>,
  span: ParsedSpan,
  edge: Pick<EdgeAgg, "fromService" | "toTarget" | "targetKind" | "kind" | "label">,
) {
  if (
    !edge.fromService ||
    !edge.toTarget ||
    (edge.targetKind === "service" &&
      edge.fromService.toLowerCase() === edge.toTarget.toLowerCase())
  ) {
    return;
  }
  const key = `${edge.fromService.toLowerCase()}->${edge.targetKind}:${edge.toTarget.toLowerCase()}`;
  const prev = edgeAgg.get(key) ?? { ...edge, count: 0, errors: 0, durationSum: 0 };
  prev.count += 1;
  if (span.error) prev.errors += 1;
  prev.durationSum += span.durationMs;
  edgeAgg.set(key, prev);
}

function collectSpanTelemetry(
  svcAgg: Map<string, SvcAgg>,
  edgeAgg: Map<string, EdgeAgg>,
  seen: Set<string>,
  span: ParsedSpan,
  parentSvc: string | null,
) {
  const svc = firstString(span.resourceAttrs, "service.name");
  if (!svc) return;
  const version = firstString(span.resourceAttrs, "service.version") ?? undefined;
  const env =
    firstString(span.resourceAttrs, "deployment.environment.name", "deployment.environment") ??
    undefined;
  const svcKey = `${svc.toLowerCase()}::${(env ?? "").toLowerCase()}`;
  if (!parentSvc || parentSvc !== svc || !seen.has(svcKey)) {
    seen.add(svcKey);
    const entry = svcAgg.get(svcKey) ?? {
      name: svc,
      version,
      environment: env,
      runs: 0,
      errors: 0,
      durationSum: 0,
    };
    entry.runs += 1;
    if (span.error) entry.errors += 1;
    entry.durationSum += span.durationMs;
    if (version) entry.version = version;
    if (env) entry.environment = env;
    svcAgg.set(svcKey, entry);
  }
  if (parentSvc && parentSvc.toLowerCase() !== svc.toLowerCase()) {
    addTelemetryEdge(edgeAgg, span, {
      fromService: parentSvc,
      toTarget: svc,
      targetKind: "service",
      kind: "calls",
      label: "calls",
    });
  }
  for (const sys of [
    firstString(span.attrs, "db.system.name", "db.system"),
    firstString(span.attrs, "messaging.system"),
  ]) {
    if (sys) {
      addTelemetryEdge(edgeAgg, span, {
        fromService: svc,
        toTarget: normalizeDatastore(sys),
        targetKind: "datastore",
        kind: "uses",
        label: sys,
      });
    }
  }
  const peer = firstString(span.attrs, "peer.service");
  if (peer && peer.toLowerCase() !== svc.toLowerCase()) {
    addTelemetryEdge(edgeAgg, span, {
      fromService: svc,
      toTarget: peer,
      targetKind: "service",
      kind: "calls",
      label: "calls",
    });
  }
}

function extractServiceTelemetry(
  byTrace: ReadonlyMap<string, readonly ParsedSpan[]>,
): OtelServiceTopologyDelta {
  // Quantize lastSeenAt to 1-minute buckets so steady-state OTLP batches with
  // identical service/edge stats don't churn kabiro.project and broadcast SSE storms.
  const nowIso = new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString();
  const svcAgg = new Map<string, SvcAgg>();
  const edgeAgg = new Map<string, EdgeAgg>();

  for (const spans of byTrace.values()) {
    const spanById = new Map(spans.map((s) => [s.spanId, s]));
    const seen = new Set<string>();
    for (const span of spans) {
      const parent = span.parentSpanId ? spanById.get(span.parentSpanId) : undefined;
      const parentSvc = parent ? firstString(parent.resourceAttrs, "service.name") : null;
      collectSpanTelemetry(svcAgg, edgeAgg, seen, span, parentSvc);
    }
  }

  return {
    services: [...svcAgg.values()].slice(0, MAX_OBSERVED_SERVICES).map((s) => ({
      name: s.name,
      ...(s.version ? { version: s.version } : {}),
      ...(s.environment ? { environment: s.environment } : {}),
      runs: s.runs,
      errors: s.errors,
      avgDurationMs: s.runs > 0 ? Math.round(s.durationSum / s.runs) : 0,
      lastSeenAt: nowIso,
    })),
    edges: [...edgeAgg.values()].slice(0, MAX_OBSERVED_EDGES).map((e) => ({
      fromService: e.fromService,
      toTarget: e.toTarget,
      targetKind: e.targetKind,
      kind: e.kind,
      label: e.label,
      count: e.count,
      errors: e.errors,
      avgDurationMs: e.count > 0 ? Math.round(e.durationSum / e.count) : 0,
      lastSeenAt: nowIso,
    })),
  };
}

function extractEventContent(spans: readonly ParsedSpan[], ...eventNames: string[]): string | null {
  for (const span of spans) {
    for (const ev of span.events) {
      if (typeof ev["name"] !== "string" || !eventNames.includes(ev["name"])) continue;
      const content = firstString(
        attributesMap(ev["attributes"]),
        "content",
        "gen_ai.prompt",
        "gen_ai.completion",
        "message",
      );
      if (content) return content;
    }
  }
  return null;
}

function extractAppErrorSignals(traceId: string, spans: readonly ParsedSpan[]): MonitoringSignal[] {
  return spans
    .filter((s) => s.error)
    .map((span) => {
      const service = firstString(span.resourceAttrs, "service.name") ?? "app";
      const version = firstString(span.resourceAttrs, "service.version");
      const env = firstString(
        span.resourceAttrs,
        "deployment.environment.name",
        "deployment.environment",
      );
      const route = firstString(span.attrs, "http.route", "url.path", "http.target");
      return {
        fingerprint: monitoringDigest([
          "otel",
          service,
          span.name,
          route ?? "",
          span.errorMessage?.slice(0, 120) ?? "",
        ]),
        title: redactOtelText(
          `${service}: ${span.errorMessage ?? span.name}${route ? ` (${route})` : ""}`,
        ).slice(0, 300),
        reference: null,
        context: JSON.stringify({
          source: "opentelemetry",
          traceId,
          service,
          ...(version ? { version } : {}),
          ...(env ? { environment: env } : {}),
          span: span.name,
          durationMs: span.durationMs,
          ...(route ? { route } : {}),
          ...(span.errorMessage ? { error: span.errorMessage } : {}),
        }).slice(0, 8_000),
        ignored: false,
      };
    });
}

function sumTraceTokens(spans: readonly ParsedSpan[]) {
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  for (const s of spans) {
    const inTok = firstNumber(
      s.attrs,
      "gen_ai.usage.input_tokens",
      "gen_ai.usage.prompt_tokens",
      "llm.token_count.prompt",
    );
    const outTok = firstNumber(
      s.attrs,
      "gen_ai.usage.output_tokens",
      "gen_ai.usage.completion_tokens",
      "llm.token_count.completion",
    );
    if (inTok !== null) inputTokens = (inputTokens ?? 0) + Math.max(0, Math.round(inTok));
    if (outTok !== null) outputTokens = (outputTokens ?? 0) + Math.max(0, Math.round(outTok));
  }
  return { inputTokens, outputTokens };
}

function buildTraceSteps(
  spans: readonly ParsedSpan[],
  rootSpanId: string,
  capturePayloads: boolean,
): ProjectAgentRunStep[] {
  return spans
    .filter((s) => s.spanId !== rootSpanId || spans.length === 1)
    .slice(0, 20)
    .map((s) => {
      const op = firstString(s.attrs, "gen_ai.operation.name", "openinference.span.kind") ?? "";
      const kind: ProjectAgentRunStep["kind"] =
        op === "execute_tool" || op.toLowerCase().includes("tool") || s.attrs["gen_ai.tool.name"]
          ? "tool"
          : op.toLowerCase().includes("workflow")
            ? "workflow-step"
            : "model";
      const stepIn = capturePayloads
        ? firstString(s.attrs, "gen_ai.tool.arguments", "input.value")
        : null;
      const stepOut = capturePayloads
        ? firstString(s.attrs, "gen_ai.tool.result", "output.value")
        : null;
      return {
        id: s.spanId,
        kind,
        name: (firstString(s.attrs, "gen_ai.tool.name", "gen_ai.request.model") ?? s.name).slice(
          0,
          100,
        ),
        status: s.error ? "error" : "ok",
        durationMs: s.durationMs,
        ...(stepIn ? { inputPreview: redactOtelText(stepIn).slice(0, 300) } : {}),
        ...(stepOut ? { outputPreview: redactOtelText(stepOut).slice(0, 300) } : {}),
        ...(s.errorMessage ? { error: s.errorMessage.slice(0, 300) } : {}),
      };
    });
}

function buildAgentRegressionSignal(trace: OtelAgentTrace): MonitoringSignal | null {
  const anyError = trace.status === "error";
  const isLowScore = trace.feedbackScore !== null && trace.feedbackScore < 0.5;
  if (!anyError && !isLowScore) return null;
  const reason = anyError
    ? (trace.errorMessage ?? "Agent execution error")
    : `Low feedback score (${Math.round((trace.feedbackScore ?? 0) * 100)}%)`;
  return {
    fingerprint: monitoringDigest([
      "otel-agent",
      trace.entityName,
      trace.promptVersion ?? "",
      anyError ? "error" : "low-score",
    ]),
    title: redactOtelText(
      `Agent regression: ${trace.entityName}${trace.promptVersion ? ` (${trace.promptVersion})` : ""} — ${reason}`,
    ).slice(0, 300),
    reference: null,
    context: JSON.stringify({
      source: "opentelemetry-agent",
      traceId: trace.traceId,
      agent: trace.entityName,
      ...(trace.promptVersion ? { promptVersion: trace.promptVersion } : {}),
      ...(trace.environment ? { environment: trace.environment } : {}),
      ...(trace.modelId ? { modelId: trace.modelId } : {}),
      ...(trace.feedbackScore !== null ? { feedbackScore: trace.feedbackScore } : {}),
      ...(trace.errorMessage ? { error: trace.errorMessage } : {}),
      durationMs: trace.durationMs,
      input: trace.inputText.slice(0, 1_200),
      ...(trace.outputText ? { output: trace.outputText.slice(0, 1_200) } : {}),
    }).slice(0, 8_000),
    ignored: false,
  };
}

function buildGenAiTraceAndSignal(
  traceId: string,
  spans: readonly ParsedSpan[],
  capturePayloads: boolean,
): { trace: OtelAgentTrace; regressionSignal: MonitoringSignal | null } | null {
  const rootSpan =
    spans.find((s) => !s.parentSpanId && s.isGenAi) ??
    spans.find((s) => !s.parentSpanId) ??
    spans.find((s) => s.isGenAi) ??
    spans[0];
  if (!rootSpan) return null;

  const merged: RawRecord = { ...rootSpan.resourceAttrs, ...rootSpan.attrs };
  for (const s of spans) {
    for (const [k, v] of Object.entries(s.attrs)) {
      if (merged[k] === undefined) merged[k] = v;
    }
  }
  const { inputTokens, outputTokens } = sumTraceTokens(spans);
  const rawScore = firstNumber(
    merged,
    "gen_ai.evaluation.score",
    "feedback.score",
    "user.feedback.score",
  );
  const rawInput =
    firstString(merged, "gen_ai.prompt", "gen_ai.input.messages", "input.value", "llm.input") ??
    extractEventContent(spans, "gen_ai.user.message", "gen_ai.content.prompt");
  const rawOutput =
    firstString(
      merged,
      "gen_ai.completion",
      "gen_ai.output.messages",
      "output.value",
      "llm.output",
    ) ?? extractEventContent(spans, "gen_ai.choice", "gen_ai.content.completion");

  const trace: OtelAgentTrace = {
    traceId,
    entityName: (
      firstString(
        merged,
        "gen_ai.agent.name",
        "gen_ai.agent.id",
        "mastra.agent.name",
        "mastra.workflow.id",
        "service.name",
      ) ?? rootSpan.name
    ).slice(0, 120),
    kind:
      merged["mastra.workflow.id"] || merged["gen_ai.operation.name"] === "workflow"
        ? "workflow"
        : "chat",
    status: spans.some((s) => s.error) ? "error" : "ok",
    inputText:
      capturePayloads && rawInput
        ? redactOtelText(rawInput).slice(0, 4_000)
        : `[OTel metadata · ${rootSpan.name}]`,
    outputText: capturePayloads && rawOutput ? redactOtelText(rawOutput).slice(0, 8_000) : "",
    errorMessage: spans.find((s) => s.errorMessage)?.errorMessage ?? null,
    modelId:
      firstString(merged, "gen_ai.request.model", "gen_ai.response.model", "llm.model_name")?.slice(
        0,
        160,
      ) ?? null,
    durationMs: Math.max(rootSpan.durationMs, ...spans.map((s) => s.durationMs)),
    inputTokens,
    outputTokens,
    environment:
      firstString(
        merged,
        "deployment.environment.name",
        "deployment.environment",
        "environment",
      )?.slice(0, 64) ?? null,
    promptVersion:
      firstString(
        merged,
        "gen_ai.prompt.version",
        "experiment.variant",
        "kabiro.variant",
        "service.version",
      )?.slice(0, 64) ?? null,
    feedbackScore: rawScore !== null ? Math.min(1, Math.max(0, rawScore)) : null,
    steps: buildTraceSteps(spans, rootSpan.spanId, capturePayloads),
  };

  return { trace, regressionSignal: buildAgentRegressionSignal(trace) };
}

export function parseOtlpTraces(
  payload: unknown,
  options: { capturePayloads: boolean },
): {
  signals: MonitoringSignal[];
  agentTraces: OtelAgentTrace[];
  serviceTelemetry: OtelServiceTopologyDelta;
} {
  const byTrace = extractSpansByTrace(payload);
  const signals: MonitoringSignal[] = [];
  const agentTraces: OtelAgentTrace[] = [];

  for (const [traceId, spans] of byTrace) {
    if (!spans.some((s) => s.isGenAi)) {
      signals.push(...extractAppErrorSignals(traceId, spans));
      continue;
    }
    const built = buildGenAiTraceAndSignal(traceId, spans, options.capturePayloads);
    if (!built) continue;
    agentTraces.push(built.trace);
    if (built.regressionSignal) signals.push(built.regressionSignal);
  }

  return {
    signals: signals.slice(0, 25),
    agentTraces: agentTraces.slice(0, 50),
    serviceTelemetry: extractServiceTelemetry(byTrace),
  };
}
