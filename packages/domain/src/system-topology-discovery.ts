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

export type SystemDeliveryArtifact = {
  kind: "iac" | "ci" | "container" | "compose";
  tool: string;
  path: string;
};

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
      "a stateless Web Service / HTTP API with health checks, Dockerfile, local .kabiro/actor-template.json wiring, and OTLP telemetry",
  },
  {
    id: "worker",
    kind: "service",
    label: "Background Worker / Function",
    description: "Async job consumer or serverless function",
    promptHint:
      "a background worker or async job consumer with OTLP trace propagation and graceful shutdown",
  },
  {
    id: "postgres",
    kind: "datastore",
    label: "PostgreSQL Database",
    description: "Relational database with migrations & DATABASE_URL wiring",
    promptHint:
      "PostgreSQL persistence wired via DATABASE_URL with local .kabiro/actor-template.json support and production IaC module",
  },
  {
    id: "redis-queue",
    kind: "datastore",
    label: "Redis / Queue",
    description: "In-memory cache or message queue",
    promptHint:
      "a Redis / Valkey cache or queue wired cleanly via REDIS_URL into consuming services",
  },
  {
    id: "object-storage",
    kind: "datastore",
    label: "Object Storage Bucket",
    description: "Private S3/GCS/R2 bucket with least-privilege access",
    promptHint:
      "private object storage integration (S3 / GCS / R2) with encryption at rest and least-privilege IAM in GitOps IaC",
  },
  {
    id: "mastra-agent",
    kind: "agent",
    label: "Mastra AI Agent",
    description: "Autonomous agent with tools, guardrails & GenAI OTLP",
    promptHint:
      "a Mastra AI Agent service wired to OTLP for gen_ai.* traces and Agents Studio evaluation",
  },
];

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

export type SystemTopologySnapshot = {
  projectId: string;
  mode: "observed";
  hasMonitoringHook: boolean;
  environments: string[];
  latestRelease: SystemTopologyReleaseSummary | null;
  releases: SystemTopologyReleaseSummary[];
  observedServices: ObservedOtelService[];
  deliveryArtifacts: SystemDeliveryArtifact[];
  recentIncidents: SystemTopologyIncidentRef[];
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

export type SystemTopologyInput = {
  projectId: string;
  projectName: string;
  hasMonitoringHook: boolean;
  repoPaths: readonly string[];
  repoFiles: ReadonlyArray<{ path: string; content: string }>;
  workspaceOverlayPaths?: readonly string[] | undefined;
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

function topDirOf(path: string, fallback: string): string {
  const parts = path.split("/");
  return parts.length > 1 ? `${parts[0]}/` : fallback;
}

function classifyDeliveryArtifact(path: string): SystemDeliveryArtifact | null {
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path)) {
    return { kind: "ci", tool: "GitHub Actions", path: ".github/workflows/" };
  }
  if (/^\.gitlab-ci\.ya?ml$/i.test(path)) {
    return { kind: "ci", tool: "GitLab CI", path };
  }
  if (/^\.(?:forgejo|gitea)\/workflows\/[^/]+\.ya?ml$/i.test(path)) {
    return {
      kind: "ci",
      tool: "Forgejo Actions",
      path: `${path.split("/").slice(0, 2).join("/")}/`,
    };
  }
  if (/(?:^|\/)Chart\.ya?ml$/i.test(path) || /^(?:deploy\/)?helm\//i.test(path)) {
    const dir = path.includes("/") ? `${path.slice(0, path.lastIndexOf("/"))}/` : "helm/";
    return { kind: "iac", tool: "Helm", path: dir.startsWith("helm/") ? "helm/" : dir };
  }
  if (/^terraform\//i.test(path) || /\.tf$/i.test(path)) {
    return {
      kind: "iac",
      tool: "Terraform / OpenTofu",
      path: /^terraform\//i.test(path) ? "terraform/" : topDirOf(path, path),
    };
  }
  if (/(?:^|\/)Pulumi\.ya?ml$/i.test(path) || /^pulumi\//i.test(path)) {
    return {
      kind: "iac",
      tool: "Pulumi",
      path: /^pulumi\//i.test(path) ? "pulumi/" : topDirOf(path, path),
    };
  }
  if (/^(?:k8s|kubernetes)\//i.test(path)) {
    return { kind: "iac", tool: "Kubernetes", path: topDirOf(path, path) };
  }
  if (/^infra\//i.test(path)) {
    return { kind: "iac", tool: "Infrastructure", path: "infra/" };
  }
  if (/(?:^|\/)(?:docker-)?compose\.ya?ml$/i.test(path)) {
    return { kind: "compose", tool: "Docker Compose", path };
  }
  if (/(?:^|\/)(?:Dockerfile(?:\.[^/]+)?|[^/]+\.Dockerfile)$/i.test(path)) {
    return { kind: "container", tool: "Docker", path };
  }
  return null;
}

export function detectRepoDeliveryArtifacts(
  repoPaths: readonly string[],
): SystemDeliveryArtifact[] {
  const seen = new Map<string, SystemDeliveryArtifact>();
  const cleanPaths = repoPaths.filter((p) => !IGNORED_REPO_PATH.test(p));
  for (const path of cleanPaths) {
    const artifact = classifyDeliveryArtifact(path);
    if (!artifact) continue;
    const key = `${artifact.kind}:${artifact.tool}:${artifact.path}`;
    if (!seen.has(key)) seen.set(key, artifact);
  }
  // If a specific IaC tool (Terraform / Pulumi / Helm) was detected under infra/, drop the generic infra/ entry.
  const hasSpecificUnderInfra = [...seen.values()].some(
    (a) => a.kind === "iac" && a.tool !== "Infrastructure" && a.path === "infra/",
  );
  if (hasSpecificUnderInfra) seen.delete("iac:Infrastructure:infra/");
  return [...seen.values()].slice(0, 16);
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

export function discoverMcpNodes(builder: TopologyGraphBuilder, input: SystemTopologyInput): void {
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
}
