import type { ObservedOtelEdge, ObservedOtelService } from "#domain/system-topology-discovery";

export type OtelServiceTopologyDelta = {
  services: ObservedOtelService[];
  edges: ObservedOtelEdge[];
};

export type TopologySpan = {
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

function firstString(attrs: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = attrs[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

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

export function extractServiceTelemetry(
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
