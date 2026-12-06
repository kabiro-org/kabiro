import { parseMastraRepoFiles, slugifyAgentName } from "./agents";
import { parsePulumiInfraResources } from "./system-topology-pulumi";

export {
  layoutSystemTopologyGraph,
  type PositionedSystemEdge,
  type PositionedSystemNode,
  SYSTEM_NODE_HEIGHT,
  SYSTEM_NODE_WIDTH,
} from "./system-topology-layout";
export {
  isPulumiInfraPath,
  parsePulumiInfraResources,
} from "./system-topology-pulumi";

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
  source: "repo" | "workspace" | "otel" | "studio" | "release" | "mcp";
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
  /** True when synthesized heuristically from repo structure rather than explicit wiring or telemetry. */
  inferred?: boolean | undefined;
};

export type SystemTopologyReleaseSummary = {
  id: string;
  version: string;
  commitSha: string;
  publishedAt: string;
  artifactCount: number;
};

export type SystemNodePosition = { x: number; y: number };

export type SystemComponentCatalogItem = {
  id: string;
  kind: SystemNodeKind;
  label: string;
  description: string;
  promptHint: string;
};

export const SYSTEM_COMPONENT_CATALOG: readonly SystemComponentCatalogItem[] = [
  {
    id: "web-service",
    kind: "service",
    label: "Web Service / API",
    description: "HTTP service or container with health checks & OTLP",
    promptHint:
      "a stateless Web Service / HTTP API container with health checks, autoscaling, and OTLP telemetry wired to KABIRO_OTEL_ENDPOINT",
  },
  {
    id: "worker",
    kind: "service",
    label: "Background Worker / Function",
    description: "Async job consumer or serverless function",
    promptHint:
      "a background worker or serverless function consuming async jobs with OTLP trace propagation",
  },
  {
    id: "postgres",
    kind: "datastore",
    label: "PostgreSQL Database",
    description: "Managed relational database with secret wiring",
    promptHint:
      "a managed PostgreSQL database (RDS / Cloud SQL / Kubernetes StatefulSet) with credentials injected via DATABASE_URL",
  },
  {
    id: "redis-queue",
    kind: "datastore",
    label: "Redis / Queue",
    description: "In-memory cache or message queue",
    promptHint:
      "a Redis cache or managed queue with REDIS_URL / QUEUE_URL wired cleanly into consuming services",
  },
  {
    id: "object-storage",
    kind: "datastore",
    label: "Object Storage Bucket",
    description: "Private S3/GCS/R2 bucket with least-privilege access",
    promptHint:
      "a private object storage bucket (S3 / GCS / R2 / Garage) with encryption at rest and least-privilege IAM",
  },
  {
    id: "mastra-agent",
    kind: "agent",
    label: "Mastra AI Agent",
    description: "Autonomous agent with tools, guardrails & GenAI OTLP",
    promptHint:
      "a Mastra AI Agent service wired to KABIRO_OTEL_ENDPOINT for gen_ai.* traces and Agents Studio evaluation",
  },
];

