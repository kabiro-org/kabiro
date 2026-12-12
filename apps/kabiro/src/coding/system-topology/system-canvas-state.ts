import { createMemo, createSignal } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type {
  SystemComponentCatalogItem,
  SystemDeliveryArtifact,
  SystemTopologyEdge,
  SystemTopologyNode,
  SystemTopologySnapshot,
} from "#domain/system-topology-discovery";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import { serverCall } from "../../platform/server-functions/result";
import { getProjectSystemTopology } from "../../platform/server-functions/system-topology";
import { plainErrorMessage } from "../../shared/command-error";
import type { CardConnectionChip } from "./system-architecture-stack";
import type { SystemCanvasWorkspaceProps, SystemStudioTab } from "./system-canvas-workspace";
import type { StudioOrchestratorHandoff } from "./system-studio-workspace";

function filterTopologyNodes(
  nodes: readonly SystemTopologyNode[],
  env: string,
): SystemTopologyNode[] {
  if (env === "all") return [...nodes];
  return nodes.filter(
    (node) =>
      !node.environment ||
      node.environment === env ||
      node.kind === "release" ||
      node.kind === "datastore" ||
      node.kind === "mcp" ||
      node.source === "workspace",
  );
}

function buildConnectedNodeIds(
  focusId: string | null,
  edges: readonly SystemTopologyEdge[],
): Set<string> {
  const set = new Set<string>();
  if (!focusId) return set;
  set.add(focusId);
  for (const edge of edges) {
    if (edge.from === focusId) set.add(edge.to);
    if (edge.to === focusId) set.add(edge.from);
  }
  return set;
}

function buildNodeConnectionsMap(
  nodes: readonly SystemTopologyNode[],
  edges: readonly SystemTopologyEdge[],
): Map<string, CardConnectionChip[]> {
  const labels = new Map(nodes.map((n) => [n.id, n.label]));
  const map = new Map<string, CardConnectionChip[]>();
  for (const edge of edges) {
    if (edge.kind === "ships") continue;
    const targetLabel = labels.get(edge.to);
    if (!targetLabel) continue;
    const list = map.get(edge.from) ?? [];
    const latency = edge.label?.includes("ms") ? edge.label.split("·").pop()?.trim() : undefined;
    list.push({
      targetId: edge.to,
      targetLabel,
      ...(latency ? { detail: latency } : {}),
      ...(edge.inferred ? { inferred: true } : {}),
    });
    map.set(edge.from, list);
  }
  return map;
}

function nodeToStudioFocus(node: SystemTopologyNode): StudioFocus {
  const kind: StudioFocus["kind"] =
    node.kind === "datastore"
      ? "datastore"
      : node.kind === "release"
        ? "release"
        : node.kind === "agent"
          ? "agent"
          : node.kind === "workflow"
            ? "workflow"
            : "service";
  const sub = [
    node.version || "",
    node.metrics.openIncidents > 0
      ? `${node.metrics.openIncidents} err`
      : node.metrics.avgDurationMs !== null
        ? `${node.metrics.avgDurationMs} ms`
        : node.environment || "",
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    studio: "system",
    kind,
    id: node.id,
    label: node.label,
    ...(sub ? { subtitle: sub } : {}),
    meta: {
      health: node.health,
      source: node.source,
      ...(node.repoPath ? { repoPath: node.repoPath } : {}),
      ...(node.version ? { version: node.version } : {}),
      ...(node.environment ? { environment: node.environment } : {}),
    },
  };
}

function buildAddComponentHandoff(entry: SystemComponentCatalogItem): StudioOrchestratorHandoff {
  return {
    focus: {
      studio: "system",
      kind: entry.kind === "datastore" ? "datastore" : "service",
      id: `add:${entry.id}`,
      label: entry.label,
      subtitle: "System component",
    },
    mode: "build",
    message: `Add ${entry.promptHint} to this project. Inspect the repository, local \`.kabiro/actor-template.json\`, and any existing IaC/CI definitions first. Ask one concise question form only for real product or architecture choices, then wire env vars, OpenTelemetry OTLP, and local/GitOps config cleanly and verify with checks.`,
    autoSend: true,
  };
}

export function buildWebPostgresStarterHandoff(): StudioOrchestratorHandoff {
  return {
    focus: {
      studio: "system",
      kind: "topology",
      id: "starter:web-postgres",
      label: "Web + PostgreSQL",
      subtitle: "GitOps starter",
    },
    mode: "build",
    message:
      "Inspect this repository and scaffold a clean Web Service + PostgreSQL setup: local Substrate `.kabiro/actor-template.json`, production Dockerfile, OpenTelemetry OTLP tracing (`OTEL_EXPORTER_OTLP_ENDPOINT`, `service.version`, `deployment.environment.name`), and GitOps IaC + CI deployment workflow using cloud-native OIDC and immutable image digests. Verify with checks.",
    autoSend: true,
  };
}

