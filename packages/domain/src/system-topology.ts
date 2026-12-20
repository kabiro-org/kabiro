import { IGNORED_REPO_PATH } from "./schema-primitives";
import type { SystemArchitecture, SystemContract } from "./system-contract";
import {
  declaredAppsFromContract,
  detectRepoDeliveryArtifacts,
  type ObservedOtelEdge,
  type ObservedOtelService,
  parseActorTemplateContainers,
  parseSystemJsonSafe,
  type SystemNodeKind,
  type SystemRuntimeSummary,
  type SystemTopologyEdge,
  type SystemTopologyFinding,
  type SystemTopologyIncidentRef,
  type SystemTopologyNode,
  type SystemTopologyReleaseSummary,
  type SystemTopologySnapshot,
} from "./system-topology-discovery";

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

type NodeSpec = Omit<
  SystemTopologyNode,
  "metrics" | "recentIncidents" | "health" | "tier" | "evidencePaths"
> &
  Partial<
    Pick<SystemTopologyNode, "health" | "metrics" | "recentIncidents" | "tier" | "evidencePaths">
  >;

const SYS_JSON = ".kabiro/system.json";
const TPL_JSON = ".kabiro/actor-template.json";
const OPEN_INCIDENTS = new Set(["queued", "diagnosing", "prepared", "blocked"]);
const HEALTH_RANK = { unknown: 0, healthy: 1, degraded: 2, error: 3 } as const;
const DATASTORE_RULES = [
  ["datastore:postgres", "PostgreSQL", "Relational database", /postgres/i],
  ["datastore:redis", "Redis / Cache", "In-memory store", /redis|valkey/i],
] as const;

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
const escalate = (cur: SystemTopologyNode["health"], next: SystemTopologyNode["health"]) =>
  HEALTH_RANK[next] > HEALTH_RANK[cur] ? next : cur;

function recordMetrics(node: SystemTopologyNode, runs: number, errors: number, avgMs: number) {
  node.metrics.runs += runs;
  node.metrics.errors += errors;
  node.metrics.avgDurationMs =
    node.metrics.avgDurationMs === null
      ? avgMs
      : Math.round((node.metrics.avgDurationMs + avgMs) / 2);
}

