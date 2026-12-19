import type { SystemContract } from "./system-contract";
import {
  createTopologyGraphBuilder,
  declaredAppsFromContract,
  detectRepoDeliveryArtifacts,
  discoverDeclaredArchitecture,
  discoverMcpNodes,
  discoverRepoServicesAndDatastores,
  type ObservedOtelEdge,
  type ObservedOtelService,
  parseActorTemplateContainers,
  parseSystemJsonSafe,
  type SystemRuntimeSummary,
  type SystemTopologyFinding,
  type SystemTopologyIncidentRef,
  type SystemTopologyInput,
  type SystemTopologyNode,
  type SystemTopologySnapshot,
  slugifyTopologyName,
  type TopologyGraphBuilder,
} from "./system-topology-discovery";

type ParsedOtelIncident = {
  service?: string;
  version?: string;
  environment?: string;
  route?: string;
  durationMs?: number;
  error?: string;
};

const OPEN_INCIDENT_STATUSES = new Set(["queued", "diagnosing", "prepared", "blocked"]);

const resolveServiceNodeId = (builder: TopologyGraphBuilder, name: string): string => {
  const slug = slugifyTopologyName(name);
  const direct = `service:${slug}`;
  if (builder.nodes.has(direct)) return direct;
  for (const node of builder.nodes.values()) {
    if (
      (node.kind === "app" || node.kind === "service" || node.kind === "worker") &&
      (slugifyTopologyName(node.label) === slug || node.runtimeAppId === slug)
    )
      return node.id;
  }
  return direct;
};

const resolveDatastoreNodeId = (builder: TopologyGraphBuilder, target: string): string => {
  const slug = slugifyTopologyName(target);
  const direct = `datastore:${slug}`;
  if (builder.nodes.has(direct)) return direct;
  const hay = target.toLowerCase();
  for (const node of builder.nodes.values()) {
    if (node.kind !== "datastore") continue;
    const nodeHay = `${node.id} ${node.label} ${node.tech ?? ""}`.toLowerCase();
    if (
      slugifyTopologyName(node.label) === slug ||
      ((hay.includes("postgres") || hay === "pg") && nodeHay.includes("postgres")) ||
      ((hay.includes("redis") || hay.includes("valkey")) &&
        (nodeHay.includes("redis") || nodeHay.includes("valkey")))
    )
      return node.id;
  }
  return direct;
};

const escalateHealth = (
  current: SystemTopologyNode["health"],
  next: SystemTopologyNode["health"],
): SystemTopologyNode["health"] => {
  const rank = { unknown: 0, healthy: 1, degraded: 2, error: 3 } as const;
  return rank[next] > rank[current] ? next : current;
};

function ensureOtelNode(
  builder: TopologyGraphBuilder,
  spec: Pick<SystemTopologyNode, "id" | "kind" | "label"> &
    Partial<Pick<SystemTopologyNode, "health" | "environment" | "version" | "metrics">>,
): SystemTopologyNode {
  if (spec.environment) builder.envSet.add(spec.environment);
  return builder.ensureNode({
    subtitle: "Observed via OTLP",
    health: "healthy",
    source: "otel",
    evidencePaths: [],
    ...spec,
  });
}

function parseOtelIncidentContext(raw: string): ParsedOtelIncident | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed["source"] !== "opentelemetry") return null;
    const out: ParsedOtelIncident = {};
    for (const key of ["service", "version", "environment", "route", "error"] as const)
      if (typeof parsed[key] === "string") out[key] = parsed[key];
    if (typeof parsed["durationMs"] === "number") out.durationMs = parsed["durationMs"];
    return out;
  } catch {
    return null;
  }
}

function overlayObservedServices(
  builder: TopologyGraphBuilder,
  services: readonly ObservedOtelService[],
): number {
  let runs = 0;
  for (const svc of services) {
    runs += svc.runs;
    const node = ensureOtelNode(builder, {
      id: resolveServiceNodeId(builder, svc.name),
      kind: "service",
      label: svc.name,
      environment: svc.environment,
      version: svc.version,
    });
    node.metrics.runs += svc.runs;
    node.metrics.errors += svc.errors;
    node.metrics.avgDurationMs =
      node.metrics.avgDurationMs === null
        ? svc.avgDurationMs
        : Math.round((node.metrics.avgDurationMs + svc.avgDurationMs) / 2);
    if (svc.version) node.version = svc.version;
    if (svc.environment) node.environment = svc.environment;
    const errRate = svc.runs > 0 ? svc.errors / svc.runs : 0;
    const nextHealth = errRate >= 0.15 ? "error" : svc.errors > 0 ? "degraded" : "healthy";
    node.health = escalateHealth(node.health, nextHealth);
  }
  return runs;
}

