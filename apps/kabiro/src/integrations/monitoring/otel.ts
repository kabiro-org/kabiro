import type { ObservedOtelEdge, ObservedOtelService } from "#domain/system-topology-discovery";
import { type MonitoringSignal, monitoringDigest } from "./payload";

export type OtelServiceTopologyDelta = {
  services: ObservedOtelService[];
  edges: ObservedOtelEdge[];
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
};

const MAX_OBSERVED_SERVICES = 64;
const MAX_OBSERVED_EDGES = 128;
const OBSERVED_TTL_MS = 14 * 24 * 60 * 60 * 1000;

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

export function parseOtlpTraces(payload: unknown): {
  signals: MonitoringSignal[];
  serviceTelemetry: OtelServiceTopologyDelta;
} {
  const byTrace = extractSpansByTrace(payload);
  const signals: MonitoringSignal[] = [];

  for (const [traceId, spans] of byTrace) {
    signals.push(...extractAppErrorSignals(traceId, spans));
  }

  return {
    signals: signals.slice(0, 25),
    serviceTelemetry: extractServiceTelemetry(byTrace),
  };
}
