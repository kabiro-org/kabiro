import { asRecord, redactSecrets } from "#domain/schema-primitives";
import type { ObservedOtelEdge, ObservedOtelService } from "#domain/system-topology";
import { type MonitoringSignal, monitoringDigest } from "./payload";

type ObservedService = Omit<ObservedOtelService, "avgDurationMs">;
type ObservedEdge = Omit<ObservedOtelEdge, "avgDurationMs">;
export type OtelServiceTopologyDelta = { services: ObservedService[]; edges: ObservedEdge[] };
type Raw = Record<string, unknown>;
type SpanItem = { span: Raw; svc: string | null; version?: string; env?: string };
type Ctx = {
  nowIso: string;
  spanService: Map<string, string>;
  services: Map<string, ObservedService>;
  edges: Map<string, ObservedEdge>;
  seen: Set<string>;
};

const [MAX_SVCS, MAX_EDGES, TTL_MS] = [64, 128, 14 * 24 * 60 * 60 * 1000];
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const firstAttr = (a: Record<string, string>, ...keys: string[]) =>
  keys.map((k) => a[k]).find(Boolean) ?? null;
const strField = (r: Raw, k: string) => (typeof r[k] === "string" ? r[k].trim() : "");
const svcKey = (n: string, env?: string) => `${n.toLowerCase()}::${(env ?? "").toLowerCase()}`;
const edgeKey = (from: string, kind: string, to: string) =>
  `${from.toLowerCase()}->${kind}:${to.toLowerCase()}`;
const normDs = (raw: string) => {
  const l = raw.trim().toLowerCase();
  return l.includes("postgres") || l === "pg"
    ? "postgres"
    : l.includes("redis") || l.includes("valkey")
      ? "redis"
      : l.slice(0, 60);
};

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

function mergeList<T extends { lastSeenAt: string }>(
  prev: readonly T[],
  next: readonly T[],
  cutoff: number,
  max: number,
  keyOf: (e: T) => string,
  combine: (a: T, b: T) => T,
): T[] {
  const map = new Map<string, T>();
  for (const e of prev)
    if (!Number.isFinite(Date.parse(e.lastSeenAt)) || Date.parse(e.lastSeenAt) >= cutoff)
      map.set(keyOf(e), { ...e });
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
      }),
    ),
  };
}

function errorSignal(
  item: SpanItem,
  attrs: Record<string, string>,
  events: Raw[],
  status: Raw | null,
): MonitoringSignal {
  const [name, traceId, service] = [
    strField(item.span, "name").slice(0, 200) || "otel.span",
    strField(item.span, "traceId").slice(0, 64),
    item.svc ?? "app",
  ];
  const rawErr =
    (status && strField(status, "message")) ||
    events
      .filter((e) => e["name"] === "exception")
      .map((e) => firstAttr(readAttrs(e["attributes"]), "exception.message", "exception.type"))
      .find(Boolean) ||
    null;
  const [errMsg, route] = [
    rawErr ? redactSecrets(rawErr).slice(0, 600) : null,
    firstAttr(attrs, "http.route", "url.path", "http.target"),
  ];
  return {
    fingerprint: monitoringDigest([
      "otel",
      service,
      name,
      route ?? "",
      errMsg?.slice(0, 120) ?? "",
    ]),
    title: redactSecrets(`${service}: ${errMsg ?? name}${route ? ` (${route})` : ""}`).slice(
      0,
      300,
    ),
    reference: null,
    context: JSON.stringify({
      source: "opentelemetry",
      ...(traceId && { traceId }),
      service,
      ...(item.version && { version: item.version }),
      ...(item.env && { environment: item.env }),
      span: name,
      ...(route && { route }),
      ...(errMsg && { error: errMsg }),
    }).slice(0, 8_000),
    ignored: false,
  };
}

function recordEdge(
  ctx: Ctx,
  fromService: string,
  toTarget: string,
  targetKind: "service" | "datastore",
  label: string,
  isErr: boolean,
) {
  if (
    !fromService ||
    !toTarget ||
    (targetKind === "service" && fromService.toLowerCase() === toTarget.toLowerCase())
  )
    return;
  const key = edgeKey(fromService, targetKind, toTarget);
  const prev = ctx.edges.get(key) ?? {
    fromService,
    toTarget,
    targetKind,
    kind: targetKind === "datastore" ? "uses" : "calls",
    label,
    count: 0,
    errors: 0,
    lastSeenAt: ctx.nowIso,
  };
  prev.count++;
  if (isErr) prev.errors++;
  ctx.edges.set(key, prev);
}

function observeService(
  ctx: Ctx,
  item: SpanItem & { svc: string },
  attrs: Record<string, string>,
  isErr: boolean,
) {
  const { svc, version, env } = item;
  const parentSvc = ctx.spanService.get(strField(item.span, "parentSpanId")) ?? null;
  const sk = svcKey(svc, env);
  const traceKey = `${strField(item.span, "traceId").slice(0, 64)}\0${sk}`;
  if (!parentSvc || parentSvc !== svc || !ctx.seen.has(traceKey)) {
    ctx.seen.add(traceKey);
    const cur = ctx.services.get(sk) ?? {
      name: svc,
      ...(version && { version }),
      ...(env && { environment: env }),
      runs: 0,
      errors: 0,
      lastSeenAt: ctx.nowIso,
    };
    cur.runs++;
    if (isErr) cur.errors++;
    if (version) cur.version = version;
    if (env) cur.environment = env;
    ctx.services.set(sk, cur);
  }
  if (parentSvc) recordEdge(ctx, parentSvc, svc, "service", "calls", isErr);
  for (const ds of [
    firstAttr(attrs, "db.system.name", "db.system"),
    firstAttr(attrs, "messaging.system"),
  ])
    if (ds) recordEdge(ctx, svc, normDs(ds), "datastore", ds, isErr);
  const peer = firstAttr(attrs, "peer.service");
  if (peer) recordEdge(ctx, svc, peer, "service", "calls", isErr);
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
    const [svc, version, env] = [
      firstAttr(res, "service.name"),
      firstAttr(res, "service.version") ?? undefined,
      firstAttr(res, "deployment.environment.name", "deployment.environment") ?? undefined,
    ];
    for (const span of arr(rs["scopeSpans"])
      .slice(0, 40)
      .flatMap((ss) => arr(asRecord(ss)?.["spans"]).slice(0, 200))
      .map(asRecord)) {
      if (!span) continue;
      const sid = strField(span, "spanId");
      if (sid && svc) spanService.set(sid, svc);
      items.push({ span, svc, ...(version && { version }), ...(env && { env }) });
    }
  }
  return { items, spanService };
}

export function parseOtlpTraces(payload: unknown): {
  signals: MonitoringSignal[];
  serviceTelemetry: OtelServiceTopologyDelta;
} {
  const { items, spanService } = collectSpans(payload);
  const ctx: Ctx = {
    nowIso: new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString(),
    spanService,
    services: new Map(),
    edges: new Map(),
    seen: new Set(),
  };
  const signals: MonitoringSignal[] = [];
  for (const item of items) {
    const [attrs, status] = [readAttrs(item.span["attributes"]), asRecord(item.span["status"])];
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
    if (item.svc) observeService(ctx, { ...item, svc: item.svc }, attrs, isErr);
  }
  return {
    signals,
    serviceTelemetry: {
      services: [...ctx.services.values()].slice(0, MAX_SVCS),
      edges: [...ctx.edges.values()].slice(0, MAX_EDGES),
    },
  };
}
