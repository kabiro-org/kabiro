import { createHmac } from "node:crypto";
import type { ProjectAgentRunStepRecord } from "#db/schema";
import type { ObservedOtelEdge, ObservedOtelService } from "#domain/system-topology-discovery";
import { type MonitoringSignal, monitoringDigest } from "./payload";

export type OtelServiceTopologyDelta = {
  services: ObservedOtelService[];
  edges: ObservedOtelEdge[];
};

type TopologySpan = {
  spanId: string;
  parentSpanId: string;
  durationMs: number;
  error: boolean;
  attrs: Record<string, unknown>;
  resourceAttrs: Record<string, unknown>;
};

const MAX_OBSERVED_SERVICES = 64;
const MAX_OBSERVED_EDGES = 128;
const OBSERVED_TTL_MS = 14 * 24 * 60 * 60 * 1000;

function mergeObservedEntries<T extends { lastSeenAt: string }>(
  existing: readonly T[],
  incoming: readonly T[],
  cutoff: number,
  maxEntries: number,
  keyOf: (entry: T) => string,
  combine: (prev: T, next: T) => T,
): T[] {
  const map = new Map<string, T>();
  for (const entry of existing) {
    const ts = Date.parse(entry.lastSeenAt);
    if (Number.isFinite(ts) && ts < cutoff) continue;
    map.set(keyOf(entry), { ...entry });
  }
  for (const entry of incoming) {
    const key = keyOf(entry);
    const prev = map.get(key);
    map.set(key, prev ? combine(prev, entry) : { ...entry });
  }
  return [...map.values()]
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
    .slice(0, maxEntries);
}

function weightedAvgDuration(
  prevAvg: number,
  prevCount: number,
  nextAvg: number,
  nextCount: number,
  total: number,
): number {
  return total > 0 ? Math.round((prevAvg * prevCount + nextAvg * nextCount) / total) : nextAvg;
}

export function mergeObservedOtelTopology(
  existing: OtelServiceTopologyDelta | undefined,
  delta: OtelServiceTopologyDelta,
  nowMs = Date.now(),
): OtelServiceTopologyDelta {
  const cutoff = nowMs - OBSERVED_TTL_MS;
  return {
    services: mergeObservedEntries(
      existing?.services ?? [],
      delta.services,
      cutoff,
      MAX_OBSERVED_SERVICES,
      (s) => `${s.name.toLowerCase()}::${(s.environment ?? "").toLowerCase()}`,
      (prev, s) => {
        const runs = Math.min(100_000, prev.runs + s.runs);
        return {
          name: s.name,
          version: s.version ?? prev.version,
          environment: s.environment ?? prev.environment,
          runs,
          errors: Math.min(100_000, prev.errors + s.errors),
          avgDurationMs: weightedAvgDuration(
            prev.avgDurationMs,
            prev.runs,
            s.avgDurationMs,
            s.runs,
            runs,
          ),
          lastSeenAt: s.lastSeenAt,
        };
      },
    ),
    edges: mergeObservedEntries(
      existing?.edges ?? [],
      delta.edges,
      cutoff,
      MAX_OBSERVED_EDGES,
      (e) => `${e.fromService.toLowerCase()}->${e.targetKind}:${e.toTarget.toLowerCase()}`,
      (prev, e) => {
        const count = Math.min(100_000, prev.count + e.count);
        return {
          fromService: e.fromService,
          toTarget: e.toTarget,
          targetKind: e.targetKind,
          kind: e.kind,
          label: e.label ?? prev.label,
          count,
          errors: Math.min(100_000, prev.errors + e.errors),
          avgDurationMs: weightedAvgDuration(
            prev.avgDurationMs,
            prev.count,
            e.avgDurationMs,
            e.count,
            count,
          ),
          lastSeenAt: e.lastSeenAt,
        };
      },
    ),
  };
}

function normalizeDatastoreLabel(rawSystem: string): string {
  const lower = rawSystem.trim().toLowerCase();
  if (lower.includes("postgres") || lower === "pg") return "postgres";
  if (lower.includes("redis") || lower.includes("valkey")) return "redis";
  return lower.slice(0, 60);
}

type EdgeAggregate = {
  fromService: string;
  toTarget: string;
  targetKind: "service" | "datastore";
  kind: "calls" | "uses";
  label: string;
  count: number;
  errors: number;
  durationSum: number;
};

