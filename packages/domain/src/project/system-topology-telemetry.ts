import { slugifyAgentName } from "./agents";
import { emptyNodeMetrics, type TopologyGraphBuilder } from "./system-topology-discovery";
import type {
  ObservedOtelEdge,
  ObservedOtelService,
  SystemTopologyIncidentRef,
  SystemTopologyInput,
  SystemTopologyNode,
} from "./system-topology-types";

type RunStat = {
  runs: number;
  errors: number;
  durationSum: number;
  scoreSum: number;
  scoreCount: number;
  version?: string;
  environment?: string;
};

type ParsedOtelIncident = {
  service?: string;
  version?: string;
  environment?: string;
  route?: string;
  durationMs?: number;
  error?: string;
};

function parseOtelIncidentContext(raw: string): ParsedOtelIncident | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed["source"] !== "opentelemetry") return null;
    return {
      ...(typeof parsed["service"] === "string" ? { service: parsed["service"] } : {}),
      ...(typeof parsed["version"] === "string" ? { version: parsed["version"] } : {}),
      ...(typeof parsed["environment"] === "string" ? { environment: parsed["environment"] } : {}),
      ...(typeof parsed["route"] === "string" ? { route: parsed["route"] } : {}),
      ...(typeof parsed["durationMs"] === "number" ? { durationMs: parsed["durationMs"] } : {}),
      ...(typeof parsed["error"] === "string" ? { error: parsed["error"] } : {}),
    };
  } catch {
    return null;
  }
}

function ensureRunNode(
  builder: TopologyGraphBuilder,
  run: SystemTopologyInput["productionRuns"][number],
): string {
  const slug = slugifyAgentName(run.entityName);
  const existingId =
    (run.agentId ? builder.agentNodeById.get(run.agentId) : undefined) ??
    builder.agentNodeBySlug.get(slug);
  if (existingId) return existingId;

  const isWorkflow = run.kind === "workflow";
  const nodeId = isWorkflow ? `workflow:${slug}` : `agent:${slug}`;
  if (!isWorkflow) builder.agentNodeBySlug.set(slug, nodeId);

  builder.addNode({
    id: nodeId,
    kind: isWorkflow ? "workflow" : "agent",
    label: run.entityName,
    subtitle: "Observed via OTLP",
    health: "healthy",
    source: "otel",
    environment: run.environment ?? undefined,
    version: run.promptVersion ?? undefined,
    metrics: emptyNodeMetrics(),
    recentIncidents: [],
  });
  return nodeId;
}

function accumulateRunStat(
  runStats: Map<string, RunStat>,
  nodeId: string,
  run: SystemTopologyInput["productionRuns"][number],
): void {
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
  if (run.promptVersion && !stat.version) stat.version = run.promptVersion;
  if (run.environment && !stat.environment) stat.environment = run.environment;
  runStats.set(nodeId, stat);
}

function applyRunStatToNode(node: SystemTopologyNode, stat: RunStat): void {
  node.metrics.runs = stat.runs;
  node.metrics.errors = stat.errors;
  node.metrics.avgDurationMs = Math.round(stat.durationSum / stat.runs);
  node.metrics.avgScorePct =
    stat.scoreCount > 0 ? Math.round((stat.scoreSum / stat.scoreCount) * 100) : null;
  if (stat.version) node.version = stat.version;
  if (stat.environment) node.environment = stat.environment;
  const errRate = stat.errors / stat.runs;
  const lowScore = node.metrics.avgScorePct !== null && node.metrics.avgScorePct < 50;
  node.health = errRate >= 0.25 || lowScore ? "error" : stat.errors > 0 ? "degraded" : "healthy";
}

export function overlayProductionRuns(
  builder: TopologyGraphBuilder,
  productionRuns: SystemTopologyInput["productionRuns"],
): void {
  const runStats = new Map<string, RunStat>();
  for (const run of productionRuns) {
    if (run.environment) builder.envSet.add(run.environment);
    accumulateRunStat(runStats, ensureRunNode(builder, run), run);
  }
  for (const [nodeId, stat] of runStats) {
    const node = builder.nodes.get(nodeId);
    if (node) applyRunStatToNode(node, stat);
  }
}