export type SystemTopologySnapshot = {
  projectId: string;
  mode: "observed";
  hasMonitoringHook: boolean;
  environments: string[];
  latestRelease: SystemTopologyReleaseSummary | null;
  releases: SystemTopologyReleaseSummary[];
  recentIncidents: SystemTopologyIncidentRef[];
  nodePositions: Record<string, SystemNodePosition>;
  workspaceOverlayPaths: string[];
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

export type ObservedOtelService = {
  name: string;
  version?: string | undefined;
  environment?: string | undefined;
  runs: number;
  errors: number;
  avgDurationMs: number;
  lastSeenAt: string;
};

export type ObservedOtelEdge = {
  fromService: string;
  toTarget: string;
  targetKind: "service" | "datastore";
  kind: "calls" | "uses";
  label?: string | undefined;
  count: number;
  errors: number;
  avgDurationMs: number;
  lastSeenAt: string;
};

export type SystemTopologyInput = {
  projectId: string;
  projectName: string;
  hasMonitoringHook: boolean;
  repoPaths: readonly string[];
  repoFiles: ReadonlyArray<{ path: string; content: string }>;
  workspaceOverlayPaths?: readonly string[] | undefined;
  nodePositions?: Record<string, SystemNodePosition> | undefined;
  releases?: readonly SystemTopologyReleaseSummary[] | undefined;
  observedServices?: readonly ObservedOtelService[] | undefined;
  observedEdges?: readonly ObservedOtelEdge[] | undefined;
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

  const addEdge = (
    from: string,
    to: string,
    kind: SystemTopologyEdge["kind"],
    label?: string,
    inferred = false,
  ) => {
    if (from === to || !nodes.has(from) || !nodes.has(to)) return;
    const id = `${from}->${to}`;
    const existing = edges.get(id);
    if (!existing || (existing.inferred && !inferred)) {
      edges.set(id, {
        id,
        from,
        to,
        kind,
        ...(label ? { label } : {}),
        ...(inferred ? { inferred: true } : {}),
      });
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

  // Detect datastores from actor-template.json or migrations — never claim "healthy" without telemetry!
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
      health: "unknown",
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
      health: "unknown",
      source: "repo",
      repoPath: actorTemplate ? ".kabiro/actor-template.json" : undefined,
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
        if (target) addEdge(nodeId, target, "calls", "agent", false);
      }
    }
  }

  // 2b. Pulumi IaC resources declared in infra/*.ts (marks uncommitted Personal Workspace files clearly)
  const workspaceOverlaySet = new Set(input.workspaceOverlayPaths ?? []);
  const pulumiGraph = parsePulumiInfraResources(input.repoFiles);
  for (const res of pulumiGraph.nodes) {
    addNode({
      id: res.id,
      kind: res.kind,
      label: res.label,
      subtitle: res.typeLabel,
      health: "unknown",
      source: workspaceOverlaySet.has(res.repoPath) ? "workspace" : "repo",
      repoPath: res.repoPath,
      metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
      recentIncidents: [],
    });
  }
  for (const edge of pulumiGraph.edges) {
    addEdge(edge.from, edge.to, "uses", edge.label, false);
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

  // 4b. Overlay Live Observed OTLP Services & Runtime Dependency Edges (healthy + degraded + error!)
  let observedSpanRuns = 0;
  for (const svc of input.observedServices ?? []) {
    observedSpanRuns += svc.runs;
    if (svc.environment) envSet.add(svc.environment);
    const slug = slugifyAgentName(svc.name);
    const targetId = agentNodeBySlug.get(slug) ?? `service:${slug}`;
    if (!nodes.has(targetId)) {
      addNode({
        id: targetId,
        kind: "service",
        label: svc.name,
        subtitle: "Observed via OTLP",
        health: "healthy",
        source: "otel",
        environment: svc.environment,
        version: svc.version,
        metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
        recentIncidents: [],
      });
    }
    const node = nodes.get(targetId);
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

  for (const edge of input.observedEdges ?? []) {
    const fromSlug = slugifyAgentName(edge.fromService);
    const fromId = agentNodeBySlug.get(fromSlug) ?? `service:${fromSlug}`;
    if (!nodes.has(fromId)) {
      addNode({
        id: fromId,
        kind: "service",
        label: edge.fromService,
        subtitle: "Observed via OTLP",
        health: "healthy",
        source: "otel",
        metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
        recentIncidents: [],
      });
    }
    const toSlug = slugifyAgentName(edge.toTarget);
    const toId =
      edge.targetKind === "datastore"
        ? `datastore:${toSlug}`
        : (agentNodeBySlug.get(toSlug) ?? `service:${toSlug}`);
    if (!nodes.has(toId)) {
      addNode({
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
    } else {
      const toNode = nodes.get(toId);
      if (toNode && edge.targetKind === "datastore" && toNode.health === "unknown") {
        toNode.health = edge.errors > 0 ? "degraded" : "healthy";
        toNode.metrics.runs += edge.count;
        toNode.metrics.errors += edge.errors;
        if (toNode.metrics.avgDurationMs === null) {
          toNode.metrics.avgDurationMs = edge.avgDurationMs;
        }
      }
    }
    const edgeLabel = [
      edge.label || edge.kind,
      edge.avgDurationMs > 0 ? `${edge.avgDurationMs} ms` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    addEdge(fromId, toId, edge.kind, edgeLabel, false);
  }

  // 5. Overlay Monitoring OTLP Incidents onto Services & Agents
  let totalOpenIncidents = 0;
  const recentIncidents: SystemTopologyIncidentRef[] = [];
  for (const inc of input.incidents) {
    const isOpen = ["queued", "diagnosing", "implementing"].includes(inc.status);
    if (isOpen) totalOpenIncidents += 1;
    const parsed = parseOtelIncidentContext(inc.context);
    const svcName = parsed?.service || "app";
    if (recentIncidents.length < 25) {
      recentIncidents.push({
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
      });
    }
    if (!parsed) continue;
    if (parsed.environment) envSet.add(parsed.environment);

    const slug = slugifyAgentName(svcName);
    const targetId = agentNodeBySlug.get(slug) ?? `service:${slug}`;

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

  // 7. Wire explicit agent/MCP relationships first, then inferred structural edges only where unlinked
  for (const agent of input.studioAgents) {
    const fromId = agentNodeById.get(agent.id);
    if (!fromId) continue;
    for (const mcpId of agent.mcpConnectionIds) {
      addEdge(fromId, `mcp:${mcpId}`, "uses", "MCP", false);
    }
    for (const subId of agent.subAgentIds) {
      const subNodeId = agentNodeById.get(subId);
      if (subNodeId) addEdge(fromId, subNodeId, "calls", "sub-agent", false);
    }
  }

  const explicitIncoming = new Set([...edges.values()].map((e) => e.to));
  const serviceNodes = [...nodes.values()].filter((n) => n.kind === "service");
  const serviceIds = serviceNodes.map((n) => n.id);
  const datastoreIds = [...nodes.values()].filter((n) => n.kind === "datastore").map((n) => n.id);
  const primaryServiceId = serviceIds[0];

  const owningServiceForPath = (repoPath: string | undefined): string | undefined => {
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
  };

  if (input.latestRelease) {
    const releaseId = `release:${input.latestRelease.version}`;
    for (const svcId of serviceIds.slice(0, 4)) {
      addEdge(releaseId, svcId, "ships", "release", true);
    }
  }

  if (primaryServiceId) {
    for (const dsId of datastoreIds) {
      if (!explicitIncoming.has(dsId)) {
        addEdge(primaryServiceId, dsId, "uses", "inferred", true);
      }
    }
    for (const node of nodes.values()) {
      if (explicitIncoming.has(node.id)) continue;
      if (node.kind === "workflow") {
        const ownerId = owningServiceForPath(node.repoPath);
        addEdge(ownerId ?? primaryServiceId, node.id, "calls", "workflow", !ownerId);
      } else if (node.kind === "agent") {
        const ownerId = owningServiceForPath(node.repoPath);
        addEdge(ownerId ?? primaryServiceId, node.id, "serves", "agent", !ownerId);
      }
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
    releases: input.releases
      ? [...input.releases]
      : input.latestRelease
        ? [input.latestRelease]
        : [],
    recentIncidents,
    nodePositions: input.nodePositions ?? {},
    workspaceOverlayPaths: [...workspaceOverlaySet],
    nodes: allNodes,
    edges: [...edges.values()],
    summary: {
      totalNodes: allNodes.length,
      healthyNodes,
      issueNodes,
      openIncidents: totalOpenIncidents,
      productionTraces: input.productionRuns.length + observedSpanRuns,
    },
  };
}
