import type { ObservedOtelEdge, ObservedOtelService } from "#domain/project/system-topology";
import { firstString, type ParsedSpan } from "./otel-spans";

export type OtelServiceTopologyDelta = {
  services: ObservedOtelService[];
  edges: ObservedOtelEdge[];
};

const MAX_OBSERVED_SERVICES = 64;
const MAX_OBSERVED_EDGES = 128;
const OBSERVED_TTL_MS = 14 * 24 * 60 * 60 * 1000;

function mergeServiceEntries(
  existing: readonly ObservedOtelService[],
  incoming: readonly ObservedOtelService[],
  cutoff: number,
): ObservedOtelService[] {
  const serviceMap = new Map<string, ObservedOtelService>();
  for (const s of existing) {
    const ts = Date.parse(s.lastSeenAt);
    if (Number.isFinite(ts) && ts < cutoff) continue;
    serviceMap.set(`${s.name.toLowerCase()}::${(s.environment ?? "").toLowerCase()}`, { ...s });
  }
  for (const s of incoming) {
    const key = `${s.name.toLowerCase()}::${(s.environment ?? "").toLowerCase()}`;
    const prev = serviceMap.get(key);
    if (!prev) {
      serviceMap.set(key, { ...s });
      continue;
    }
    const totalRuns = Math.min(100_000, prev.runs + s.runs);
    const weightedMs =
      totalRuns > 0
        ? Math.round((prev.avgDurationMs * prev.runs + s.avgDurationMs * s.runs) / totalRuns)
        : s.avgDurationMs;
    serviceMap.set(key, {
      name: s.name,
      version: s.version ?? prev.version,
      environment: s.environment ?? prev.environment,
      runs: totalRuns,
      errors: Math.min(100_000, prev.errors + s.errors),
      avgDurationMs: weightedMs,
      lastSeenAt: s.lastSeenAt,
    });
  }
  return [...serviceMap.values()]
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
    .slice(0, MAX_OBSERVED_SERVICES);
}

function mergeEdgeEntries(
  existing: readonly ObservedOtelEdge[],
  incoming: readonly ObservedOtelEdge[],
  cutoff: number,
): ObservedOtelEdge[] {
  const edgeMap = new Map<string, ObservedOtelEdge>();
  for (const e of existing) {
    const ts = Date.parse(e.lastSeenAt);
    if (Number.isFinite(ts) && ts < cutoff) continue;
    edgeMap.set(`${e.fromService.toLowerCase()}->${e.targetKind}:${e.toTarget.toLowerCase()}`, {
      ...e,
    });
  }
  for (const e of incoming) {
    const key = `${e.fromService.toLowerCase()}->${e.targetKind}:${e.toTarget.toLowerCase()}`;
    const prev = edgeMap.get(key);
    if (!prev) {
      edgeMap.set(key, { ...e });
      continue;
    }
    const totalCount = Math.min(100_000, prev.count + e.count);
    const weightedMs =
      totalCount > 0
        ? Math.round((prev.avgDurationMs * prev.count + e.avgDurationMs * e.count) / totalCount)
        : e.avgDurationMs;
    edgeMap.set(key, {
      fromService: e.fromService,
      toTarget: e.toTarget,
      targetKind: e.targetKind,
      kind: e.kind,
      label: e.label ?? prev.label,
      count: totalCount,
      errors: Math.min(100_000, prev.errors + e.errors),
      avgDurationMs: weightedMs,
      lastSeenAt: e.lastSeenAt,
    });
  }
  return [...edgeMap.values()]
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
    .slice(0, MAX_OBSERVED_EDGES);
}

export function mergeObservedOtelTopology(
  existing: OtelServiceTopologyDelta | undefined,
  delta: OtelServiceTopologyDelta,
  nowMs = Date.now(),
): OtelServiceTopologyDelta {
  const cutoff = nowMs - OBSERVED_TTL_MS;
  return {
    services: mergeServiceEntries(existing?.services ?? [], delta.services, cutoff),
    edges: mergeEdgeEntries(existing?.edges ?? [], delta.edges, cutoff),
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

function recordEdgeAggregate(
  edgeAgg: Map<string, EdgeAggregate>,
  input: {
    fromService: string;
    toTarget: string;
    targetKind: "service" | "datastore";
    kind: "calls" | "uses";
    label: string;
    durationMs: number;
    error: boolean;
  },
) {
  if (
    !input.fromService ||
    !input.toTarget ||
    (input.targetKind === "service" &&
      input.fromService.toLowerCase() === input.toTarget.toLowerCase())
  ) {
    return;
  }
  const key = `${input.fromService.toLowerCase()}->${input.targetKind}:${input.toTarget.toLowerCase()}`;
  const prev = edgeAgg.get(key) ?? {
    fromService: input.fromService,
    toTarget: input.toTarget,
    targetKind: input.targetKind,
    kind: input.kind,
    label: input.label,
    count: 0,
    errors: 0,
    durationSum: 0,
  };
  prev.count += 1;
  if (input.error) prev.errors += 1;
  prev.durationSum += input.durationMs;
  edgeAgg.set(key, prev);
}

function collectSpanDependencies(
  edgeAgg: Map<string, EdgeAggregate>,
  svc: string,
  parentSvc: string | null,
  span: ParsedSpan,
) {
  if (parentSvc && parentSvc.toLowerCase() !== svc.toLowerCase()) {
    recordEdgeAggregate(edgeAgg, {
      fromService: parentSvc,
      toTarget: svc,
      targetKind: "service",
      kind: "calls",
      label: "calls",
      durationMs: span.durationMs,
      error: span.error,
    });
  }
  const dbSystem = firstString(span.attrs, "db.system.name", "db.system");
  if (dbSystem) {
    recordEdgeAggregate(edgeAgg, {
      fromService: svc,
      toTarget: normalizeDatastoreLabel(dbSystem),
      targetKind: "datastore",
      kind: "uses",
      label: dbSystem,
      durationMs: span.durationMs,
      error: span.error,
    });
  }
  const msgSystem = firstString(span.attrs, "messaging.system");
  if (msgSystem) {
    recordEdgeAggregate(edgeAgg, {
      fromService: svc,
      toTarget: normalizeDatastoreLabel(msgSystem),
      targetKind: "datastore",
      kind: "uses",
      label: msgSystem,
      durationMs: span.durationMs,
      error: span.error,
    });
  }
  const peerService = firstString(span.attrs, "peer.service");
  if (peerService && peerService.toLowerCase() !== svc.toLowerCase()) {
    recordEdgeAggregate(edgeAgg, {
      fromService: svc,
      toTarget: peerService,
      targetKind: "service",
      kind: "calls",
      label: "calls",
      durationMs: span.durationMs,
      error: span.error,
    });
  }
}

type ServiceAggregate = {
  name: string;
  version?: string | undefined;
  environment?: string | undefined;
  runs: number;
  errors: number;
  durationSum: number;
};

function recordServiceEntry(
  svcAgg: Map<string, ServiceAggregate>,
  seenServiceInTrace: Set<string>,
  span: ParsedSpan,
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
  byTrace: ReadonlyMap<string, ParsedSpan[]>,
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