function overlayObservedEdges(
  builder: TopologyGraphBuilder,
  edges: readonly ObservedOtelEdge[],
): void {
  for (const edge of edges) {
    const fromId = resolveServiceNodeId(builder, edge.fromService);
    ensureOtelNode(builder, { id: fromId, kind: "service", label: edge.fromService });
    const toId =
      edge.targetKind === "datastore"
        ? resolveDatastoreNodeId(builder, edge.toTarget)
        : resolveServiceNodeId(builder, edge.toTarget);
    const existing = builder.nodes.get(toId);
    if (!existing) {
      ensureOtelNode(builder, {
        id: toId,
        kind: edge.targetKind,
        label: edge.toTarget,
        health: edge.errors > 0 ? "degraded" : "healthy",
        metrics: {
          runs: edge.count,
          errors: edge.errors,
          openIncidents: 0,
          avgDurationMs: edge.avgDurationMs,
        },
      });
    } else if (edge.targetKind === "datastore") {
      existing.health = escalateHealth(existing.health, edge.errors > 0 ? "degraded" : "healthy");
      existing.metrics.runs += edge.count;
      existing.metrics.errors += edge.errors;
      existing.metrics.avgDurationMs =
        existing.metrics.avgDurationMs === null
          ? edge.avgDurationMs
          : Math.round((existing.metrics.avgDurationMs + edge.avgDurationMs) / 2);
    }
    const label = [
      edge.label || edge.kind,
      edge.avgDurationMs > 0 ? `${edge.avgDurationMs} ms` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    builder.addEdge(fromId, toId, edge.kind, label, false);
  }
}

function overlayIncidents(
  builder: TopologyGraphBuilder,
  incidents: SystemTopologyInput["incidents"],
) {
  let totalOpenIncidents = 0;
  const recentIncidents: SystemTopologyIncidentRef[] = [];
  for (const inc of incidents) {
    const isOpen = OPEN_INCIDENT_STATUSES.has(inc.status);
    if (isOpen) totalOpenIncidents += 1;
    const parsed = parseOtelIncidentContext(inc.context);
    const service = parsed?.service || "app";
    const ref: SystemTopologyIncidentRef = {
      id: inc.id,
      title: inc.title,
      status: inc.status,
      service,
      environment: parsed?.environment,
      version: parsed?.version,
      route: parsed?.route,
      durationMs: parsed?.durationMs,
      error: parsed?.error,
      ticketId: inc.ticketId,
      createdAt: inc.createdAt,
    };
    if (recentIncidents.length < 25) recentIncidents.push(ref);
    if (!parsed) continue;
    const node = ensureOtelNode(builder, {
      id: resolveServiceNodeId(builder, service),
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
    } else if (node.health === "unknown") {
      node.health = "degraded";
    }
    if (node.recentIncidents.length < 5) node.recentIncidents.push(ref);
  }
  return { totalOpenIncidents, recentIncidents };
}

function wireTopologyEdges(
  builder: TopologyGraphBuilder,
  input: SystemTopologyInput,
  hasDeclaredArchitecture: boolean,
): void {
  const explicitIncoming = new Set([...builder.edges.values()].map((e) => e.to));
  const nodes = [...builder.nodes.values()];
  const computeNodes = nodes.filter(
    (n) => n.kind === "app" || n.kind === "service" || n.kind === "worker",
  );
  const primaryServiceId = computeNodes[0]?.id;
  if (input.latestRelease) {
    const releaseId = `release:${input.latestRelease.version}`;
    for (const svc of computeNodes.slice(0, 4))
      builder.addEdge(releaseId, svc.id, "ships", "release", true);
  }
  if (!primaryServiceId || hasDeclaredArchitecture) return;
  for (const node of nodes) {
    if (explicitIncoming.has(node.id)) continue;
    if (node.kind === "datastore")
      builder.addEdge(primaryServiceId, node.id, "uses", "inferred", true);
  }
}

function buildRuntimeSummary(
  input: SystemTopologyInput,
  systemContract: SystemContract | null,
): SystemRuntimeSummary {
  const tplPath = input.actorTemplatePath || ".kabiro/actor-template.json";
  const tplJson = input.repoFiles.find((f) => f.path === tplPath)?.content;
  const provided = input.runtime;
  const readyApps = new Set(
    (provided?.apps ?? [])
      .filter((a) => a.stagingReady)
      .map((a) => (a.primary ? "app" : `app-${a.id}`)),
  );
  const parsedApps = declaredAppsFromContract(systemContract, readyApps);
  const parsedContainers = parseActorTemplateContainers(tplJson);
  return {
    stagingState: provided?.stagingState ?? "none",
    stagingRevision: provided?.stagingRevision ?? null,
    activeWorkspaces: provided?.activeWorkspaces ?? 0,
    apps: provided?.apps?.length ? [...provided.apps] : parsedApps,
    containers: provided?.containers?.length ? [...provided.containers] : parsedContainers,
    environments: provided?.environments ? [...provided.environments] : [],
  };
}

function buildDeterministicFindings(
  input: SystemTopologyInput,
  runtime: SystemRuntimeSummary,
): SystemTopologyFinding[] {
  const out: SystemTopologyFinding[] = [];
  if (runtime.stagingState === "failed") {
    const tplPath = input.actorTemplatePath || ".kabiro/actor-template.json";
    out.push({
      id: "staging-failed",
      severity: "warning",
      title: "Staging preview failed to start",
      detail:
        "The latest main-preview Substrate runtime attempt failed. Inspect `.kabiro/system.json`, the ActorTemplate, and app health checks.",
      evidencePaths: [".kabiro/system.json", tplPath].filter((p) => input.repoPaths.includes(p)),
      actionPrompt:
        "Inspect why the Staging / main-preview runtime failed to start. Check `.kabiro/system.json`, the ActorTemplate, startup commands, ports, and health check endpoint, fix the root cause, and verify with checks.",
    });
  }
  const otelPath = input.repoPaths.find((p) => /(?:^|\/)otel\.[a-z]+$/i.test(p));
  if (otelPath && !input.hasMonitoringHook) {
    out.push({
      id: "otel-hook-unconnected",
      severity: "info",
      title: "OpenTelemetry exporter exists but no Signals endpoint is connected",
      detail: `Telemetry code is already present in \`${otelPath}\`. Create an OTLP endpoint in the Signals tab and set \`OTEL_EXPORTER_OTLP_ENDPOINT\` in deployment environments to receive live versions and errors.`,
      evidencePaths: [otelPath],
      actionPrompt: `Review \`${otelPath}\` and verify that \`OTEL_EXPORTER_OTLP_ENDPOINT\`, \`OTEL_SERVICE_NAME\`, \`APP_VERSION\`, and \`NODE_ENV\` are wired cleanly for Kabiro's OTLP/HTTP JSON receiver.`,
    });
  }
  return out;
}

export function synthesizeSystemTopology(input: SystemTopologyInput): SystemTopologySnapshot {
  const builder = createTopologyGraphBuilder();
  const sysJson = input.repoFiles.find((f) => f.path === ".kabiro/system.json")?.content;
  const contract = parseSystemJsonSafe(sysJson);
  const architecture = contract?.architecture ?? null;
  const overlayPaths = [...new Set(input.workspaceOverlayPaths ?? [])];
  const systemJsonIsDraft = overlayPaths.includes(".kabiro/system.json");

  const runtime = buildRuntimeSummary(input, contract);
  const appsById = new Map(runtime.apps.map((a) => [a.id, a]));

  if (architecture) {
    discoverDeclaredArchitecture(builder, architecture, appsById, systemJsonIsDraft);
  } else {
    discoverRepoServicesAndDatastores(
      builder,
      input,
      runtime.apps,
      runtime.containers,
      systemJsonIsDraft,
    );
  }
  discoverMcpNodes(builder, input);

  const observedSpanRuns = overlayObservedServices(builder, input.observedServices ?? []);
  overlayObservedEdges(builder, input.observedEdges ?? []);
  const { totalOpenIncidents, recentIncidents } = overlayIncidents(builder, input.incidents);

  if (input.latestRelease) {
    builder.ensureNode({
      id: `release:${input.latestRelease.version}`,
      kind: "release",
      tier: "delivery",
      label: `v${input.latestRelease.version}`,
      subtitle: `${input.latestRelease.commitSha.slice(0, 7)} · ${input.latestRelease.artifactCount} artifact(s)`,
      health: "healthy",
      source: "release",
      version: `v${input.latestRelease.version}`,
      evidencePaths: input.repoPaths.includes(".kabiro/release.json")
        ? [".kabiro/release.json"]
        : [],
    });
  }
  wireTopologyEdges(builder, input, Boolean(architecture));

  const nodes = [...builder.nodes.values()];
  return {
    projectId: input.projectId,
    mode: architecture ? "declared" : "observed",
    architecture,
    runtime,
    findings: buildDeterministicFindings(input, runtime),
    hasMonitoringHook: input.hasMonitoringHook,
    environments: [...builder.envSet].sort(),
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
    edges: [...builder.edges.values()],
    summary: {
      totalNodes: nodes.length,
      healthyNodes: nodes.filter((n) => n.health === "healthy").length,
      issueNodes: nodes.filter((n) => n.health === "error" || n.health === "degraded").length,
      openIncidents: totalOpenIncidents,
      productionTraces: observedSpanRuns,
    },
  };
}