type ServiceAggregate = {
  name: string;
  version?: string | undefined;
  environment?: string | undefined;
  runs: number;
  errors: number;
  durationSum: number;
};

function recordEdgeAggregate(
  edgeAgg: Map<string, EdgeAggregate>,
  span: TopologySpan,
  edge: Pick<EdgeAggregate, "fromService" | "toTarget" | "targetKind" | "kind" | "label">,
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

function collectSpanDependencies(
  edgeAgg: Map<string, EdgeAggregate>,
  svc: string,
  parentSvc: string | null,
  span: TopologySpan,
) {
  if (parentSvc && parentSvc.toLowerCase() !== svc.toLowerCase()) {
    recordEdgeAggregate(edgeAgg, span, {
      fromService: parentSvc,
      toTarget: svc,
      targetKind: "service",
      kind: "calls",
      label: "calls",
    });
  }
  for (const system of [
    firstString(span.attrs, "db.system.name", "db.system"),
    firstString(span.attrs, "messaging.system"),
  ]) {
    if (system) {
      recordEdgeAggregate(edgeAgg, span, {
        fromService: svc,
        toTarget: normalizeDatastoreLabel(system),
        targetKind: "datastore",
        kind: "uses",
        label: system,
      });
    }
  }
  const peerService = firstString(span.attrs, "peer.service");
  if (peerService && peerService.toLowerCase() !== svc.toLowerCase()) {
    recordEdgeAggregate(edgeAgg, span, {
      fromService: svc,
      toTarget: peerService,
      targetKind: "service",
      kind: "calls",
      label: "calls",
    });
  }
}

function recordServiceEntry(
  svcAgg: Map<string, ServiceAggregate>,
  seenServiceInTrace: Set<string>,
  span: TopologySpan,
  svc: string,
  parentSvc: string | null,
) {
  const version = firstString(span.resourceAttrs, "service.version") ?? undefined;
  const env =
    firstString(span.resourceAttrs, "deployment.environment.name", "deployment.environment") ??
    undefined;
  const svcKey = `${svc.toLowerCase()}::${(env ?? "").toLowerCase()}`;
  const isServiceEntry = !parentSvc || parentSvc !== svc;
  if (!isServiceEntry && seenServiceInTrace.has(svcKey)) return;

  seenServiceInTrace.add(svcKey);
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

function extractServiceTelemetry(
  byTrace: ReadonlyMap<string, readonly TopologySpan[]>,
): OtelServiceTopologyDelta {
  const nowIso = new Date().toISOString();
  const svcAgg = new Map<string, ServiceAggregate>();
  const edgeAgg = new Map<string, EdgeAggregate>();

  for (const [, spans] of byTrace) {
    const spanById = new Map(spans.map((s) => [s.spanId, s]));
    const seenServiceInTrace = new Set<string>();

    for (const span of spans) {
      const svc = firstString(span.resourceAttrs, "service.name");
      if (!svc) continue;
      const parent = span.parentSpanId ? spanById.get(span.parentSpanId) : undefined;
      const parentSvc = parent ? firstString(parent.resourceAttrs, "service.name") : null;
      recordServiceEntry(svcAgg, seenServiceInTrace, span, svc, parentSvc);
      collectSpanDependencies(edgeAgg, svc, parentSvc, span);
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

type RawRecord = Record<string, unknown>;

type ParsedSpan = {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  durationMs: number;
  error: boolean;
  errorMessage: string | null;
  attrs: Record<string, unknown>;
  resourceAttrs: Record<string, unknown>;
  events: RawRecord[];
  isGenAi: boolean;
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
  steps: ProjectAgentRunStepRecord[];
};

function asRecord(value: unknown): RawRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RawRecord)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function unwrapAnyValue(value: unknown): unknown {
  const rec = asRecord(value);
  if (!rec) return value;
  if (typeof rec["stringValue"] === "string") return rec["stringValue"];
  if (typeof rec["boolValue"] === "boolean") return rec["boolValue"];
  if (typeof rec["intValue"] === "number" || typeof rec["intValue"] === "string") {
    const num = Number(rec["intValue"]);
    return Number.isFinite(num) ? num : String(rec["intValue"]);
  }
  if (typeof rec["doubleValue"] === "number") return rec["doubleValue"];
  const arr = asRecord(rec["arrayValue"]);
  if (arr && Array.isArray(arr["values"])) {
    return arr["values"].map(unwrapAnyValue);
  }
  const kv = asRecord(rec["kvlistValue"]);
  if (kv && Array.isArray(kv["values"])) {
    return attributesMap(kv["values"]);
  }
  return undefined;
}

function attributesMap(entries: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const item of asArray(entries)) {
    const rec = asRecord(item);
    if (!rec || typeof rec["key"] !== "string") continue;
    const unwrapped = unwrapAnyValue(rec["value"]);
    if (unwrapped !== undefined) out[rec["key"]] = unwrapped;
  }
  return out;
}

function firstString(attrs: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = attrs[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

function firstNumber(attrs: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = attrs[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

/**
 * Redacts obvious PII & secrets (emails, IBANs, bearer/API tokens, URL query strings)
 * before persisting opted-in OpenTelemetry payloads.
 */
export function redactOtelText(raw: string): string {
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted-token]")
    .replace(/\b(?:sk|pk|ghp|gho|xoxb|xoxp|api)[_-][A-Za-z0-9_-]{12,}\b/g, "[redacted-key]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted-email]")
    .replace(/\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,6}(?:\s?[A-Z0-9]{1,4})?\b/g, "[redacted-iban]")
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s#]+/gi, "$1?[redacted-query]");
}

export function deriveDeployOtelToken(input: {
  signingKey: string;
  projectId: string;
  hookId: string;
  hookVersion: number;
}): string {
  return createHmac("sha256", input.signingKey)
    .update(`kabiro-deploy-otel-v1:${input.projectId}:${input.hookId}:${input.hookVersion}`)
    .digest("base64url");
}

function spanDurationMs(span: RawRecord): number {
  const startNs = Number(span["startTimeUnixNano"] ?? 0);
  const endNs = Number(span["endTimeUnixNano"] ?? 0);
  if (Number.isFinite(startNs) && Number.isFinite(endNs) && endNs >= startNs && startNs > 0) {
    return Math.min(3_600_000, Math.max(0, Math.round((endNs - startNs) / 1_000_000)));
  }
  return 0;
}

function isErrorStatus(span: RawRecord): boolean {
  const status = asRecord(span["status"]);
  const code = status?.["code"];
  return code === 2 || code === "STATUS_CODE_ERROR" || code === "ERROR";
}

function spanErrorMessage(span: RawRecord, events: RawRecord[]): string | null {
  const status = asRecord(span["status"]);
  if (typeof status?.["message"] === "string" && status["message"].trim()) {
    return redactOtelText(status["message"].trim()).slice(0, 600);
  }
  for (const ev of events) {
    if (ev["name"] === "exception") {
      const evAttrs = attributesMap(ev["attributes"]);
      const msg = firstString(evAttrs, "exception.message", "exception.type");
      if (msg) return redactOtelText(msg).slice(0, 600);
    }
  }
  return null;
}

function isGenAiSpan(attrs: Record<string, unknown>): boolean {
  return Object.keys(attrs).some(
    (key) =>
      key.startsWith("gen_ai.") ||
      key.startsWith("llm.") ||
      key.startsWith("mastra.") ||
      key.startsWith("openinference."),
  );
}

function parseSingleSpan(span: RawRecord, resourceAttrs: Record<string, unknown>): ParsedSpan {
  const attrs = attributesMap(span["attributes"]);
  const events = asArray(span["events"])
    .map(asRecord)
    .filter((e): e is RawRecord => e !== null);
  const traceId =
    typeof span["traceId"] === "string" && span["traceId"].trim()
      ? span["traceId"].trim().slice(0, 64)
      : monitoringDigest([span["name"], span["startTimeUnixNano"]]).slice(0, 32);
  const spanId =
    typeof span["spanId"] === "string" && span["spanId"].trim()
      ? span["spanId"].trim().slice(0, 32)
      : crypto.randomUUID().slice(0, 16);
  const parentSpanId = typeof span["parentSpanId"] === "string" ? span["parentSpanId"].trim() : "";
  const name =
    typeof span["name"] === "string" && span["name"].trim()
      ? span["name"].trim().slice(0, 200)
      : "otel.span";
  const errMsg = spanErrorMessage(span, events);
  const error = isErrorStatus(span) || events.some((e) => e["name"] === "exception");

  return {
    traceId,
    spanId,
    parentSpanId,
    name,
    durationMs: spanDurationMs(span),
    error,
    errorMessage: errMsg,
    attrs,
    resourceAttrs,
    events,
    isGenAi: isGenAiSpan(attrs),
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
    const resource = asRecord(rs["resource"]);
    const resourceAttrs = attributesMap(resource?.["attributes"]);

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

function extractEventContent(spans: readonly ParsedSpan[], ...eventNames: string[]): string | null {
  for (const span of spans) {
    for (const ev of span.events) {
      if (typeof ev["name"] !== "string" || !eventNames.includes(ev["name"])) continue;
      const attrs = attributesMap(ev["attributes"]);
      const content = firstString(
        attrs,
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
  const signals: MonitoringSignal[] = [];
  for (const span of spans) {
    if (!span.error) continue;
    const service = firstString(span.resourceAttrs, "service.name") ?? "app";
    const version = firstString(span.resourceAttrs, "service.version");
    const env = firstString(
      span.resourceAttrs,
      "deployment.environment.name",
      "deployment.environment",
    );
    const route = firstString(span.attrs, "http.route", "url.path", "http.target");
    const title = redactOtelText(
      `${service}: ${span.errorMessage ?? span.name}${route ? ` (${route})` : ""}`,
    ).slice(0, 300);
    const fingerprint = monitoringDigest([
      "otel",
      service,
      span.name,
      route ?? "",
      span.errorMessage?.slice(0, 120) ?? "",
    ]);
    const context = JSON.stringify({
      source: "opentelemetry",
      traceId,
      service,
      ...(version ? { version } : {}),
      ...(env ? { environment: env } : {}),
      span: span.name,
      durationMs: span.durationMs,
      ...(route ? { route } : {}),
      ...(span.errorMessage ? { error: span.errorMessage } : {}),
    });
    signals.push({
      fingerprint,
      title,
      reference: null,
      context: context.slice(0, 8_000),
      ignored: false,
    });
  }
  return signals;
}

function buildTraceSteps(
  spans: readonly ParsedSpan[],
  rootSpanId: string,
  capturePayloads: boolean,
): ProjectAgentRunStepRecord[] {
  return spans
    .filter((s) => s.spanId !== rootSpanId || spans.length === 1)
    .slice(0, 20)
    .map((s) => {
      const op = firstString(s.attrs, "gen_ai.operation.name", "openinference.span.kind") ?? "";
      const kind: ProjectAgentRunStepRecord["kind"] =
        op === "execute_tool" || op.toLowerCase().includes("tool") || s.attrs["gen_ai.tool.name"]
          ? "tool"
          : op.toLowerCase().includes("workflow")
            ? "workflow-step"
            : "model";
      const stepName = firstString(s.attrs, "gen_ai.tool.name", "gen_ai.request.model") ?? s.name;
      const stepInput = capturePayloads
        ? firstString(s.attrs, "gen_ai.tool.arguments", "input.value")
        : null;
      const stepOutput = capturePayloads
        ? firstString(s.attrs, "gen_ai.tool.result", "output.value")
        : null;
      return {
        id: s.spanId,
        kind,
        name: stepName.slice(0, 100),
        status: s.error ? "error" : "ok",
        durationMs: s.durationMs,
        ...(stepInput ? { inputPreview: redactOtelText(stepInput).slice(0, 300) } : {}),
        ...(stepOutput ? { outputPreview: redactOtelText(stepOutput).slice(0, 300) } : {}),
        ...(s.errorMessage ? { error: s.errorMessage.slice(0, 300) } : {}),
      };
    });
}

function sumSpanTokens(spans: readonly ParsedSpan[]) {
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

function buildAgentRegressionSignal(trace: OtelAgentTrace): MonitoringSignal | null {
  const anyError = trace.status === "error";
  const isLowScore = trace.feedbackScore !== null && trace.feedbackScore < 0.5;
  if (!anyError && !isLowScore) return null;

  const reason = anyError
    ? (trace.errorMessage ?? "Agent execution error")
    : `Low feedback score (${Math.round((trace.feedbackScore ?? 0) * 100)}%)`;
  const regTitle = redactOtelText(
    `Agent regression: ${trace.entityName}${trace.promptVersion ? ` (${trace.promptVersion})` : ""} — ${reason}`,
  ).slice(0, 300);
  const fingerprint = monitoringDigest([
    "otel-agent",
    trace.entityName,
    trace.promptVersion ?? "",
    anyError ? "error" : "low-score",
  ]);
  return {
    fingerprint,
    title: regTitle,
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

function mergeTraceAttributes(
  rootSpan: ParsedSpan,
  spans: readonly ParsedSpan[],
): Record<string, unknown> {
  const merged: Record<string, unknown> = {
    ...rootSpan.resourceAttrs,
    ...rootSpan.attrs,
  };
  for (const s of spans) {
    for (const [k, v] of Object.entries(s.attrs)) {
      if (merged[k] === undefined) merged[k] = v;
    }
  }
  return merged;
}

function buildGenAiTraceAndSignal(
  traceId: string,
  spans: readonly ParsedSpan[],
  options: { capturePayloads: boolean },
): { trace: OtelAgentTrace; regressionSignal: MonitoringSignal | null } | null {
  const rootSpan =
    spans.find((s) => !s.parentSpanId && s.isGenAi) ??
    spans.find((s) => !s.parentSpanId) ??
    spans.find((s) => s.isGenAi) ??
    spans[0];
  if (!rootSpan) return null;

  const mergedAttrs = mergeTraceAttributes(rootSpan, spans);
  const entityName = (
    firstString(
      mergedAttrs,
      "gen_ai.agent.name",
      "gen_ai.agent.id",
      "mastra.agent.name",
      "mastra.workflow.id",
      "service.name",
    ) ?? rootSpan.name
  ).slice(0, 120);

  const isWorkflow = Boolean(
    mergedAttrs["mastra.workflow.id"] || mergedAttrs["gen_ai.operation.name"] === "workflow",
  );
  const modelId = firstString(
    mergedAttrs,
    "gen_ai.request.model",
    "gen_ai.response.model",
    "llm.model_name",
  );
  const environment = firstString(
    mergedAttrs,
    "deployment.environment.name",
    "deployment.environment",
    "environment",
  );
  const promptVersion = firstString(
    mergedAttrs,
    "gen_ai.prompt.version",
    "experiment.variant",
    "kabiro.variant",
    "service.version",
  );
  const rawScore = firstNumber(
    mergedAttrs,
    "gen_ai.evaluation.score",
    "feedback.score",
    "user.feedback.score",
  );
  const feedbackScore = rawScore !== null ? Math.min(1, Math.max(0, rawScore)) : null;
  const { inputTokens, outputTokens } = sumSpanTokens(spans);

  const rawInput =
    firstString(
      mergedAttrs,
      "gen_ai.prompt",
      "gen_ai.input.messages",
      "input.value",
      "llm.input",
    ) ?? extractEventContent(spans, "gen_ai.user.message", "gen_ai.content.prompt");
  const rawOutput =
    firstString(
      mergedAttrs,
      "gen_ai.completion",
      "gen_ai.output.messages",
      "output.value",
      "llm.output",
    ) ?? extractEventContent(spans, "gen_ai.choice", "gen_ai.content.completion");

  const inputText =
    options.capturePayloads && rawInput
      ? redactOtelText(rawInput).slice(0, 4_000)
      : `[OTel metadata · ${rootSpan.name}]`;
  const outputText =
    options.capturePayloads && rawOutput ? redactOtelText(rawOutput).slice(0, 8_000) : "";

  const anyError = spans.some((s) => s.error);
  const errorMessage = spans.find((s) => s.errorMessage)?.errorMessage ?? null;
  const totalDuration = Math.max(rootSpan.durationMs, ...spans.map((s) => s.durationMs));

  const trace: OtelAgentTrace = {
    traceId,
    entityName,
    kind: isWorkflow ? "workflow" : "chat",
    status: anyError ? "error" : "ok",
    inputText,
    outputText,
    errorMessage,
    modelId: modelId ? modelId.slice(0, 160) : null,
    durationMs: totalDuration,
    inputTokens,
    outputTokens,
    environment: environment ? environment.slice(0, 64) : null,
    promptVersion: promptVersion ? promptVersion.slice(0, 64) : null,
    feedbackScore,
    steps: buildTraceSteps(spans, rootSpan.spanId, options.capturePayloads),
  };

  return { trace, regressionSignal: buildAgentRegressionSignal(trace) };
}

/**
 * Parses standard OTLP/HTTP JSON (`resourceSpans`) into two unified Kabiro streams:
 * 1. `signals` — non-GenAI application error spans routed to `monitoring_incident` (diagnosis -> ticket/autofix).
 * 2. `agentTraces` — GenAI/agent spans grouped by traceId routed to `project_agent_run` (`source: "production"`).
 */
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
    const built = buildGenAiTraceAndSignal(traceId, spans, options);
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
