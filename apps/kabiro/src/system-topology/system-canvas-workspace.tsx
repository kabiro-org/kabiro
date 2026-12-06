import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type {
  DeployPlanAction,
  DeployPromotionView,
  DeployTargetProvider,
  DeployTargetView,
} from "#domain/project/deploy-targets";
import {
  layoutSystemTopologyGraph,
  SYSTEM_COMPONENT_CATALOG,
  SYSTEM_NODE_HEIGHT,
  SYSTEM_NODE_WIDTH,
  type SystemBlueprintComponent,
  type SystemComponentCatalogItem,
  type SystemNodeHealth,
  type SystemNodeKind,
  type SystemNodePosition,
  type SystemTopologyNode,
  type SystemTopologySnapshot,
} from "#domain/project/system-topology";
import { plainErrorMessage } from "../command-error";
import { InfraBrandIcon, ProviderIcon } from "../deploy-targets/provider-icon";
import { formatTime, t } from "../i18n/client";
import { Icon, type IconName } from "../icon";
import { AgentOrb } from "../project-agents/agent-orb";
import {
  approveAndApplyDeployPromotion,
  listProjectDeployTargets,
  planProjectDeployPromotion,
  reconcileDeployPromotion,
} from "../server-functions/deploy-targets";
import { serverCall } from "../server-functions/result";
import {
  getProjectSystemTopology,
  saveProjectSystemBlueprint,
  saveProjectSystemLayout,
  syncProjectSystemBlueprint,
} from "../server-functions/system-topology";
import { Button } from "../ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import { BlueprintCodeWorkspace, BlueprintInspectorSection } from "./blueprint-inspector";

function detectInfraBrand(id: string, label: string): "postgres" | "redis" | null {
  const hay = `${id} ${label}`.toLowerCase();
  if (hay.includes("postgres")) return "postgres";
  if (hay.includes("redis") || hay.includes("valkey")) return "redis";
  return null;
}

export type SystemStudioTab = "topology" | "releases" | "signals" | "targets";

export type SystemCanvasWorkspaceProps = {
  projectID: string;
  projectName: string;
  projectSlug?: string | undefined;
  headerNav?: JSX.Element | undefined;
  active?: boolean | undefined;
  selectedTargetId?: string | null | undefined;
  refreshTrigger?: number | undefined;
  onNavigateTab?: ((tab: SystemStudioTab) => void) | undefined;
  onOpenSettings?:
    | ((category?: "monitoring" | "releases" | "environment" | "deployTargets") => void)
    | undefined;
  onOpenAgents?: (() => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onBuildWithOrchestrator: (input: { title: string; prompt: string }) => void;
};

function kindIcon(kind: SystemNodeKind): IconName {
  switch (kind) {
    case "release":
      return "check";
    case "service":
      return "ide";
    case "workflow":
      return "epic";
    case "datastore":
      return "knowledge";
    case "mcp":
      return "link";
    default:
      return "agent";
  }
}

function kindLabel(kind: SystemNodeKind): string {
  switch (kind) {
    case "release":
      return t("desktop.systemKindRelease");
    case "service":
      return t("desktop.systemKindService");
    case "agent":
      return t("desktop.systemKindAgent");
    case "workflow":
      return t("desktop.systemKindWorkflow");
    case "datastore":
      return t("desktop.systemKindDatastore");
    case "mcp":
      return t("desktop.systemKindMcp");
  }
}

function healthDotClass(health: SystemNodeHealth): string {
  if (health === "healthy") return "bg-[var(--color-success)]";
  if (health === "error") return "bg-[var(--color-danger)]";
  if (health === "degraded") return "bg-[var(--color-warning)]";
  return "bg-ink-faint";
}

function healthLabel(health: SystemNodeHealth): string {
  if (health === "healthy") return t("desktop.systemHealthHealthy");
  if (health === "error") return t("desktop.systemHealthError");
  if (health === "degraded") return t("desktop.systemHealthDegraded");
  return t("desktop.systemHealthObserved");
}

function formatMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}

