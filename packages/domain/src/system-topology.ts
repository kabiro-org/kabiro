import { IGNORED_REPO_PATH } from "./schema-primitives";
import {
  parseSystemContract,
  type SystemArchitecture,
  type SystemContract,
} from "./system-contract";

export type SystemNodeKind =
  "app" | "service" | "worker" | "datastore" | "external" | "pipeline" | "mcp";
export type SystemNodeHealth = "healthy" | "degraded" | "error" | "unknown";

export type SystemDeliveryArtifact = {
  kind: "iac" | "ci" | "container" | "compose" | "hosting" | "release";
  tool: string;
  path: string;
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

type SystemTopologyIncidentRef = {
  id: string;
  title: string;
  status: string;
  service: string;
  createdAt: string;
  environment?: string | undefined;
  version?: string | undefined;
  route?: string | undefined;
  ticketId?: string | null | undefined;
};

export type SystemTopologyNode = {
  id: string;
  kind: SystemNodeKind;
  tier: "edge" | "compute" | "data" | "delivery";
  label: string;
  health: SystemNodeHealth;
  source: "declared" | "repo" | "otel" | "mcp";
  subtitle?: string | undefined;
  tech?: string | undefined;
  environment?: string | undefined;
  version?: string | undefined;
  evidencePaths: string[];
  metrics: { runs: number; errors: number; openIncidents: number; avgDurationMs: number | null };
  recentIncidents: SystemTopologyIncidentRef[];
};

type SystemTopologyEdge = {
  id: string;
  from: string;
  to: string;
  kind: "serves" | "calls" | "uses";
  label?: string | undefined;
};

type SystemTopologyReleaseSummary = {
  id: string;
  version: string;
  commitSha: string;
  publishedAt: string;
  artifactCount: number;
};

export type SystemTopologySnapshot = {
  projectId: string;
  mode: "declared" | "observed";
  architecture: SystemArchitecture | null;
  latestRelease: SystemTopologyReleaseSummary | null;
  releases: SystemTopologyReleaseSummary[];
  observedServices: ObservedOtelService[];
  deliveryArtifacts: SystemDeliveryArtifact[];
  recentIncidents: SystemTopologyIncidentRef[];
  nodes: SystemTopologyNode[];
  edges: SystemTopologyEdge[];
  summary: { openIncidents: number };
};

type SystemTopologyInput = {
  projectId: string;
  projectName: string;
  contract?: SystemContract | null | undefined;
  repoPaths: readonly string[];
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
};

const topDir = (p: string) => (p.includes("/") ? `${p.split("/")[0]}/` : p);
const prefixOrTop = (prefix: string) => (p: string) =>
  p.toLowerCase().startsWith(prefix) ? prefix : topDir(p);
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
      const d = p.includes("/") ? `${p.slice(0, p.lastIndexOf("/"))}/` : "helm/";
      return d.startsWith("helm/") ? "helm/" : d;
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

export function parseSystemJsonSafe(raw: string | undefined): SystemContract | null {
  try {
    return raw?.trim() ? parseSystemContract(raw) : null;
  } catch {
    return null;
  }
}

const SYS_JSON = ".kabiro/system.json";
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
  k === "app" ? "edge" : isCompute(k) ? "compute" : k === "pipeline" ? "delivery" : "data";
const escalate = (a: SystemNodeHealth, b: SystemNodeHealth) =>
  HEALTH_RANK[b] > HEALTH_RANK[a] ? b : a;
const addMetrics = (
  n: SystemTopologyNode,
  runs: number,
  errors: number,
  avgMs: number | null | undefined,
) => {
  n.metrics.runs += runs;
  n.metrics.errors += errors;
  if (typeof avgMs === "number" && Number.isFinite(avgMs) && avgMs > 0) {
    n.metrics.avgDurationMs =
      n.metrics.avgDurationMs === null ? avgMs : Math.round((n.metrics.avgDurationMs + avgMs) / 2);
  }
};

type GraphCtx = {
  nodes: Map<string, SystemTopologyNode>;
  edges: Map<string, SystemTopologyEdge>;
  ensure: (
    spec: Omit<
      SystemTopologyNode,
      "metrics" | "recentIncidents" | "health" | "tier" | "evidencePaths"
    > &
      Partial<Pick<SystemTopologyNode, "health" | "tier" | "evidencePaths">>,
  ) => SystemTopologyNode;
  addEdge: (from: string, to: string, kind: SystemTopologyEdge["kind"], label?: string) => void;
  resolveId: (kind: "service" | "datastore", name: string) => string;
};

function addContractOrRepoNodes(g: GraphCtx, input: SystemTopologyInput) {
  const architecture = input.contract?.architecture ?? null;
  if (architecture) {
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
        source: "declared",
        evidencePaths: c.paths.length ? [...c.paths] : [SYS_JSON],
      });
    }
    for (const conn of architecture.connections) {
      const [fromId, toId] = [idMap.get(conn.from), idMap.get(conn.to)];
      if (!fromId || !toId) continue;
      const tk = g.nodes.get(toId)?.kind;
      g.addEdge(
        fromId,
        toId,
        tk === "datastore" || tk === "external" ? "uses" : "calls",
        [conn.label, conn.protocol].filter(Boolean).join(" · "),
      );
    }
  } else if (input.contract?.apps.length) {
    for (const app of input.contract.apps)
      g.ensure({
        id: `service:${slugify(app.id)}`,
        kind: "app",
        label: app.label,
        subtitle: `:${app.port} · ${app.healthPath}`,
        source: "repo",
        evidencePaths: [SYS_JSON],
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
}

function applyOtelObservations(g: GraphCtx, input: SystemTopologyInput) {
  for (const svc of input.observedServices ?? []) {
    const n = g.ensure({
      id: g.resolveId("service", svc.name),
      kind: "service",
      label: svc.name,
      subtitle: "Observed via OTLP",
      health: "healthy",
      source: "otel",
      environment: svc.environment,
      version: svc.version,
    });
    addMetrics(n, svc.runs, svc.errors, svc.avgDurationMs);
    if (svc.version) n.version = svc.version;
    if (svc.environment) n.environment = svc.environment;
    n.health = escalate(
      n.health,
      svc.runs > 0 && svc.errors / svc.runs >= 0.15
        ? "error"
        : svc.errors > 0
          ? "degraded"
          : "healthy",
    );
  }
  for (const e of input.observedEdges ?? []) {
    const fromId = g.resolveId("service", e.fromService);
    g.ensure({
      id: fromId,
      kind: "service",
      label: e.fromService,
      subtitle: "Observed via OTLP",
      health: "healthy",
      source: "otel",
    });
    const toId = g.resolveId(e.targetKind, e.toTarget);
    const health = e.errors > 0 ? "degraded" : "healthy";
    const target = g.nodes.get(toId);
    if (!target || e.targetKind === "datastore") {
      const n =
        target ??
        g.ensure({
          id: toId,
          kind: e.targetKind,
          label: e.toTarget,
          subtitle: "Observed via OTLP",
          health,
          source: "otel",
        });
      n.health = escalate(n.health, health);
      addMetrics(n, e.count, e.errors, e.avgDurationMs);
    }
    g.addEdge(
      fromId,
      toId,
      e.kind,
      [e.label || e.kind, e.avgDurationMs > 0 ? `${e.avgDurationMs} ms` : ""]
        .filter(Boolean)
        .join(" · "),
    );
  }
}

function parseIncidentContext(rawContext: string) {
  try {
    const raw = JSON.parse(rawContext) as Record<string, unknown>;
    if (raw["source"] !== "opentelemetry") return null;
    return {
      ...(typeof raw["service"] === "string" ? { service: raw["service"] } : {}),
      ...(typeof raw["version"] === "string" ? { version: raw["version"] } : {}),
      ...(typeof raw["environment"] === "string" ? { environment: raw["environment"] } : {}),
      ...(typeof raw["route"] === "string" ? { route: raw["route"] } : {}),
    };
  } catch {
    return null;
  }
}

function applyIncidents(g: GraphCtx, incidents: SystemTopologyInput["incidents"]) {
  let openIncidents = 0;
  const recentIncidents: SystemTopologyIncidentRef[] = [];
  for (const inc of incidents) {
    const isOpen = OPEN_INCIDENTS.has(inc.status);
    if (isOpen) openIncidents += 1;
    const parsed = parseIncidentContext(inc.context);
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
    const n = g.ensure({
      id: g.resolveId("service", service),
      kind: "service",
      label: service,
      subtitle: "Observed via OTLP",
      health: isOpen ? "error" : "degraded",
      source: "otel",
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

export function synthesizeSystemTopology(input: SystemTopologyInput): SystemTopologySnapshot {
  const nodes = new Map<string, SystemTopologyNode>();
  const edges = new Map<string, SystemTopologyEdge>();
  const architecture = input.contract?.architecture ?? null;
  const g: GraphCtx = {
    nodes,
    edges,
    ensure: (spec) => {
      const cur = nodes.get(spec.id);
      if (cur) return cur;
      const n: SystemTopologyNode = {
        tier: spec.tier ?? tierFor(spec.kind),
        health: "unknown",
        evidencePaths: spec.evidencePaths ?? [],
        metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null },
        recentIncidents: [],
        ...spec,
      };
      nodes.set(n.id, n);
      return n;
    },
    addEdge: (from, to, kind, label) => {
      if (from !== to && nodes.has(from) && nodes.has(to))
        edges.set(`${from}->${to}`, {
          id: `${from}->${to}`,
          from,
          to,
          kind,
          ...(label ? { label } : {}),
        });
    },
    resolveId: (kind, name) => {
      const slug = slugify(name);
      const direct = `${kind}:${slug}`;
      if (nodes.has(direct)) return direct;
      const hay = name.toLowerCase();
      return (
        [...nodes.values()].find((n) =>
          kind === "service"
            ? isCompute(n.kind) && slugify(n.label) === slug
            : n.kind === "datastore" &&
              (slugify(n.label) === slug ||
                `${n.id} ${n.label} ${n.tech ?? ""}`.toLowerCase().includes(hay)),
        )?.id ?? direct
      );
    },
  };

  addContractOrRepoNodes(g, input);
  for (const mcp of input.mcps)
    g.ensure({
      id: `mcp:${mcp.id}`,
      kind: "mcp",
      label: mcp.name,
      subtitle: mcp.description || "MCP server",
      health: mcp.connected ? "healthy" : "degraded",
      source: "mcp",
    });
  applyOtelObservations(g, input);
  const { openIncidents, recentIncidents } = applyIncidents(g, input.incidents);

  const releases = [...(input.releases ?? [])];
  return {
    projectId: input.projectId,
    mode: architecture ? "declared" : "observed",
    architecture,
    latestRelease: releases[0] ?? null,
    releases,
    observedServices: [...(input.observedServices ?? [])],
    deliveryArtifacts: detectRepoDeliveryArtifacts(input.repoPaths),
    recentIncidents,
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    summary: { openIncidents },
  };
}
