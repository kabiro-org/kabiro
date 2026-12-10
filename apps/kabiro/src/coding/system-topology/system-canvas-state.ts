import { createMemo, createSignal } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type {
  DeployPlanAction,
  DeployPromotionView,
  DeployTargetView,
} from "#domain/deploy-targets";
import type {
  SystemComponentCatalogItem,
  SystemTopologyEdge,
  SystemTopologyNode,
  SystemTopologySnapshot,
} from "#domain/system-topology-discovery";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery } from "../../app/realtime/reads";
import {
  approveAndApplyDeployPromotion,
  cancelDeployPromotion,
  listProjectDeployTargets,
  planProjectDeployPromotion,
  reconcileDeployPromotion,
} from "../../platform/server-functions/deploy-targets";
import { serverCall } from "../../platform/server-functions/result";
import { getProjectSystemTopology } from "../../platform/server-functions/system-topology";
import { plainErrorMessage } from "../../shared/command-error";
import type { CardConnectionChip } from "./system-architecture-stack";
import type { SystemCanvasWorkspaceProps, SystemStudioTab } from "./system-canvas-workspace";
import type { StudioOrchestratorHandoff, SystemDeployData } from "./system-studio-workspace";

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

function buildPlanActionMap(
  nodes: readonly SystemTopologyNode[],
  promo: DeployPromotionView | undefined,
): Map<string, DeployPlanAction> {
  const map = new Map<string, DeployPlanAction>();
  if (promo?.state !== "plan_ready" || !promo.plan) return map;
  for (const node of nodes) {
    const nodeSlug = node.id.split(":").slice(1).join(":").toLowerCase();
    const nodeLabel = node.label.toLowerCase();
    const match = promo.plan.resources.find((res) => {
      const resName = res.name.toLowerCase();
      const resUrn = res.urn.toLowerCase();
      return (
        resName === nodeLabel ||
        resName === nodeSlug ||
        (nodeSlug.length >= 2 && resUrn.endsWith(`::${nodeSlug}`))
      );
    });
    if (match && match.action !== "same") {
      map.set(node.id, match.action);
    }
  }
  return map;
}