export function buildGitOpsHandoff(
  projectName: string,
  artifacts: readonly SystemDeliveryArtifact[],
): StudioOrchestratorHandoff {
  const detected =
    artifacts.length > 0
      ? `Detected repo artifacts: ${artifacts.map((a) => `${a.tool} (${a.path})`).join(", ")}.`
      : "No production IaC or CI/CD workflows were detected in the repository yet.";
  return {
    focus: {
      studio: "system",
      kind: "topology",
      id: "gitops:production-iac-ci",
      label: `${projectName} · GitOps IaC & CI`,
      subtitle: "Production handover",
    },
    mode: "build",
    message: `${detected} Author clean production IaC (Terraform/OpenTofu, Pulumi, or Helm) and CI/CD workflows (GitHub Actions, GitLab CI, or Forgejo Actions) for ${projectName} using cloud-native OIDC (zero static cloud keys), immutable release digests, and OpenTelemetry OTLP wired to Kabiro. Inspect the repo first, ask one concise choice form only for target cloud, IaC tool, and CI platform, then generate the files and verify with checks.`,
    autoSend: true,
  };
}

export function buildInspectNodeHandoff(
  projectName: string,
  node: SystemTopologyNode,
): StudioOrchestratorHandoff {
  const details = [
    node.kind,
    node.repoPath ? `\`${node.repoPath}\`` : "",
    node.version ? `v${node.version}` : "",
    node.environment ? `env: ${node.environment}` : "",
    node.metrics.openIncidents > 0 ? `${node.metrics.openIncidents} open incident(s)` : "",
  ]
    .filter(Boolean)
    .join(", ");
  return {
    focus: nodeToStudioFocus(node),
    mode: "build",
    message: `Inspect **${node.label}** (${details}) in ${projectName}. Check its implementation, wiring, dependencies, and any health or configuration issues, summarize what you find concisely, and ask what changes I'd like to make.`,
    autoSend: true,
  };
}

export function buildOtelInstrumentationHandoff(projectName: string): StudioOrchestratorHandoff {
  return {
    focus: {
      studio: "system",
      kind: "topology",
      id: "otel:instrumentation",
      label: "OpenTelemetry OTLP",
      subtitle: projectName,
    },
    mode: "build",
    message:
      "Wire standard OpenTelemetry OTLP tracing into our services using Kabiro's OTLP environment variables (`service.name`, `service.version`, `deployment.environment.name`) so live health, versions, and dependencies appear in System Studio.",
    autoSend: true,
  };
}

function createTopologyViewMemos(input: {
  snapshot: () => SystemTopologySnapshot | null;
  envFilter: () => string;
  selectedNodeId: () => string | null;
  hoveredNodeId: () => string | null;
}) {
  const filteredNodes = createMemo(() =>
    filterTopologyNodes(input.snapshot()?.nodes ?? [], input.envFilter()),
  );
  const filteredEdges = createMemo(() => {
    const allowed = new Set(filteredNodes().map((n) => n.id));
    return (input.snapshot()?.edges ?? []).filter((e) => allowed.has(e.from) && allowed.has(e.to));
  });
  const architecturalTiers = createMemo(() => {
    const nodes = filteredNodes();
    return [
      {
        id: "compute",
        label: t("desktop.systemTierCompute"),
        nodes: nodes.filter((n) => n.kind === "service"),
      },
      {
        id: "agents",
        label: t("desktop.systemTierAgents"),
        nodes: nodes.filter((n) => n.kind === "agent" || n.kind === "workflow"),
      },
      {
        id: "data",
        label: t("desktop.systemTierData"),
        nodes: nodes.filter((n) => n.kind === "datastore" || n.kind === "mcp"),
      },
    ].filter((tier) => tier.nodes.length > 0);
  });
  const connectionsByNodeId = createMemo(() =>
    buildNodeConnectionsMap(filteredNodes(), filteredEdges()),
  );
  const focusNodeId = createMemo(() => input.hoveredNodeId() ?? input.selectedNodeId());
  const connectedNodeIds = createMemo(() => buildConnectedNodeIds(focusNodeId(), filteredEdges()));
  const selectedNode = createMemo<SystemTopologyNode | undefined>(() =>
    input.selectedNodeId()
      ? filteredNodes().find((n) => n.id === input.selectedNodeId())
      : undefined,
  );
  const needsOtelWiring = createMemo(
    () =>
      (input.snapshot()?.summary.productionTraces ?? 0) === 0 &&
      filteredNodes().some((n) => n.kind === "service"),
  );
  return {
    filteredNodes,
    architecturalTiers,
    connectionsByNodeId,
    focusNodeId,
    connectedNodeIds,
    selectedNode,
    needsOtelWiring,
  };
}

