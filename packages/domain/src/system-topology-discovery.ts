import { slugifyAgentName } from "./project-agents";
import { parseMastraRepoFiles } from "./project-agents-repo";
import { IGNORED_REPO_PATH } from "./schema-primitives";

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

export const isPulumiInfraPath = (path: string): boolean =>
  !IGNORED_REPO_PATH.test(path) &&
  (/(?:^|\/)(?:infra|pulumi)\/.+\.(?:ts|tsx|mts)$/i.test(path) ||
    /(?:^|\/)Pulumi\.ya?ml$/i.test(path));

const PULUMI_DATASTORE_HINT =
  /(?:rds|postgres|sql|database|redis|elasticache|cache|queue|sqs|pubsub|bucket|storage|s3|dynamodb|cosmos|mongo|kafka|nats|kv|d1|r2|statefulset)/i;

const IGNORED_PULUMI_CTOR =
  /^(?:URL|Date|Map|Set|Error|RegExp|Promise|pulumi\.Config|pulumi\.StackReference)$/;

const PULUMI_RESOURCE_RE =
  /(?:const|let|var|export\s+const)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*new\s+([A-Za-z_][A-Za-z0-9_.]*)\s*\(\s*["'`]([^"'`]+)["'`]/g;

type ParsedPulumiNode = {
  id: string;
  varName: string;
  kind: "service" | "datastore";
  label: string;
  typeLabel: string;
  repoPath: string;
  matchIndex: number;
};

function collectFilePulumiNodes(
  file: { path: string; content: string },
  internalNodes: ParsedPulumiNode[],
  varToNodeId: Map<string, string>,
): void {
  for (const match of file.content.matchAll(PULUMI_RESOURCE_RE)) {
    const [, varName, ctor, resourceName] = match;
    if (!varName || !ctor || !resourceName || !ctor.includes(".") || IGNORED_PULUMI_CTOR.test(ctor))
      continue;
    const kind: "service" | "datastore" =
      PULUMI_DATASTORE_HINT.test(ctor) || PULUMI_DATASTORE_HINT.test(resourceName)
        ? "datastore"
        : "service";
    const id = `${kind}:${slugifyAgentName(resourceName)}`;
    if (!varToNodeId.has(varName)) varToNodeId.set(varName, id);
    if (!internalNodes.some((n) => n.id === id)) {
      internalNodes.push({
        id,
        varName,
        kind,
        label: resourceName,
        typeLabel: ctor,
        repoPath: file.path,
        matchIndex: match.index ?? 0,
      });
    }
  }
}

function collectFileEdges(
  content: string,
  fileNodes: readonly ParsedPulumiNode[],
  varToNodeId: ReadonlyMap<string, string>,
  edgeKeys: Set<string>,
  edges: Array<{ from: string; to: string; label?: string }>,
): void {
  for (let i = 0; i < fileNodes.length; i += 1) {
    const node = fileNodes[i];
    if (!node) continue;
    const endIdx = fileNodes[i + 1]?.matchIndex ?? Math.min(content.length, node.matchIndex + 2400);
    const deps = /dependsOn\s*:\s*\[([^\]]+)\]/m.exec(content.slice(node.matchIndex, endIdx))?.[1];
    if (!deps) continue;
    for (const token of deps.split(",")) {
      const depId = varToNodeId.get(token.trim());
      const key = `${node.id}->${depId}`;
      if (!depId || depId === node.id || edgeKeys.has(key)) continue;
      edgeKeys.add(key);
      edges.push({ from: node.id, to: depId, label: "dependsOn" });
    }
  }
}

export function parsePulumiInfraResources(
  repoFiles: ReadonlyArray<{ path: string; content: string }>,
): {
  nodes: Array<Omit<ParsedPulumiNode, "matchIndex">>;
  edges: Array<{ from: string; to: string; label?: string }>;
} {
  const internalNodes: ParsedPulumiNode[] = [];
  const varToNodeId = new Map<string, string>();
  const fileEntries = new Map<string, string>();

  for (const file of repoFiles) {
    if (!/\.(?:ts|tsx|mts)$/i.test(file.path) || !isPulumiInfraPath(file.path)) continue;
    fileEntries.set(file.path, file.content);
    collectFilePulumiNodes(file, internalNodes, varToNodeId);
  }

  const edges: Array<{ from: string; to: string; label?: string }> = [];
  const edgeKeys = new Set<string>();
  for (const [filePath, content] of fileEntries) {
    const fileNodes = internalNodes
      .filter((n) => n.repoPath === filePath)
      .sort((a, b) => a.matchIndex - b.matchIndex);
    collectFileEdges(content, fileNodes, varToNodeId, edgeKeys, edges);
  }

  return { nodes: internalNodes.map(({ matchIndex: _, ...rest }) => rest), edges };
}

export type TopologyGraphBuilder = {
  nodes: Map<string, SystemTopologyNode>;
  edges: Map<string, SystemTopologyEdge>;
  envSet: Set<string>;
  agentNodeById: Map<string, string>;
  agentNodeBySlug: Map<string, string>;
  addNode: (node: SystemTopologyNode) => void;
  addEdge: (
    from: string,
    to: string,
    kind: SystemTopologyEdge["kind"],
    label?: string,
    inferred?: boolean,
  ) => void;
};

export function emptyNodeMetrics(): SystemTopologyNode["metrics"] {
  return { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null };
}

function addDiscoveredNode(
  builder: TopologyGraphBuilder,
  spec: Omit<SystemTopologyNode, "metrics" | "recentIncidents" | "health"> & {
    health?: SystemTopologyNode["health"];
  },
): void {
  builder.addNode({
    health: "unknown",
    ...spec,
    metrics: emptyNodeMetrics(),
    recentIncidents: [],
  });
}

export function createTopologyGraphBuilder(): TopologyGraphBuilder {
  const nodes = new Map<string, SystemTopologyNode>();
  const edges = new Map<string, SystemTopologyEdge>();
  const envSet = new Set<string>();
  const agentNodeById = new Map<string, string>();
  const agentNodeBySlug = new Map<string, string>();

  const addNode = (node: SystemTopologyNode) => {
    if (!nodes.has(node.id)) nodes.set(node.id, node);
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

  return { nodes, edges, envSet, agentNodeById, agentNodeBySlug, addNode, addEdge };
}

export function discoverRepoServicesAndDatastores(
  builder: TopologyGraphBuilder,
  input: SystemTopologyInput,
): void {
  const cleanPaths = input.repoPaths.filter((p) => !IGNORED_REPO_PATH.test(p));
  const services = new Map<string, { label: string; path: string }>();

  for (const path of cleanPaths) {
    const match = /^(apps|services)\/([^/]+)\//.exec(path);
    if (!match?.[1] || !match[2]) continue;
    const key = slugifyAgentName(match[2]);
    if (!services.has(key)) services.set(key, { label: match[2], path: `${match[1]}/${match[2]}` });
  }
  if (services.size === 0 && cleanPaths.length > 0) {
    services.set(slugifyAgentName(input.projectName), {
      label: input.projectName,
      path: cleanPaths.includes("package.json") ? "package.json" : (cleanPaths[0] ?? "."),
    });
  }
  for (const [slug, svc] of services) {
    addDiscoveredNode(builder, {
      id: `service:${slug}`,
      kind: "service",
      label: svc.label,
      subtitle: svc.path,
      source: "repo",
      repoPath: svc.path,
    });
  }

  const actorTemplate = input.repoFiles.find((f) => f.path === ".kabiro/actor-template.json");
  const repoPath = actorTemplate ? ".kabiro/actor-template.json" : undefined;
  const datastores = [
    {
      id: "datastore:postgres",
      label: "PostgreSQL",
      subtitle: "Project database",
      tplRe: /postgres/i,
      pathRe: /postgres|drizzle|migrations/i,
    },
    {
      id: "datastore:redis",
      label: "Redis / Cache",
      subtitle: "In-memory store",
      tplRe: /redis|valkey/i,
      pathRe: /redis|valkey/i,
    },
  ];
  for (const ds of datastores) {
    if (
      (actorTemplate?.content && ds.tplRe.test(actorTemplate.content)) ||
      cleanPaths.some((p) => ds.pathRe.test(p))
    ) {
      addDiscoveredNode(builder, {
        id: ds.id,
        kind: "datastore",
        label: ds.label,
        subtitle: ds.subtitle,
        source: "repo",
        repoPath,
      });
    }
  }
}

export function discoverMastraAndStudioEntities(
  builder: TopologyGraphBuilder,
  input: SystemTopologyInput,
): void {
  const mastra = parseMastraRepoFiles(input.repoFiles);

  for (const agent of input.studioAgents) {
    const nodeId = `agent:${agent.slug}`;
    builder.agentNodeById.set(agent.id, nodeId);
    builder.agentNodeBySlug.set(agent.slug, nodeId);
    const repoMatch = mastra.repoAgents.find(
      (ra) => slugifyAgentName(ra.id || ra.name) === agent.slug,
    );
    addDiscoveredNode(builder, {
      id: nodeId,
      kind: "agent",
      label: agent.name,
      subtitle: agent.description || (repoMatch ? repoMatch.path : "Agents Studio"),
      source: repoMatch ? "repo" : "studio",
      repoPath: repoMatch?.path,
      agentId: agent.id,
    });
  }

  for (const repoAgent of mastra.repoAgents) {
    const slug = slugifyAgentName(repoAgent.id || repoAgent.name);
    if (builder.agentNodeBySlug.has(slug)) continue;
    const nodeId = `agent:${slug}`;
    builder.agentNodeBySlug.set(slug, nodeId);
    addDiscoveredNode(builder, {
      id: nodeId,
      kind: "agent",
      label: repoAgent.name,
      subtitle: repoAgent.path,
      source: "repo",
      repoPath: repoAgent.path,
    });
  }

  for (const wf of mastra.repoWorkflows) {
    const nodeId = `workflow:${slugifyAgentName(wf.id)}`;
    addDiscoveredNode(builder, {
      id: nodeId,
      kind: "workflow",
      label: wf.name,
      subtitle: wf.path,
      source: "repo",
      repoPath: wf.path,
      workflowId: wf.id,
    });
    for (const step of wf.nodes) {
      if (step.kind === "agent" && step.referencedAgentId) {
        const target = builder.agentNodeBySlug.get(slugifyAgentName(step.referencedAgentId));
        if (target) builder.addEdge(nodeId, target, "calls", "agent", false);
      }
    }
  }
}

export function discoverPulumiAndMcpNodes(
  builder: TopologyGraphBuilder,
  input: SystemTopologyInput,
): Set<string> {
  const workspaceOverlaySet = new Set(input.workspaceOverlayPaths ?? []);
  const pulumiGraph = parsePulumiInfraResources(input.repoFiles);
  for (const res of pulumiGraph.nodes) {
    addDiscoveredNode(builder, {
      id: res.id,
      kind: res.kind,
      label: res.label,
      subtitle: res.typeLabel,
      source: workspaceOverlaySet.has(res.repoPath) ? "workspace" : "repo",
      repoPath: res.repoPath,
    });
  }
  for (const edge of pulumiGraph.edges)
    builder.addEdge(edge.from, edge.to, "uses", edge.label, false);

  for (const mcp of input.mcps) {
    addDiscoveredNode(builder, {
      id: `mcp:${mcp.id}`,
      kind: "mcp",
      label: mcp.name,
      subtitle: mcp.description || "MCP server",
      health: mcp.connected ? "healthy" : "degraded",
      source: "mcp",
    });
  }

  return workspaceOverlaySet;
}
