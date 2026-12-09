import { slugifyAgentName } from "./project-agents";
import {
  createTopologyGraphBuilder,
  discoverMastraAndStudioEntities,
  discoverPulumiAndMcpNodes,
  discoverRepoServicesAndDatastores,
  emptyNodeMetrics,
  type ObservedOtelEdge,
  type ObservedOtelService,
  type SystemNodeKind,
  type SystemNodePosition,
  type SystemTopologyEdge,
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

function ensureOtelNode(
  builder: TopologyGraphBuilder,
  spec: Pick<SystemTopologyNode, "id" | "kind" | "label"> &
    Partial<Pick<SystemTopologyNode, "health" | "environment" | "version" | "metrics">>,
): SystemTopologyNode | undefined {
  if (!builder.nodes.has(spec.id)) {
    builder.addNode({
      subtitle: "Observed via OTLP",
      health: "healthy",
      source: "otel",
      metrics: emptyNodeMetrics(),
      recentIncidents: [],
      ...spec,
    });
  }
  return builder.nodes.get(spec.id);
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
    if (svc.environment) builder.envSet.add(svc.environment);
    const slug = slugifyAgentName(svc.name);
    const node = ensureOtelNode(builder, {
      id: builder.agentNodeBySlug.get(slug) ?? `service:${slug}`,
      kind: "service",
      label: svc.name,
      environment: svc.environment,
      version: svc.version,
    });
    if (!node) continue;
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
    const fromSlug = slugifyAgentName(edge.fromService);
    const fromId = builder.agentNodeBySlug.get(fromSlug) ?? `service:${fromSlug}`;
    ensureOtelNode(builder, { id: fromId, kind: "service", label: edge.fromService });

    const toSlug = slugifyAgentName(edge.toTarget);
    const toId =
      edge.targetKind === "datastore"
        ? `datastore:${toSlug}`
        : (builder.agentNodeBySlug.get(toSlug) ?? `service:${toSlug}`);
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

function overlayIncidents(
  builder: TopologyGraphBuilder,
  incidents: SystemTopologyInput["incidents"],
): { totalOpenIncidents: number; recentIncidents: SystemTopologyIncidentRef[] } {
  let totalOpenIncidents = 0;
  const recentIncidents: SystemTopologyIncidentRef[] = [];

  for (const inc of incidents) {
    const isOpen = ["queued", "diagnosing", "implementing"].includes(inc.status);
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
    if (parsed.environment) builder.envSet.add(parsed.environment);
    const slug = slugifyAgentName(service);
    const node = ensureOtelNode(builder, {
      id: builder.agentNodeBySlug.get(slug) ?? `service:${slug}`,
      kind: "service",
      label: service,
      health: isOpen ? "error" : "degraded",
      environment: parsed.environment,
      version: parsed.version,
    });
    if (!node) continue;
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

function wireUnattachedNode(
  builder: TopologyGraphBuilder,
  serviceNodes: readonly SystemTopologyNode[],
  primaryServiceId: string,
  node: SystemTopologyNode,
): void {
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

function wireTopologyEdges(builder: TopologyGraphBuilder, input: SystemTopologyInput): void {
  for (const agent of input.studioAgents) {
    const fromId = builder.agentNodeById.get(agent.id);
    if (!fromId) continue;
    for (const mcpId of agent.mcpConnectionIds)
      builder.addEdge(fromId, `mcp:${mcpId}`, "uses", "MCP", false);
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
    if (!explicitIncoming.has(node.id))
      wireUnattachedNode(builder, serviceNodes, primaryServiceId, node);
  }
}

export const SYSTEM_NODE_WIDTH = 248;

export const SYSTEM_NODE_HEIGHT = 96;

export type PositionedSystemNode = {
  node: SystemTopologyNode;
  column: number;
  x: number;
  y: number;
};

export type PositionedSystemEdge = {
  edge: SystemTopologyEdge;
  from: PositionedSystemNode;
  to: PositionedSystemNode;
  path: string;
};

const KIND_COLUMN: Record<SystemNodeKind, number> = {
  release: 0,
  service: 1,
  workflow: 2,
  agent: 2,
  datastore: 3,
  mcp: 3,
};

export function layoutSystemTopologyGraph(
  nodes: readonly SystemTopologyNode[],
  edges: readonly SystemTopologyEdge[],
  customPositions?: Readonly<Record<string, SystemNodePosition>>,
): {
  positioned: PositionedSystemNode[];
  edges: PositionedSystemEdge[];
  width: number;
  height: number;
} {
  if (nodes.length === 0) return { positioned: [], edges: [], width: 760, height: 340 };

  const columns = new Map<number, SystemTopologyNode[]>();
  for (const node of nodes) {
    const col = KIND_COLUMN[node.kind] ?? 1;
    columns.set(col, [...(columns.get(col) ?? []), node]);
  }

  const activeCols = [...columns.keys()].sort((a, b) => a - b);
  const [padX, padY, colGap, rowGap] = [56, 52, 112, 32];
  const span = (count: number, size: number, gap: number) =>
    count * size + Math.max(0, count - 1) * gap;

  const maxRows = Math.max(...activeCols.map((c) => columns.get(c)?.length ?? 1), 1);
  let totalHeight = Math.max(380, span(maxRows, SYSTEM_NODE_HEIGHT, rowGap) + padY * 2);
  let totalWidth = Math.max(820, padX * 2 + span(activeCols.length, SYSTEM_NODE_WIDTH, colGap));

  const byId = new Map<string, PositionedSystemNode>();
  const positioned: PositionedSystemNode[] = [];

  activeCols.forEach((colKey, visualColIdx) => {
    const list = columns.get(colKey) ?? [];
    const startY = Math.round((totalHeight - span(list.length, SYSTEM_NODE_HEIGHT, rowGap)) / 2);
    const defaultX = padX + visualColIdx * (SYSTEM_NODE_WIDTH + colGap);

    list.forEach((node, rowIdx) => {
      const override = customPositions?.[node.id];
      const x =
        override && Number.isFinite(override.x) ? Math.max(16, Math.round(override.x)) : defaultX;
      const y =
        override && Number.isFinite(override.y)
          ? Math.max(16, Math.round(override.y))
          : startY + rowIdx * (SYSTEM_NODE_HEIGHT + rowGap);
      totalWidth = Math.max(totalWidth, x + SYSTEM_NODE_WIDTH + padX);
      totalHeight = Math.max(totalHeight, y + SYSTEM_NODE_HEIGHT + padY);
      const item: PositionedSystemNode = { node, column: visualColIdx, x, y };
      positioned.push(item);
      byId.set(node.id, item);
    });
  });

  const positionedEdges = edges.flatMap((edge) => {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to) return [];
    const [x1, y1] = [from.x + SYSTEM_NODE_WIDTH, from.y + SYSTEM_NODE_HEIGHT / 2];
    const [x2, y2] = [to.x, to.y + SYSTEM_NODE_HEIGHT / 2];
    const dx = Math.max(48, Math.abs(x2 - x1) * 0.42);
    const arcY =
      Math.abs(to.column - from.column) > 1 && Math.abs(y1 - y2) < SYSTEM_NODE_HEIGHT * 0.6
        ? 92
        : 0;
    return [
      {
        edge,
        from,
        to,
        path: `M ${x1} ${y1} C ${x1 + dx} ${y1 - arcY}, ${x2 - dx} ${y2 - arcY}, ${x2} ${y2}`,
      },
    ];
  });

  return { positioned, edges: positionedEdges, width: totalWidth, height: totalHeight };
}

export function synthesizeSystemTopology(input: SystemTopologyInput): SystemTopologySnapshot {
  const builder = createTopologyGraphBuilder();
  discoverRepoServicesAndDatastores(builder, input);
  discoverMastraAndStudioEntities(builder, input);
  const workspaceOverlaySet = discoverPulumiAndMcpNodes(builder, input);

  overlayProductionRuns(builder, input.productionRuns);
  const observedSpanRuns = overlayObservedServices(builder, input.observedServices ?? []);
  overlayObservedEdges(builder, input.observedEdges ?? []);
  const { totalOpenIncidents, recentIncidents } = overlayIncidents(builder, input.incidents);

  if (input.latestRelease) {
    builder.addNode({
      id: `release:${input.latestRelease.version}`,
      kind: "release",
      label: `v${input.latestRelease.version}`,
      subtitle: `${input.latestRelease.commitSha.slice(0, 7)} · ${input.latestRelease.artifactCount} artifact(s)`,
      health: "healthy",
      source: "release",
      version: `v${input.latestRelease.version}`,
      metrics: emptyNodeMetrics(),
      recentIncidents: [],
    });
  }

  wireTopologyEdges(builder, input);

  const nodes = [...builder.nodes.values()];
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
    recentIncidents,
    nodePositions: input.nodePositions ?? {},
    workspaceOverlayPaths: [...workspaceOverlaySet],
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