function createCanvasDataLoader(props: SystemCanvasWorkspaceProps, setError: (v: string) => void) {
  const isControlled = () => props.onRefresh !== undefined;
  const localQuery = createLiveQuery<SystemTopologySnapshot | null>({
    scope: () =>
      !isControlled() && props.projectID && props.active !== false ? props.projectID : undefined,
    readSource: (projectId) => ({ projectId, scope: "system", resourceId: projectId }),
    staleCacheKey: (projectId) => `system-topology:${projectId}`,
    fetch: async (projectID, signal): Promise<SystemTopologySnapshot | null> => {
      const request = signal ? { signal } : {};
      return serverCall(getProjectSystemTopology({ data: [projectID], ...request }));
    },
    fallbackError: "",
    formatError: (cause) =>
      plainErrorMessage(cause instanceof Error ? cause.message : String(cause)),
    onSuccess: () => setError(""),
    onError: (cause) =>
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause))),
  });

  const snapshot = createMemo(() =>
    isControlled()
      ? (props.sharedTopology ?? localQuery.data() ?? null)
      : (localQuery.data() ?? null),
  );
  const loading = createMemo(() =>
    isControlled()
      ? Boolean(props.sharedLoading)
      : localQuery.loading() ||
        (!localQuery.data() &&
          !localQuery.error() &&
          Boolean(props.projectID && props.active !== false)),
  );

  async function refreshData() {
    setError("");
    if (props.onRefresh) {
      await props.onRefresh();
      return;
    }
    await localQuery.reload();
  }

  createChangeEffect(
    () => props.refreshTrigger,
    () => {
      if (props.projectID && props.active !== false && !isControlled()) void localQuery.reload();
    },
    { defer: true },
  );

  return {
    snapshot,
    loading,
    refreshData,
  };
}

export function createSystemCanvasState(props: SystemCanvasWorkspaceProps) {
  const [addMenuOpen, setAddMenuOpen] = createSignal(false);
  const [error, setError] = createSignal("");
  const [envFilter, setEnvFilter] = createSignal<string>("all");
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = createSignal<string | null>(null);
  const [pendingComponents, setPendingComponents] = createSignal<SystemComponentCatalogItem[]>([]);

  const data = createCanvasDataLoader(props, setError);
  let lastTopologyNodeCount = 0;
  createChangeEffect(
    () => data.snapshot()?.nodes.length ?? 0,
    (count) => {
      if (lastTopologyNodeCount > 0 && count !== lastTopologyNodeCount) {
        setPendingComponents([]);
      }
      lastTopologyNodeCount = count;
    },
  );
  const view = createTopologyViewMemos({
    snapshot: data.snapshot,
    envFilter,
    selectedNodeId,
    hoveredNodeId,
  });

  function openSystemChat(handoff: StudioOrchestratorHandoff) {
    if (props.onOpenStudioOrchestrator) props.onOpenStudioOrchestrator(handoff);
    else
      props.onBuildWithOrchestrator({
        title: handoff.focus.label,
        prompt: handoff.message || handoff.focus.label,
      });
  }

  return {
    ...data,
    addMenuOpen,
    setAddMenuOpen,
    error,
    envFilter,
    setEnvFilter,
    selectedNodeId,
    setSelectedNodeId,
    setHoveredNodeId,
    pendingComponents,
    dismissPendingComponent(id: string) {
      setPendingComponents((prev) => prev.filter((item) => item.id !== id));
    },
    view,
    openSystemChat,
    openTabOrSettings(tab: SystemStudioTab, fallbackCategory: "monitoring" | "releases") {
      if (props.onNavigateTab) props.onNavigateTab(tab);
      else props.onOpenSettings?.(fallbackCategory);
    },
    handleSelectNode(node: SystemTopologyNode) {
      const nextId = selectedNodeId() === node.id ? null : node.id;
      setSelectedNodeId(nextId);
      if (props.orchestratorOpen) {
        props.onFocusForOrchestrator?.(nextId ? nodeToStudioFocus(node) : undefined);
      }
    },
    handleAddComponent(entry: SystemComponentCatalogItem) {
      setAddMenuOpen(false);
      setSelectedNodeId(null);
      const handoff = buildAddComponentHandoff(entry);
      if (props.personalWorkspaceID && props.onOpenStudioOrchestrator) {
        setPendingComponents((prev) =>
          prev.some((item) => item.id === entry.id) ? prev : [...prev, entry],
        );
        openSystemChat({ ...handoff, autoSend: true, background: true });
        return;
      }
      openSystemChat(handoff);
    },
  };
}