function mergeObservedServiceIntoNode(
  builder: TopologyGraphBuilder,
  svc: ObservedOtelService,
): void {
  if (svc.environment) builder.envSet.add(svc.environment);
  const slug = slugifyAgentName(svc.name);
  const targetId = builder.agentNodeBySlug.get(slug) ?? `service:${slug}`;
  if (!builder.nodes.has(targetId)) {
    builder.addNode({
      id: targetId,
      kind: "service",
      label: svc.name,
      subtitle: "Observed via OTLP",
      health: "healthy",
      source: "otel",
      environment: svc.environment,
      version: svc.version,
      metrics: emptyNodeMetrics(),
      recentIncidents: [],
    });
  }
  const node = builder.nodes.get(targetId);
  if (!node) return;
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

export function overlayObservedServices(
  builder: TopologyGraphBuilder,
  observedServices: readonly ObservedOtelService[],
): number {
  let observedSpanRuns = 0;
  for (const svc of observedServices) {
    observedSpanRuns += svc.runs;
    mergeObservedServiceIntoNode(builder, svc);
  }
  return observedSpanRuns;
}

function ensureObservedEdgeTarget(builder: TopologyGraphBuilder, edge: ObservedOtelEdge): string {
  const toSlug = slugifyAgentName(edge.toTarget);
  const toId =
    edge.targetKind === "datastore"
      ? `datastore:${toSlug}`
      : (builder.agentNodeBySlug.get(toSlug) ?? `service:${toSlug}`);

  const existing = builder.nodes.get(toId);
  if (!existing) {
    builder.addNode({
      id: toId,
      kind: edge.targetKind,
      label: edge.toTarget,
      subtitle: "Observed via OTLP",
      health: edge.errors > 0 ? "degraded" : "healthy",
      source: "otel",
      metrics: {
        runs: edge.count,
        errors: edge.errors,
        openIncidents: 0,
        avgDurationMs: edge.avgDurationMs,
        avgScorePct: null,
      },
      recentIncidents: [],
    });
    return toId;
  }

  if (edge.targetKind === "datastore" && existing.health === "unknown") {
    existing.health = edge.errors > 0 ? "degraded" : "healthy";
    existing.metrics.runs += edge.count;
    existing.metrics.errors += edge.errors;
    if (existing.metrics.avgDurationMs === null) {
      existing.metrics.avgDurationMs = edge.avgDurationMs;
    }
  }
  return toId;
}

export function overlayObservedEdges(
  builder: TopologyGraphBuilder,
  observedEdges: readonly ObservedOtelEdge[],
): void {
  for (const edge of observedEdges) {
    const fromSlug = slugifyAgentName(edge.fromService);
    const fromId = builder.agentNodeBySlug.get(fromSlug) ?? `service:${fromSlug}`;
    if (!builder.nodes.has(fromId)) {
      builder.addNode({
        id: fromId,
        kind: "service",
        label: edge.fromService,
        subtitle: "Observed via OTLP",
        health: "healthy",
        source: "otel",
        metrics: emptyNodeMetrics(),
        recentIncidents: [],
      });
    }
    const toId = ensureObservedEdgeTarget(builder, edge);
    const edgeLabel = [
      edge.label || edge.kind,
      edge.avgDurationMs > 0 ? `${edge.avgDurationMs} ms` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    builder.addEdge(fromId, toId, edge.kind, edgeLabel, false);
  }
}

function applyIncidentToNode(
  builder: TopologyGraphBuilder,
  parsed: ParsedOtelIncident,
  svcName: string,
  isOpen: boolean,
  ref: SystemTopologyIncidentRef,
): void {
  if (parsed.environment) builder.envSet.add(parsed.environment);
  const slug = slugifyAgentName(svcName);
  const targetId = builder.agentNodeBySlug.get(slug) ?? `service:${slug}`;

  if (!builder.nodes.has(targetId)) {
    builder.addNode({
      id: targetId,
      kind: "service",
      label: svcName,
      subtitle: "Observed via OTLP",
      health: isOpen ? "error" : "degraded",
      source: "otel",
      environment: parsed.environment,
      version: parsed.version,
      metrics: emptyNodeMetrics(),
      recentIncidents: [],
    });
  }

  const node = builder.nodes.get(targetId);
  if (!node) return;
  if (parsed.version && !node.version) node.version = parsed.version;
  if (parsed.environment && !node.environment) node.environment = parsed.environment;
  if (isOpen) {
    node.metrics.openIncidents += 1;
    node.health = "error";
  } else if (node.health === "unknown") {
    node.health = "degraded";
  }
  if (node.recentIncidents.length < 5) node.recentIncidents.push(ref);
}

export function overlayIncidents(
  builder: TopologyGraphBuilder,
  incidents: SystemTopologyInput["incidents"],
): { totalOpenIncidents: number; recentIncidents: SystemTopologyIncidentRef[] } {
  let totalOpenIncidents = 0;
  const recentIncidents: SystemTopologyIncidentRef[] = [];

  for (const inc of incidents) {
    const isOpen = ["queued", "diagnosing", "implementing"].includes(inc.status);
    if (isOpen) totalOpenIncidents += 1;
    const parsed = parseOtelIncidentContext(inc.context);
    const svcName = parsed?.service || "app";
    const ref: SystemTopologyIncidentRef = {
      id: inc.id,
      title: inc.title,
      status: inc.status,
      service: svcName,
      environment: parsed?.environment,
      version: parsed?.version,
      route: parsed?.route,
      durationMs: parsed?.durationMs,
      error: parsed?.error,
      ticketId: inc.ticketId,
      createdAt: inc.createdAt,
    };
    if (recentIncidents.length < 25) recentIncidents.push(ref);
    if (parsed) applyIncidentToNode(builder, parsed, svcName, isOpen, ref);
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
    if (!svc.repoPath) continue;
    const prefix = svc.repoPath.replace(/^\/+|\/+$/g, "");
    if (!prefix || prefix === "." || prefix === "package.json") continue;
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      if (!best || prefix.length > best.len) {
        best = { id: svc.id, len: prefix.length };
      }
    }
  }
  return best?.id;
}

function wireStudioAgentEdges(
  builder: TopologyGraphBuilder,
  studioAgents: SystemTopologyInput["studioAgents"],
): void {
  for (const agent of studioAgents) {
    const fromId = builder.agentNodeById.get(agent.id);
    if (!fromId) continue;
    for (const mcpId of agent.mcpConnectionIds) {
      builder.addEdge(fromId, `mcp:${mcpId}`, "uses", "MCP", false);
    }
    for (const subId of agent.subAgentIds) {
      const subNodeId = builder.agentNodeById.get(subId);
      if (subNodeId) builder.addEdge(fromId, subNodeId, "calls", "sub-agent", false);
    }
  }
}

function wireUnattachedNodes(
  builder: TopologyGraphBuilder,
  serviceNodes: readonly SystemTopologyNode[],
  primaryServiceId: string,
  explicitIncoming: ReadonlySet<string>,
): void {
  const nodes = [...builder.nodes.values()];
  for (const node of nodes) {
    if (node.kind === "datastore" && !explicitIncoming.has(node.id)) {
      builder.addEdge(primaryServiceId, node.id, "uses", "inferred", true);
    }
  }
  for (const node of nodes) {
    if (explicitIncoming.has(node.id)) continue;
    if (node.kind === "workflow") {
      const ownerId = owningServiceForPath(serviceNodes, node.repoPath);
      builder.addEdge(ownerId ?? primaryServiceId, node.id, "calls", "workflow", !ownerId);
    } else if (node.kind === "agent") {
      const ownerId = owningServiceForPath(serviceNodes, node.repoPath);
      builder.addEdge(ownerId ?? primaryServiceId, node.id, "serves", "agent", !ownerId);
    }
  }
}

export function wireTopologyEdges(builder: TopologyGraphBuilder, input: SystemTopologyInput): void {
  wireStudioAgentEdges(builder, input.studioAgents);

  const explicitIncoming = new Set([...builder.edges.values()].map((e) => e.to));
  const serviceNodes = [...builder.nodes.values()].filter((n) => n.kind === "service");
  const serviceIds = serviceNodes.map((n) => n.id);
  const primaryServiceId = serviceIds[0];

  if (input.latestRelease) {
    const releaseId = `release:${input.latestRelease.version}`;
    for (const svcId of serviceIds.slice(0, 4)) {
      builder.addEdge(releaseId, svcId, "ships", "release", true);
    }
  }

  if (!primaryServiceId) return;

  wireUnattachedNodes(builder, serviceNodes, primaryServiceId, explicitIncoming);
}
