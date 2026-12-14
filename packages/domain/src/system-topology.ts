import { slugifyAgentName } from "./project-agents";
import {
  createTopologyGraphBuilder,
  detectRepoDeliveryArtifacts,
  discoverMastraAndStudioEntities,
  discoverMcpNodes,
  discoverRepoServicesAndDatastores,
  type ObservedOtelEdge,
  type ObservedOtelService,
  type SystemTopologyIncidentRef,
  type SystemTopologyInput,
  type SystemTopologyNode,
  type SystemTopologySnapshot,
  type TopologyGraphBuilder,
} from "./system-topology-discovery";

type RunStat = {
  runs: number;
  errors: number;
  durationSum: number;
  scoreSum: number;
  scoreCount: number;
  version?: string | undefined;
  environment?: string | undefined;
};

type ParsedOtelIncident = {
  service?: string;
  version?: string;
  environment?: string;
  route?: string;
  durationMs?: number;
  error?: string;
};

const resolveServiceNodeId = (builder: TopologyGraphBuilder, name: string): string => {
  const slug = slugifyAgentName(name);
  return builder.agentNodeBySlug.get(slug) ?? `service:${slug}`;
};

function ensureOtelNode(
  builder: TopologyGraphBuilder,
  spec: Pick<SystemTopologyNode, "id" | "kind" | "label"> &
    Partial<Pick<SystemTopologyNode, "health" | "environment" | "version" | "metrics">>,
): SystemTopologyNode {
  if (spec.environment) builder.envSet.add(spec.environment);
  return builder.ensureNode({
    subtitle: "Observed via OTLP",
    health: "healthy",
    source: "otel",
    ...spec,
  });
}

function parseOtelIncidentContext(raw: string): ParsedOtelIncident | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed["source"] !== "opentelemetry") return null;
    const out: ParsedOtelIncident = {};
    for (const key of ["service", "version", "environment", "route", "error"] as const) {
      if (typeof parsed[key] === "string") out[key] = parsed[key];
    }
    if (typeof parsed["durationMs"] === "number") out.durationMs = parsed["durationMs"];
    return out;
  } catch {
    return null;
  }
}

function applyRunStat(node: SystemTopologyNode, stat: RunStat): void {
  node.metrics.runs = stat.runs;
  node.metrics.errors = stat.errors;
  node.metrics.avgDurationMs = Math.round(stat.durationSum / stat.runs);
  node.metrics.avgScorePct =
    stat.scoreCount > 0 ? Math.round((stat.scoreSum / stat.scoreCount) * 100) : null;
  if (stat.version) node.version = stat.version;
  if (stat.environment) node.environment = stat.environment;
  const lowScore = node.metrics.avgScorePct !== null && node.metrics.avgScorePct < 50;
  node.health =
    stat.errors / stat.runs >= 0.25 || lowScore
      ? "error"
      : stat.errors > 0
        ? "degraded"
        : "healthy";
}

function resolveRunNodeId(
  builder: TopologyGraphBuilder,
  run: SystemTopologyInput["productionRuns"][number],
): string {
  const slug = slugifyAgentName(run.entityName);
  const existing =
    (run.agentId ? builder.agentNodeById.get(run.agentId) : undefined) ??
    builder.agentNodeBySlug.get(slug);
  if (existing) return existing;
  const kind = run.kind === "workflow" ? "workflow" : "agent";
  const nodeId = `${kind}:${slug}`;
  if (kind === "agent") builder.agentNodeBySlug.set(slug, nodeId);
  ensureOtelNode(builder, {
    id: nodeId,
    kind,
    label: run.entityName,
    environment: run.environment ?? undefined,
    version: run.promptVersion ?? undefined,
  });
  return nodeId;
}

function overlayProductionRuns(
  builder: TopologyGraphBuilder,
  productionRuns: SystemTopologyInput["productionRuns"],
): void {
  const runStats = new Map<string, RunStat>();
  for (const run of productionRuns) {
    if (run.environment) builder.envSet.add(run.environment);
    const nodeId = resolveRunNodeId(builder, run);
    const stat = runStats.get(nodeId) ?? {
      runs: 0,
      errors: 0,
      durationSum: 0,
      scoreSum: 0,
      scoreCount: 0,
    };
    stat.runs += 1;
    if (run.status === "error") stat.errors += 1;
    stat.durationSum += run.durationMs;
    if (run.feedbackScore !== null) {
      stat.scoreSum += run.feedbackScore;
      stat.scoreCount += 1;
    }
    stat.version ??= run.promptVersion ?? undefined;
    stat.environment ??= run.environment ?? undefined;
    runStats.set(nodeId, stat);
  }
  for (const [nodeId, stat] of runStats) {
    const node = builder.nodes.get(nodeId);
    if (node) applyRunStat(node, stat);
  }
}

