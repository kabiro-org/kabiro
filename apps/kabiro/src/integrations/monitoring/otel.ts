import { asRecord } from "#domain/schema-primitives";
import type { ObservedOtelEdge, ObservedOtelService } from "#domain/system-topology-discovery";
import { type MonitoringSignal, monitoringDigest, redactSensitiveText } from "./payload";

export { redactSensitiveText as redactOtelText } from "./payload";

export type OtelServiceTopologyDelta = {
  services: ObservedOtelService[];
  edges: ObservedOtelEdge[];
};

type Raw = Record<string, unknown>;
type Span = {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  durationMs: number;
  error: boolean;
  errorMessage: string | null;
  attrs: Raw;
  resourceAttrs: Raw;
};
type SvcAgg = {
  name: string;
  version?: string;
  environment?: string;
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

const MAX_SVCS = 64;
const MAX_EDGES = 128;
const TTL_MS = 14 * 24 * 60 * 60 * 1000;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const wAvg = (a1: number, n1: number, a2: number, n2: number, tot: number) =>
  tot > 0 ? Math.round((a1 * n1 + a2 * n2) / tot) : a2;

function mergeEntries<T extends { lastSeenAt: string }>(
  existing: readonly T[],
  incoming: readonly T[],
  cutoff: number,
  max: number,
  keyOf: (e: T) => string,
  combine: (prev: T, next: T) => T,
): T[] {
  const map = new Map<string, T>();
  for (const e of existing) {
    const ts = Date.parse(e.lastSeenAt);
    if (!Number.isFinite(ts) || ts >= cutoff) map.set(keyOf(e), { ...e });
  }
  for (const e of incoming) {
    const k = keyOf(e);
    const prev = map.get(k);
    map.set(k, prev ? combine(prev, e) : { ...e });
  }
  return [...map.values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt)).slice(0, max);
}

export function mergeObservedOtelTopology(
  existing: OtelServiceTopologyDelta | undefined,
  delta: OtelServiceTopologyDelta,
  nowMs = Date.now(),
): OtelServiceTopologyDelta {
  const cutoff = nowMs - TTL_MS;
  return {
    services: mergeEntries(
      existing?.services ?? [],
      delta.services,
      cutoff,
      MAX_SVCS,
      (s) => `${s.name.toLowerCase()}::${(s.environment ?? "").toLowerCase()}`,
      (p, s) => {
        const runs = Math.min(100_000, p.runs + s.runs);
        return {
          ...p,
          ...s,
          version: s.version ?? p.version,
          environment: s.environment ?? p.environment,
          runs,
          errors: Math.min(100_000, p.errors + s.errors),
          avgDurationMs: wAvg(p.avgDurationMs, p.runs, s.avgDurationMs, s.runs, runs),
        };
      },
    ),
    edges: mergeEntries(
      existing?.edges ?? [],
      delta.edges,
      cutoff,
      MAX_EDGES,
      (e) => `${e.fromService.toLowerCase()}->${e.targetKind}:${e.toTarget.toLowerCase()}`,
      (p, e) => {
        const count = Math.min(100_000, p.count + e.count);
        return {
          ...p,
          ...e,
          label: e.label ?? p.label,
          count,
          errors: Math.min(100_000, p.errors + e.errors),
          avgDurationMs: wAvg(p.avgDurationMs, p.count, e.avgDurationMs, e.count, count),
        };
      },
    ),
  };
}

function unwrapVal(v: unknown): unknown {
  const r = asRecord(v);
  if (!r) return v;
  if (typeof r["stringValue"] === "string") return r["stringValue"];
  if (typeof r["boolValue"] === "boolean") return r["boolValue"];
  if (typeof r["doubleValue"] === "number") return r["doubleValue"];
  if (typeof r["intValue"] === "number" || typeof r["intValue"] === "string") {
    const n = Number(r["intValue"]);
    return Number.isFinite(n) ? n : String(r["intValue"]);
  }
  const a = asRecord(r["arrayValue"]);
  if (a && Array.isArray(a["values"])) return a["values"].map(unwrapVal);
  const kv = asRecord(r["kvlistValue"]);
  return kv && Array.isArray(kv["values"]) ? attrsMap(kv["values"]) : undefined;
}

