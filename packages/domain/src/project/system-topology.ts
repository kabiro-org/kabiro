import { parseMastraRepoFiles, slugifyAgentName } from "./agents";

export type SystemNodeKind = "service" | "agent" | "workflow" | "datastore" | "mcp" | "release";
export type SystemNodeHealth = "healthy" | "degraded" | "error" | "unknown";

export type SystemTopologyIncidentRef = {
  id: string;
  title: string;
  status: string;
  service: string;
  environment?: string | undefined;
  version?: string | undefined;
  route?: string | undefined;
  durationMs?: number | undefined;
  error?: string | undefined;
  ticketId?: string | null | undefined;
  createdAt: string;
};

export type SystemTopologyNode = {
  id: string;
  kind: SystemNodeKind;
  label: string;
  subtitle?: string | undefined;
  health: SystemNodeHealth;
  source: "repo" | "otel" | "studio" | "release" | "mcp";
  environment?: string | undefined;
  version?: string | undefined;
  repoPath?: string | undefined;
  agentId?: string | undefined;
  workflowId?: string | undefined;
  metrics: {
    runs: number;
    errors: number;
    openIncidents: number;
    avgDurationMs: number | null;
    avgScorePct: number | null;
  };
  recentIncidents: SystemTopologyIncidentRef[];
};

export type SystemTopologyEdge = {
  id: string;
  from: string;
  to: string;
  label?: string | undefined;
  kind: "serves" | "calls" | "uses" | "ships";
};

export type SystemTopologyReleaseSummary = {
  id: string;
  version: string;
  commitSha: string;
  publishedAt: string;
  artifactCount: number;
};

export type SystemTopologySnapshot = {
  projectId: string;
  mode: "observed";
  hasMonitoringHook: boolean;
  environments: string[];
  latestRelease: SystemTopologyReleaseSummary | null;
  nodes: SystemTopologyNode[];
  edges: SystemTopologyEdge[];
  summary: {
    totalNodes: number;
    healthyNodes: number;
    issueNodes: number;
    openIncidents: number;
    productionTraces: number;
  };
};

export type SystemTopologyInput = {
  projectId: string;
  projectName: string;
  hasMonitoringHook: boolean;
  repoPaths: readonly string[];
  repoFiles: ReadonlyArray<{ path: string; content: string }>;
  studioAgents: ReadonlyArray<{
    id: string;
    slug: string;
    name: string;
    description: string;
    mcpConnectionIds: readonly string[];
    subAgentIds: readonly string[];
  }>;
  productionRuns: ReadonlyArray<{
    id: string;
    agentId: string | null;
    entityName: string;
    kind: string;
    status: string;
    environment: string | null;
    promptVersion: string | null;
    durationMs: number;
    feedbackScore: number | null;
  }>;
  incidents: ReadonlyArray<{
    id: string;
    title: string;
    status: string;
    context: string;
    ticketId: string | null;
    createdAt: string;
  }>;
  mcps: ReadonlyArray<{
    id: string;
    name: string;
    description: string;
    connected: boolean;
  }>;
  latestRelease: SystemTopologyReleaseSummary | null;
};

const IGNORED_PATH = /(?:^|\/)(?:node_modules|dist|build|\.git|\.next|coverage)(?:\/|$)/i;