function overlayObservedServices(
  builder: TopologyGraphBuilder,
  observedServices: readonly ObservedOtelService[],
): number {
  let observedSpanRuns = 0;
  for (const svc of observedServices) {
    observedSpanRuns += svc.runs;
    const node = ensureOtelNode(builder, {
      id: resolveServiceNodeId(builder, svc.name),
      kind: "service",
      label: svc.name,
      environment: svc.environment,
      version: svc.version,
    });
    node.metrics.runs += svc.runs;
    node.metrics.errors += svc.errors;
    node.metrics.avgDurationMs =
      node.metrics.avgDurationMs === null
        ? svc.avgDurationMs
        : Math.round((node.metrics.avgDurationMs + svc.avgDurationMs) / 2);
    if (svc.version) node.version = svc.version;
    if (svc.environment) node.environment = svc.environment;
    if (node.health !== "error") {
      const errRate = svc.runs > 0 ? svc.errors / svc.runs : 0;
      node.health = errRate >= 0.15 ? "error" : svc.errors > 0 ? "degraded" : "healthy";
    }
  }
  return observedSpanRuns;
}

function overlayObservedEdges(
  builder: TopologyGraphBuilder,
  observedEdges: readonly ObservedOtelEdge[],
): void {
  for (const edge of observedEdges) {
    const fromId = resolveServiceNodeId(builder, edge.fromService);
    ensureOtelNode(builder, { id: fromId, kind: "service", label: edge.fromService });

    const toId =
      edge.targetKind === "datastore"
        ? `datastore:${slugifyAgentName(edge.toTarget)}`
        : resolveServiceNodeId(builder, edge.toTarget);
    const existing = builder.nodes.get(toId);
    if (!existing) {
      ensureOtelNode(builder, {
        id: toId,
        kind: edge.targetKind,
        label: edge.toTarget,
        health: edge.errors > 0 ? "degraded" : "healthy",
        metrics: {
          runs: edge.count,
          errors: edge.errors,
          openIncidents: 0,
          avgDurationMs: edge.avgDurationMs,
          avgScorePct: null,
        },
      });
    } else if (edge.targetKind === "datastore" && existing.health === "unknown") {
      existing.health = edge.errors > 0 ? "degraded" : "healthy";
      existing.metrics.runs += edge.count;
      existing.metrics.errors += edge.errors;
      existing.metrics.avgDurationMs ??= edge.avgDurationMs;
    }

    const edgeLabel = [
      edge.label || edge.kind,
      edge.avgDurationMs > 0 ? `${edge.avgDurationMs} ms` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    builder.addEdge(fromId, toId, edge.kind, edgeLabel, false);
  }
}

const OPEN_INCIDENT_STATUSES = new Set([
  "queued",
  "diagnosing",
  "prepared",
  "blocked",
  "uncertain",
]);

function overlayIncidents(
  builder: TopologyGraphBuilder,
  incidents: SystemTopologyInput["incidents"],
): { totalOpenIncidents: number; recentIncidents: SystemTopologyIncidentRef[] } {
  let totalOpenIncidents = 0;
  const recentIncidents: SystemTopologyIncidentRef[] = [];

  for (const inc of incidents) {
    const isOpen = OPEN_INCIDENT_STATUSES.has(inc.status);
    if (isOpen) totalOpenIncidents += 1;
    const parsed = parseOtelIncidentContext(inc.context);
    const service = parsed?.service || "app";
    const ref: SystemTopologyIncidentRef = {
      id: inc.id,
      title: inc.title,
      status: inc.status,
      service,
      environment: parsed?.environment,
      version: parsed?.version,
      route: parsed?.route,
      durationMs: parsed?.durationMs,
      error: parsed?.error,
      ticketId: inc.ticketId,
      createdAt: inc.createdAt,
    };
    if (recentIncidents.length < 25) recentIncidents.push(ref);
    if (!parsed) continue;
    const node = ensureOtelNode(builder, {
      id: resolveServiceNodeId(builder, service),
      kind: "service",
      label: service,
      health: isOpen ? "error" : "degraded",
      environment: parsed.environment,
      version: parsed.version,
    });
    node.version ||= parsed.version;
    node.environment ||= parsed.environment;
    if (isOpen) {
      node.metrics.openIncidents += 1;
      node.health = "error";
    } else if (node.health === "unknown") {
      node.health = "degraded";
    }
    if (node.recentIncidents.length < 5) node.recentIncidents.push(ref);
  }

  return { totalOpenIncidents, recentIncidents };
}

function owningServiceForPath(
  serviceNodes: readonly SystemTopologyNode[],
  repoPath: string | undefined,
): string | undefined {
  if (!repoPath) return undefined;
  const normalized = repoPath.replace(/^\/+/, "");
  let best: { id: string; len: number } | undefined;
  for (const svc of serviceNodes) {
    const prefix = svc.repoPath?.replace(/^\/+|\/+$/g, "");
    if (!prefix || prefix === "." || prefix === "package.json") continue;
    if (
      (normalized === prefix || normalized.startsWith(`${prefix}/`)) &&
      (!best || prefix.length > best.len)
    ) {
      best = { id: svc.id, len: prefix.length };
    }
  }
  return best?.id;
}

function wireTopologyEdges(builder: TopologyGraphBuilder, input: SystemTopologyInput): void {
  for (const agent of input.studioAgents) {
    const fromId = builder.agentNodeById.get(agent.id);
    if (!fromId) continue;
    for (const subId of agent.subAgentIds) {
      const subNodeId = builder.agentNodeById.get(subId);
      if (subNodeId) builder.addEdge(fromId, subNodeId, "calls", "sub-agent", false);
    }
  }

  const explicitIncoming = new Set([...builder.edges.values()].map((e) => e.to));
  const nodes = [...builder.nodes.values()];
  const serviceNodes = nodes.filter((n) => n.kind === "service");
  const primaryServiceId = serviceNodes[0]?.id;

  if (input.latestRelease) {
    const releaseId = `release:${input.latestRelease.version}`;
    for (const svc of serviceNodes.slice(0, 4))
      builder.addEdge(releaseId, svc.id, "ships", "release", true);
  }
  if (!primaryServiceId) return;

  for (const node of nodes) {
    if (explicitIncoming.has(node.id)) continue;
    if (node.kind === "datastore") {
      builder.addEdge(primaryServiceId, node.id, "uses", "inferred", true);
    } else if (node.kind === "workflow" || node.kind === "agent") {
      const ownerId = owningServiceForPath(serviceNodes, node.repoPath);
      builder.addEdge(
        ownerId ?? primaryServiceId,
        node.id,
        node.kind === "workflow" ? "calls" : "serves",
        node.kind,
        !ownerId,
      );
    }
  }
}

export function synthesizeSystemTopology(input: SystemTopologyInput): SystemTopologySnapshot {
  const builder = createTopologyGraphBuilder();
  discoverRepoServicesAndDatastores(builder, input);
  discoverMastraAndStudioEntities(builder, input);
  discoverMcpNodes(builder, input);

  overlayProductionRuns(builder, input.productionRuns);
  const observedSpanRuns = overlayObservedServices(builder, input.observedServices ?? []);
  overlayObservedEdges(builder, input.observedEdges ?? []);
  const { totalOpenIncidents, recentIncidents } = overlayIncidents(builder, input.incidents);

  if (input.latestRelease) {
    builder.ensureNode({
      id: `release:${input.latestRelease.version}`,
      kind: "release",
      label: `v${input.latestRelease.version}`,
      subtitle: `${input.latestRelease.commitSha.slice(0, 7)} · ${input.latestRelease.artifactCount} artifact(s)`,
      health: "healthy",
      source: "release",
      version: `v${input.latestRelease.version}`,
    });
  }

  wireTopologyEdges(builder, input);

  const nodes = [...builder.nodes.values()];
  const observedServices = [...(input.observedServices ?? [])];
  return {
    projectId: input.projectId,
    mode: "observed",
    hasMonitoringHook: input.hasMonitoringHook,
    environments: [...builder.envSet].sort(),
    latestRelease: input.latestRelease,
    releases: input.releases
      ? [...input.releases]
      : input.latestRelease
        ? [input.latestRelease]
        : [],
    observedServices,
    deliveryArtifacts: detectRepoDeliveryArtifacts(input.repoPaths),
    recentIncidents,
    workspaceOverlayPaths: [...new Set(input.workspaceOverlayPaths ?? [])],
    nodes,
    edges: [...builder.edges.values()],
    summary: {
      totalNodes: nodes.length,
      healthyNodes: nodes.filter((n) => n.health === "healthy").length,
      issueNodes: nodes.filter((n) => n.health === "error" || n.health === "degraded").length,
      openIncidents: totalOpenIncidents,
      productionTraces: input.productionRuns.length + observedSpanRuns,
    },
  };
}