function attrsMap(entries: unknown): Raw {
  const out: Raw = {};
  for (const item of arr(entries)) {
    const r = asRecord(item);
    if (!r || typeof r["key"] !== "string") continue;
    const u = unwrapVal(r["value"]);
    if (u !== undefined) out[r["key"]] = u;
  }
  return out;
}

function firstStr(attrs: Raw, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = attrs[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return null;
}

function spanErrMsg(span: Raw, events: Raw[]): string | null {
  const status = asRecord(span["status"]);
  if (typeof status?.["message"] === "string" && status["message"].trim())
    return redactSensitiveText(status["message"].trim()).slice(0, 600);
  for (const ev of events) {
    if (ev["name"] !== "exception") continue;
    const msg = firstStr(attrsMap(ev["attributes"]), "exception.message", "exception.type");
    if (msg) return redactSensitiveText(msg).slice(0, 600);
  }
  return null;
}

function parseSpan(span: Raw, resourceAttrs: Raw): Span {
  const events = arr(span["events"])
    .map(asRecord)
    .filter((e): e is Raw => e !== null);
  const [sNs, eNs] = [Number(span["startTimeUnixNano"] ?? 0), Number(span["endTimeUnixNano"] ?? 0)];
  const code = asRecord(span["status"])?.["code"];
  const str = (k: string, max: number) =>
    typeof span[k] === "string" && span[k].trim() ? span[k].trim().slice(0, max) : "";
  return {
    traceId:
      str("traceId", 64) ||
      monitoringDigest([span["name"], span["startTimeUnixNano"]]).slice(0, 32),
    spanId: str("spanId", 32) || crypto.randomUUID().slice(0, 16),
    parentSpanId: typeof span["parentSpanId"] === "string" ? span["parentSpanId"].trim() : "",
    name: str("name", 200) || "otel.span",
    durationMs:
      Number.isFinite(sNs) && Number.isFinite(eNs) && eNs >= sNs && sNs > 0
        ? Math.min(3_600_000, Math.round((eNs - sNs) / 1_000_000))
        : 0,
    error:
      code === 2 ||
      code === "STATUS_CODE_ERROR" ||
      code === "ERROR" ||
      events.some((e) => e["name"] === "exception"),
    errorMessage: spanErrMsg(span, events),
    attrs: attrsMap(span["attributes"]),
    resourceAttrs,
  };
}

const normDs = (raw: string) => {
  const l = raw.trim().toLowerCase();
  return l.includes("postgres") || l === "pg"
    ? "postgres"
    : l.includes("redis") || l.includes("valkey")
      ? "redis"
      : l.slice(0, 60);
};

function addEdge(
  edgeAgg: Map<string, EdgeAgg>,
  span: Span,
  edge: Pick<EdgeAgg, "fromService" | "toTarget" | "targetKind" | "kind" | "label">,
) {
  if (
    !edge.fromService ||
    !edge.toTarget ||
    (edge.targetKind === "service" &&
      edge.fromService.toLowerCase() === edge.toTarget.toLowerCase())
  )
    return;
  const key = `${edge.fromService.toLowerCase()}->${edge.targetKind}:${edge.toTarget.toLowerCase()}`;
  const prev = edgeAgg.get(key) ?? { ...edge, count: 0, errors: 0, durationSum: 0 };
  prev.count++;
  if (span.error) prev.errors++;
  prev.durationSum += span.durationMs;
  edgeAgg.set(key, prev);
}

function collectTelemetry(
  svcAgg: Map<string, SvcAgg>,
  edgeAgg: Map<string, EdgeAgg>,
  seen: Set<string>,
  span: Span,
  parentSvc: string | null,
) {
  const svc = firstStr(span.resourceAttrs, "service.name");
  if (!svc) return;
  const version = firstStr(span.resourceAttrs, "service.version") ?? undefined;
  const env =
    firstStr(span.resourceAttrs, "deployment.environment.name", "deployment.environment") ??
    undefined;
  const svcKey = `${svc.toLowerCase()}::${(env ?? "").toLowerCase()}`;
  if (!parentSvc || parentSvc !== svc || !seen.has(svcKey)) {
    seen.add(svcKey);
    const e = svcAgg.get(svcKey) ?? {
      name: svc,
      ...(version ? { version } : {}),
      ...(env ? { environment: env } : {}),
      runs: 0,
      errors: 0,
      durationSum: 0,
    };
    e.runs++;
    if (span.error) e.errors++;
    e.durationSum += span.durationMs;
    if (version) e.version = version;
    if (env) e.environment = env;
    svcAgg.set(svcKey, e);
  }
  if (parentSvc)
    addEdge(edgeAgg, span, {
      fromService: parentSvc,
      toTarget: svc,
      targetKind: "service",
      kind: "calls",
      label: "calls",
    });
  for (const sys of [
    firstStr(span.attrs, "db.system.name", "db.system"),
    firstStr(span.attrs, "messaging.system"),
  ])
    if (sys)
      addEdge(edgeAgg, span, {
        fromService: svc,
        toTarget: normDs(sys),
        targetKind: "datastore",
        kind: "uses",
        label: sys,
      });
  const peer = firstStr(span.attrs, "peer.service");
  if (peer)
    addEdge(edgeAgg, span, {
      fromService: svc,
      toTarget: peer,
      targetKind: "service",
      kind: "calls",
      label: "calls",
    });
}

function toErrorSignal(traceId: string, span: Span): MonitoringSignal {
  const service = firstStr(span.resourceAttrs, "service.name") ?? "app";
  const version = firstStr(span.resourceAttrs, "service.version");
  const env = firstStr(span.resourceAttrs, "deployment.environment.name", "deployment.environment");
  const route = firstStr(span.attrs, "http.route", "url.path", "http.target");
  return {
    fingerprint: monitoringDigest([
      "otel",
      service,
      span.name,
      route ?? "",
      span.errorMessage?.slice(0, 120) ?? "",
    ]),
    title: redactSensitiveText(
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
}

function extractSpansByTrace(payload: unknown) {
  const root = asRecord(payload);
  if (!root || !Array.isArray(root["resourceSpans"]))
    throw new Error("Send an OpenTelemetry OTLP/HTTP JSON payload with resourceSpans");
  const byTrace = new Map<string, Span[]>();
  for (const rsItem of root["resourceSpans"].slice(0, 40)) {
    const rs = asRecord(rsItem);
    if (!rs) continue;
    const resAttrs = attrsMap(asRecord(rs["resource"])?.["attributes"]);
    for (const ss of arr(rs["scopeSpans"]).slice(0, 40).map(asRecord)) {
      if (!ss) continue;
      for (const sp of arr(ss["spans"]).slice(0, 200).map(asRecord)) {
        if (!sp) continue;
        const p = parseSpan(sp, resAttrs);
        const list = byTrace.get(p.traceId);
        if (list) list.push(p);
        else byTrace.set(p.traceId, [p]);
      }
    }
  }
  return byTrace;
}

export function parseOtlpTraces(payload: unknown): {
  signals: MonitoringSignal[];
  serviceTelemetry: OtelServiceTopologyDelta;
} {
  const byTrace = extractSpansByTrace(payload);
  const nowIso = new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString();
  const [svcAgg, edgeAgg, signals]: [
    Map<string, SvcAgg>,
    Map<string, EdgeAgg>,
    MonitoringSignal[],
  ] = [new Map(), new Map(), []];
  for (const [traceId, spans] of byTrace) {
    const byId = new Map(spans.map((s) => [s.spanId, s]));
    const seen = new Set<string>();
    for (const span of spans) {
      if (span.error && signals.length < 25) signals.push(toErrorSignal(traceId, span));
      const parent = span.parentSpanId ? byId.get(span.parentSpanId) : undefined;
      collectTelemetry(
        svcAgg,
        edgeAgg,
        seen,
        span,
        parent ? firstStr(parent.resourceAttrs, "service.name") : null,
      );
    }
  }
  const avg = (sum: number, n: number) => (n > 0 ? Math.round(sum / n) : 0);
  return {
    signals,
    serviceTelemetry: {
      services: [...svcAgg.values()].slice(0, MAX_SVCS).map(({ durationSum, ...s }) => ({
        ...s,
        avgDurationMs: avg(durationSum, s.runs),
        lastSeenAt: nowIso,
      })),
      edges: [...edgeAgg.values()].slice(0, MAX_EDGES).map(({ durationSum, ...e }) => ({
        ...e,
        avgDurationMs: avg(durationSum, e.count),
        lastSeenAt: nowIso,
      })),
    },
  };
}
