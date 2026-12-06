import { parseMastraRepoFiles, slugifyAgentName } from "./agents";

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
  source: "repo" | "otel" | "studio" | "release" | "mcp" | "blueprint";
  environment?: string | undefined;
  version?: string | undefined;
  repoPath?: string | undefined;
  agentId?: string | undefined;
  workflowId?: string | undefined;
  blueprintId?: string | undefined;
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

export type SystemBlueprintComponent = {
  id: string;
  catalogId: string;
  kind: SystemNodeKind;
  name: string;
  port?: number | undefined;
  replicas?: number | undefined;
  size?: "small" | "medium" | "large" | undefined;
  connectsTo: string[];
};

export type SystemTopologySnapshot = {
  projectId: string;
  mode: "observed";
  hasMonitoringHook: boolean;
  environments: string[];
  latestRelease: SystemTopologyReleaseSummary | null;
  releases: SystemTopologyReleaseSummary[];
  recentIncidents: SystemTopologyIncidentRef[];
  nodePositions: Record<string, SystemNodePosition>;
  blueprintComponents: SystemBlueprintComponent[];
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
  nodePositions?: Record<string, SystemNodePosition> | undefined;
  blueprintComponents?: readonly SystemBlueprintComponent[] | undefined;
  releases?: readonly SystemTopologyReleaseSummary[] | undefined;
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

export function isPulumiInfraPath(path: string): boolean {
  if (IGNORED_PATH.test(path)) return false;
  return (
    /(?:^|\/)infra\/.+\.(?:ts|tsx|mts)$/i.test(path) ||
    /(?:^|\/)pulumi\/.+\.(?:ts|tsx|mts)$/i.test(path) ||
    /(?:^|\/)Pulumi\.ya?ml$/i.test(path)
  );
}

const PULUMI_DATASTORE_HINT =
  /(?:rds|postgres|sql|database|redis|elasticache|cache|queue|sqs|pubsub|bucket|storage|s3|dynamodb|cosmos|mongo|kafka|nats|kv|d1|r2)/i;

export function parsePulumiInfraResources(
  repoFiles: ReadonlyArray<{ path: string; content: string }>,
): {
  nodes: Array<{
    id: string;
    varName: string;
    kind: "service" | "datastore";
    label: string;
    typeLabel: string;
    repoPath: string;
  }>;
  edges: Array<{ from: string; to: string; label?: string }>;
} {
  const nodes: Array<{
    id: string;
    varName: string;
    kind: "service" | "datastore";
    label: string;
    typeLabel: string;
    repoPath: string;
  }> = [];
  const varToNodeId = new Map<string, string>();
  const fileEntries: Array<{ path: string; content: string }> = [];

  const resourceRe =
    /(?:const|let|var|export\s+const)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*new\s+([A-Za-z_][A-Za-z0-9_.]*)\s*\(\s*["'`]([^"'`]+)["'`]/g;

  for (const file of repoFiles) {
    if (!/\.(?:ts|tsx|mts)$/i.test(file.path) || !isPulumiInfraPath(file.path)) continue;
    fileEntries.push(file);
    resourceRe.lastIndex = 0;
    for (const match of file.content.matchAll(resourceRe)) {
      const varName = match[1];
      const ctor = match[2];
      const resourceName = match[3];
      if (!varName || !ctor || !resourceName) continue;
      // Ignore standard JS/TS built-ins & pulumi.Config / StackReference
      if (
        /^(?:URL|Date|Map|Set|Error|RegExp|Promise|pulumi\.Config|pulumi\.StackReference)$/.test(
          ctor,
        )
      ) {
        continue;
      }
      if (!ctor.includes(".")) continue;
      const isDatastore =
        PULUMI_DATASTORE_HINT.test(ctor) || PULUMI_DATASTORE_HINT.test(resourceName);
      const kind: "service" | "datastore" = isDatastore ? "datastore" : "service";
      const slug = slugifyAgentName(resourceName);
      const id = `${kind}:${slug}`;
      if (!varToNodeId.has(varName)) {
        varToNodeId.set(varName, id);
      }
      if (!nodes.some((n) => n.id === id)) {
        nodes.push({
          id,
          varName,
          kind,
          label: resourceName,
          typeLabel: ctor,
          repoPath: file.path,
        });
      }
    }
  }

  const edges: Array<{ from: string; to: string; label?: string }> = [];
  const edgeKeys = new Set<string>();
  for (const file of fileEntries) {
    const fileNodes = nodes.filter((n) => n.repoPath === file.path);
    for (const node of fileNodes) {
      const declIdx = file.content.indexOf(`new ${node.typeLabel}`);
      if (declIdx === -1) continue;
      const snippet = file.content.slice(declIdx, declIdx + 1200);
      const depsMatch = /dependsOn\s*:\s*\[([^\]]+)\]/m.exec(snippet);
      if (depsMatch?.[1]) {
        for (const token of depsMatch[1].split(",")) {
          const depVar = token.trim();
          const depId = varToNodeId.get(depVar);
          if (depId && depId !== node.id) {
            const key = `${node.id}->${depId}`;
            if (!edgeKeys.has(key)) {
              edgeKeys.add(key);
              edges.push({ from: node.id, to: depId, label: "dependsOn" });
            }
          }
        }
      }
    }
  }

  return { nodes, edges };
}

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

  const addEdge = (from: string, to: string, kind: SystemTopologyEdge["kind"], label?: string) => {
    if (from === to || !nodes.has(from) || !nodes.has(to)) return;
    const id = `${from}->${to}`;
    if (!edges.has(id)) {
      edges.set(id, { id, from, to, kind, ...(label ? { label } : {}) });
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

  // Fallback primary app service when repo is a single-app project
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

  // Detect datastores from actor-template.json or docker-compose / migrations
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
      health: "healthy",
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
      health: "healthy",
      source: "repo",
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
        if (target) addEdge(nodeId, target, "calls", "agent");
      }
    }
  }

  // 2b. Pulumi IaC resources declared in infra/*.ts
  const pulumiGraph = parsePulumiInfraResources(input.repoFiles);
  for (const res of pulumiGraph.nodes) {
    addNode({
      id: res.id,
      kind: res.kind,
      label: res.label,
      subtitle: res.typeLabel,
      health: "unknown",
      source: "repo",
      repoPath: res.repoPath,
      metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
      recentIncidents: [],
    });
  }
  for (const edge of pulumiGraph.edges) {
    addEdge(edge.from, edge.to, "uses", edge.label);
  }

  // 2c. Visual Architecture Blueprint components (persisted canvas blocks ready to sync to infra/)
  const bpList = input.blueprintComponents ?? [];
  for (const bp of bpList) {
    const meta = [
      bp.port ? `:${bp.port}` : "",
      bp.replicas && bp.replicas > 1 ? `${bp.replicas}x` : "",
      bp.size ? bp.size : "",
    ]
      .filter(Boolean)
      .join(" · ");
    addNode({
      id: bp.id,
      kind: bp.kind,
      label: bp.name,
      subtitle: meta || "Blueprint draft",
      health: "unknown",
      source: "blueprint",
      blueprintId: bp.id,
      metrics: { runs: 0, errors: 0, openIncidents: 0, avgDurationMs: null, avgScorePct: null },
      recentIncidents: [],
    });
  }
  for (const bp of bpList) {
    for (const targetId of bp.connectsTo) {
      addEdge(bp.id, targetId, "uses", "wired");
    }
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
    const targetId =
      agentNodeBySlug.get(slug) ??
      (nodes.has(`service:${slug}`) ? `service:${slug}` : `service:${slug}`);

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

  // 7. Wire edges between Releases -> Services -> Agents/Workflows -> Datastores & MCPs
  const serviceIds = [...nodes.values()].filter((n) => n.kind === "service").map((n) => n.id);
  const datastoreIds = [...nodes.values()].filter((n) => n.kind === "datastore").map((n) => n.id);
  const primaryServiceId = serviceIds[0];

  if (input.latestRelease) {
    const releaseId = `release:${input.latestRelease.version}`;
    for (const svcId of serviceIds.slice(0, 4)) {
      addEdge(releaseId, svcId, "ships", "release");
    }
  }

  if (primaryServiceId) {
    for (const dsId of datastoreIds) {
      addEdge(primaryServiceId, dsId, "uses", "data");
    }
    for (const node of nodes.values()) {
      if (node.kind === "workflow") {
        addEdge(primaryServiceId, node.id, "calls", "workflow");
      } else if (node.kind === "agent") {
        addEdge(primaryServiceId, node.id, "serves", "agent");
      }
    }
  }

  for (const agent of input.studioAgents) {
    const fromId = agentNodeById.get(agent.id);
    if (!fromId) continue;
    for (const mcpId of agent.mcpConnectionIds) {
      addEdge(fromId, `mcp:${mcpId}`, "uses", "MCP");
    }
    for (const subId of agent.subAgentIds) {
      const subNodeId = agentNodeById.get(subId);
      if (subNodeId) addEdge(fromId, subNodeId, "calls", "sub-agent");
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
    blueprintComponents: [...bpList],
    nodes: allNodes,
    edges: [...edges.values()],
    summary: {
      totalNodes: allNodes.length,
      healthyNodes,
      issueNodes,
      openIncidents: totalOpenIncidents,
      productionTraces: input.productionRuns.length,
    },
  };
}

export const SYSTEM_NODE_WIDTH = 248;
export const SYSTEM_NODE_HEIGHT = 96;

export type PositionedSystemNode = {
  node: SystemTopologyNode;
  column: number;
  x: number;
  y: number;
};

export type PositionedSystemEdge = {
  edge: SystemTopologyEdge;
  from: PositionedSystemNode;
  to: PositionedSystemNode;
  path: string;
};

const KIND_COLUMN: Record<SystemNodeKind, number> = {
  release: 0,
  service: 1,
  workflow: 2,
  agent: 2,
  datastore: 3,
  mcp: 3,
};

export function layoutSystemTopologyGraph(
  nodes: readonly SystemTopologyNode[],
  edges: readonly SystemTopologyEdge[],
  customPositions?: Readonly<Record<string, SystemNodePosition>>,
): {
  positioned: PositionedSystemNode[];
  edges: PositionedSystemEdge[];
  width: number;
  height: number;
} {
  if (nodes.length === 0) {
    return { positioned: [], edges: [], width: 760, height: 340 };
  }

  const columns = new Map<number, SystemTopologyNode[]>();
  for (const node of nodes) {
    const col = KIND_COLUMN[node.kind] ?? 1;
    const list = columns.get(col) ?? [];
    list.push(node);
    columns.set(col, list);
  }

  const activeCols = [...columns.keys()].sort((a, b) => a - b);
  const padX = 56;
  const padY = 52;
  const colGap = 112;
  const rowGap = 32;

  const maxRows = Math.max(...activeCols.map((c) => columns.get(c)?.length ?? 1), 1);
  const contentHeight = maxRows * SYSTEM_NODE_HEIGHT + Math.max(0, maxRows - 1) * rowGap;
  let totalHeight = Math.max(380, contentHeight + padY * 2);
  let totalWidth = Math.max(
    820,
    padX * 2 + activeCols.length * SYSTEM_NODE_WIDTH + Math.max(0, activeCols.length - 1) * colGap,
  );

  const byId = new Map<string, PositionedSystemNode>();
  const positioned: PositionedSystemNode[] = [];

  activeCols.forEach((colKey, visualColIdx) => {
    const list = columns.get(colKey) ?? [];
    const colHeight = list.length * SYSTEM_NODE_HEIGHT + Math.max(0, list.length - 1) * rowGap;
    const startY = Math.round((totalHeight - colHeight) / 2);
    const defaultX = padX + visualColIdx * (SYSTEM_NODE_WIDTH + colGap);

    list.forEach((node, rowIdx) => {
      const override = customPositions?.[node.id];
      const x =
        override && Number.isFinite(override.x) ? Math.max(16, Math.round(override.x)) : defaultX;
      const y =
        override && Number.isFinite(override.y)
          ? Math.max(16, Math.round(override.y))
          : startY + rowIdx * (SYSTEM_NODE_HEIGHT + rowGap);
      totalWidth = Math.max(totalWidth, x + SYSTEM_NODE_WIDTH + padX);
      totalHeight = Math.max(totalHeight, y + SYSTEM_NODE_HEIGHT + padY);
      const item: PositionedSystemNode = {
        node,
        column: visualColIdx,
        x,
        y,
      };
      positioned.push(item);
      byId.set(node.id, item);
    });
  });

  const positionedEdges: PositionedSystemEdge[] = [];
  for (const edge of edges) {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to) continue;
    const x1 = from.x + SYSTEM_NODE_WIDTH;
    const y1 = from.y + SYSTEM_NODE_HEIGHT / 2;
    const x2 = to.x;
    const y2 = to.y + SYSTEM_NODE_HEIGHT / 2;
    const dx = Math.max(48, Math.abs(x2 - x1) * 0.42);
    const spansMultipleCols = Math.abs(to.column - from.column) > 1;
    const sameRow = Math.abs(y1 - y2) < SYSTEM_NODE_HEIGHT * 0.6;
    const arcY = spansMultipleCols && sameRow ? 92 : 0;
    const path = `M ${x1} ${y1} C ${x1 + dx} ${y1 - arcY}, ${x2 - dx} ${y2 - arcY}, ${x2} ${y2}`;
    positionedEdges.push({ edge, from, to, path });
  }

  return {
    positioned,
    edges: positionedEdges,
    width: totalWidth,
    height: totalHeight,
  };
}

function safeIdentifier(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9]+(.)/g, (_, chr: string) => chr.toUpperCase())
    .replace(/[^A-Za-z0-9]/g, "");
  if (!cleaned || /^[0-9]/.test(cleaned)) return `res${cleaned}`;
  return cleaned.charAt(0).toLowerCase() + cleaned.slice(1);
}

/**
 * Generates clean, idiomatic, provider-specific Pulumi TypeScript files from
 * visual System Blueprint components, wiring dependencies and OTLP telemetry.
 */
export function generateBlueprintPulumiFiles(input: {
  projectSlug: string;
  provider: "kubernetes" | "aws" | "azure" | "cloudflare" | "gcp" | "hetzner";
  workingDir?: string | undefined;
  components: readonly SystemBlueprintComponent[];
}): Array<{ path: string; content: string }> {
  const dir = (input.workingDir?.trim() || "infra").replace(/^\/+|\/+$/g, "");
  const providerPkg =
    input.provider === "kubernetes"
      ? "@pulumi/kubernetes"
      : input.provider === "cloudflare"
        ? "@pulumi/cloudflare"
        : input.provider === "gcp"
          ? "@pulumi/gcp"
          : input.provider === "azure"
            ? "@pulumi/azure-native"
            : input.provider === "hetzner"
              ? "@pulumi/hcloud"
              : "@pulumi/aws";

  const providerAlias =
    input.provider === "kubernetes"
      ? "k8s"
      : input.provider === "hetzner"
        ? "hcloud"
        : input.provider === "azure"
          ? "azure"
          : input.provider;

  const varById = new Map<string, string>();
  const compById = new Map<string, SystemBlueprintComponent>();
  for (const c of input.components) {
    varById.set(c.id, safeIdentifier(c.name));
    compById.set(c.id, c);
  }

  const lines: string[] = [
    'import * as pulumi from "@pulumi/pulumi";',
    `import * as ${providerAlias} from "${providerPkg}";`,
    "",
    "const config = new pulumi.Config();",
    "const environment = process.env.KABIRO_ENVIRONMENT || pulumi.getStack();",
    'const releaseVersion = process.env.KABIRO_RELEASE_VERSION || "0.0.0-dev";',
    'const otelEndpoint = process.env.KABIRO_OTEL_ENDPOINT || "";',
    "",
    "const commonEnv = {",
    '  NODE_ENV: environment === "production" ? "production" : "staging",',
    "  KABIRO_OTEL_ENDPOINT: otelEndpoint,",
    "  OTEL_EXPORTER_OTLP_ENDPOINT: otelEndpoint,",
    '  OTEL_RESOURCE_ATTRIBUTES: "service.version=" + releaseVersion + ",deployment.environment.name=" + environment,',
    "};",
    "",
  ];

  // Emit datastores first so services can reference them cleanly
  const ordered = [
    ...input.components.filter((c) => c.kind === "datastore"),
    ...input.components.filter((c) => c.kind !== "datastore"),
  ];

  for (const c of ordered) {
    const varName = varById.get(c.id) ?? safeIdentifier(c.name);
    const slug = slugifyAgentName(c.name);
    const deps = c.connectsTo.map((id) => varById.get(id)).filter((v): v is string => Boolean(v));
    const depComment = deps.length > 0 ? `, { dependsOn: [${deps.join(", ")}] }` : "";
    const wiredEnvLines = c.connectsTo
      .map((id) => {
        const target = compById.get(id);
        if (!target) return null;
        if (target.catalogId === "postgres")
          return `    DATABASE_URL: config.getSecret("${slugifyAgentName(target.name)}_url") ?? "",`;
        if (target.catalogId === "redis-queue")
          return `    REDIS_URL: config.getSecret("${slugifyAgentName(target.name)}_url") ?? "",`;
        if (target.catalogId === "object-storage")
          return `    STORAGE_BUCKET: "${input.projectSlug}-${slugifyAgentName(target.name)}",`;
        return `    ${slugifyAgentName(target.name).toUpperCase().replace(/-/g, "_")}_URL: config.get("${slugifyAgentName(target.name)}_url") ?? "",`;
      })
      .filter((l): l is string => Boolean(l));

    if (input.provider === "hetzner") {
      const serverType = c.size === "large" ? "cpx41" : c.size === "medium" ? "cpx21" : "cx22";
      lines.push(
        `export const ${varName} = new hcloud.Server("${slug}", {`,
        `  name: \`${input.projectSlug}-${slug}-\${environment}\`,`,
        `  serverType: "${serverType}",`,
        '  image: "ubuntu-24.04",',
        '  location: config.get("region") || "fsn1",',
        `  labels: { project: "${input.projectSlug}", component: "${slug}", kind: "${c.kind}" },`,
        `}${depComment});`,
        "",
      );
    } else if (input.provider === "aws") {
      if (c.catalogId === "postgres") {
        lines.push(
          `export const ${varName} = new aws.rds.Instance("${slug}", {`,
          '  engine: "postgres",',
          '  engineVersion: "17",',
          `  instanceClass: "${c.size === "large" ? "db.t4g.large" : c.size === "medium" ? "db.t4g.medium" : "db.t4g.micro"}",`,
          "  allocatedStorage: 20,",
          '  username: "kabiro",',
          `  password: config.requireSecret("${slug}_password"),`,
          '  skipFinalSnapshot: environment !== "production",',
          `}${depComment});`,
          "",
        );
      } else if (c.catalogId === "object-storage") {
        lines.push(
          `export const ${varName} = new aws.s3.BucketV2("${slug}", {`,
          `  bucketPrefix: "${input.projectSlug}-${slug}-",`,
          `}${depComment});`,
          "",
        );
      } else {
        lines.push(
          `export const ${varName} = new aws.ecs.Service("${slug}", {`,
          `  desiredCount: ${c.replicas ?? 1},`,
          `  // Container port ${c.port ?? 3000} · OTLP + wired env attached via task definition`,
          `}${depComment});`,
          "",
        );
      }
    } else if (input.provider === "cloudflare") {
      if (c.catalogId === "object-storage") {
        lines.push(
          `export const ${varName} = new cloudflare.R2Bucket("${slug}", {`,
          '  accountId: config.require("accountId"),',
          `  name: \`${input.projectSlug}-${slug}-\${environment}\`,`,
          `}${depComment});`,
          "",
        );
      } else {
        lines.push(
          `export const ${varName} = new cloudflare.WorkersScript("${slug}", {`,
          '  accountId: config.require("accountId"),',
          `  scriptName: \`${input.projectSlug}-${slug}-\${environment}\`,`,
          '  content: "// Built artifact uploaded during Kabiro release promotion",',
          `}${depComment});`,
          "",
        );
      }
    } else if (input.provider === "gcp") {
      if (c.catalogId === "postgres") {
        lines.push(
          `export const ${varName} = new gcp.sql.DatabaseInstance("${slug}", {`,
          '  databaseVersion: "POSTGRES_17",',
          '  region: config.get("region") || "europe-west3",',
          `  settings: { tier: "${c.size === "large" ? "db-custom-2-7680" : "db-f1-micro"}" },`,
          `}${depComment});`,
          "",
        );
      } else {
        lines.push(
          `export const ${varName} = new gcp.cloudrunv2.Service("${slug}", {`,
          '  location: config.get("region") || "europe-west3",',
          "  template: {",
          "    containers: [{",
          `      image: config.get("${slug}_image") || "gcr.io/cloudrun/hello",`,
          `      ports: { containerPort: ${c.port ?? 3000} },`,
          "    }],",
          "  },",
          `}${depComment});`,
          "",
        );
      }
    } else if (input.provider === "azure") {
      lines.push(
        `export const ${varName} = new azure.app.ContainerApp("${slug}", {`,
        '  resourceGroupName: config.require("resourceGroup"),',
        `  configuration: { ingress: { external: ${c.catalogId === "web-service"}, targetPort: ${c.port ?? 3000} } },`,
        `}${depComment});`,
        "",
      );
    } else {
      // Kubernetes default
      const image =
        c.catalogId === "postgres"
          ? "postgres:17-alpine"
          : c.catalogId === "redis-queue"
            ? "redis:7-alpine"
            : `registry.internal/${input.projectSlug}/${slug}:\${releaseVersion}`;
      lines.push(
        `export const ${varName} = new k8s.apps.v1.Deployment("${slug}", {`,
        `  metadata: { name: "${slug}", labels: { app: "${slug}", env: environment } },`,
        "  spec: {",
        `    replicas: ${c.replicas ?? 1},`,
        `    selector: { matchLabels: { app: "${slug}" } },`,
        "    template: {",
        `      metadata: { labels: { app: "${slug}" } },`,
        "      spec: {",
        "        containers: [{",
        `          name: "${slug}",`,
        `          image: \`${image}\`,`,
        `          ports: [{ containerPort: ${c.port ?? (c.catalogId === "postgres" ? 5432 : c.catalogId === "redis-queue" ? 6379 : 3000)} }],`,
        "          env: Object.entries({",
        "            ...commonEnv,",
        ...wiredEnvLines,
        "          }).map(([name, value]) => ({ name, value: String(value) })),",
        "        }],",
        "      },",
        "    },",
        "  },",
        `}${depComment});`,
        "",
      );
    }
  }

  lines.push("export const deployedVersion = releaseVersion;");
  lines.push("export const targetEnvironment = environment;");
  lines.push("");

  const pkgJson = JSON.stringify(
    {
      name: `${input.projectSlug}-infra`,
      private: true,
      main: "index.ts",
      dependencies: {
        "@pulumi/pulumi": "^3.160.0",
        [providerPkg]: "latest",
      },
    },
    null,
    2,
  );

  return [
    {
      path: `${dir}/Pulumi.yaml`,
      content: [
        `name: ${input.projectSlug}`,
        "runtime:",
        "  name: nodejs",
        "  options:",
        "    typescript: true",
        "description: Managed by Kabiro System Studio",
        "",
      ].join("\n"),
    },
    { path: `${dir}/package.json`, content: `${pkgJson}\n` },
    { path: `${dir}/index.ts`, content: lines.join("\n") },
  ];
}
