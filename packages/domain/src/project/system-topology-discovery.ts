import { parseMastraRepoFiles, slugifyAgentName } from "./agents";
import { parsePulumiInfraResources } from "./system-topology-pulumi";
import type {
  SystemTopologyEdge,
  SystemTopologyInput,
  SystemTopologyNode,
} from "./system-topology-types";

const IGNORED_PATH = /(?:^|\/)(?:node_modules|dist|build|\.git|\.next|coverage)(?:\/|$)/i;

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

export function createTopologyGraphBuilder(): TopologyGraphBuilder {
  const nodes = new Map<string, SystemTopologyNode>();
  const edges = new Map<string, SystemTopologyEdge>();
  const envSet = new Set<string>();
  const agentNodeById = new Map<string, string>();
  const agentNodeBySlug = new Map<string, string>();

  const addNode = (node: SystemTopologyNode) => {
    if (!nodes.has(node.id)) {
      nodes.set(node.id, node);
    }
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

  if (discoveredServices.size === 0 && cleanPaths.length > 0) {
    const key = slugifyAgentName(input.projectName);
    discoveredServices.set(key, {
      label: input.projectName,
      path: cleanPaths.includes("package.json") ? "package.json" : (cleanPaths[0] ?? "."),
    });
  }

  for (const [slug, svc] of discoveredServices) {
    builder.addNode({
      id: `service:${slug}`,
      kind: "service",
      label: svc.label,
      subtitle: svc.path,
      health: "unknown",
      source: "repo",
      repoPath: svc.path,
      metrics: emptyNodeMetrics(),
      recentIncidents: [],
    });
  }

  const actorTemplate = input.repoFiles.find((f) => f.path === ".kabiro/actor-template.json");
  const hasPostgres =
    Boolean(actorTemplate?.content && /postgres/i.test(actorTemplate.content)) ||
    cleanPaths.some((p) => /postgres|drizzle|migrations/i.test(p));
  const hasRedis =
    Boolean(actorTemplate?.content && /redis|valkey/i.test(actorTemplate.content)) ||
    cleanPaths.some((p) => /redis|valkey/i.test(p));

  if (hasPostgres) {
    builder.addNode({
      id: "datastore:postgres",
      kind: "datastore",
      label: "PostgreSQL",
      subtitle: "Project database",
      health: "unknown",
      source: "repo",
      repoPath: actorTemplate ? ".kabiro/actor-template.json" : undefined,
      metrics: emptyNodeMetrics(),
      recentIncidents: [],
    });
  }
  if (hasRedis) {
    builder.addNode({
      id: "datastore:redis",
      kind: "datastore",
      label: "Redis / Cache",
      subtitle: "In-memory store",
      health: "unknown",
      source: "repo",
      repoPath: actorTemplate ? ".kabiro/actor-template.json" : undefined,
      metrics: emptyNodeMetrics(),
      recentIncidents: [],
    });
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
    builder.addNode({
      id: nodeId,
      kind: "agent",
      label: agent.name,
      subtitle: agent.description || (repoMatch ? repoMatch.path : "Agents Studio"),
      health: "unknown",
      source: repoMatch ? "repo" : "studio",
      repoPath: repoMatch?.path,
      agentId: agent.id,
      metrics: emptyNodeMetrics(),
      recentIncidents: [],
    });
  }

  for (const repoAgent of mastra.repoAgents) {
    const slug = slugifyAgentName(repoAgent.id || repoAgent.name);
    if (builder.agentNodeBySlug.has(slug)) continue;
    const nodeId = `agent:${slug}`;
    builder.agentNodeBySlug.set(slug, nodeId);
    builder.addNode({
      id: nodeId,
      kind: "agent",
      label: repoAgent.name,
      subtitle: repoAgent.path,
      health: "unknown",
      source: "repo",
      repoPath: repoAgent.path,
      metrics: emptyNodeMetrics(),
      recentIncidents: [],
    });
  }

  for (const wf of mastra.repoWorkflows) {
    const nodeId = `workflow:${slugifyAgentName(wf.id)}`;
    builder.addNode({
      id: nodeId,
      kind: "workflow",
      label: wf.name,
      subtitle: wf.path,
      health: "unknown",
      source: "repo",
      repoPath: wf.path,
      workflowId: wf.id,
      metrics: emptyNodeMetrics(),
      recentIncidents: [],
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
    builder.addNode({
      id: res.id,
      kind: res.kind,
      label: res.label,
      subtitle: res.typeLabel,
      health: "unknown",
      source: workspaceOverlaySet.has(res.repoPath) ? "workspace" : "repo",
      repoPath: res.repoPath,
      metrics: emptyNodeMetrics(),
      recentIncidents: [],
    });
  }
  for (const edge of pulumiGraph.edges) {
    builder.addEdge(edge.from, edge.to, "uses", edge.label, false);
  }

  for (const mcp of input.mcps) {
    builder.addNode({
      id: `mcp:${mcp.id}`,
      kind: "mcp",
      label: mcp.name,
      subtitle: mcp.description || "MCP server",
      health: mcp.connected ? "healthy" : "degraded",
      source: "mcp",
      metrics: emptyNodeMetrics(),
      recentIncidents: [],
    });
  }

  return workspaceOverlaySet;
}
