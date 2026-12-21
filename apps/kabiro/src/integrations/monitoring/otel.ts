import { asRecord } from "#domain/schema-primitives";
import type { ObservedOtelEdge, ObservedOtelService } from "#domain/system-topology";
import { type MonitoringSignal, monitoringDigest, redactSensitiveText } from "./payload";

export { redactSensitiveText as redactOtelText } from "./payload";
export type OtelServiceTopologyDelta = {
  services: ObservedOtelService[];
  edges: ObservedOtelEdge[];
};

type Raw = Record<string, unknown>;
type SpanItem = {
  span: Raw;
  svc: string | null;
  version: string | undefined;
  env: string | undefined;
};

const [MAX_SVCS, MAX_EDGES, TTL_MS] = [64, 128, 14 * 24 * 60 * 60 * 1000];
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const svcKey = (name: string, env?: string) =>
  `${name.toLowerCase()}::${(env ?? "").toLowerCase()}`;
const edgeKey = (from: string, kind: string, to: string) =>
  `${from.toLowerCase()}->${kind}:${to.toLowerCase()}`;
const firstAttr = (a: Record<string, string>, ...keys: string[]) =>
  keys.map((k) => a[k]).find(Boolean) ?? null;

function readAttrs(entries: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of arr(entries)) {
    const r = asRecord(item);
    const val = asRecord(r?.["value"]);
    if (!r || typeof r["key"] !== "string" || !val) continue;
    const raw = val["stringValue"] ?? val["intValue"] ?? val["doubleValue"];
    const text = typeof raw === "string" ? raw.trim() : typeof raw === "number" ? String(raw) : "";
    if (text) out[r["key"]] = text;
  }
  return out;
}

const normDs = (raw: string) => {
  const l = raw.trim().toLowerCase();
  return l.includes("postgres") || l === "pg"
    ? "postgres"
    : l.includes("redis") || l.includes("valkey")
      ? "redis"
      : l.slice(0, 60);
};

function mergeList<T extends { lastSeenAt: string }>(
  prev: readonly T[],
  next: readonly T[],
  cutoff: number,
  max: number,
  keyOf: (e: T) => string,
  combine: (a: T, b: T) => T,
): T[] {
  const map = new Map<string, T>();
  for (const e of prev) {
    const ts = Date.parse(e.lastSeenAt);
    if (!Number.isFinite(ts) || ts >= cutoff) map.set(keyOf(e), { ...e });
  }
  for (const e of next) {
    const k = keyOf(e);
    const cur = map.get(k);
    map.set(k, cur ? combine(cur, e) : { ...e });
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
    services: mergeList(
      existing?.services ?? [],
      delta.services,
      cutoff,
      MAX_SVCS,
      (s) => svcKey(s.name, s.environment),
      (p, s) => ({
        ...p,
        ...s,
        version: s.version ?? p.version,
        environment: s.environment ?? p.environment,
        runs: Math.min(100_000, p.runs + s.runs),
        errors: Math.min(100_000, p.errors + s.errors),
        avgDurationMs: 0,
      }),
    ),
    edges: mergeList(
      existing?.edges ?? [],
      delta.edges,
      cutoff,
      MAX_EDGES,
      (e) => edgeKey(e.fromService, e.targetKind, e.toTarget),
      (p, e) => ({
        ...p,
        ...e,
        label: e.label ?? p.label,
        count: Math.min(100_000, p.count + e.count),
        errors: Math.min(100_000, p.errors + e.errors),
        avgDurationMs: 0,
      }),
    ),
  };
}

function collectSpans(payload: unknown) {
  const root = asRecord(payload);
  if (!root || !Array.isArray(root["resourceSpans"]))
    throw new Error("Send an OpenTelemetry OTLP/HTTP JSON payload with resourceSpans");
  const spanService = new Map<string, string>();
  const items: SpanItem[] = [];
  for (const rs of root["resourceSpans"].slice(0, 40).map(asRecord)) {
    if (!rs) continue;
    const res = readAttrs(asRecord(rs["resource"])?.["attributes"]);
    const svc = firstAttr(res, "service.name");
    const version = firstAttr(res, "service.version") ?? undefined;
    const env =
      firstAttr(res, "deployment.environment.name", "deployment.environment") ?? undefined;
    const spans = arr(rs["scopeSpans"])
      .slice(0, 40)
      .flatMap((ss) => arr(asRecord(ss)?.["spans"]).slice(0, 200))
      .map(asRecord);
    for (const span of spans) {
      if (!span) continue;
      const sid = typeof span["spanId"] === "string" ? span["spanId"].trim() : "";
      if (sid && svc) spanService.set(sid, svc);
      items.push({ span, svc, version, env });
    }
  }
  return { items, spanService };
}

