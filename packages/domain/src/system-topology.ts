import { IGNORED_REPO_PATH } from "./schema-primitives";
import {
  parseSystemContract,
  type SystemArchitecture,
  type SystemContract,
} from "./system-contract";

export type SystemNodeKind =
  "app" | "service" | "worker" | "datastore" | "external" | "pipeline" | "mcp" | "release";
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

type SystemTopologyIncidentRef = {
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
  tier: "edge" | "compute" | "data" | "delivery";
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

type SystemTopologyReleaseSummary = {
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

type SystemTopologyInput = {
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
    const a: SystemDeliveryArtifact = {
      kind: rule[1],
      tool: rule[2],
      path: rule[3]?.(path) ?? path,
    };
    seen.set(`${a.kind}:${a.tool}:${a.path}`, a);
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

const SYS_JSON = ".kabiro/system.json";
const TPL_JSON = ".kabiro/actor-template.json";
const OPEN_INCIDENTS = new Set(["queued", "diagnosing", "prepared", "blocked"]);
const HEALTH_RANK = { unknown: 0, healthy: 1, degraded: 2, error: 3 } as const;
const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "service";
const isCompute = (k: SystemNodeKind) => k === "app" || k === "service" || k === "worker";
const tierFor = (k: SystemNodeKind): SystemTopologyNode["tier"] =>
  k === "app"
    ? "edge"
    : isCompute(k)
      ? "compute"
      : k === "pipeline" || k === "release"
        ? "delivery"
        : "data";
const escalate = (a: SystemNodeHealth, b: SystemNodeHealth) =>
  HEALTH_RANK[b] > HEALTH_RANK[a] ? b : a;

function recordMetrics(n: SystemTopologyNode, runs: number, errors: number, avgMs: number) {
  n.metrics.runs += runs;
  n.metrics.errors += errors;
  n.metrics.avgDurationMs =
    n.metrics.avgDurationMs === null ? avgMs : Math.round((n.metrics.avgDurationMs + avgMs) / 2);
}

type NodeSpec = Omit<
  SystemTopologyNode,
  "metrics" | "recentIncidents" | "health" | "tier" | "evidencePaths"
> &
  Partial<
    Pick<SystemTopologyNode, "health" | "metrics" | "recentIncidents" | "tier" | "evidencePaths">
  >;

function createGraph() {
  const nodes = new Map<string, SystemTopologyNode>();
  const edges = new Map<string, SystemTopologyEdge>();
  const envSet = new Set<string>();
  const ensure = (spec: NodeSpec) => {
    const cur = nodes.get(spec.id);
    if (cur) return cur;
    const n: SystemTopologyNode = {
      tier: spec.tier ?? tierFor(spec.kind),
      health: "unknown",
      evidencePaths: spec.evidencePaths ?? (spec.repoPath ? [spec.repoPath] : []),
      metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null },
      recentIncidents: [],
      ...spec,
    };
    nodes.set(n.id, n);
    if (n.environment) envSet.add(n.environment);
    return n;
  };
  const ensureOtel = (
    spec: Pick<SystemTopologyNode, "id" | "kind" | "label"> &
      Partial<Pick<SystemTopologyNode, "health" | "environment" | "version">>,
  ) => {
    if (spec.environment) envSet.add(spec.environment);
    return ensure({
      subtitle: "Observed via OTLP",
      health: "healthy",
      source: "otel",
      evidencePaths: [],
      ...spec,
    });
  };
  const edge = (
    from: string,
    to: string,
    kind: SystemTopologyEdge["kind"],
    label?: string,
    inferred = false,
  ) => {
    if (from === to || !nodes.has(from) || !nodes.has(to)) return;
    const id = `${from}->${to}`;
    const cur = edges.get(id);
    if (!cur || (cur.inferred && !inferred))
      edges.set(id, {
        id,
        from,
        to,
        kind,
        ...(label ? { label } : {}),
        ...(inferred ? { inferred: true } : {}),
      });
  };
  const resolveId = (kind: "service" | "datastore", name: string) => {
    const slug = slugify(name);
    const direct = `${kind}:${slug}`;
    if (nodes.has(direct)) return direct;
    const hay = name.toLowerCase();
    return (
      [...nodes.values()].find((n) => {
        if (kind === "service")
          return isCompute(n.kind) && (slugify(n.label) === slug || n.runtimeAppId === slug);
        if (n.kind !== "datastore") return false;
        const nh = `${n.id} ${n.label} ${n.tech ?? ""}`.toLowerCase();
        return (
          slugify(n.label) === slug ||
          ((hay.includes("postgres") || hay === "pg") && nh.includes("postgres")) ||
          (/redis|valkey/.test(hay) && /redis|valkey/.test(nh))
        );
      })?.id ?? direct
    );
  };
  return { nodes, edges, envSet, ensure, ensureOtel, edge, resolveId };
}

function parseOtelIncident(raw: string) {
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    if (p["source"] !== "opentelemetry") return null;
    const out: Partial<
      Pick<
        SystemTopologyIncidentRef,
        "service" | "version" | "environment" | "route" | "error" | "durationMs"
      >
    > = {};
    for (const k of ["service", "version", "environment", "route", "error"] as const)
      if (typeof p[k] === "string") out[k] = p[k];
    if (typeof p["durationMs"] === "number") out.durationMs = p["durationMs"];
    return out;
  } catch {
    return null;
  }
}

type TopologyGraph = ReturnType<typeof createGraph>;

function addDeclaredArchitecture(
  g: TopologyGraph,
  architecture: NonNullable<SystemContract["architecture"]>,
  runtime: SystemRuntimeSummary,
  isDraft: boolean,
) {
  const appsById = new Map(runtime.apps.map((a) => [a.id, a]));
  const idMap = new Map<string, string>();
  for (const c of architecture.components) {
    const id = `${isCompute(c.kind) ? "service" : c.kind}:${c.id}`;
    idMap.set(c.id, id);
    g.ensure({
      id,
      kind: c.kind,
      tier: c.tier,
      label: c.name,
      subtitle: c.role,
      tech: c.tech,
      health: c.appId && appsById.get(c.appId)?.stagingReady ? "healthy" : "unknown",
      source: isDraft ? "workspace" : "declared",
      repoPath: c.paths[0] ?? SYS_JSON,
      evidencePaths: c.paths.length ? [...c.paths] : [SYS_JSON],
      runtimeAppId: c.appId,
    });
  }
  for (const conn of architecture.connections) {
    const [fromId, toId] = [idMap.get(conn.from), idMap.get(conn.to)];
    if (!fromId || !toId) continue;
    const tk = g.nodes.get(toId)?.kind;
    g.edge(
      fromId,
      toId,
      tk === "datastore" || tk === "external" ? "uses" : "calls",
      [conn.label, conn.protocol].filter(Boolean).join(" · "),
    );
  }
}

function addObservedDefaults(
  g: TopologyGraph,
  input: SystemTopologyInput,
  runtime: SystemRuntimeSummary,
  tplPath: string,
  isDraft: boolean,
) {
  if (runtime.apps.length) {
    for (const app of runtime.apps)
      g.ensure({
        id: `service:${slugify(app.id)}`,
        kind: "app",
        label: app.label,
        subtitle: `:${app.port} · ${app.healthPath}`,
        health: app.stagingReady ? "healthy" : "unknown",
        source: isDraft ? "workspace" : "repo",
        repoPath: SYS_JSON,
        runtimeAppId: app.id,
      });
  } else if (input.repoPaths.some((rp) => !IGNORED_REPO_PATH.test(rp))) {
    g.ensure({
      id: `service:${slugify(input.projectName)}`,
      kind: "service",
      label: input.projectName,
      subtitle: "Repository",
      source: "repo",
    });
  }
  const names = runtime.containers.map((c) => `${c.name} ${c.image}`).join(" ");
  for (const [id, label, subtitle, re] of [
    ["datastore:postgres", "PostgreSQL", "Relational database", /postgres/i],
    ["datastore:redis", "Redis / Cache", "In-memory store", /redis|valkey/i],
  ] as const)
    if (names && re.test(names))
      g.ensure({ id, kind: "datastore", label, subtitle, source: "repo", repoPath: tplPath });
}

function applyObservedOtel(g: TopologyGraph, input: SystemTopologyInput): number {
  let productionTraces = 0;
  for (const svc of input.observedServices ?? []) {
    productionTraces += svc.runs;
    const n = g.ensureOtel({
      id: g.resolveId("service", svc.name),
      kind: "service",
      label: svc.name,
      environment: svc.environment,
      version: svc.version,
    });
    recordMetrics(n, svc.runs, svc.errors, svc.avgDurationMs);
    if (svc.version) n.version = svc.version;
    if (svc.environment) n.environment = svc.environment;
    const svcHealth =
      svc.runs > 0 && svc.errors / svc.runs >= 0.15
        ? "error"
        : svc.errors > 0
          ? "degraded"
          : "healthy";
    n.health = escalate(n.health, svcHealth);
  }
  for (const e of input.observedEdges ?? []) {
    const fromId = g.resolveId("service", e.fromService);
    g.ensureOtel({ id: fromId, kind: "service", label: e.fromService });
    const toId = g.resolveId(e.targetKind, e.toTarget);
    const target = g.nodes.get(toId);
    const health = e.errors > 0 ? "degraded" : "healthy";
    if (!target || e.targetKind === "datastore") {
      const n = target ?? g.ensureOtel({ id: toId, kind: e.targetKind, label: e.toTarget, health });
      n.health = escalate(n.health, health);
      recordMetrics(n, e.count, e.errors, e.avgDurationMs);
    }
    const edgeLabel = [e.label || e.kind, e.avgDurationMs > 0 ? `${e.avgDurationMs} ms` : ""]
      .filter(Boolean)
      .join(" · ");
    g.edge(fromId, toId, e.kind, edgeLabel, false);
  }
  return productionTraces;
}

function applyTopologyIncidents(g: TopologyGraph, incidents: SystemTopologyInput["incidents"]) {
  let openIncidents = 0;
  const recentIncidents: SystemTopologyIncidentRef[] = [];
  for (const inc of incidents) {
    const isOpen = OPEN_INCIDENTS.has(inc.status);
    if (isOpen) openIncidents += 1;
    const parsed = parseOtelIncident(inc.context);
    const service = parsed?.service || "app";
    const ref: SystemTopologyIncidentRef = {
      id: inc.id,
      title: inc.title,
      status: inc.status,
      service,
      ...parsed,
      ticketId: inc.ticketId,
      createdAt: inc.createdAt,
    };
    if (recentIncidents.length < 25) recentIncidents.push(ref);
    if (!parsed) continue;
    const n = g.ensureOtel({
      id: g.resolveId("service", service),
      kind: "service",
      label: service,
      health: isOpen ? "error" : "degraded",
      environment: parsed.environment,
      version: parsed.version,
    });
    n.version ||= parsed.version;
    n.environment ||= parsed.environment;
    if (isOpen) {
      n.metrics.openIncidents += 1;
      n.health = "error";
    } else if (n.health === "unknown") n.health = "degraded";
    if (n.recentIncidents.length < 5) n.recentIncidents.push(ref);
  }
  return { openIncidents, recentIncidents };
}

function collectTopologyFindings(
  input: SystemTopologyInput,
  architecture: SystemContract["architecture"] | null,
  runtime: SystemRuntimeSummary,
  tplPath: string,
): SystemTopologyFinding[] {
  const findings: SystemTopologyFinding[] = [];
  if (runtime.stagingState === "failed")
    findings.push({
      id: "staging-failed",
      severity: "warning",
      title: "Staging preview failed to start",
      detail:
        "The latest main-preview Substrate runtime attempt failed. Inspect `.kabiro/system.json`, the ActorTemplate, and app health checks.",
      evidencePaths: [SYS_JSON, tplPath].filter((x) => input.repoPaths.includes(x)),
      actionPrompt:
        "Inspect why the Staging / main-preview runtime failed to start. Check `.kabiro/system.json`, the ActorTemplate, startup commands, ports, and health check endpoint, fix the root cause, and verify with checks.",
    });
  const otelPath = architecture?.components.find((c) => c.kind === "pipeline")?.paths[0];
  if (otelPath && !input.hasMonitoringHook)
    findings.push({
      id: "otel-hook-unconnected",
      severity: "info",
      title: "OpenTelemetry exporter exists but no Signals endpoint is connected",
      detail: `Telemetry code is already present in \`${otelPath}\`. Create an OTLP endpoint in the Signals tab and set \`OTEL_EXPORTER_OTLP_ENDPOINT\` in deployment environments to receive live versions and errors.`,
      evidencePaths: [otelPath],
      actionPrompt: `Review \`${otelPath}\` and verify that \`OTEL_EXPORTER_OTLP_ENDPOINT\`, \`OTEL_SERVICE_NAME\`, \`APP_VERSION\`, and \`NODE_ENV\` are wired cleanly for Kabiro's OTLP/HTTP JSON receiver.`,
    });
  return findings;
}

function buildRuntimeSummary(
  input: SystemTopologyInput,
  contract: SystemContract | null,
  tplPath: string,
): SystemRuntimeSummary {
  const p = input.runtime;
  return {
    stagingState: p?.stagingState ?? "none",
    stagingRevision: p?.stagingRevision ?? null,
    activeWorkspaces: p?.activeWorkspaces ?? 0,
    apps: p?.apps?.length ? [...p.apps] : declaredAppsFromContract(contract),
    containers: p?.containers?.length
      ? [...p.containers]
      : parseActorTemplateContainers(input.repoFiles.find((f) => f.path === tplPath)?.content),
    environments: p?.environments ? [...p.environments] : [],
  };
}

function attachReleaseAndInferredEdges(
  g: TopologyGraph,
  input: SystemTopologyInput,
  architecture: SystemContract["architecture"] | null,
) {
  const baseNodes = [...g.nodes.values()];
  const computeNodes = baseNodes.filter((n) => isCompute(n.kind));
  if (input.latestRelease) {
    const r = input.latestRelease;
    const rid = `release:${r.version}`;
    g.ensure({
      id: rid,
      kind: "release",
      label: `v${r.version}`,
      subtitle: `${r.commitSha.slice(0, 7)} · ${r.artifactCount} artifact(s)`,
      health: "healthy",
      source: "release",
      version: `v${r.version}`,
      evidencePaths: input.repoPaths.includes(".kabiro/release.json")
        ? [".kabiro/release.json"]
        : [],
    });
    for (const svc of computeNodes.slice(0, 4)) g.edge(rid, svc.id, "ships", "release", true);
  }
  if (computeNodes[0] && !architecture) {
    const incoming = new Set([...g.edges.values()].map((e) => e.to));
    for (const n of baseNodes)
      if (n.kind === "datastore" && !incoming.has(n.id))
        g.edge(computeNodes[0].id, n.id, "uses", "inferred", true);
  }
}

export function synthesizeSystemTopology(input: SystemTopologyInput): SystemTopologySnapshot {
  const g = createGraph();
  const tplPath = input.actorTemplatePath || TPL_JSON;
  const contract = parseSystemJsonSafe(input.repoFiles.find((f) => f.path === SYS_JSON)?.content);
  const architecture = contract?.architecture ?? null;
  const overlayPaths = [...new Set(input.workspaceOverlayPaths ?? [])];
  const runtime = buildRuntimeSummary(input, contract, tplPath);
  const isDraft = overlayPaths.includes(SYS_JSON);
  if (architecture) addDeclaredArchitecture(g, architecture, runtime, isDraft);
  else addObservedDefaults(g, input, runtime, tplPath, isDraft);

  for (const mcp of input.mcps)
    g.ensure({
      id: `mcp:${mcp.id}`,
      kind: "mcp",
      label: mcp.name,
      subtitle: mcp.description || "MCP server",
      health: mcp.connected ? "healthy" : "degraded",
      source: "mcp",
    });

  const productionTraces = applyObservedOtel(g, input);
  const { openIncidents, recentIncidents } = applyTopologyIncidents(g, input.incidents);
  attachReleaseAndInferredEdges(g, input, architecture);

  const nodes = [...g.nodes.values()];
  const releases = input.releases
    ? [...input.releases]
    : input.latestRelease
      ? [input.latestRelease]
      : [];
  return {
    projectId: input.projectId,
    mode: architecture ? "declared" : "observed",
    architecture,
    runtime,
    findings: collectTopologyFindings(input, architecture, runtime, tplPath),
    hasMonitoringHook: input.hasMonitoringHook,
    environments: [...g.envSet].sort(),
    latestRelease: input.latestRelease,
    releases,
    observedServices: [...(input.observedServices ?? [])],
    deliveryArtifacts: detectRepoDeliveryArtifacts(input.repoPaths),
    recentIncidents,
    workspaceOverlayPaths: overlayPaths,
    nodes,
    edges: [...g.edges.values()],
    summary: {
      totalNodes: nodes.length,
      healthyNodes: nodes.filter((n) => n.health === "healthy").length,
      issueNodes: nodes.filter((n) => n.health === "error" || n.health === "degraded").length,
      openIncidents,
      productionTraces,
    },
  };
}