function createGraph() {
  const nodes = new Map<string, SystemTopologyNode>();
  const edges = new Map<string, SystemTopologyEdge>();
  const envSet = new Set<string>();
  const ensure = (spec: NodeSpec): SystemTopologyNode => {
    const existing = nodes.get(spec.id);
    if (existing) return existing;
    const node: SystemTopologyNode = {
      tier: spec.tier ?? tierFor(spec.kind),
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
  const ensureOtel = (
    spec: Pick<SystemTopologyNode, "id" | "kind" | "label"> &
      Partial<Pick<SystemTopologyNode, "health" | "environment" | "version" | "metrics">>,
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
  return { nodes, edges, envSet, ensure, ensureOtel, edge };
}
type Graph = ReturnType<typeof createGraph>;

const resolveServiceId = (g: Graph, name: string): string => {
  const slug = slugify(name);
  const direct = `service:${slug}`;
  if (g.nodes.has(direct)) return direct;
  return (
    [...g.nodes.values()].find(
      (n) => isCompute(n.kind) && (slugify(n.label) === slug || n.runtimeAppId === slug),
    )?.id ?? direct
  );
};

const resolveDatastoreId = (g: Graph, target: string): string => {
  const slug = slugify(target);
  const direct = `datastore:${slug}`;
  if (g.nodes.has(direct)) return direct;
  const hay = target.toLowerCase();
  const isPg = hay.includes("postgres") || hay === "pg";
  const isRedis = /redis|valkey/.test(hay);
  return (
    [...g.nodes.values()].find((n) => {
      if (n.kind !== "datastore") return false;
      const nh = `${n.id} ${n.label} ${n.tech ?? ""}`.toLowerCase();
      return (
        slugify(n.label) === slug ||
        (isPg && nh.includes("postgres")) ||
        (isRedis && /redis|valkey/.test(nh))
      );
    })?.id ?? direct
  );
};

function addDeclaredArchitecture(
  g: Graph,
  architecture: SystemArchitecture,
  runtime: SystemRuntimeSummary,
  isDraft: boolean,
) {
  const appsById = new Map(runtime.apps.map((a) => [a.id, a]));
  const idMap = new Map<string, string>();
  for (const comp of architecture.components) {
    const id = `${isCompute(comp.kind) ? "service" : comp.kind}:${comp.id}`;
    idMap.set(comp.id, id);
    g.ensure({
      id,
      kind: comp.kind,
      tier: comp.tier,
      label: comp.name,
      subtitle: comp.role,
      tech: comp.tech,
      health: comp.appId && appsById.get(comp.appId)?.stagingReady ? "healthy" : "unknown",
      source: isDraft ? "workspace" : "declared",
      repoPath: comp.paths[0] ?? SYS_JSON,
      evidencePaths: comp.paths.length > 0 ? [...comp.paths] : [SYS_JSON],
      runtimeAppId: comp.appId,
    });
  }
  for (const conn of architecture.connections) {
    const [fromId, toId] = [idMap.get(conn.from), idMap.get(conn.to)];
    if (!fromId || !toId) continue;
    const toKind = g.nodes.get(toId)?.kind;
    g.edge(
      fromId,
      toId,
      toKind === "datastore" || toKind === "external" ? "uses" : "calls",
      [conn.label, conn.protocol].filter(Boolean).join(" · "),
    );
  }
}

function addObservedRepoNodes(
  g: Graph,
  input: SystemTopologyInput,
  runtime: SystemRuntimeSummary,
  isDraft: boolean,
) {
  if (runtime.apps.length > 0) {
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
  } else if (input.repoPaths.some((p) => !IGNORED_REPO_PATH.test(p))) {
    g.ensure({
      id: `service:${slugify(input.projectName)}`,
      kind: "service",
      label: input.projectName,
      subtitle: "Repository",
      source: "repo",
    });
  }
  if (!runtime.containers.length) return;
  const names = runtime.containers.map((c) => `${c.name} ${c.image}`).join(" ");
  const tplPath = input.actorTemplatePath || TPL_JSON;
  for (const [id, label, subtitle, re] of DATASTORE_RULES)
    if (re.test(names))
      g.ensure({ id, kind: "datastore", label, subtitle, source: "repo", repoPath: tplPath });
}

function overlayObserved(
  g: Graph,
  services: readonly ObservedOtelService[],
  edges: readonly ObservedOtelEdge[],
): number {
  let runs = 0;
  for (const svc of services) {
    runs += svc.runs;
    const node = g.ensureOtel({
      id: resolveServiceId(g, svc.name),
      kind: "service",
      label: svc.name,
      environment: svc.environment,
      version: svc.version,
    });
    recordMetrics(node, svc.runs, svc.errors, svc.avgDurationMs);
    if (svc.version) node.version = svc.version;
    if (svc.environment) node.environment = svc.environment;
    node.health = escalate(
      node.health,
      svc.runs > 0 && svc.errors / svc.runs >= 0.15
        ? "error"
        : svc.errors > 0
          ? "degraded"
          : "healthy",
    );
  }
  for (const e of edges) {
    const fromId = resolveServiceId(g, e.fromService);
    g.ensureOtel({ id: fromId, kind: "service", label: e.fromService });
    const toId =
      e.targetKind === "datastore"
        ? resolveDatastoreId(g, e.toTarget)
        : resolveServiceId(g, e.toTarget);
    const target = g.nodes.get(toId);
    const health = e.errors > 0 ? "degraded" : "healthy";
    if (!target || e.targetKind === "datastore") {
      const node =
        target ?? g.ensureOtel({ id: toId, kind: e.targetKind, label: e.toTarget, health });
      node.health = escalate(node.health, health);
      recordMetrics(node, e.count, e.errors, e.avgDurationMs);
    }
    g.edge(
      fromId,
      toId,
      e.kind,
      [e.label || e.kind, e.avgDurationMs > 0 ? `${e.avgDurationMs} ms` : ""]
        .filter(Boolean)
        .join(" · "),
      false,
    );
  }
  return runs;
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

function overlayIncidents(g: Graph, incidents: SystemTopologyInput["incidents"]) {
  let totalOpenIncidents = 0;
  const recentIncidents: SystemTopologyIncidentRef[] = [];
  for (const inc of incidents) {
    const isOpen = OPEN_INCIDENTS.has(inc.status);
    if (isOpen) totalOpenIncidents += 1;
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
    const node = g.ensureOtel({
      id: resolveServiceId(g, service),
      kind: "service",
      label: service,
      health: isOpen ? "error" : "degraded",
      environment: parsed.environment,
      version: parsed.version,
    });
    node.version ||= parsed.version;
    node.environment ||= parsed.environment;
    if (isOpen) {
      node.metrics.openIncidents += 1;
      node.health = "error";
    } else if (node.health === "unknown") node.health = "degraded";
    if (node.recentIncidents.length < 5) node.recentIncidents.push(ref);
  }
  return { totalOpenIncidents, recentIncidents };
}

function buildFindings(
  input: SystemTopologyInput,
  runtime: SystemRuntimeSummary,
  architecture: SystemTopologySnapshot["architecture"],
): SystemTopologyFinding[] {
  const out: SystemTopologyFinding[] = [];
  if (runtime.stagingState === "failed")
    out.push({
      id: "staging-failed",
      severity: "warning",
      title: "Staging preview failed to start",
      detail:
        "The latest main-preview Substrate runtime attempt failed. Inspect `.kabiro/system.json`, the ActorTemplate, and app health checks.",
      evidencePaths: [SYS_JSON, input.actorTemplatePath || TPL_JSON].filter((p) =>
        input.repoPaths.includes(p),
      ),
      actionPrompt:
        "Inspect why the Staging / main-preview runtime failed to start. Check `.kabiro/system.json`, the ActorTemplate, startup commands, ports, and health check endpoint, fix the root cause, and verify with checks.",
    });
  const otelPath = architecture?.components.find((c) => c.kind === "pipeline")?.paths[0];
  if (otelPath && !input.hasMonitoringHook)
    out.push({
      id: "otel-hook-unconnected",
      severity: "info",
      title: "OpenTelemetry exporter exists but no Signals endpoint is connected",
      detail: `Telemetry code is already present in \`${otelPath}\`. Create an OTLP endpoint in the Signals tab and set \`OTEL_EXPORTER_OTLP_ENDPOINT\` in deployment environments to receive live versions and errors.`,
      evidencePaths: [otelPath],
      actionPrompt: `Review \`${otelPath}\` and verify that \`OTEL_EXPORTER_OTLP_ENDPOINT\`, \`OTEL_SERVICE_NAME\`, \`APP_VERSION\`, and \`NODE_ENV\` are wired cleanly for Kabiro's OTLP/HTTP JSON receiver.`,
    });
  return out;
}

function wireReleaseAndInferredEdges(
  g: Graph,
  input: SystemTopologyInput,
  hasArchitecture: boolean,
) {
  const nodes = [...g.nodes.values()];
  const computeNodes = nodes.filter((n) => isCompute(n.kind));
  if (input.latestRelease) {
    const rel = input.latestRelease;
    const releaseId = `release:${rel.version}`;
    g.ensure({
      id: releaseId,
      kind: "release",
      label: `v${rel.version}`,
      subtitle: `${rel.commitSha.slice(0, 7)} · ${rel.artifactCount} artifact(s)`,
      health: "healthy",
      source: "release",
      version: `v${rel.version}`,
      evidencePaths: input.repoPaths.includes(".kabiro/release.json")
        ? [".kabiro/release.json"]
        : [],
    });
    for (const svc of computeNodes.slice(0, 4)) g.edge(releaseId, svc.id, "ships", "release", true);
  }
  const primaryId = computeNodes[0]?.id;
  if (!primaryId || hasArchitecture) return;
  const incoming = new Set([...g.edges.values()].map((e) => e.to));
  for (const node of nodes)
    if (node.kind === "datastore" && !incoming.has(node.id))
      g.edge(primaryId, node.id, "uses", "inferred", true);
}

export function synthesizeSystemTopology(input: SystemTopologyInput): SystemTopologySnapshot {
  const g = createGraph();
  const tplPath = input.actorTemplatePath || TPL_JSON;
  const contract: SystemContract | null = parseSystemJsonSafe(
    input.repoFiles.find((f) => f.path === SYS_JSON)?.content,
  );
  const architecture = contract?.architecture ?? null;
  const overlayPaths = [...new Set(input.workspaceOverlayPaths ?? [])];
  const provided = input.runtime;
  const runtime: SystemRuntimeSummary = {
    stagingState: provided?.stagingState ?? "none",
    stagingRevision: provided?.stagingRevision ?? null,
    activeWorkspaces: provided?.activeWorkspaces ?? 0,
    apps: provided?.apps?.length ? [...provided.apps] : declaredAppsFromContract(contract),
    containers: provided?.containers?.length
      ? [...provided.containers]
      : parseActorTemplateContainers(input.repoFiles.find((f) => f.path === tplPath)?.content),
    environments: provided?.environments ? [...provided.environments] : [],
  };
  const isDraft = overlayPaths.includes(SYS_JSON);

  if (architecture) addDeclaredArchitecture(g, architecture, runtime, isDraft);
  else addObservedRepoNodes(g, input, runtime, isDraft);
  for (const mcp of input.mcps)
    g.ensure({
      id: `mcp:${mcp.id}`,
      kind: "mcp",
      label: mcp.name,
      subtitle: mcp.description || "MCP server",
      health: mcp.connected ? "healthy" : "degraded",
      source: "mcp",
    });

  const observedSpanRuns = overlayObserved(
    g,
    input.observedServices ?? [],
    input.observedEdges ?? [],
  );
  const { totalOpenIncidents, recentIncidents } = overlayIncidents(g, input.incidents);
  wireReleaseAndInferredEdges(g, input, Boolean(architecture));

  const nodes = [...g.nodes.values()];
  return {
    projectId: input.projectId,
    mode: architecture ? "declared" : "observed",
    architecture,
    runtime,
    findings: buildFindings(input, runtime, architecture),
    hasMonitoringHook: input.hasMonitoringHook,
    environments: [...g.envSet].sort(),
    latestRelease: input.latestRelease,
    releases: input.releases
      ? [...input.releases]
      : input.latestRelease
        ? [input.latestRelease]
        : [],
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
      openIncidents: totalOpenIncidents,
      productionTraces: observedSpanRuns,
    },
  };
}
