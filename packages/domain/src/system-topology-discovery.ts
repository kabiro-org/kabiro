import { IGNORED_REPO_PATH } from "./schema-primitives";
import {
  parseSystemContract,
  type SystemArchitecture,
  type SystemContract,
} from "./system-contract";

export const slugifyTopologyName = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "service";

export type SystemNodeKind =
  "app" | "service" | "worker" | "datastore" | "external" | "pipeline" | "mcp" | "release";
export type SystemNodeTier = "edge" | "compute" | "data" | "delivery";
export type SystemNodeHealth = "healthy" | "degraded" | "error" | "unknown";

export type SystemDeclaredApp = {
  id: string;
  label: string;
  port: number;
  healthPath: string;
  command: string;
  primary: boolean;
  stagingReady: boolean;
};

export type SystemActorContainer = {
  name: string;
  image: string;
  volumes: string[];
};

type SystemRuntimeEnvironmentSummary = {
  name: "development" | "main-preview";
  variableCount: number;
  configured: boolean;
};

export type SystemRuntimeSummary = {
  stagingState: "ready" | "starting" | "paused" | "stopped" | "failed" | "none";
  stagingRevision: string | null;
  activeWorkspaces: number;
  apps: SystemDeclaredApp[];
  containers: SystemActorContainer[];
  environments: SystemRuntimeEnvironmentSummary[];
};

export type SystemTopologyFinding = {
  id: string;
  severity: "info" | "warning";
  title: string;
  detail: string;
  evidencePaths: string[];
  actionPrompt: string;
};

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
  tier: SystemNodeTier;
  label: string;
  subtitle?: string | undefined;
  tech?: string | undefined;
  health: SystemNodeHealth;
  source: "declared" | "repo" | "workspace" | "otel" | "release" | "mcp";
  environment?: string | undefined;
  version?: string | undefined;
  repoPath?: string | undefined;
  evidencePaths: string[];
  runtimeAppId?: string | undefined;
  metrics: {
    runs: number;
    errors: number;
    openIncidents: number;
    avgDurationMs: number | null;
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
  kind: "iac" | "ci" | "container" | "compose" | "hosting" | "release";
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
      "a stateless Web Service / HTTP API with health checks, Dockerfile, local .kabiro/actor-template.json wiring, and .kabiro/system.json registration",
  },
  {
    id: "worker",
    kind: "worker",
    label: "Background Worker / Job",
    description: "Async job consumer or scheduled task runner",
    promptHint:
      "a background worker or async job consumer with graceful shutdown and .kabiro/system.json registration",
  },
  {
    id: "postgres",
    kind: "datastore",
    label: "PostgreSQL Database",
    description: "Relational database with migrations & DATABASE_URL wiring",
    promptHint:
      "PostgreSQL persistence wired via DATABASE_URL with local .kabiro/actor-template.json support, migrations, and .kabiro/system.json registration",
  },
  {
    id: "redis-queue",
    kind: "datastore",
    label: "Redis / Queue",
    description: "In-memory cache or message queue",
    promptHint:
      "a Redis / Valkey cache or queue wired cleanly via REDIS_URL into consuming services and registered in .kabiro/system.json",
  },
  {
    id: "object-storage",
    kind: "datastore",
    label: "Object Storage Bucket",
    description: "Private S3/GCS/R2 bucket with least-privilege access",
    promptHint:
      "private object storage integration (S3 / GCS / R2) with encryption at rest, least-privilege IAM, and .kabiro/system.json registration",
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
  mode: "declared" | "observed";
  architecture: SystemArchitecture | null;
  runtime: SystemRuntimeSummary;
  findings: SystemTopologyFinding[];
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
  actorTemplatePath?: string | undefined;
  runtime?: Partial<SystemRuntimeSummary> | undefined;
  hasMonitoringHook: boolean;
  repoPaths: readonly string[];
  repoFiles: ReadonlyArray<{ path: string; content: string }>;
  workspaceOverlayPaths?: readonly string[] | undefined;
  releases?: readonly SystemTopologyReleaseSummary[] | undefined;
  observedServices?: readonly ObservedOtelService[] | undefined;
  observedEdges?: readonly ObservedOtelEdge[] | undefined;
  incidents: ReadonlyArray<{
    id: string;
    title: string;
    status: string;
    context: string;
    ticketId: string | null;
    createdAt: string;
  }>;
  mcps: ReadonlyArray<{ id: string; name: string; description: string; connected: boolean }>;
  latestRelease: SystemTopologyReleaseSummary | null;
};

const topDir = (path: string, fallback: string) =>
  path.includes("/") ? `${path.split("/")[0]}/` : fallback;

const ARTIFACT_RULES: ReadonlyArray<
  readonly [RegExp, SystemDeliveryArtifact["kind"], string, ((p: string) => string)?]
