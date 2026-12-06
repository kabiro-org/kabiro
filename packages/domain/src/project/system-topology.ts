import {
  createTopologyGraphBuilder,
  discoverMastraAndStudioEntities,
  discoverPulumiAndMcpNodes,
  discoverRepoServicesAndDatastores,
  emptyNodeMetrics,
} from "./system-topology-discovery";
import {
  overlayIncidents,
  overlayObservedEdges,
  overlayObservedServices,
  overlayProductionRuns,
  wireTopologyEdges,
} from "./system-topology-telemetry";
import type { SystemTopologyInput, SystemTopologySnapshot } from "./system-topology-types";

export {
  layoutSystemTopologyGraph,
  type PositionedSystemEdge,
  type PositionedSystemNode,
  SYSTEM_NODE_HEIGHT,
  SYSTEM_NODE_WIDTH,
} from "./system-topology-layout";
export {
  isPulumiInfraPath,
  parsePulumiInfraResources,
} from "./system-topology-pulumi";
export {
  type ObservedOtelEdge,
  type ObservedOtelService,
  SYSTEM_COMPONENT_CATALOG,
  type SystemComponentCatalogItem,
  type SystemNodeHealth,
  type SystemNodeKind,
  type SystemNodePosition,
  type SystemTopologyEdge,
  type SystemTopologyIncidentRef,
  type SystemTopologyInput,
  type SystemTopologyNode,
  type SystemTopologyReleaseSummary,
  type SystemTopologySnapshot,
} from "./system-topology-types";

export function synthesizeSystemTopology(input: SystemTopologyInput): SystemTopologySnapshot {
  const builder = createTopologyGraphBuilder();

  discoverRepoServicesAndDatastores(builder, input);
  discoverMastraAndStudioEntities(builder, input);
  const workspaceOverlaySet = discoverPulumiAndMcpNodes(builder, input);

  overlayProductionRuns(builder, input.productionRuns);
  const observedSpanRuns = overlayObservedServices(builder, input.observedServices ?? []);
  overlayObservedEdges(builder, input.observedEdges ?? []);
  const { totalOpenIncidents, recentIncidents } = overlayIncidents(builder, input.incidents);

  if (input.latestRelease) {
    builder.addNode({
      id: `release:${input.latestRelease.version}`,
      kind: "release",
      label: `v${input.latestRelease.version}`,
      subtitle: `${input.latestRelease.commitSha.slice(0, 7)} · ${input.latestRelease.artifactCount} artifact(s)`,
      health: "healthy",
      source: "release",
      version: `v${input.latestRelease.version}`,
      metrics: emptyNodeMetrics(),
      recentIncidents: [],
    });
  }

  wireTopologyEdges(builder, input);

  const allNodes = [...builder.nodes.values()];
  const healthyNodes = allNodes.filter((n) => n.health === "healthy").length;
  const issueNodes = allNodes.filter((n) => n.health === "error" || n.health === "degraded").length;

  return {
    projectId: input.projectId,
    mode: "observed",
    hasMonitoringHook: input.hasMonitoringHook,
    environments: [...builder.envSet].sort(),
    latestRelease: input.latestRelease,
    releases: input.releases
      ? [...input.releases]
      : input.latestRelease
        ? [input.latestRelease]
        : [],
    recentIncidents,
    nodePositions: input.nodePositions ?? {},
    workspaceOverlayPaths: [...workspaceOverlaySet],
    nodes: allNodes,
    edges: [...builder.edges.values()],
    summary: {
      totalNodes: allNodes.length,
      healthyNodes,
      issueNodes,
      openIncidents: totalOpenIncidents,
      productionTraces: input.productionRuns.length + observedSpanRuns,
    },
  };
}
