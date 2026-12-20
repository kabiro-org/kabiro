import { IGNORED_REPO_PATH } from "./schema-primitives";
import {
  parseSystemContract,
  type SystemArchitecture,
  type SystemContract,
} from "./system-contract";

export type SystemNodeKind =
  "app" | "service" | "worker" | "datastore" | "external" | "pipeline" | "mcp" | "release";
type SystemNodeTier = "edge" | "compute" | "data" | "delivery";
export type SystemNodeHealth = "healthy" | "degraded" | "error" | "unknown";

type SystemDeclaredApp = {
  id: string;
  label: string;
  port: number;
  healthPath: string;
  command: string;
  primary: boolean;
  stagingReady: boolean;
};
type SystemActorContainer = { name: string; image: string; volumes: string[] };

export type SystemRuntimeSummary = {
  stagingState: "ready" | "starting" | "paused" | "stopped" | "failed" | "none";
  stagingRevision: string | null;
  activeWorkspaces: number;
  apps: SystemDeclaredApp[];
  containers: SystemActorContainer[];
  environments: Array<{
    name: "development" | "main-preview";
    variableCount: number;
    configured: boolean;
  }>;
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
  createdAt: string;
  environment?: string | undefined;
  version?: string | undefined;
  route?: string | undefined;
  durationMs?: number | undefined;
  error?: string | undefined;
  ticketId?: string | null | undefined;
};

export type SystemTopologyNode = {
  id: string;
  kind: SystemNodeKind;
  tier: SystemNodeTier;
  label: string;
  health: SystemNodeHealth;
  source: "declared" | "repo" | "workspace" | "otel" | "release" | "mcp";
  subtitle?: string | undefined;
  tech?: string | undefined;
  environment?: string | undefined;
  version?: string | undefined;
  repoPath?: string | undefined;
  runtimeAppId?: string | undefined;
  evidencePaths: string[];
  metrics: { runs: number; errors: number; openIncidents: number; avgDurationMs: number | null };
  recentIncidents: SystemTopologyIncidentRef[];
};

export type SystemTopologyEdge = {
  id: string;
  from: string;
  to: string;
  kind: "serves" | "calls" | "uses" | "ships";
  label?: string | undefined;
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
export type ObservedOtelService = {
  name: string;
  runs: number;
  errors: number;
  avgDurationMs: number;
  lastSeenAt: string;
  version?: string | undefined;
  environment?: string | undefined;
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

export const SYSTEM_COMPONENT_CATALOG: readonly SystemComponentCatalogItem[] = (
  [
    [
      "web-service",
      "service",
      "Web Service / API",
      "HTTP service or container with health checks & OTLP",
      "a stateless Web Service / HTTP API with health checks, Dockerfile, local .kabiro/actor-template.json wiring, and .kabiro/system.json registration",
    ],
    [
      "worker",
      "worker",
      "Background Worker / Job",
      "Async job consumer or scheduled task runner",
      "a background worker or async job consumer with graceful shutdown and .kabiro/system.json registration",
    ],
    [
      "postgres",
      "datastore",
      "PostgreSQL Database",
      "Relational database with migrations & DATABASE_URL wiring",
      "PostgreSQL persistence wired via DATABASE_URL with local .kabiro/actor-template.json support, migrations, and .kabiro/system.json registration",
    ],
    [
      "redis-queue",
      "datastore",
      "Redis / Queue",
      "In-memory cache or message queue",
      "a Redis / Valkey cache or queue wired cleanly via REDIS_URL into consuming services and registered in .kabiro/system.json",
    ],
    [
      "object-storage",
      "datastore",
      "Object Storage Bucket",
      "Private S3/GCS/R2 bucket with least-privilege access",
      "private object storage integration (S3 / GCS / R2) with encryption at rest, least-privilege IAM, and .kabiro/system.json registration",
    ],
  ] as const
).map(([id, kind, label, description, promptHint]) => ({
  id,
  kind,
  label,
  description,
  promptHint,
}));

const topDir = (p: string) => (p.includes("/") ? `${p.split("/")[0]}/` : p);
const prefixOrTop = (prefix: string) => (p: string) =>
  p.toLowerCase().startsWith(prefix) ? prefix : topDir(p);

export const ARTIFACT_RULES: ReadonlyArray<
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
  [/^terraform\/|\.tf$/i, "iac", "Terraform / OpenTofu", prefixOrTop("terraform/")],
  [/(?:^|\/)Pulumi\.ya?ml$|^pulumi\//i, "iac", "Pulumi", prefixOrTop("pulumi/")],
  [/^(?:k8s|kubernetes)\//i, "iac", "Kubernetes", topDir],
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
    const { containers } = JSON.parse(raw) as {
      containers?: Array<{
        name?: unknown;
        image?: unknown;
        volumeMounts?: Array<{ name?: unknown }>;
      }>;
    };
    if (!Array.isArray(containers)) return [];
    return containers
      .filter((c) => typeof c?.name === "string" && c.name.trim())
      .slice(0, 12)
      .map((c) => ({
        name: String(c.name).trim(),
        image: typeof c.image === "string" ? (c.image.split("@")[0] ?? c.image) : "",
        volumes: Array.isArray(c.volumeMounts)
          ? c.volumeMounts.map((v) => (typeof v?.name === "string" ? v.name : "")).filter(Boolean)
          : [],
      }));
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
    return {
      id: app.id,
      label: app.label,
      port: app.port,
      healthPath: app.healthPath,
      command: app.command.join(" "),
      primary,
      stagingReady:
        readyChannels.has(primary ? "app" : `app-${app.id}`) ||
        (primary && readyChannels.has("app-app")),
    };
  });
}
