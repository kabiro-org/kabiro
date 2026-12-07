import { createEffect, createMemo, createSignal } from "solid-js";
import type { DeployPromotionView, DeployTargetView } from "#domain/project/deploy-targets";
import type {
  SystemComponentCatalogItem,
  SystemTopologyNode,
  SystemTopologySnapshot,
} from "#domain/project/system-topology";
import { plainErrorMessage } from "../command-error";
import { t } from "../i18n/client";
import {
  approveAndApplyDeployPromotion,
  cancelDeployPromotion,
  listProjectDeployTargets,
  planProjectDeployPromotion,
  reconcileDeployPromotion,
} from "../server-functions/deploy-targets";
import { serverCall } from "../server-functions/result";
import { getProjectSystemTopology } from "../server-functions/system-topology";
import {
  buildAddComponentHandoff,
  buildConnectedNodeIds,
  buildNodeConnectionsMap,
  buildPlanActionMap,
  filterTopologyNodes,
  nodeToStudioFocus,
} from "./system-canvas-helpers";
import type { SystemCanvasWorkspaceProps, SystemStudioTab } from "./system-canvas-workspace";
import type { StudioOrchestratorHandoff, SystemDeployData } from "./system-studio-workspace";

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

async function fetchLocalCanvasData(
  projectID: string,
  callbacks: {
    setSnapshot: (v: SystemTopologySnapshot) => void;
    setDeployData: (v: SystemDeployData) => void;
    setError: (v: string) => void;
    setLoading: (v: boolean) => void;
  },
) {
  callbacks.setLoading(true);
  try {
    const [next, deploy] = await Promise.all([
      serverCall(getProjectSystemTopology({ data: [projectID] })),
      serverCall(listProjectDeployTargets({ data: [projectID] })).catch(() => null),
    ]);
    callbacks.setSnapshot(next);
    if (deploy) callbacks.setDeployData(deploy);
  } catch (cause) {
    callbacks.setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
  } finally {
    callbacks.setLoading(false);
  }
}

function createCanvasDataLoader(props: SystemCanvasWorkspaceProps, setError: (v: string) => void) {
  const [localSnapshot, setLocalSnapshot] = createSignal<SystemTopologySnapshot | null>(null);
  const [localDeployData, setLocalDeployData] = createSignal<SystemDeployData | null>(null);
  const [localLoading, setLocalLoading] = createSignal(true);
  const [selectedTargetId, setSelectedTargetId] = createSignal<string | null>(null);

  const isControlled = () => props.onRefresh !== undefined;
  const snapshot = createMemo(() =>
    isControlled() ? (props.sharedTopology ?? localSnapshot()) : localSnapshot(),
  );
  const deployData = createMemo(() =>
    isControlled() ? (props.sharedDeployData ?? localDeployData()) : localDeployData(),
  );
  const loading = createMemo(() =>
    isControlled() ? Boolean(props.sharedLoading) : localLoading(),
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

  createEffect(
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
    await fetchLocalCanvasData(props.projectID, {
      setSnapshot: setLocalSnapshot,
      setDeployData: setLocalDeployData,
      setError,
      setLoading: setLocalLoading,
    });
  }

  createEffect(
    () => [props.projectID, props.active, props.refreshTrigger] as const,
    ([id, active]) => {
      if (id && active !== false && !isControlled()) void refreshData();
    },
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

  const data = createCanvasDataLoader(props, setError);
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
      openSystemChat(buildAddComponentHandoff(entry, data.activeTarget()));
    },
  };
}
