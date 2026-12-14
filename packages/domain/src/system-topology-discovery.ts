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

const topDir = (path: string, fallback: string) => {
  const parts = path.split("/");
  return parts.length > 1 ? `${parts[0]}/` : fallback;
};

const ARTIFACT_RULES: ReadonlyArray<
  readonly [RegExp, SystemDeliveryArtifact["kind"], string, ((p: string) => string)?]
> = [
  [/^\.github\/workflows\/[^/]+\.ya?ml$/i, "ci", "GitHub Actions", () => ".github/workflows/"],
  [/^\.gitlab-ci\.ya?ml$/i, "ci", "GitLab CI"],
  [
    /^\.(?:forgejo|gitea)\/workflows\/[^/]+\.ya?ml$/i,
    "ci",
    "Forgejo Actions",
    (p) => `${p.split("/").slice(0, 2).join("/")}/`,
  ],
  [
    /(?:^|\/)Chart\.ya?ml$|^(?:deploy\/)?helm\//i,
    "iac",
    "Helm",
    (p) => {
      const dir = p.includes("/") ? `${p.slice(0, p.lastIndexOf("/"))}/` : "helm/";
      return dir.startsWith("helm/") ? "helm/" : dir;
    },
  ],
  [
    /^terraform\/|\.tf$/i,
    "iac",
    "Terraform / OpenTofu",
    (p) => (/^terraform\//i.test(p) ? "terraform/" : topDir(p, p)),
  ],
  [
    /(?:^|\/)Pulumi\.ya?ml$|^pulumi\//i,
    "iac",
    "Pulumi",
    (p) => (/^pulumi\//i.test(p) ? "pulumi/" : topDir(p, p)),
  ],
  [/^(?:k8s|kubernetes)\//i, "iac", "Kubernetes", (p) => topDir(p, p)],
  [/^infra\//i, "iac", "Infrastructure", () => "infra/"],
  [/(?:^|\/)(?:docker-)?compose\.ya?ml$/i, "compose", "Docker Compose"],
  [/(?:^|\/)(?:Dockerfile(?:\.[^/]+)?|[^/]+\.Dockerfile)$/i, "container", "Docker"],
];

export function detectRepoDeliveryArtifacts(
  repoPaths: readonly string[],
): SystemDeliveryArtifact[] {
  const seen = new Map<string, SystemDeliveryArtifact>();
  for (const path of repoPaths) {
    if (IGNORED_REPO_PATH.test(path)) continue;
    const rule = ARTIFACT_RULES.find(([re]) => re.test(path));
    if (!rule) continue;
    const artifact: SystemDeliveryArtifact = {
      kind: rule[1],
      tool: rule[2],
      path: rule[3] ? rule[3](path) : path,
    };
    seen.set(`${artifact.kind}:${artifact.tool}:${artifact.path}`, artifact);
  }
  if (
    [...seen.values()].some(
      (a) => a.kind === "iac" && a.tool !== "Infrastructure" && a.path === "infra/",
    )
  )
    seen.delete("iac:Infrastructure:infra/");
  return [...seen.values()].slice(0, 16);
}

type TopologyNodeSpec = Omit<SystemTopologyNode, "metrics" | "recentIncidents" | "health"> &
  Partial<Pick<SystemTopologyNode, "health" | "metrics" | "recentIncidents">>;

export type TopologyGraphBuilder = ReturnType<typeof createTopologyGraphBuilder>;

export function createTopologyGraphBuilder() {
  const nodes = new Map<string, SystemTopologyNode>();
  const edges = new Map<string, SystemTopologyEdge>();
  const envSet = new Set<string>();
  const agentNodeById = new Map<string, string>();
  const agentNodeBySlug = new Map<string, string>();

  const ensureNode = (spec: TopologyNodeSpec): SystemTopologyNode => {
    const existing = nodes.get(spec.id);
    if (existing) return existing;
    const node: SystemTopologyNode = {
      health: "unknown",
      metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
      recentIncidents: [],
      ...spec,
    };
    nodes.set(node.id, node);
    if (node.environment) envSet.add(node.environment);
    return node;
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

  return { nodes, edges, envSet, agentNodeById, agentNodeBySlug, ensureNode, addEdge };
}

export function discoverRepoServicesAndDatastores(
  builder: TopologyGraphBuilder,
  input: SystemTopologyInput,
): void {
  const clean = input.repoPaths.filter((p) => !IGNORED_REPO_PATH.test(p));
  const services = new Map<string, { label: string; path: string }>();
  for (const path of clean) {
    const m = /^(apps|services)\/([^/]+)\//.exec(path);
    if (m?.[1] && m[2]) {
      const key = slugifyAgentName(m[2]);
      if (!services.has(key)) services.set(key, { label: m[2], path: `${m[1]}/${m[2]}` });
    }
  }
  if (!services.size && clean.length) {
    services.set(slugifyAgentName(input.projectName), {
      label: input.projectName,
      path: clean.includes("package.json") ? "package.json" : (clean[0] ?? "."),
    });
  }
  for (const [slug, svc] of services) {
    builder.ensureNode({
      id: `service:${slug}`,
      kind: "service",
      label: svc.label,
      subtitle: svc.path,
      source: "repo",
      repoPath: svc.path,
    });
  }
  const tpl = input.repoFiles.find((f) => f.path === ".kabiro/actor-template.json");
  const repoPath = tpl ? ".kabiro/actor-template.json" : undefined;
  for (const [id, label, subtitle, tplRe, pathRe] of [
    [
      "datastore:postgres",
      "PostgreSQL",
      "Project database",
      /postgres/i,
      /postgres|drizzle|migrations/i,
    ],
    ["datastore:redis", "Redis / Cache", "In-memory store", /redis|valkey/i, /redis|valkey/i],
  ] as const) {
    if ((tpl?.content && tplRe.test(tpl.content)) || clean.some((p) => pathRe.test(p)))
      builder.ensureNode({ id, kind: "datastore", label, subtitle, source: "repo", repoPath });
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
    const repo = mastra.repoAgents.find((ra) => slugifyAgentName(ra.id || ra.name) === agent.slug);
    builder.ensureNode({
      id: nodeId,
      kind: "agent",
      label: agent.name,
      subtitle: agent.description || (repo ? repo.path : "Agents Studio"),
      source: repo ? "repo" : "studio",
      repoPath: repo?.path,
      agentId: agent.id,
    });
  }
  for (const ra of mastra.repoAgents) {
    const slug = slugifyAgentName(ra.id || ra.name);
    if (builder.agentNodeBySlug.has(slug)) continue;
    const nodeId = `agent:${slug}`;
    builder.agentNodeBySlug.set(slug, nodeId);
    builder.ensureNode({
      id: nodeId,
      kind: "agent",
      label: ra.name,
      subtitle: ra.path,
      source: "repo",
      repoPath: ra.path,
    });
  }
  for (const wf of mastra.repoWorkflows) {
    const nodeId = `workflow:${slugifyAgentName(wf.id)}`;
    builder.ensureNode({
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
    builder.ensureNode({
      id: `mcp:${mcp.id}`,
      kind: "mcp",
      label: mcp.name,
      subtitle: mcp.description || "MCP server",
      health: mcp.connected ? "healthy" : "degraded",
      source: "mcp",
    });
  }
}