> = [
  [/^\.kabiro\/release\.json$/i, "release", "Kabiro Release"],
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
  [/(?:^|\/)wrangler\.(?:toml|jsonc?)$/i, "hosting", "Cloudflare"],
  [/(?:^|\/)vercel\.json$/i, "hosting", "Vercel"],
  [/(?:^|\/)netlify\.toml$/i, "hosting", "Netlify"],
  [/(?:^|\/)fly\.toml$/i, "hosting", "Fly.io"],
  [/(?:^|\/)render\.ya?ml$/i, "hosting", "Render"],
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
      path: rule[3]?.(path) ?? path,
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

export function parseActorTemplateContainers(raw: string | undefined): SystemActorContainer[] {
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as {
      containers?: Array<{
        name?: unknown;
        image?: unknown;
        volumeMounts?: Array<{ name?: unknown; mountPath?: unknown }>;
      }>;
    };
    if (!Array.isArray(parsed.containers)) return [];
    return parsed.containers
      .filter((c) => typeof c?.name === "string" && c.name.trim())
      .slice(0, 12)
      .map((c) => {
        const image = typeof c.image === "string" ? (c.image.split("@")[0] ?? c.image) : "";
        const volumes = Array.isArray(c.volumeMounts)
          ? c.volumeMounts.map((v) => (typeof v?.name === "string" ? v.name : "")).filter(Boolean)
          : [];
        return { name: String(c.name).trim(), image, volumes };
      });
  } catch {
    return [];
  }
}

export function parseSystemJsonSafe(raw: string | undefined): SystemContract | null {
  if (!raw?.trim()) return null;
  try {
    return parseSystemContract(raw);
  } catch {
    return null;
  }
}

export function declaredAppsFromContract(
  contract: SystemContract | null,
  readyChannels: ReadonlySet<string> = new Set(),
): SystemDeclaredApp[] {
  if (!contract) return [];
  return contract.apps.map((app) => {
    const primary = app.id === contract.primaryApp;
    const channel = primary ? "app" : `app-${app.id}`;
    return {
      id: app.id,
      label: app.label,
      port: app.port,
      healthPath: app.healthPath,
      command: app.command.join(" "),
      primary,
      stagingReady: readyChannels.has(channel) || (primary && readyChannels.has("app-app")),
    };
  });
}

function defaultTierForKind(kind: SystemNodeKind): SystemNodeTier {
  if (kind === "app") return "edge";
  if (kind === "service" || kind === "worker") return "compute";
  if (kind === "pipeline" || kind === "release") return "delivery";
  return "data";
}

type TopologyNodeSpec = Omit<
  SystemTopologyNode,
  "metrics" | "recentIncidents" | "health" | "tier" | "evidencePaths"
> &
  Partial<
    Pick<SystemTopologyNode, "health" | "metrics" | "recentIncidents" | "tier" | "evidencePaths">
  >;
export type TopologyGraphBuilder = ReturnType<typeof createTopologyGraphBuilder>;

export function createTopologyGraphBuilder() {
  const nodes = new Map<string, SystemTopologyNode>();
  const edges = new Map<string, SystemTopologyEdge>();
  const envSet = new Set<string>();
  const ensureNode = (spec: TopologyNodeSpec): SystemTopologyNode => {
    const existing = nodes.get(spec.id);
    if (existing) return existing;
    const node: SystemTopologyNode = {
      tier: spec.tier ?? defaultTierForKind(spec.kind),
      health: "unknown",
      evidencePaths: spec.evidencePaths ?? (spec.repoPath ? [spec.repoPath] : []),
      metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null },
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
    if (!existing || (existing.inferred && !inferred))
      edges.set(id, {
        id,
        from,
        to,
        kind,
        ...(label ? { label } : {}),
        ...(inferred ? { inferred: true } : {}),
      });
  };
  return { nodes, edges, envSet, ensureNode, addEdge };
}

const DECLARED_NODE_PREFIX: Record<SystemArchitecture["components"][number]["kind"], string> = {
  app: "service",
  service: "service",
  worker: "service",
  datastore: "datastore",
  external: "external",
  pipeline: "pipeline",
};

export function discoverDeclaredArchitecture(
  builder: TopologyGraphBuilder,
  architecture: SystemArchitecture,
  appsById: ReadonlyMap<string, SystemDeclaredApp>,
  isWorkspaceDraft: boolean,
): void {
  const idMap = new Map<string, string>();
  for (const comp of architecture.components) {
    const nodeId = `${DECLARED_NODE_PREFIX[comp.kind]}:${comp.id}`;
    idMap.set(comp.id, nodeId);
    const linkedApp = comp.appId ? appsById.get(comp.appId) : undefined;
    builder.ensureNode({
      id: nodeId,
      kind: comp.kind,
      tier: comp.tier,
      label: comp.name,
      subtitle: comp.role,
      tech: comp.tech,
      health: linkedApp?.stagingReady ? "healthy" : "unknown",
      source: isWorkspaceDraft ? "workspace" : "declared",
      repoPath: comp.paths[0] ?? ".kabiro/system.json",
      evidencePaths: comp.paths.length > 0 ? [...comp.paths] : [".kabiro/system.json"],
      runtimeAppId: comp.appId,
    });
  }
  for (const conn of architecture.connections) {
    const fromId = idMap.get(conn.from);
    const toId = idMap.get(conn.to);
    if (!fromId || !toId) continue;
    const toKind = builder.nodes.get(toId)?.kind;
    const edgeKind = toKind === "datastore" || toKind === "external" ? "uses" : "calls";
    builder.addEdge(
      fromId,
      toId,
      edgeKind,
      [conn.label, conn.protocol].filter(Boolean).join(" · "),
    );
  }
}