export function nodeToStudioFocus(node: SystemTopologyNode): StudioFocus {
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

function targetProviderHint(target: DeployTargetView | undefined, fallback: string): string {
  if (!target) return fallback;
  const region = target.stackConfig?.["region"];
  return `${target.provider} (${target.environment}${region ? `, region ${region}` : ""})`;
}

function buildAddComponentHandoff(
  entry: SystemComponentCatalogItem,
  target: DeployTargetView | undefined,
): StudioOrchestratorHandoff {
  const dir = target?.workingDir || "infra";
  const providerHint = targetProviderHint(target, "our project stack");
  return {
    focus: {
      studio: "system",
      kind: entry.kind === "datastore" ? "datastore" : "service",
      id: `add:${entry.id}`,
      label: entry.label,
      subtitle: `${dir}/`,
    },
    mode: "build",
    message: `Add ${entry.promptHint} in \`${dir}/\` targeting ${providerHint}. Inspect the existing repo & \`${dir}/\` first, wire env vars & OTLP cleanly, and typecheck.`,
    autoSend: true,
  };
}

export function buildWebPostgresStarterHandoff(
  target: DeployTargetView | undefined,
): StudioOrchestratorHandoff {
  const dir = target?.workingDir || "infra";
  const providerHint = targetProviderHint(target, "Kubernetes / Hetzner");
  return {
    focus: {
      studio: "system",
      kind: "topology",
      id: "starter:web-postgres",
      label: "Web + PostgreSQL",
      subtitle: `${dir}/`,
    },
    mode: "build",
    message: `Scaffold a runnable Pulumi TypeScript stack in \`${dir}/\` for ${providerHint} with a Web Service wired to PostgreSQL, \`KABIRO_RELEASE_IMAGE\`, OTLP env vars, and \`export const publicUrl\`. Verify with typecheck.`,
    autoSend: true,
  };
}

export function buildFullSystemHandoff(
  projectName: string,
  target: DeployTargetView | undefined,
): StudioOrchestratorHandoff {
  return {
    focus: {
      studio: "system",
      kind: "topology",
      id: target ? `target:${target.id}` : "topology:root",
      label: target ? `${projectName} · ${target.name}` : `${projectName} Topology`,
      ...(target ? { subtitle: `${target.provider} · ${target.environment}` } : {}),
    },
    autoSend: false,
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
      "Wire standard OpenTelemetry OTLP tracing into our services using Kabiro's OTLP environment variables so live health and dependencies appear on System Studio.",
    autoSend: true,
  };
}

function createPromotionRunners(input: {
  projectID: () => string;
  activeTarget: () => DeployTargetView | undefined;
  activePromotion: () => DeployPromotionView | undefined;
  setError: (v: string) => void;
  setPlanDetailsOpen: (v: boolean) => void;
  refreshData: () => Promise<void>;
}) {
  const [planningTarget, setPlanningTarget] = createSignal(false);
  const [applyingPromo, setApplyingPromo] = createSignal(false);

  async function runAction(
    busy: () => boolean,
    setBusy: (v: boolean) => void,
    action: () => Promise<void>,
  ) {
    if (busy()) return;
    setBusy(true);
    input.setError("");
    try {
      await action();
      await input.refreshData();
    } catch (cause) {
      input.setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setBusy(false);
    }
  }

  return {
    planningTarget,
    applyingPromo,
    runPlan() {
      const tgt = input.activeTarget();
      if (!tgt) return;
      void runAction(planningTarget, setPlanningTarget, async () => {
        await serverCall(planProjectDeployPromotion({ data: [input.projectID(), tgt.id] }));
      });
    },
    runApproveAndApply() {
      const promo = input.activePromotion();
      if (!promo?.planHash) return;
      const hash = promo.planHash;
      void runAction(applyingPromo, setApplyingPromo, async () => {
        await serverCall(
          approveAndApplyDeployPromotion({ data: [input.projectID(), promo.id, hash] }),
        );
      });
    },
    runReconcile() {
      const promo = input.activePromotion();
      if (!promo) return;
      void runAction(planningTarget, setPlanningTarget, async () => {
        await serverCall(reconcileDeployPromotion({ data: [input.projectID(), promo.id] }));
      });
    },
    runCancelPlan() {
      const promo = input.activePromotion();
      if (!promo || applyingPromo()) return;
      void runAction(planningTarget, setPlanningTarget, async () => {
        await serverCall(cancelDeployPromotion({ data: [input.projectID(), promo.id] }));
        input.setPlanDetailsOpen(false);
      });
    },
  };
}

function createTopologyViewMemos(input: {
  snapshot: () => SystemTopologySnapshot | null;
  activePromotion: () => DeployPromotionView | undefined;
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
  const planActionByNodeId = createMemo(() =>
    buildPlanActionMap(filteredNodes(), input.activePromotion()),
  );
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
    planActionByNodeId,
    selectedNode,
    needsOtelWiring,
  };
}

function resolveSelectedTargetId(
  list: readonly DeployTargetView[],
  preferred: string | null | undefined,
  current: string | null,
): string | null | undefined {
  if (preferred && list.some((tgt) => tgt.id === preferred)) return preferred;
  if (list.length > 0 && (!current || !list.some((tgt) => tgt.id === current))) {
    return list[0]?.id ?? null;
  }
  return undefined;
}

type LocalCanvasData = {
  topology: SystemTopologySnapshot | null;
  deployData: SystemDeployData | null;
};

function createCanvasDataLoader(props: SystemCanvasWorkspaceProps, setError: (v: string) => void) {
  const [selectedTargetId, setSelectedTargetId] = createSignal<string | null>(null);

  const isControlled = () => props.onRefresh !== undefined;
  const localQuery = createLiveQuery<LocalCanvasData>({
    scope: () =>
      !isControlled() && props.projectID && props.active !== false ? props.projectID : undefined,
    readSource: (projectId) => ({ projectId, scope: "system", resourceId: projectId }),
    staleCacheKey: (projectId) => `system-topology:${projectId}`,
    fetch: async (projectID, signal): Promise<LocalCanvasData> => {
      const request = signal ? { signal } : {};
      const [topology, deployData] = await Promise.all([
        serverCall(getProjectSystemTopology({ data: [projectID], ...request })),
        serverCall(listProjectDeployTargets({ data: [projectID], ...request })).catch(() => null),
      ]);
      return { topology, deployData };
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
      ? (props.sharedTopology ?? localQuery.data()?.topology ?? null)
      : (localQuery.data()?.topology ?? null),
  );
  const deployData = createMemo(() =>
    isControlled()
      ? (props.sharedDeployData ?? localQuery.data()?.deployData ?? null)
      : (localQuery.data()?.deployData ?? null),
  );
  const loading = createMemo(() =>
    isControlled()
      ? Boolean(props.sharedLoading)
      : localQuery.loading() ||
        (!localQuery.data() &&
          !localQuery.error() &&
          Boolean(props.projectID && props.active !== false)),
  );
  const targets = createMemo<DeployTargetView[]>(() => deployData()?.targets ?? []);
  const promotions = createMemo<DeployPromotionView[]>(() => deployData()?.promotions ?? []);
  const activeTarget = createMemo(
    () => targets().find((tgt) => tgt.id === selectedTargetId()) ?? targets()[0],
  );
  const activePromotion = createMemo(() => {
    const tgt = activeTarget();
    return tgt ? promotions().find((p) => p.targetId === tgt.id) : undefined;
  });

  createChangeEffect(
    () => [targets(), props.selectedTargetId] as const,
    ([list, preferred]) => {
      const next = resolveSelectedTargetId(list, preferred, selectedTargetId());
      if (next !== undefined) setSelectedTargetId(next);
    },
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
    deployData,
    loading,
    targets,
    activeTarget,
    activePromotion,
    setSelectedTargetId,
    refreshData,
  };
}

export function createSystemCanvasState(props: SystemCanvasWorkspaceProps) {
  const [planDetailsOpen, setPlanDetailsOpen] = createSignal(false);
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
  const runners = createPromotionRunners({
    projectID: () => props.projectID,
    activeTarget: data.activeTarget,
    activePromotion: data.activePromotion,
    setError,
    setPlanDetailsOpen,
    refreshData: data.refreshData,
  });
  const view = createTopologyViewMemos({
    snapshot: data.snapshot,
    activePromotion: data.activePromotion,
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
    planDetailsOpen,
    setPlanDetailsOpen,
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
    runners,
    view,
    openSystemChat,
    openTabOrSettings(
      tab: SystemStudioTab,
      fallbackCategory: "monitoring" | "releases" | "deployTargets",
    ) {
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
      const handoff = buildAddComponentHandoff(entry, data.activeTarget());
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
