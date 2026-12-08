import { IGNORED_REPO_PATH } from "../schema-primitives";
import { parseMastraRepoFiles, slugifyAgentName } from "./agents";
import { parsePulumiInfraResources } from "./system-topology-pulumi";
import type {
  SystemTopologyEdge,
  SystemTopologyInput,
  SystemTopologyNode,
} from "./system-topology-types";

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

export function discoverPulumiAndMcpNodes(
  builder: TopologyGraphBuilder,
  input: SystemTopologyInput,
): Set<string> {
  const workspaceOverlaySet = new Set(input.workspaceOverlayPaths ?? []);
  const pulumiGraph = parsePulumiInfraResources(input.repoFiles);
  for (const res of pulumiGraph.nodes) {
    addDiscoveredNode(builder, {
      id: res.id,
      kind: res.kind,
      label: res.label,
      subtitle: res.typeLabel,
      source: workspaceOverlaySet.has(res.repoPath) ? "workspace" : "repo",
      repoPath: res.repoPath,
    });
  }
  for (const edge of pulumiGraph.edges)
    builder.addEdge(edge.from, edge.to, "uses", edge.label, false);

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

  return workspaceOverlaySet;
}