export function SystemCanvasWorkspace(props: SystemCanvasWorkspaceProps) {
  const [snapshot, setSnapshot] = createSignal<SystemTopologySnapshot | null>(null);
  const [targets, setTargets] = createSignal<DeployTargetView[]>([]);
  const [promotions, setPromotions] = createSignal<DeployPromotionView[]>([]);
  const [canManageTargets, setCanManageTargets] = createSignal(false);
  const [selectedTargetId, setSelectedTargetId] = createSignal<string | null>(null);
  const [planningTarget, setPlanningTarget] = createSignal(false);
  const [applyingPromo, setApplyingPromo] = createSignal(false);
  const [planDetailsOpen, setPlanDetailsOpen] = createSignal(false);
  const [addMenuOpen, setAddMenuOpen] = createSignal(false);
  const [nodePositions, setNodePositions] = createSignal<Record<string, SystemNodePosition>>({});
  const [blueprintComponents, setBlueprintComponents] = createSignal<SystemBlueprintComponent[]>(
    [],
  );
  const [syncingBlueprint, setSyncingBlueprint] = createSignal(false);
  const [syncNotice, setSyncNotice] = createSignal("");
  const [codeViewOpen, setCodeViewOpen] = createSignal(false);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal("");
  const [envFilter, setEnvFilter] = createSignal<string>("all");
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | null>(null);
  const [zoom, setZoom] = createSignal(1);
  const [pan, setPan] = createSignal({ x: 0, y: 0 });

  let dragStart: { x: number; y: number; panX: number; panY: number } | null = null;
  let nodeDrag: {
    id: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null = null;
  let suppressNextNodeClick = false;
  let canvasRef: HTMLDivElement | undefined;

  function openTabOrSettings(
    tab: SystemStudioTab,
    fallbackCategory: "monitoring" | "releases" | "deployTargets",
  ) {
    if (props.onNavigateTab) {
      props.onNavigateTab(tab);
      return;
    }
    props.onOpenSettings?.(fallbackCategory);
  }

  async function loadSnapshot() {
    setLoading(true);
    setError("");
    try {
      const [next, deployData] = await Promise.all([
        serverCall(getProjectSystemTopology({ data: [props.projectID] })),
        serverCall(listProjectDeployTargets({ data: [props.projectID] })).catch(() => null),
      ]);
      setSnapshot(next);
      setNodePositions(next.nodePositions ?? {});
      setBlueprintComponents(next.blueprintComponents ?? []);
      if (deployData) {
        setTargets(deployData.targets);
        setPromotions(deployData.promotions);
        setCanManageTargets(deployData.canManage);
        const preferred = props.selectedTargetId;
        if (preferred && deployData.targets.some((tgt) => tgt.id === preferred)) {
          setSelectedTargetId(preferred);
        } else if (
          deployData.targets.length > 0 &&
          (!selectedTargetId() || !deployData.targets.some((tgt) => tgt.id === selectedTargetId()))
        ) {
          setSelectedTargetId(deployData.targets[0]?.id ?? null);
        }
      }
      if (selectedNodeId() && !next.nodes.some((n) => n.id === selectedNodeId())) {
        setSelectedNodeId(null);
      }
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setLoading(false);
    }
  }

  const activeTarget = createMemo(
    () => targets().find((tgt) => tgt.id === selectedTargetId()) ?? targets()[0],
  );

  const activePromotion = createMemo(() => {
    const tgt = activeTarget();
    if (!tgt) return undefined;
    return promotions().find((p) => p.targetId === tgt.id);
  });

  async function runPlan() {
    const tgt = activeTarget();
    if (!tgt || planningTarget()) return;
    setPlanningTarget(true);
    setError("");
    try {
      await serverCall(planProjectDeployPromotion({ data: [props.projectID, tgt.id] }));
      await loadSnapshot();
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setPlanningTarget(false);
    }
  }

  async function runApproveAndApply() {
    const promo = activePromotion();
    if (!promo?.planHash || applyingPromo()) return;
    setApplyingPromo(true);
    setError("");
    try {
      await serverCall(
        approveAndApplyDeployPromotion({ data: [props.projectID, promo.id, promo.planHash] }),
      );
      await loadSnapshot();
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setApplyingPromo(false);
    }
  }

  async function runReconcile() {
    const promo = activePromotion();
    if (!promo || planningTarget()) return;
    setPlanningTarget(true);
    setError("");
    try {
      await serverCall(reconcileDeployPromotion({ data: [props.projectID, promo.id] }));
      await loadSnapshot();
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setPlanningTarget(false);
    }
  }

  createEffect(
    () => [props.projectID, props.active, props.refreshTrigger, props.selectedTargetId] as const,
    ([id, active]) => {
      if (!id || active === false) return;
      void loadSnapshot();
    },
  );

  const filteredNodes = createMemo(() => {
    const snap = snapshot();
    if (!snap) return [];
    const env = envFilter();
    if (env === "all") return snap.nodes;
    return snap.nodes.filter(
      (node) =>
        !node.environment ||
        node.environment === env ||
        node.kind === "release" ||
        node.kind === "datastore" ||
        node.kind === "mcp",
    );
  });

  const filteredEdges = createMemo(() => {
    const snap = snapshot();
    if (!snap) return [];
    const allowed = new Set(filteredNodes().map((n) => n.id));
    return snap.edges.filter((edge) => allowed.has(edge.from) && allowed.has(edge.to));
  });

  const graph = createMemo(() =>
    layoutSystemTopologyGraph(filteredNodes(), filteredEdges(), nodePositions()),
  );

  const planActionByNodeId = createMemo(() => {
    const map = new Map<string, DeployPlanAction>();
    const promo = activePromotion();
    if (promo?.state !== "plan_ready" || !promo.plan) return map;
    for (const node of filteredNodes()) {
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
  });

  const hasCustomLayout = createMemo(() => Object.keys(nodePositions()).length > 0);

  const selectedBlueprint = createMemo<SystemBlueprintComponent | undefined>(() => {
    const id = selectedNodeId();
    if (!id) return undefined;
    return blueprintComponents().find((c) => c.id === id);
  });

  async function persistBlueprint(nextList: SystemBlueprintComponent[]) {
    setBlueprintComponents(nextList);
    try {
      await serverCall(saveProjectSystemBlueprint({ data: [props.projectID, nextList] }));
      await loadSnapshot();
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    }
  }

  async function dropCatalogComponent(entry: SystemComponentCatalogItem) {
    setAddMenuOpen(false);
    setSyncNotice("");
    const existing = blueprintComponents();
    const baseName = entry.label.split("/")[0]?.trim() || entry.label;
    const sameCount = existing.filter((c) => c.catalogId === entry.id).length;
    const name = sameCount > 0 ? `${baseName} ${sameCount + 1}` : baseName;
    const id = `bp:${entry.id}-${crypto.randomUUID().slice(0, 6)}`;
    const newComp: SystemBlueprintComponent = {
      id,
      catalogId: entry.id,
      kind: entry.kind,
      name,
      ...(entry.kind === "datastore"
        ? {
            size: "small" as const,
            ...(entry.id === "postgres"
              ? { port: 5432 }
              : entry.id === "redis-queue"
                ? { port: 6379 }
                : {}),
          }
        : { port: 3000, replicas: 1 }),
      connectsTo: [],
    };
    await persistBlueprint([...existing, newComp]);
    setSelectedNodeId(id);
  }

  function updateBlueprintComponent(next: SystemBlueprintComponent) {
    const nextList = blueprintComponents().map((item) => (item.id === next.id ? next : item));
    void persistBlueprint(nextList);
  }

  function removeBlueprintComponent(id: string) {
    const nextList = blueprintComponents()
      .filter((item) => item.id !== id)
      .map((item) => ({ ...item, connectsTo: item.connectsTo.filter((tId) => tId !== id) }));
    if (selectedNodeId() === id) setSelectedNodeId(null);
    void persistBlueprint(nextList);
  }

  async function syncBlueprint(provider: DeployTargetProvider) {
    if (syncingBlueprint()) return;
    setSyncingBlueprint(true);
    setSyncNotice("");
    setError("");
    try {
      await serverCall(
        syncProjectSystemBlueprint({
          data: [props.projectID, provider, activeTarget()?.workingDir || "infra"],
        }),
      );
      setSyncNotice(t("desktop.systemBlueprintSynced"));
      await loadSnapshot();
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setSyncingBlueprint(false);
    }
  }

  const selectedNode = createMemo<SystemTopologyNode | undefined>(() => {
    const id = selectedNodeId();
    if (!id) return undefined;
    return filteredNodes().find((n) => n.id === id);
  });

  const connectedNodeIds = createMemo(() => {
    const id = selectedNodeId();
    const set = new Set<string>();
    if (!id) return set;
    set.add(id);
    for (const edge of filteredEdges()) {
      if (edge.from === id) set.add(edge.to);
      if (edge.to === id) set.add(edge.from);
    }
    return set;
  });

  const onWindowPointerMove = (event: PointerEvent) => {
    if (nodeDrag) {
      const dx = (event.clientX - nodeDrag.startClientX) / zoom();
      const dy = (event.clientY - nodeDrag.startClientY) / zoom();
      if (!nodeDrag.moved && Math.hypot(dx, dy) > 5) {
        nodeDrag.moved = true;
      }
      if (nodeDrag.moved) {
        const nextX = Math.max(16, Math.round(nodeDrag.origX + dx));
        const nextY = Math.max(16, Math.round(nodeDrag.origY + dy));
        const draggedId = nodeDrag.id;
        setNodePositions((prev) => ({ ...prev, [draggedId]: { x: nextX, y: nextY } }));
      }
      return;
    }
    if (!dragStart) return;
    setPan({
      x: dragStart.panX + (event.clientX - dragStart.x),
      y: dragStart.panY + (event.clientY - dragStart.y),
    });
  };
  const onWindowPointerUp = () => {
    if (nodeDrag?.moved) {
      suppressNextNodeClick = true;
      const positions = nodePositions();
      void serverCall(saveProjectSystemLayout({ data: [props.projectID, positions] })).catch(
        () => {},
      );
    }
    nodeDrag = null;
    dragStart = null;
  };

  if (typeof window !== "undefined") {
    window.addEventListener("pointermove", onWindowPointerMove);
    window.addEventListener("pointerup", onWindowPointerUp);
    onCleanup(() => {
      window.removeEventListener("pointermove", onWindowPointerMove);
      window.removeEventListener("pointerup", onWindowPointerUp);
    });
  }

  function resetViewport() {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }

  function resetAutoLayout() {
    setNodePositions({});
    resetViewport();
    void serverCall(saveProjectSystemLayout({ data: [props.projectID, {}] })).catch(() => {});
  }

  function stepNode(delta: number) {
    const list = graph().positioned;
    if (list.length === 0) return;
    const idx = list.findIndex((item) => item.node.id === selectedNodeId());
    const nextIdx = idx < 0 ? 0 : (idx + delta + list.length) % list.length;
    const next = list[nextIdx];
    if (next) setSelectedNodeId(next.node.id);
  }

  return (
    <div class="col-span-full flex h-full min-h-0 w-full flex-col bg-window text-ink">
      {/* Single calm 44px Linear Top Toolbar */}
      <header class="flex h-11 flex-none items-center justify-between gap-3 border-b border-line-subtle px-5">
        <div class="flex min-w-0 items-center gap-2">
          <Show
            when={props.headerNav}
            fallback={
              <h1 class="m-0 flex-none font-sans text-[13px] font-semibold tracking-[var(--tracking-tight)] text-ink">
                {t("desktop.systemTitle")}
              </h1>
            }
          >
            <h1 class="sr-only">{t("desktop.systemTitle")}</h1>
            {props.headerNav}
          </Show>

          <Show when={(snapshot()?.summary.openIncidents ?? 0) > 0}>
            <span class="hidden items-center gap-1.5 pl-1 font-mono text-[11px] font-medium text-danger sm:inline-flex">
              <span class="size-1.5 rounded-full bg-[var(--color-danger)]" />
              <span>
                {snapshot()?.summary.openIncidents} {t("desktop.systemStatIncidents")}
              </span>
            </span>
          </Show>
        </div>

        <div class="flex flex-none items-center gap-1.5">
          {/* Whisper-quiet Linear Target or Environment Dropdown (replaces clunky segmented capsule) */}
          <Show
            when={targets().length > 0}
            fallback={
              <Show when={(snapshot()?.environments.length ?? 0) > 0}>
                <Menu>
                  <MenuTrigger
                    class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border border-line-subtle bg-transparent px-2.5 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3"
                    title={t("desktop.systemEnvFilter")}
                  >
                    <span>{envFilter() === "all" ? t("desktop.systemEnvAll") : envFilter()}</span>
                    <Icon name="chevron" />
                  </MenuTrigger>
                  <MenuContent align="end" class="w-44">
                    <MenuItem value="all" onSelect={() => setEnvFilter("all")}>
                      {envFilter() === "all"
                        ? `✓ ${t("desktop.systemEnvAll")}`
                        : t("desktop.systemEnvAll")}
                    </MenuItem>
                    <For each={snapshot()?.environments ?? []}>
                      {(env) => (
                        <MenuItem value={env} onSelect={() => setEnvFilter(env)}>
                          {envFilter() === env ? `✓ ${env}` : env}
                        </MenuItem>
                      )}
                    </For>
                  </MenuContent>
                </Menu>
              </Show>
            }
          >
            <Menu>
              <MenuTrigger
                class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border border-line-subtle bg-card px-2.5 text-xs font-medium text-ink transition-colors hover:border-line-accent [&_svg]:size-3"
                title={t("desktop.systemNavTargets")}
              >
                <Show when={activeTarget()}>
                  {(tgt) => <ProviderIcon provider={tgt().provider} size={13} />}
                </Show>
                <span class="max-w-[140px] truncate">{activeTarget()?.name}</span>
                <Show when={activeTarget()?.lastReleaseVersion}>
                  {(ver) => <span class="font-mono text-[10.5px] text-ink-faint">v{ver()}</span>}
                </Show>
                <Icon name="chevron" />
              </MenuTrigger>
              <MenuContent align="end" class="w-56">
                <For each={targets()}>
                  {(item) => (
                    <MenuItem value={item.id} onSelect={() => setSelectedTargetId(item.id)}>
                      <span class="inline-flex items-center gap-2">
                        <ProviderIcon provider={item.provider} size={13} />
                        <span>{item.id === activeTarget()?.id ? `✓ ${item.name}` : item.name}</span>
                      </span>
                    </MenuItem>
                  )}
                </For>
              </MenuContent>
            </Menu>
          </Show>

          {/* Visual Component Builder Palette */}
          <div class="relative">
            <button
              type="button"
              aria-expanded={addMenuOpen() ? "true" : "false"}
              class="inline-flex h-7.5 cursor-pointer items-center gap-1 rounded-[6px] border-0 bg-transparent px-2 text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
              onClick={() => {
                setCodeViewOpen(false);
                setAddMenuOpen((open) => !open);
              }}
            >
              <Icon name="plus" />
              <span>{t("desktop.systemAddComponent")}</span>
            </button>

            <Show when={addMenuOpen()}>
              <div
                role="menu"
                aria-label={t("desktop.systemAddComponentTitle")}
                class="absolute top-[calc(100%+6px)] right-0 z-20 grid w-72 gap-1 rounded-[10px] border border-line-strong bg-[rgb(var(--surface-rgb))]/98 p-2 text-left shadow-float backdrop-blur-md"
              >
                <p class="m-0 px-2 pt-1 pb-1.5 text-[11px] leading-snug text-ink-faint">
                  {t("desktop.systemAddComponentMenuHint")}
                </p>
                <For each={SYSTEM_COMPONENT_CATALOG}>
                  {(entry) => {
                    const brand = detectInfraBrand(entry.id, entry.label);
                    return (
                      <button
                        type="button"
                        role="menuitem"
                        class="flex cursor-pointer items-start gap-2.5 rounded-[6px] border-0 bg-transparent px-2 py-1.5 text-left shadow-none transition-colors hover:bg-code"
                        onClick={() => void dropCatalogComponent(entry)}
                      >
                        <span class="mt-0.5 inline-grid size-5.5 flex-none place-items-center rounded-[5px] bg-code text-ink-soft [&_svg]:size-3.5">
                          <Show when={brand} fallback={<Icon name={kindIcon(entry.kind)} />}>
                            {(b) => <InfraBrandIcon brand={b()} size={14} />}
                          </Show>
                        </span>
                        <span class="grid min-w-0">
                          <strong class="truncate text-xs font-medium text-ink">
                            {entry.label}
                          </strong>
                          <span class="truncate text-[11px] text-ink-muted">
                            {entry.description}
                          </span>
                        </span>
                      </button>
                    );
                  }}
                </For>
              </div>
            </Show>
          </div>

          <Show when={blueprintComponents().length > 0}>
            <button
              type="button"
              aria-pressed={codeViewOpen() ? "true" : "false"}
              data-active={codeViewOpen() ? "true" : "false"}
              class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-[6px] border border-transparent bg-transparent px-2 text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-code hover:text-ink data-[active=true]:border-line-strong data-[active=true]:bg-code data-[active=true]:text-ink [&_svg]:size-3.5"
              onClick={() => {
                setAddMenuOpen(false);
                setCodeViewOpen((open) => !open);
              }}
            >
              <Icon name="ide" />
              <span>{t("desktop.systemBlueprintTabCode")}</span>
            </button>
          </Show>

          {/* Quiet Linear Overflow Menu (Refresh, Auto-layout, Sync Blueprint, Manage Targets) */}
          <Menu>
            <MenuTrigger
              class="inline-grid size-7.5 cursor-pointer place-items-center rounded-md border-0 bg-transparent text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
              aria-label={t("desktop.systemMoreActions")}
            >
              <Icon name="more" />
            </MenuTrigger>
            <MenuContent align="end" class="w-48">
              <MenuItem value="refresh" disabled={loading()} onSelect={() => void loadSnapshot()}>
                {t("desktop.systemRefresh")}
              </MenuItem>
              <Show when={blueprintComponents().length > 0}>
                <MenuItem
                  value="sync-blueprint"
                  disabled={syncingBlueprint()}
                  onSelect={() => void syncBlueprint(activeTarget()?.provider ?? "hetzner")}
                >
                  {syncingBlueprint()
                    ? t("desktop.systemBlueprintSyncing")
                    : t("desktop.systemBlueprintSync")}
                </MenuItem>
              </Show>
              <Show when={hasCustomLayout()}>
                <MenuItem value="auto-layout" onSelect={() => resetAutoLayout()}>
                  {t("desktop.systemAutoLayout")}
                </MenuItem>
              </Show>
              <Show when={props.onNavigateTab || props.onOpenSettings}>
                <MenuItem
                  value="manage-targets"
                  onSelect={() => openTabOrSettings("targets", "deployTargets")}
                >
                  {t("desktop.deployTargetsManage")}
                </MenuItem>
              </Show>
            </MenuContent>
          </Menu>

          <Show
            when={activeTarget()}
            fallback={
              <Show when={props.onNavigateTab || props.onOpenSettings}>
                <Button
                  type="button"
                  class="primary-button h-7.5 px-3 text-xs"
                  onClick={() => openTabOrSettings("targets", "deployTargets")}
                >
                  <span>{t("desktop.deployTargetsConnect")}</span>
                </Button>
              </Show>
            }
          >
            <Show when={activePromotion()?.state !== "plan_ready"}>
              <Button
                type="button"
                class="primary-button h-7.5 px-3 text-xs"
                disabled={planningTarget()}
                onClick={() =>
                  void (activePromotion()?.state === "uncertain" ? runReconcile() : runPlan())
                }
              >
                <Icon name={activePromotion()?.state === "uncertain" ? "refresh" : "play"} />
                <span>
                  {activePromotion()?.state === "uncertain"
                    ? t("desktop.deployTargetsReconcile")
                    : planningTarget()
                      ? t("desktop.deployTargetsPlanning")
                      : t("desktop.deployTargetsPlan")}
                </span>
              </Button>
            </Show>
          </Show>
        </div>
      </header>

      <Show when={error()}>
        {(msg) => (
          <div class="border-b border-line-danger bg-danger-surface px-6 py-2 text-xs text-danger">
            {msg()}
          </div>
        )}
      </Show>

      {/* Main Split: 2D Railway-style Topology Canvas + Right Inspector OR Spacious Full-Width Pulumi TS Code View */}
      <Show
        when={!codeViewOpen()}
        fallback={
          <BlueprintCodeWorkspace
            projectSlug={props.projectSlug || "app"}
            components={blueprintComponents()}
            defaultProvider={activeTarget()?.provider ?? "hetzner"}
            syncing={syncingBlueprint()}
            syncNotice={syncNotice()}
            onSyncToRepo={(provider) => void syncBlueprint(provider)}
            onBackToCanvas={() => setCodeViewOpen(false)}
          />
        }
      >
        <div
          class={`grid min-h-0 flex-1 ${
            selectedNode() ? "grid-cols-1 lg:grid-cols-[minmax(0,1fr)_336px]" : "grid-cols-1"
          }`}
        >
          <div
            ref={canvasRef}
            role="application"
            aria-label={t("desktop.systemTitle")}
            tabindex={0}
            class="relative min-h-0 overflow-hidden bg-[radial-gradient(circle_at_1px_1px,color-mix(in_srgb,var(--color-ink)_10%,transparent)_1px,transparent_0)] [background-size:22px_22px] select-none focus:outline-none"
            onPointerDown={(event) => {
              if ((event.target as HTMLElement).closest("[data-system-node],[data-canvas-dock]")) {
                return;
              }
              dragStart = {
                x: event.clientX,
                y: event.clientY,
                panX: pan().x,
                panY: pan().y,
              };
            }}
            onWheel={(event) => {
              if (!event.ctrlKey && !event.metaKey) return;
              event.preventDefault();
              setZoom((z) =>
                Math.max(0.55, Math.min(1.6, Number((z - event.deltaY * 0.0015).toFixed(2)))),
              );
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                event.preventDefault();
                stepNode(1);
              } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                event.preventDefault();
                stepNode(-1);
              } else if (event.key === "Escape") {
                setSelectedNodeId(null);
              }
            }}
          >
            <Show
              when={!loading() || snapshot()}
              fallback={
                <div class="grid h-full place-items-center text-xs text-ink-muted">
                  {t("desktop.systemLoading")}
                </div>
              }
            >
              <Show
                when={graph().positioned.length > 0}
                fallback={
                  <div class="mx-auto flex h-full max-w-md flex-col items-center justify-center gap-3 px-6 text-center">
                    <p class="m-0 text-sm text-ink-muted">{t("desktop.systemEmpty")}</p>
                    <Show when={props.onNavigateTab || props.onOpenSettings}>
                      <Button
                        type="button"
                        class="quiet-button h-8 px-3 text-xs"
                        onClick={() => openTabOrSettings("signals", "monitoring")}
                      >
                        <Icon name="settings" />
                        <span>{t("desktop.systemConnectOtel")}</span>
                      </Button>
                    </Show>
                  </div>
                }
              >
                <div
                  class="relative origin-top-left transition-transform duration-75 ease-out"
                  style={{
                    width: `${graph().width}px`,
                    height: `${graph().height}px`,
                    transform: `translate(${pan().x}px, ${pan().y}px) scale(${zoom()})`,
                  }}
                >
                  {/* Directional Pipes */}
                  <svg
                    class="pointer-events-none absolute inset-0 overflow-visible"
                    width={graph().width}
                    height={graph().height}
                    style={{
                      width: `${graph().width}px`,
                      height: `${graph().height}px`,
                    }}
                    aria-hidden="true"
                  >
                    <For each={graph().edges}>
                      {(item) => {
                        const highlighted = () => {
                          const sel = selectedNodeId();
                          return Boolean(sel && (item.edge.from === sel || item.edge.to === sel));
                        };
                        const strokeColor = () =>
                          highlighted()
                            ? "var(--color-river-deep)"
                            : "color-mix(in srgb, var(--color-ink) 26%, transparent)";
                        const x1 = item.from.x + SYSTEM_NODE_WIDTH;
                        const y1 = item.from.y + SYSTEM_NODE_HEIGHT / 2;
                        const x2 = item.to.x;
                        const y2 = item.to.y + SYSTEM_NODE_HEIGHT / 2;
                        return (
                          <g>
                            <path
                              d={item.path}
                              fill="none"
                              data-highlighted={highlighted() ? "true" : "false"}
                              stroke={strokeColor()}
                              stroke-width={highlighted() ? "2" : "1.5"}
                            />
                            <circle
                              cx={x1}
                              cy={y1}
                              r="3.5"
                              fill="rgb(var(--surface-rgb))"
                              stroke={strokeColor()}
                              stroke-width="1.5"
                            />
                            <circle
                              cx={x2}
                              cy={y2}
                              r="3.5"
                              fill="rgb(var(--surface-rgb))"
                              stroke={strokeColor()}
                              stroke-width="1.5"
                            />
                          </g>
                        );
                      }}
                    </For>
                  </svg>

                  {/* Two-Zone Topology Nodes (Draggable + Live Plan Diff Markers) */}
                  <For each={graph().positioned}>
                    {(item) => {
                      const selected = () => selectedNodeId() === item.node.id;
                      const dimmed = () =>
                        Boolean(selectedNodeId() && !connectedNodeIds().has(item.node.id));
                      const planAction = () => planActionByNodeId().get(item.node.id);
                      const isDraft = () => item.node.source === "blueprint";
                      const brand = () => detectInfraBrand(item.node.id, item.node.label);
                      return (
                        <button
                          type="button"
                          data-system-node={item.node.id}
                          data-selected={selected() ? "true" : "false"}
                          data-dimmed={dimmed() ? "true" : "false"}
                          data-draft={isDraft() ? "true" : "false"}
                          class={`absolute grid cursor-grab overflow-hidden rounded-[10px] border bg-card p-0 text-left shadow-control transition-[border-color,box-shadow,opacity] hover:border-line-accent active:cursor-grabbing data-[dimmed=true]:opacity-55 data-[selected=true]:border-river-deep data-[selected=true]:ring-2 data-[selected=true]:ring-river-deep/20 ${
                            isDraft() ? "border-dashed border-line-strong/80" : "border-line-subtle"
                          }`}
                          style={{
                            left: `${item.x}px`,
                            top: `${item.y}px`,
                            width: `${SYSTEM_NODE_WIDTH}px`,
                            height: `${SYSTEM_NODE_HEIGHT}px`,
                          }}
                          onPointerDown={(event) => {
                            if (event.button !== 0) return;
                            event.stopPropagation();
                            setAddMenuOpen(false);
                            nodeDrag = {
                              id: item.node.id,
                              startClientX: event.clientX,
                              startClientY: event.clientY,
                              origX: item.x,
                              origY: item.y,
                              moved: false,
                            };
                          }}
                          onClick={() => {
                            if (suppressNextNodeClick) {
                              suppressNextNodeClick = false;
                              return;
                            }
                            setSelectedNodeId(selected() ? null : item.node.id);
                          }}
                        >
                          {/* Top Zone: Identity + Plan Diff Badge + Health */}
                          <div class="flex min-w-0 items-center justify-between gap-2 px-3 pt-2.5 pb-1.5">
                            <div class="flex min-w-0 items-center gap-2">
                              <Show
                                when={item.node.kind === "agent"}
                                fallback={
                                  <Show
                                    when={brand()}
                                    fallback={
                                      <span class="inline-grid size-6 flex-none place-items-center rounded-[6px] bg-code text-ink-soft [&_svg]:size-3.5">
                                        <Icon name={kindIcon(item.node.kind)} />
                                      </span>
                                    }
                                  >
                                    {(b) => <InfraBrandIcon brand={b()} size={20} />}
                                  </Show>
                                }
                              >
                                <AgentOrb seed={item.node.label.toLowerCase()} size={22} />
                              </Show>
                              <div class="grid min-w-0">
                                <strong class="truncate text-xs font-semibold text-ink">
                                  {item.node.label}
                                </strong>
                                <span class="truncate text-[10.5px] text-ink-faint">
                                  {kindLabel(item.node.kind)}
                                </span>
                              </div>
                            </div>
                            <div class="flex flex-none items-center gap-1.5">
                              <Show when={planAction()}>
                                {(act) => (
                                  <span
                                    data-plan-marker={act()}
                                    class={`inline-grid size-4.5 place-items-center rounded-full font-mono text-[10.5px] font-semibold ${
                                      act() === "create"
                                        ? "bg-success-surface text-[var(--color-success)]"
                                        : act() === "delete"
                                          ? "bg-danger-surface text-danger"
                                          : "bg-accent text-river-deep"
                                    }`}
                                    title={`Planned: ${act()}`}
                                  >
                                    {act() === "create"
                                      ? "+"
                                      : act() === "delete"
                                        ? "-"
                                        : act() === "replace"
                                          ? "↻"
                                          : "~"}
                                  </span>
                                )}
                              </Show>
                              <Show when={!isDraft()}>
                                <span
                                  class={`size-2 flex-none rounded-full ${healthDotClass(item.node.health)}`}
                                  title={healthLabel(item.node.health)}
                                />
                              </Show>
                            </div>
                          </div>

                          {/* Bottom Zone: Version / OTLP Telemetry Strip */}
                          <div class="flex items-center justify-between gap-2 border-t border-line-subtle bg-window/65 px-3 py-1.5 font-mono text-[10.5px] text-ink-muted">
                            <span class="truncate">
                              {item.node.version ||
                                item.node.subtitle ||
                                item.node.environment ||
                                "—"}
                            </span>
                            <span class="flex-none tabular-nums">
                              {isDraft()
                                ? "draft"
                                : item.node.metrics.openIncidents > 0
                                  ? `${item.node.metrics.openIncidents} err`
                                  : item.node.metrics.avgDurationMs !== null
                                    ? formatMs(item.node.metrics.avgDurationMs)
                                    : ""}
                            </span>
                          </div>
                        </button>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </Show>

            {/* Floating Bottom-Center Promotion Action Pill + Expandable Diff & Logs Popover */}
            <Show
              when={
                activeTarget() &&
                activePromotion() &&
                (activePromotion()?.state === "plan_ready" ||
                  activePromotion()?.state === "succeeded" ||
                  activePromotion()?.state === "plan_failed" ||
                  activePromotion()?.state === "failed" ||
                  activePromotion()?.state === "uncertain")
              }
            >
              {(() => {
                const target = () => activeTarget();
                const promo = () => activePromotion();
                const canApproveThis = () =>
                  target()?.environment !== "production" || canManageTargets();
                const isErrorState = () => {
                  const s = promo()?.state;
                  return s === "plan_failed" || s === "failed" || s === "uncertain";
                };
                const hasDetails = () =>
                  Boolean((promo()?.plan?.resources.length ?? 0) > 0 || promo()?.logs);
                return (
                  <div
                    data-canvas-dock="true"
                    class="absolute bottom-4 left-1/2 z-10 flex max-w-[calc(100%-12rem)] -translate-x-1/2 flex-col items-center gap-2"
                  >
                    <Show when={planDetailsOpen() && hasDetails()}>
                      <div class="w-[min(520px,calc(100vw-3rem))] max-h-[42vh] overflow-y-auto rounded-xl border border-line-strong bg-[rgb(var(--surface-rgb))]/98 p-3.5 text-xs shadow-float backdrop-blur-md">
                        <div class="mb-2 flex items-center justify-between gap-2 border-b border-line-subtle pb-2">
                          <div class="flex items-center gap-2">
                            <span class="font-medium text-ink">
                              {t("desktop.deployTargetsDetails")}
                            </span>
                            <Show when={promo()?.plan?.driftDetected}>
                              <span class="rounded-pill bg-warning-surface px-2 py-0.5 font-mono text-[10px] font-medium text-warning">
                                {t("desktop.deployTargetsDriftDetected")}
                              </span>
                            </Show>
                          </div>
                          <button
                            type="button"
                            class="cursor-pointer border-0 bg-transparent px-1 text-sm text-ink-muted hover:text-ink"
                            aria-label="Close plan details"
                            onClick={() => setPlanDetailsOpen(false)}
                          >
                            ×
                          </button>
                        </div>

                        <Show when={(promo()?.plan?.resources.length ?? 0) > 0}>
                          <div class="divide-y divide-line-subtle">
                            <For each={promo()?.plan?.resources ?? []}>
                              {(res) => (
                                <div class="flex items-center justify-between gap-3 py-1.5 font-mono text-[11px]">
                                  <div class="flex min-w-0 items-center gap-2">
                                    <span
                                      class={
                                        res.action === "create"
                                          ? "text-[var(--color-success)]"
                                          : res.action === "delete"
                                            ? "text-danger"
                                            : res.action === "same"
                                              ? "text-ink-faint"
                                              : "text-river-deep"
                                      }
                                    >
                                      {res.action === "create"
                                        ? "+"
                                        : res.action === "delete"
                                          ? "-"
                                          : res.action === "replace"
                                            ? "↻"
                                            : res.action === "same"
                                              ? "="
                                              : "~"}
                                    </span>
                                    <span class="truncate text-ink">{res.name}</span>
                                  </div>
                                  <span class="truncate text-[10px] text-ink-faint">
                                    {res.type}
                                  </span>
                                </div>
                              )}
                            </For>
                          </div>
                        </Show>

                        <Show when={promo()?.logs}>
                          {(logs) => (
                            <div class="mt-2.5 border-t border-line-subtle pt-2.5">
                              <span class="mb-1 block text-[10.5px] font-medium text-ink-faint">
                                {t("desktop.deployTargetsRunnerLogs")}
                              </span>
                              <pre class="m-0 max-h-40 overflow-auto rounded-md bg-code p-2 font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap text-ink-soft">
                                {logs()}
                              </pre>
                            </div>
                          )}
                        </Show>
                      </div>
                    </Show>

                    <div class="flex items-center gap-2.5 rounded-pill border border-line-strong bg-[rgb(var(--surface-rgb))]/95 py-1.5 pr-2 pl-3.5 text-xs shadow-float backdrop-blur-md">
                      <Show
                        when={promo()?.state === "plan_ready"}
                        fallback={
                          <>
                            <button
                              type="button"
                              class="flex min-w-0 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left text-xs text-ink-soft hover:text-ink"
                              disabled={!hasDetails()}
                              onClick={() => {
                                setPlanDetailsOpen((open) => !open);
                              }}
                            >
                              <span
                                class={`size-1.5 flex-none rounded-full ${
                                  isErrorState()
                                    ? "bg-[var(--color-danger)]"
                                    : "bg-[var(--color-success)]"
                                }`}
                              />
                              <span class="truncate">{promo()?.summaryMessage}</span>
                            </button>
                            <Show when={isErrorState()}>
                              <span class="h-3.5 w-px flex-none bg-line-subtle" />
                              <button
                                type="button"
                                class="cursor-pointer border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-ink-muted hover:text-ink disabled:opacity-45"
                                disabled={planningTarget()}
                                onClick={() =>
                                  void (promo()?.state === "uncertain" ? runReconcile() : runPlan())
                                }
                              >
                                {t("desktop.deployTargetsReplan")}
                              </button>
                            </Show>
                          </>
                        }
                      >
                        <Show when={promo()?.plan}>
                          {(plan) => (
                            <button
                              type="button"
                              aria-expanded={planDetailsOpen() ? "true" : "false"}
                              title={t("desktop.deployTargetsDetails")}
                              class="inline-flex flex-none cursor-pointer items-center gap-1.5 rounded-pill border-0 bg-transparent px-1 py-0.5 font-mono text-[11px] font-medium transition-colors hover:bg-code"
                              onClick={() => {
                                setPlanDetailsOpen((open) => !open);
                              }}
                            >
                              <Show when={plan().summary.create > 0}>
                                <span class="text-[var(--color-success)]">
                                  +{plan().summary.create}
                                </span>
                              </Show>
                              <Show when={plan().summary.update > 0}>
                                <span class="text-river-deep">~{plan().summary.update}</span>
                              </Show>
                              <Show when={plan().summary.replace > 0}>
                                <span class="text-warning">↻{plan().summary.replace}</span>
                              </Show>
                              <Show when={plan().summary.delete > 0}>
                                <span class="text-danger">-{plan().summary.delete}</span>
                              </Show>
                              <Show
                                when={
                                  plan().summary.create === 0 &&
                                  plan().summary.update === 0 &&
                                  plan().summary.replace === 0 &&
                                  plan().summary.delete === 0
                                }
                              >
                                <span class="text-ink-muted">0</span>
                              </Show>
                            </button>
                          )}
                        </Show>
                        <span class="h-3.5 w-px flex-none bg-line-subtle" />
                        <button
                          type="button"
                          class="cursor-pointer border-0 bg-transparent px-1.5 py-0.5 text-xs font-medium text-ink-muted hover:text-ink disabled:opacity-45"
                          disabled={planningTarget() || applyingPromo()}
                          onClick={() => void runPlan()}
                        >
                          {t("desktop.deployTargetsReplan")}
                        </button>
                        <Button
                          type="button"
                          class="primary-button h-7 rounded-pill px-3 text-xs"
                          disabled={applyingPromo() || !canApproveThis()}
                          title={
                            !canApproveThis()
                              ? t("desktop.deployTargetsProdManagerRequired")
                              : undefined
                          }
                          onClick={() => void runApproveAndApply()}
                        >
                          <Icon name="check" />
                          <span>
                            {applyingPromo()
                              ? t("desktop.deployTargetsApplying")
                              : t("desktop.deployTargetsApproveApply", {
                                  version: `v${promo()?.releaseVersion ?? ""}`,
                                })}
                          </span>
                        </Button>
                      </Show>
                    </div>
                  </div>
                );
              })()}
            </Show>

            {/* Floating Bottom-Left Zoom Dock */}
            <div
              data-canvas-dock="true"
              class="absolute bottom-4 left-4 z-10 inline-flex items-center gap-1 rounded-pill border border-line-subtle bg-[rgb(var(--surface-rgb))]/92 px-2 py-1 shadow-control backdrop-blur-md"
            >
              <button
                type="button"
                class="cursor-pointer rounded-pill border-0 bg-transparent px-2 py-0.5 font-mono text-xs text-ink-muted hover:bg-code hover:text-ink"
                aria-label="Zoom out"
                onClick={() => setZoom((z) => Math.max(0.55, Number((z - 0.12).toFixed(2))))}
              >
                −
              </button>
              <span class="min-w-[40px] text-center font-mono text-[11px] tabular-nums text-ink-muted">
                {Math.round(zoom() * 100)}%
              </span>
              <button
                type="button"
                class="cursor-pointer rounded-pill border-0 bg-transparent px-2 py-0.5 font-mono text-xs text-ink-muted hover:bg-code hover:text-ink"
                aria-label="Zoom in"
                onClick={() => setZoom((z) => Math.min(1.6, Number((z + 0.12).toFixed(2))))}
              >
                +
              </button>
              <button
                type="button"
                class="cursor-pointer rounded-pill border-0 bg-transparent px-2 py-0.5 text-[11px] font-medium text-ink-muted hover:bg-code hover:text-ink"
                onClick={resetViewport}
              >
                {t("desktop.systemZoomReset")}
              </button>
              <Show when={hasCustomLayout()}>
                <span class="h-3 w-px bg-line-subtle" />
                <button
                  type="button"
                  class="cursor-pointer rounded-pill border-0 bg-transparent px-2 py-0.5 text-[11px] font-medium text-ink-muted hover:bg-code hover:text-ink"
                  onClick={resetAutoLayout}
                >
                  {t("desktop.systemAutoLayout")}
                </button>
              </Show>
            </div>
          </div>

          {/* Right Hairline Inspector Drawer */}
          <Show when={selectedNode()}>
            {(node) => (
              <aside class="flex min-h-0 flex-col border-t border-line-subtle bg-card lg:border-t-0 lg:border-l">
                <div class="flex items-start justify-between gap-2 border-b border-line-subtle px-5 py-3.5">
                  <div class="flex min-w-0 items-center gap-2.5">
                    <Show
                      when={node().kind === "agent"}
                      fallback={
                        <Show
                          when={detectInfraBrand(node().id, node().label)}
                          fallback={
                            <span class="inline-grid size-7 flex-none place-items-center rounded-[6px] bg-code text-ink-soft [&_svg]:size-4">
                              <Icon name={kindIcon(node().kind)} />
                            </span>
                          }
                        >
                          {(b) => <InfraBrandIcon brand={b()} size={22} />}
                        </Show>
                      }
                    >
                      <AgentOrb seed={node().label.toLowerCase()} size={26} />
                    </Show>
                    <div class="grid min-w-0">
                      <h2 class="m-0 truncate font-sans text-sm font-semibold text-ink">
                        {node().label}
                      </h2>
                      <div class="flex items-center gap-1.5 text-[11px] text-ink-muted">
                        <Show
                          when={node().source === "blueprint"}
                          fallback={
                            <>
                              <span
                                class={`size-1.5 rounded-full ${healthDotClass(node().health)}`}
                              />
                              <span>{healthLabel(node().health)}</span>
                            </>
                          }
                        >
                          <span>Draft</span>
                        </Show>
                        <span>·</span>
                        <span>{kindLabel(node().kind)}</span>
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    class="cursor-pointer border-0 bg-transparent px-1 text-sm text-ink-muted hover:text-ink"
                    aria-label="Close inspector"
                    onClick={() => setSelectedNodeId(null)}
                  >
                    ×
                  </button>
                </div>

                <div class="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-4">
                  <Show
                    when={selectedBlueprint()}
                    fallback={
                      <div class="grid gap-4">
                        {/* Metadata Grid */}
                        <dl class="m-0 grid grid-cols-2 gap-x-4 gap-y-2.5 border-b border-line-subtle pb-4 text-xs">
                          <div>
                            <dt class="text-[11px] text-ink-faint">
                              {t("desktop.systemFieldVersion")}
                            </dt>
                            <dd class="m-0 mt-0.5 font-mono font-medium text-ink">
                              {node().version || "—"}
                            </dd>
                          </div>
                          <div>
                            <dt class="text-[11px] text-ink-faint">
                              {t("desktop.systemFieldEnv")}
                            </dt>
                            <dd class="m-0 mt-0.5 font-mono font-medium text-ink">
                              {node().environment || "—"}
                            </dd>
                          </div>
                          <div>
                            <dt class="text-[11px] text-ink-faint">
                              {t("desktop.systemFieldLatency")}
                            </dt>
                            <dd class="m-0 mt-0.5 font-mono font-medium tabular-nums text-ink">
                              {node().metrics.avgDurationMs !== null
                                ? formatMs(node().metrics.avgDurationMs ?? 0)
                                : "—"}
                            </dd>
                          </div>
                          <div>
                            <dt class="text-[11px] text-ink-faint">
                              {t("desktop.systemFieldRuns")}
                            </dt>
                            <dd class="m-0 mt-0.5 font-mono font-medium tabular-nums text-ink">
                              {node().metrics.runs > 0
                                ? `${node().metrics.runs} (${node().metrics.errors} err)`
                                : "—"}
                            </dd>
                          </div>
                        </dl>

                        <Show when={node().repoPath}>
                          {(path) => (
                            <div class="grid gap-1 border-b border-line-subtle pb-4">
                              <span class="text-[11px] text-ink-faint">
                                {t("desktop.systemFieldSource")}
                              </span>
                              <code class="truncate rounded-xs bg-code px-2 py-1 font-mono text-[11px] text-ink">
                                {path()}
                              </code>
                            </div>
                          )}
                        </Show>

                        {/* Recent OTLP Incidents */}
                        <Show when={node().recentIncidents.length > 0}>
                          <div class="grid gap-2 border-b border-line-subtle pb-4">
                            <span class="text-[11px] font-semibold tracking-[0.04em] text-ink-faint uppercase">
                              {t("desktop.systemRecentIncidents")}
                            </span>
                            <div class="divide-y divide-line-subtle">
                              <For each={node().recentIncidents}>
                                {(inc) => (
                                  <div class="grid gap-1 py-2 text-xs">
                                    <div class="flex items-start justify-between gap-2">
                                      <span class="font-medium text-ink">{inc.title}</span>
                                      <span class="font-mono text-[10px] text-ink-faint">
                                        {formatTime(inc.createdAt)}
                                      </span>
                                    </div>
                                    <Show when={inc.route || inc.version}>
                                      <span class="font-mono text-[10.5px] text-ink-muted">
                                        {[inc.version, inc.route].filter(Boolean).join(" · ")}
                                      </span>
                                    </Show>
                                    <Show when={inc.ticketId && props.onOpenTicket}>
                                      <button
                                        type="button"
                                        class="w-fit cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-river-deep hover:underline"
                                        onClick={() =>
                                          inc.ticketId && props.onOpenTicket?.(inc.ticketId)
                                        }
                                      >
                                        {t("desktop.systemOpenTicket")} →
                                      </button>
                                    </Show>
                                  </div>
                                )}
                              </For>
                            </div>
                          </div>
                        </Show>

                        {/* Calm Linear Contextual Footer Actions */}
                        <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
                          <div class="flex items-center gap-1">
                            <Show
                              when={
                                (node().kind === "agent" || node().kind === "workflow") &&
                                props.onOpenAgents
                              }
                            >
                              <button
                                type="button"
                                class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
                                onClick={() => props.onOpenAgents?.()}
                              >
                                <Icon name="agents" />
                                <span>{t("desktop.systemOpenAgentsStudio")}</span>
                              </button>
                            </Show>
                            <Show
                              when={
                                node().kind === "release" &&
                                (props.onNavigateTab || props.onOpenSettings)
                              }
                            >
                              <button
                                type="button"
                                class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
                                onClick={() => openTabOrSettings("releases", "releases")}
                              >
                                <Icon name="release" />
                                <span>{t("desktop.systemOpenReleases")}</span>
                              </button>
                            </Show>
                          </div>
                          <button
                            type="button"
                            class="quiet-button h-7.5 px-2.5 text-xs font-medium"
                            onClick={() =>
                              props.onBuildWithOrchestrator({
                                title: `${t("desktop.systemInspectAiTitle")}: ${node().label}`,
                                prompt: [
                                  `Inspect the ${kindLabel(node().kind)} component **${node().label}** in **${props.projectName}**.`,
                                  node().repoPath ? `Source path: \`${node().repoPath}\`` : "",
                                  node().version ? `Observed version: \`${node().version}\`` : "",
                                  node().recentIncidents.length > 0
                                    ? `Recent incidents:\n${node()
                                        .recentIncidents.map((i) => `- ${i.title}`)
                                        .join("\n")}`
                                    : "",
                                  "Review its architecture, dependencies, observability, or propose clean Pulumi TypeScript infrastructure updates.",
                                ]
                                  .filter(Boolean)
                                  .join("\n\n"),
                              })
                            }
                          >
                            <Icon name="agent" />
                            <span>{t("desktop.systemInspectWithAi")}</span>
                          </button>
                        </div>
                      </div>
                    }
                  >
                    {(bp) => (
                      <BlueprintInspectorSection
                        projectName={props.projectName}
                        component={bp()}
                        allNodes={filteredNodes()}
                        defaultProvider={activeTarget()?.provider ?? "hetzner"}
                        syncNotice={syncNotice()}
                        onUpdate={updateBlueprintComponent}
                        onRemove={removeBlueprintComponent}
                        onOpenCodeView={() => setCodeViewOpen(true)}
                        onRefineWithAI={(prompt) =>
                          props.onBuildWithOrchestrator({
                            title: `Refine ${bp().name}`,
                            prompt,
                          })
                        }
                      />
                    )}
                  </Show>
                </div>
              </aside>
            )}
          </Show>
        </div>
      </Show>
    </div>
  );
}