function parseOtelIncidentContext(raw: string): {
  service?: string;
  version?: string;
  environment?: string;
  route?: string;
  durationMs?: number;
  error?: string;
} | null {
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

export function synthesizeSystemTopology(input: SystemTopologyInput): SystemTopologySnapshot {
  const nodes = new Map<string, SystemTopologyNode>();
  const edges = new Map<string, SystemTopologyEdge>();
  const envSet = new Set<string>();

  const addNode = (node: SystemTopologyNode) => {
    if (!nodes.has(node.id)) {
      nodes.set(node.id, node);
    }
    if (node.environment) envSet.add(node.environment);
  };

  const addEdge = (from: string, to: string, kind: SystemTopologyEdge["kind"], label?: string) => {
    if (from === to || !nodes.has(from) || !nodes.has(to)) return;
    const id = `${from}->${to}`;
    if (!edges.has(id)) {
      edges.set(id, { id, from, to, kind, ...(label ? { label } : {}) });
    }
  };

  // 1. Discover services & datastores from repository paths & actor-template
  const cleanPaths = input.repoPaths.filter((p) => !IGNORED_PATH.test(p));
  const discoveredServices = new Map<string, { label: string; path: string }>();

  for (const path of cleanPaths) {
    const appMatch = /^(apps|services)\/([^/]+)\//.exec(path);
    if (appMatch?.[1] && appMatch[2]) {
      const key = slugifyAgentName(appMatch[2]);
      if (!discoveredServices.has(key)) {
        discoveredServices.set(key, {
          label: appMatch[2],
          path: `${appMatch[1]}/${appMatch[2]}`,
        });
      }
    }
  }

  // Fallback primary app service when repo is a single-app project
  if (discoveredServices.size === 0 && cleanPaths.length > 0) {
    const key = slugifyAgentName(input.projectName);
    discoveredServices.set(key, {
      label: input.projectName,
      path: cleanPaths.includes("package.json") ? "package.json" : (cleanPaths[0] ?? "."),
    });
  }

  for (const [slug, svc] of discoveredServices) {
    addNode({
      id: `service:${slug}`,
      kind: "service",
      label: svc.label,
      subtitle: svc.path,
      health: "unknown",
      source: "repo",
      repoPath: svc.path,
      metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
      recentIncidents: [],
    });
  }

  // Detect datastores from actor-template.json or docker-compose / migrations
  const actorTemplate = input.repoFiles.find((f) => f.path === ".kabiro/actor-template.json");
  const hasPostgres =
    Boolean(actorTemplate?.content && /postgres/i.test(actorTemplate.content)) ||
    cleanPaths.some((p) => /postgres|drizzle|migrations/i.test(p));
  const hasRedis =
    Boolean(actorTemplate?.content && /redis|valkey/i.test(actorTemplate.content)) ||
    cleanPaths.some((p) => /redis|valkey/i.test(p));

  if (hasPostgres) {
    addNode({
      id: "datastore:postgres",
      kind: "datastore",
      label: "PostgreSQL",
      subtitle: "Project database",
      health: "healthy",
      source: "repo",
      repoPath: actorTemplate ? ".kabiro/actor-template.json" : undefined,
      metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
      recentIncidents: [],
    });
  }
  if (hasRedis) {
    addNode({
      id: "datastore:redis",
      kind: "datastore",
      label: "Redis / Cache",
      subtitle: "In-memory store",
      health: "healthy",
      source: "repo",
      metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
      recentIncidents: [],
    });
  }

  // 2. Discover Mastra repo agents & workflows + merge with Studio agents
  const mastra = parseMastraRepoFiles(input.repoFiles);
  const agentNodeById = new Map<string, string>();
  const agentNodeBySlug = new Map<string, string>();

  for (const agent of input.studioAgents) {
    const nodeId = `agent:${agent.slug}`;
    agentNodeById.set(agent.id, nodeId);
    agentNodeBySlug.set(agent.slug, nodeId);
    const repoMatch = mastra.repoAgents.find(
      (ra) => slugifyAgentName(ra.id || ra.name) === agent.slug,
    );
    addNode({
      id: nodeId,
      kind: "agent",
      label: agent.name,
      subtitle: agent.description || (repoMatch ? repoMatch.path : "Agents Studio"),
      health: "unknown",
      source: repoMatch ? "repo" : "studio",
      repoPath: repoMatch?.path,
      agentId: agent.id,
      metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
      recentIncidents: [],
    });
  }

  for (const repoAgent of mastra.repoAgents) {
    const slug = slugifyAgentName(repoAgent.id || repoAgent.name);
    if (agentNodeBySlug.has(slug)) continue;
    const nodeId = `agent:${slug}`;
    agentNodeBySlug.set(slug, nodeId);
    addNode({
      id: nodeId,
      kind: "agent",
      label: repoAgent.name,
      subtitle: repoAgent.path,
      health: "unknown",
      source: "repo",
      repoPath: repoAgent.path,
      metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
      recentIncidents: [],
    });
  }

  for (const wf of mastra.repoWorkflows) {
    const nodeId = `workflow:${slugifyAgentName(wf.id)}`;
    addNode({
      id: nodeId,
      kind: "workflow",
      label: wf.name,
      subtitle: wf.path,
      health: "unknown",
      source: "repo",
      repoPath: wf.path,
      workflowId: wf.id,
      metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
      recentIncidents: [],
    });
    for (const step of wf.nodes) {
      if (step.kind === "agent" && step.referencedAgentId) {
        const target = agentNodeBySlug.get(slugifyAgentName(step.referencedAgentId));
        if (target) addEdge(nodeId, target, "calls", "agent");
      }
    }
  }

  // 3. Connected MCPs
  for (const mcp of input.mcps) {
    addNode({
      id: `mcp:${mcp.id}`,
      kind: "mcp",
      label: mcp.name,
      subtitle: mcp.description || "MCP server",
      health: mcp.connected ? "healthy" : "degraded",
      source: "mcp",
      metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
      recentIncidents: [],
    });
  }

  // 4. Overlay Production OTLP Agent/Workflow runs
  const runStats = new Map<
    string,
    {
      runs: number;
      errors: number;
      durationSum: number;
      scoreSum: number;
      scoreCount: number;
      version?: string;
      environment?: string;
    }
  >();

  for (const run of input.productionRuns) {
    if (run.environment) envSet.add(run.environment);
    const slug = slugifyAgentName(run.entityName);
    let nodeId =
      (run.agentId ? agentNodeById.get(run.agentId) : undefined) ?? agentNodeBySlug.get(slug);
    if (!nodeId && run.kind === "workflow") {
      nodeId = `workflow:${slug}`;
      addNode({
        id: nodeId,
        kind: "workflow",
        label: run.entityName,
        subtitle: "Observed via OTLP",
        health: "healthy",
        source: "otel",
        environment: run.environment ?? undefined,
        version: run.promptVersion ?? undefined,
        metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
        recentIncidents: [],
      });
    } else if (!nodeId) {
      nodeId = `agent:${slug}`;
      agentNodeBySlug.set(slug, nodeId);
      addNode({
        id: nodeId,
        kind: "agent",
        label: run.entityName,
        subtitle: "Observed via OTLP",
        health: "healthy",
        source: "otel",
        environment: run.environment ?? undefined,
        version: run.promptVersion ?? undefined,
        metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
        recentIncidents: [],
      });
    }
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

  for (const [nodeId, stat] of runStats) {
    const node = nodes.get(nodeId);
    if (!node) continue;
    node.metrics.runs = stat.runs;
    node.metrics.errors = stat.errors;
    node.metrics.avgDurationMs = Math.round(stat.durationSum / stat.runs);
    node.metrics.avgScorePct =
      stat.scoreCount > 0 ? Math.round((stat.scoreSum / stat.scoreCount) * 100) : null;
    if (stat.version) node.version = stat.version;
    if (stat.environment) node.environment = stat.environment;
    const errRate = stat.errors / stat.runs;
    node.health =
      errRate >= 0.25 || (node.metrics.avgScorePct !== null && node.metrics.avgScorePct < 50)
        ? "error"
        : stat.errors > 0
          ? "degraded"
          : "healthy";
  }

  // 5. Overlay Monitoring OTLP Incidents onto Services & Agents
  let totalOpenIncidents = 0;
  for (const inc of input.incidents) {
    const isOpen = ["queued", "diagnosing", "implementing"].includes(inc.status);
    if (isOpen) totalOpenIncidents += 1;
    const parsed = parseOtelIncidentContext(inc.context);
    if (!parsed) continue;
    if (parsed.environment) envSet.add(parsed.environment);

    const svcName = parsed.service || "app";
    const slug = slugifyAgentName(svcName);
    const targetId =
      agentNodeBySlug.get(slug) ??
      (nodes.has(`service:${slug}`) ? `service:${slug}` : `service:${slug}`);

    if (!nodes.has(targetId)) {
      addNode({
        id: targetId,
        kind: "service",
        label: svcName,
        subtitle: "Observed via OTLP",
        health: isOpen ? "error" : "degraded",
        source: "otel",
        environment: parsed.environment,
        version: parsed.version,
        metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
        recentIncidents: [],
      });
    }

    const node = nodes.get(targetId);
    if (!node) continue;
    if (parsed.version && !node.version) node.version = parsed.version;
    if (parsed.environment && !node.environment) node.environment = parsed.environment;
    if (isOpen) {
      node.metrics.openIncidents += 1;
      node.health = "error";
    } else if (node.health === "unknown") {
      node.health = "degraded";
    }
    if (node.recentIncidents.length < 5) {
      node.recentIncidents.push({
        id: inc.id,
        title: inc.title,
        status: inc.status,
        service: svcName,
        environment: parsed.environment,
        version: parsed.version,
        route: parsed.route,
        durationMs: parsed.durationMs,
        error: parsed.error,
        ticketId: inc.ticketId,
        createdAt: inc.createdAt,
      });
    }
  }

  // 6. Latest confirmed Release node
  if (input.latestRelease) {
    addNode({
      id: `release:${input.latestRelease.version}`,
      kind: "release",
      label: `v${input.latestRelease.version}`,
      subtitle: `${input.latestRelease.commitSha.slice(0, 7)} · ${input.latestRelease.artifactCount} artifact(s)`,
      health: "healthy",
      source: "release",
      version: `v${input.latestRelease.version}`,
      metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
      recentIncidents: [],
    });
  }

  // 7. Wire edges between Releases -> Services -> Agents/Workflows -> Datastores & MCPs
  const serviceIds = [...nodes.values()].filter((n) => n.kind === "service").map((n) => n.id);
  const datastoreIds = [...nodes.values()].filter((n) => n.kind === "datastore").map((n) => n.id);
  const primaryServiceId = serviceIds[0];

  if (input.latestRelease) {
    const releaseId = `release:${input.latestRelease.version}`;
    for (const svcId of serviceIds.slice(0, 4)) {
      addEdge(releaseId, svcId, "ships", "release");
    }
  }

  if (primaryServiceId) {
    for (const dsId of datastoreIds) {
      addEdge(primaryServiceId, dsId, "uses", "data");
    }
    for (const node of nodes.values()) {
      if (node.kind === "workflow") {
        addEdge(primaryServiceId, node.id, "calls", "workflow");
      } else if (node.kind === "agent") {
        addEdge(primaryServiceId, node.id, "serves", "agent");
      }
    }
  }

  for (const agent of input.studioAgents) {
    const fromId = agentNodeById.get(agent.id);
    if (!fromId) continue;
    for (const mcpId of agent.mcpConnectionIds) {
      addEdge(fromId, `mcp:${mcpId}`, "uses", "MCP");
    }
    for (const subId of agent.subAgentIds) {
      const subNodeId = agentNodeById.get(subId);
      if (subNodeId) addEdge(fromId, subNodeId, "calls", "sub-agent");
    }
  }

  const allNodes = [...nodes.values()];
  const healthyNodes = allNodes.filter((n) => n.health === "healthy").length;
  const issueNodes = allNodes.filter((n) => n.health === "error" || n.health === "degraded").length;

  return {
    projectId: input.projectId,
    mode: "observed",
    hasMonitoringHook: input.hasMonitoringHook,
    environments: [...envSet].sort(),
    latestRelease: input.latestRelease,
    nodes: allNodes,
    edges: [...edges.values()],
    summary: {
      totalNodes: allNodes.length,
      healthyNodes,
      issueNodes,
      openIncidents: totalOpenIncidents,
      productionTraces: input.productionRuns.length,
    },
  };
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
): {
  positioned: PositionedSystemNode[];
  edges: PositionedSystemEdge[];
  width: number;
  height: number;
} {
  if (nodes.length === 0) {
    return { positioned: [], edges: [], width: 760, height: 340 };
  }

  const columns = new Map<number, SystemTopologyNode[]>();
  for (const node of nodes) {
    const col = KIND_COLUMN[node.kind] ?? 1;
    const list = columns.get(col) ?? [];
    list.push(node);
    columns.set(col, list);
  }

  const activeCols = [...columns.keys()].sort((a, b) => a - b);
  const padX = 56;
  const padY = 52;
  const colGap = 112;
  const rowGap = 32;

  const maxRows = Math.max(...activeCols.map((c) => columns.get(c)?.length ?? 1), 1);
  const contentHeight = maxRows * SYSTEM_NODE_HEIGHT + Math.max(0, maxRows - 1) * rowGap;
  const totalHeight = Math.max(380, contentHeight + padY * 2);

  const byId = new Map<string, PositionedSystemNode>();
  const positioned: PositionedSystemNode[] = [];

  activeCols.forEach((colKey, visualColIdx) => {
    const list = columns.get(colKey) ?? [];
    const colHeight = list.length * SYSTEM_NODE_HEIGHT + Math.max(0, list.length - 1) * rowGap;
    const startY = Math.round((totalHeight - colHeight) / 2);
    const x = padX + visualColIdx * (SYSTEM_NODE_WIDTH + colGap);

    list.forEach((node, rowIdx) => {
      const item: PositionedSystemNode = {
        node,
        column: visualColIdx,
        x,
        y: startY + rowIdx * (SYSTEM_NODE_HEIGHT + rowGap),
      };
      positioned.push(item);
      byId.set(node.id, item);
    });
  });

  const positionedEdges: PositionedSystemEdge[] = [];
  for (const edge of edges) {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to) continue;
    const x1 = from.x + SYSTEM_NODE_WIDTH;
    const y1 = from.y + SYSTEM_NODE_HEIGHT / 2;
    const x2 = to.x;
    const y2 = to.y + SYSTEM_NODE_HEIGHT / 2;
    const dx = Math.max(48, Math.abs(x2 - x1) * 0.45);
    const path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
    positionedEdges.push({ edge, from, to, path });
  }

  const totalWidth = Math.max(
    820,
    padX * 2 + activeCols.length * SYSTEM_NODE_WIDTH + Math.max(0, activeCols.length - 1) * colGap,
  );

  return {
    positioned,
    edges: positionedEdges,
    width: totalWidth,
    height: totalHeight,
  };
}