function discoverFallbackRepoServices(
  builder: TopologyGraphBuilder,
  projectName: string,
  clean: readonly string[],
  detectedTech: string | undefined,
  entryFallback: string | undefined,
) {
  const cleanSet = new Set(clean);
  const services = new Map<string, { label: string; repoPath: string; evidencePath: string }>();
  for (const path of clean) {
    const m = /^(apps|services)\/([^/]+)\//.exec(path);
    if (!m?.[1] || !m[2]) continue;
    const key = slugifyTopologyName(m[2]);
    if (!services.has(key)) {
      const repoPath = `${m[1]}/${m[2]}`;
      const pkgFile = `${repoPath}/package.json`;
      services.set(key, {
        label: m[2],
        repoPath,
        evidencePath: cleanSet.has(pkgFile) ? pkgFile : path,
      });
    }
  }
  if (!services.size && clean.length) {
    const entryPath =
      entryFallback ?? (clean.includes("package.json") ? "package.json" : (clean[0] ?? "."));
    services.set(slugifyTopologyName(projectName), {
      label: projectName,
      repoPath: entryPath,
      evidencePath: entryPath,
    });
  }
  for (const [slug, svc] of services) {
    builder.ensureNode({
      id: `service:${slug}`,
      kind: "service",
      tier: "compute",
      label: svc.label,
      subtitle: svc.repoPath,
      tech: detectedTech,
      source: "repo",
      repoPath: svc.repoPath,
      evidencePaths: [svc.evidencePath],
    });
  }
}

function discoverRepoDatastores(
  builder: TopologyGraphBuilder,
  input: SystemTopologyInput,
  clean: readonly string[],
  containers: readonly SystemActorContainer[],
) {
  const tplPath = input.actorTemplatePath || ".kabiro/actor-template.json";
  const tpl = input.repoFiles.find((f) => f.path === tplPath);
  const repoPath = tpl ? tplPath : undefined;
  const containerNames = containers.map((c) => `${c.name} ${c.image}`).join(" ");
  const rules = [
    [
      "datastore:postgres",
      "PostgreSQL",
      "Relational database",
      /postgres/i,
      /postgres|drizzle|migrations/i,
    ],
    ["datastore:redis", "Redis / Cache", "In-memory store", /redis|valkey/i, /redis|valkey/i],
  ] as const;
  for (const [id, label, subtitle, tplRe, pathRe] of rules) {
    const detected =
      tplRe.test(containerNames) ||
      Boolean(tpl?.content && tplRe.test(tpl.content)) ||
      clean.some((p) => pathRe.test(p));
    if (!detected) continue;
    builder.ensureNode({
      id,
      kind: "datastore",
      tier: "data",
      label,
      subtitle,
      source: "repo",
      repoPath,
      evidencePaths: repoPath ? [repoPath] : [],
    });
  }
}

export function discoverRepoServicesAndDatastores(
  builder: TopologyGraphBuilder,
  input: SystemTopologyInput,
  declaredApps: readonly SystemDeclaredApp[],
  containers: readonly SystemActorContainer[],
  isWorkspaceDraft: boolean,
): void {
  const clean = input.repoPaths.filter((p) => !IGNORED_REPO_PATH.test(p));
  const astroConfig = clean.find((p) => /^astro\.config\.[a-z]+$/i.test(p));
  const viteConfig = clean.find((p) => /^vite\.config\.[a-z]+$/i.test(p));
  const detectedTech = astroConfig ? "Astro" : viteConfig ? "Vite" : undefined;

  if (declaredApps.length > 0) {
    for (const app of declaredApps) {
      builder.ensureNode({
        id: `service:${slugifyTopologyName(app.id)}`,
        kind: "app",
        tier: "edge",
        label: app.label,
        subtitle: `:${app.port} · ${app.healthPath}`,
        tech: detectedTech,
        health: app.stagingReady ? "healthy" : "unknown",
        source: isWorkspaceDraft ? "workspace" : "repo",
        repoPath: ".kabiro/system.json",
        evidencePaths: [".kabiro/system.json", ...(astroConfig ? [astroConfig] : [])],
        runtimeAppId: app.id,
      });
    }
  } else {
    discoverFallbackRepoServices(
      builder,
      input.projectName,
      clean,
      detectedTech,
      astroConfig ?? viteConfig,
    );
  }
  discoverRepoDatastores(builder, input, clean, containers);
}

export function discoverMcpNodes(builder: TopologyGraphBuilder, input: SystemTopologyInput): void {
  for (const mcp of input.mcps)
    builder.ensureNode({
      id: `mcp:${mcp.id}`,
      kind: "mcp",
      tier: "data",
      label: mcp.name,
      subtitle: mcp.description || "MCP server",
      health: mcp.connected ? "healthy" : "degraded",
      source: "mcp",
      evidencePaths: [],
    });
}