function errorSignal(
  item: SpanItem,
  attrs: Record<string, string>,
  events: Raw[],
  status: Raw | null,
): MonitoringSignal {
  const name =
    (typeof item.span["name"] === "string" && item.span["name"].trim().slice(0, 200)) ||
    "otel.span";
  const traceId =
    typeof item.span["traceId"] === "string" ? item.span["traceId"].trim().slice(0, 64) : "";
  const rawErr =
    (typeof status?.["message"] === "string" && status["message"].trim()) ||
    events
      .filter((e) => e["name"] === "exception")
      .map((e) => firstAttr(readAttrs(e["attributes"]), "exception.message", "exception.type"))
      .find(Boolean) ||
    null;
  const errMsg = rawErr ? redactSensitiveText(rawErr).slice(0, 600) : null;
  const service = item.svc ?? "app";
  const route = firstAttr(attrs, "http.route", "url.path", "http.target");
  return {
    fingerprint: monitoringDigest([
      "otel",
      service,
      name,
      route ?? "",
      errMsg?.slice(0, 120) ?? "",
    ]),
    title: redactSensitiveText(`${service}: ${errMsg ?? name}${route ? ` (${route})` : ""}`).slice(
      0,
      300,
    ),
    reference: null,
    context: JSON.stringify({
      source: "opentelemetry",
      ...(traceId ? { traceId } : {}),
      service,
      ...(item.version ? { version: item.version } : {}),
      ...(item.env ? { environment: item.env } : {}),
      span: name,
      ...(route ? { route } : {}),
      ...(errMsg ? { error: errMsg } : {}),
    }).slice(0, 8_000),
    ignored: false,
  };
}

function recordEdge(
  edges: Map<string, ObservedOtelEdge>,
  fromService: string,
  toTarget: string,
  targetKind: "service" | "datastore",
  label: string,
  isErr: boolean,
  lastSeenAt: string,
) {
  if (!fromService || !toTarget) return;
  if (targetKind === "service" && fromService.toLowerCase() === toTarget.toLowerCase()) return;
  const key = edgeKey(fromService, targetKind, toTarget);
  const prev = edges.get(key) ?? {
    fromService,
    toTarget,
    targetKind,
    kind: targetKind === "datastore" ? "uses" : "calls",
    label,
    count: 0,
    errors: 0,
    avgDurationMs: 0,
    lastSeenAt,
  };
  prev.count++;
  if (isErr) prev.errors++;
  edges.set(key, prev);
}

function observeSpanService(
  item: SpanItem & { svc: string },
  attrs: Record<string, string>,
  isErr: boolean,
  nowIso: string,
  spanService: Map<string, string>,
  services: Map<string, ObservedOtelService>,
  edges: Map<string, ObservedOtelEdge>,
  seen: Set<string>,
) {
  const { svc, version, env } = item;
  const parentId =
    typeof item.span["parentSpanId"] === "string" ? item.span["parentSpanId"].trim() : "";
  const parentSvc = parentId ? (spanService.get(parentId) ?? null) : null;
  const traceId =
    typeof item.span["traceId"] === "string" ? item.span["traceId"].trim().slice(0, 64) : "";
  const sk = svcKey(svc, env);
  if (!parentSvc || parentSvc !== svc || !seen.has(`${traceId}\0${sk}`)) {
    seen.add(`${traceId}\0${sk}`);
    const cur = services.get(sk) ?? {
      name: svc,
      ...(version ? { version } : {}),
      ...(env ? { environment: env } : {}),
      runs: 0,
      errors: 0,
      avgDurationMs: 0,
      lastSeenAt: nowIso,
    };
    cur.runs++;
    if (isErr) cur.errors++;
    if (version) cur.version = version;
    if (env) cur.environment = env;
    services.set(sk, cur);
  }
  if (parentSvc) recordEdge(edges, parentSvc, svc, "service", "calls", isErr, nowIso);
  for (const ds of [
    firstAttr(attrs, "db.system.name", "db.system"),
    firstAttr(attrs, "messaging.system"),
  ])
    if (ds) recordEdge(edges, svc, normDs(ds), "datastore", ds, isErr, nowIso);
  const peer = firstAttr(attrs, "peer.service");
  if (peer) recordEdge(edges, svc, peer, "service", "calls", isErr, nowIso);
}

export function parseOtlpTraces(payload: unknown): {
  signals: MonitoringSignal[];
  serviceTelemetry: OtelServiceTopologyDelta;
} {
  const { items, spanService } = collectSpans(payload);
  const nowIso = new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString();
  const [services, edges, seen, signals] = [
    new Map<string, ObservedOtelService>(),
    new Map<string, ObservedOtelEdge>(),
    new Set<string>(),
    [] as MonitoringSignal[],
  ];

  for (const item of items) {
    const attrs = readAttrs(item.span["attributes"]);
    const status = asRecord(item.span["status"]);
    const events = arr(item.span["events"])
      .map(asRecord)
      .filter((e): e is Raw => e !== null);
    const code = status?.["code"];
    const isErr =
      code === 2 ||
      code === "STATUS_CODE_ERROR" ||
      code === "ERROR" ||
      events.some((e) => e["name"] === "exception");
    if (isErr && signals.length < 25) signals.push(errorSignal(item, attrs, events, status));
    if (item.svc)
      observeSpanService(
        { ...item, svc: item.svc },
        attrs,
        isErr,
        nowIso,
        spanService,
        services,
        edges,
        seen,
      );
  }

  return {
    signals,
    serviceTelemetry: {
      services: [...services.values()].slice(0, MAX_SVCS),
      edges: [...edges.values()].slice(0, MAX_EDGES),
    },
  };
}
