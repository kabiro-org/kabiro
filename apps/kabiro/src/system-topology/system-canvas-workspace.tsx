import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import type {
  DeployPlanAction,
  DeployPromotionView,
  DeployTargetView,
} from "#domain/project/deploy-targets";
import {
  SYSTEM_COMPONENT_CATALOG,
  type SystemComponentCatalogItem,
  type SystemTopologyNode,
  type SystemTopologySnapshot,
} from "#domain/project/system-topology";
import { plainErrorMessage } from "../command-error";
import { InfraBrandIcon, ProviderIcon } from "../deploy-targets/provider-icon";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import {
  approveAndApplyDeployPromotion,
  cancelDeployPromotion,
  listProjectDeployTargets,
  planProjectDeployPromotion,
  reconcileDeployPromotion,
} from "../server-functions/deploy-targets";
import { serverCall } from "../server-functions/result";
import { getProjectSystemTopology } from "../server-functions/system-topology";
import { Button } from "../ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import { NodeInspectorDrawer } from "./node-inspector";
import { PromotionDock } from "./promotion-dock";
import type { StudioOrchestratorHandoff, SystemDeployData } from "./system-studio-workspace";
import {
  ArchitectureNodeCard,
  type CardConnectionChip,
  detectInfraBrand,
  kindIcon,
} from "./topology-node-card";

export type SystemStudioTab = "topology" | "releases" | "signals" | "targets";

export type SystemCanvasWorkspaceProps = {
  projectID: string;
  projectName: string;
  projectSlug?: string | undefined;
  headerNav?: JSX.Element | undefined;
  active?: boolean | undefined;
  selectedTargetId?: string | null | undefined;
  refreshTrigger?: number | undefined;
  sharedTopology?: SystemTopologySnapshot | null | undefined;
  sharedDeployData?: SystemDeployData | null | undefined;
  sharedLoading?: boolean | undefined;
  orchestratorOpen?: boolean | undefined;
  onFocusForOrchestrator?: ((focus: StudioFocus | undefined) => void) | undefined;
  onOpenStudioOrchestrator?: ((input: StudioOrchestratorHandoff) => void) | undefined;
  onRefresh?: (() => Promise<void> | void) | undefined;
  onNavigateTab?: ((tab: SystemStudioTab) => void) | undefined;
  onOpenSettings?:
    | ((category?: "monitoring" | "releases" | "environment" | "deployTargets") => void)
    | undefined;
  onOpenAgents?: ((target?: { kind: "agent" | "workflow"; id: string }) => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onBuildWithOrchestrator: (input: { title: string; prompt: string }) => void;
};

export function SystemCanvasWorkspace(props: SystemCanvasWorkspaceProps) {
  const [localSnapshot, setLocalSnapshot] = createSignal<SystemTopologySnapshot | null>(null);
  const [localDeployData, setLocalDeployData] = createSignal<SystemDeployData | null>(null);
  const [localLoading, setLocalLoading] = createSignal(true);
  const [selectedTargetId, setSelectedTargetId] = createSignal<string | null>(null);
  const [planningTarget, setPlanningTarget] = createSignal(false);
  const [applyingPromo, setApplyingPromo] = createSignal(false);
  const [planDetailsOpen, setPlanDetailsOpen] = createSignal(false);
  const [addMenuOpen, setAddMenuOpen] = createSignal(false);
  const [error, setError] = createSignal("");
  const [envFilter, setEnvFilter] = createSignal<string>("all");
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = createSignal<string | null>(null);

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
  const canManageTargets = createMemo(() => Boolean(deployData()?.canManage));
  const runnerConfigured = createMemo(() => Boolean(deployData()?.runnerConfigured));

  createEffect(
    () => [targets(), props.selectedTargetId] as const,
    ([list, preferred]) => {
      if (preferred && list.some((tgt) => tgt.id === preferred)) {
        setSelectedTargetId(preferred);
      } else if (
        list.length > 0 &&
        (!selectedTargetId() || !list.some((tgt) => tgt.id === selectedTargetId()))
      ) {
        setSelectedTargetId(list[0]?.id ?? null);
      }
    },
  );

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

  async function refreshData() {
    setError("");
    if (props.onRefresh) {
      await props.onRefresh();
      return;
    }
    setLocalLoading(true);
    try {
      const [next, deploy] = await Promise.all([
        serverCall(getProjectSystemTopology({ data: [props.projectID] })),
        serverCall(listProjectDeployTargets({ data: [props.projectID] })).catch(() => null),
      ]);
      setLocalSnapshot(next);
      if (deploy) setLocalDeployData(deploy);
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setLocalLoading(false);
    }
  }

  createEffect(
    () => [props.projectID, props.active, props.refreshTrigger] as const,
    ([id, active]) => {
      if (!id || active === false || isControlled()) return;
      void refreshData();
    },
  );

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
      await refreshData();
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
      await refreshData();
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
      await refreshData();
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setPlanningTarget(false);
    }
  }

  async function runCancelPlan() {
    const promo = activePromotion();
    if (!promo || planningTarget() || applyingPromo()) return;
    setPlanningTarget(true);
    setError("");
    try {
      await serverCall(cancelDeployPromotion({ data: [props.projectID, promo.id] }));
      setPlanDetailsOpen(false);
      await refreshData();
    } catch (cause) {
      setError(plainErrorMessage(cause instanceof Error ? cause.message : String(cause)));
    } finally {
      setPlanningTarget(false);
    }
  }

  const filteredNodes = createMemo(() => {
    const all = snapshot()?.nodes ?? [];
    const env = envFilter();
    if (env === "all") return all;
    return all.filter(
      (node) =>
        !node.environment ||
        node.environment === env ||
        node.kind === "release" ||
        node.kind === "datastore" ||
        node.kind === "mcp" ||
        node.source === "workspace",
    );
  });

  const filteredEdges = createMemo(() => {
    const allowed = new Set(filteredNodes().map((n) => n.id));
    return (snapshot()?.edges ?? []).filter(
      (edge) => allowed.has(edge.from) && allowed.has(edge.to),
    );
  });

  const architecturalTiers = createMemo(() => {
    const nodes = filteredNodes();
    const compute = nodes.filter((n) => n.kind === "service");
    const intelligence = nodes.filter((n) => n.kind === "agent" || n.kind === "workflow");
    const data = nodes.filter((n) => n.kind === "datastore" || n.kind === "mcp");
    return [
      { id: "compute", label: t("desktop.systemTierCompute"), nodes: compute },
      { id: "agents", label: t("desktop.systemTierAgents"), nodes: intelligence },
      { id: "data", label: t("desktop.systemTierData"), nodes: data },
    ].filter((tier) => tier.nodes.length > 0);
  });

  const nodeLabelById = createMemo(() => new Map(filteredNodes().map((n) => [n.id, n.label])));

  const connectionsByNodeId = createMemo(() => {
    const map = new Map<string, CardConnectionChip[]>();
    const labels = nodeLabelById();
    for (const edge of filteredEdges()) {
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
  });

  const focusNodeId = createMemo(() => hoveredNodeId() ?? selectedNodeId());

  const connectedNodeIds = createMemo(() => {
    const id = focusNodeId();
    const set = new Set<string>();
    if (!id) return set;
    set.add(id);
    for (const edge of filteredEdges()) {
      if (edge.from === id) set.add(edge.to);
      if (edge.to === id) set.add(edge.from);
    }
    return set;
  });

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

  const selectedNode = createMemo<SystemTopologyNode | undefined>(() => {
    const id = selectedNodeId();
    if (!id) return undefined;
    return filteredNodes().find((n) => n.id === id);
  });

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

  function openSystemChat(handoff: StudioOrchestratorHandoff) {
    if (props.onOpenStudioOrchestrator) {
      props.onOpenStudioOrchestrator(handoff);
      return;
    }
    props.onBuildWithOrchestrator({
      title: handoff.focus.label,
      prompt: handoff.message || handoff.focus.label,
    });
  }

  function addComponentViaOpenCode(entry: SystemComponentCatalogItem) {
    setAddMenuOpen(false);
    const target = activeTarget();
    const dir = target?.workingDir || "infra";
    const providerHint = target
      ? `${target.provider} (${target.environment}${target.stackConfig?.["region"] ? `, region ${target.stackConfig["region"]}` : ""})`
      : "our project stack";
    openSystemChat({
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
    });
  }

  function applyWebPostgresStarter() {
    const target = activeTarget();
    const dir = target?.workingDir || "infra";
    const providerHint = target
      ? `${target.provider} (${target.environment}${target.stackConfig?.["region"] ? `, region ${target.stackConfig["region"]}` : ""})`
      : "Kubernetes / Hetzner";
    openSystemChat({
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
    });
  }

  function handOffFullSystemToAi() {
    const target = activeTarget();
    openSystemChat({
      focus: {
        studio: "system",
        kind: "topology",
        id: target ? `target:${target.id}` : "topology:root",
        label: target ? `${props.projectName} · ${target.name}` : `${props.projectName} Topology`,
        ...(target ? { subtitle: `${target.provider} · ${target.environment}` } : {}),
      },
      autoSend: false,
    });
  }

  function handOffOtelInstrumentationToAi() {
    openSystemChat({
      focus: {
        studio: "system",
        kind: "topology",
        id: "otel:instrumentation",
        label: "OpenTelemetry OTLP",
        subtitle: props.projectName,
      },
      mode: "build",
      message:
        "Wire standard OpenTelemetry OTLP tracing into our services using Kabiro's OTLP environment variables so live health and dependencies appear on System Studio.",
      autoSend: true,
    });
  }

  const needsOtelWiring = createMemo(
    () =>
      (snapshot()?.summary.productionTraces ?? 0) === 0 &&
      filteredNodes().some((n) => n.kind === "service"),
  );

  return (
    <div class="col-span-full flex h-full min-h-0 w-full flex-col bg-transparent text-ink">
      {/* Single calm 44px Linear Top Toolbar */}
      <header
        class={`flex h-11 flex-none items-center justify-between gap-2 border-b border-line-subtle ${
          props.orchestratorOpen ? "px-3.5" : "px-5"
        }`}
      >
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
        </div>

        <div class="flex flex-none items-center gap-1.5">
          <Show when={(snapshot()?.environments.length ?? 0) > 1 && !props.orchestratorOpen}>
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

          <Show when={targets().length > 0}>
            <Menu>
              <MenuTrigger
                class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border border-line-subtle bg-card px-2.5 text-xs font-medium text-ink transition-colors hover:border-line-accent [&_svg]:size-3"
                title={t("desktop.systemNavTargets")}
              >
                <Show when={activeTarget()}>
                  {(tgt) => <ProviderIcon provider={tgt().provider} size={13} />}
                </Show>
                <span
                  class={`truncate ${props.orchestratorOpen ? "max-w-[84px]" : "max-w-[84px] sm:max-w-[140px]"}`}
                >
                  {activeTarget()?.name}
                </span>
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

            <Show when={activeTarget()?.liveUrls[0]}>
              {(url) => (
                <a
                  href={url()}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={url()}
                  class="hidden h-7.5 items-center gap-1 rounded-md border border-line-subtle bg-card px-2.5 font-mono text-[11px] font-medium text-ink no-underline transition-colors hover:border-line-accent hover:text-river-deep md:inline-flex"
                >
                  <span class="size-1.5 rounded-full bg-[var(--color-success)]" />
                  <span>{t("desktop.deployTargetsVisitLive")}</span>
                  <span>↗</span>
                </a>
              )}
            </Show>
          </Show>

          <div class="relative">
            <button
              type="button"
              aria-expanded={addMenuOpen() ? "true" : "false"}
              aria-label={t("desktop.systemAddComponent")}
              title={t("desktop.systemAddComponent")}
              class={`inline-flex h-7.5 cursor-pointer items-center justify-center gap-1 rounded-[6px] border-0 bg-transparent text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5 ${
                props.orchestratorOpen ? "w-7.5 px-0 2xl:w-auto 2xl:px-2" : "px-2"
              }`}
              onClick={() => setAddMenuOpen((open) => !open)}
            >
              <Icon name="plus" />
              <span class={props.orchestratorOpen ? "hidden 2xl:inline" : "hidden sm:inline"}>
                {t("desktop.systemAddComponent")}
              </span>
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
                        onClick={() => addComponentViaOpenCode(entry)}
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

          <Show when={!props.orchestratorOpen}>
            <button
              type="button"
              aria-label={t("desktop.systemModelWithAi")}
              title={t("desktop.systemModelWithAi")}
              class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-[6px] border-0 bg-transparent px-2 text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
              onClick={() => handOffFullSystemToAi()}
            >
              <Icon name="agent" />
              <span class="hidden md:inline">{t("desktop.systemModelWithAi")}</span>
            </button>
          </Show>

          <Menu>
            <MenuTrigger
              class="inline-grid size-7.5 cursor-pointer place-items-center rounded-md border-0 bg-transparent text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
              aria-label={t("desktop.systemMoreActions")}
            >
              <Icon name="more" />
            </MenuTrigger>
            <MenuContent align="end" class="w-48">
              <MenuItem value="refresh" disabled={loading()} onSelect={() => void refreshData()}>
                {t("desktop.systemRefresh")}
              </MenuItem>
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
            <Show
              when={
                activePromotion()?.state !== "plan_ready" &&
                activePromotion()?.state !== "planning" &&
                activePromotion()?.state !== "applying"
              }
            >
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

      <div
        class={`grid min-h-0 flex-1 ${
          selectedNode() && !props.orchestratorOpen
            ? "grid-cols-1 lg:grid-cols-[minmax(0,1fr)_336px]"
            : "grid-cols-1"
        }`}
      >
        {/* Calm Linear Ops Center + Structured Architectural Stack */}
        <div class="min-h-0 overflow-y-auto">
          <Show
            when={!loading() || snapshot()}
            fallback={
              <div class="grid h-full place-items-center text-xs text-ink-muted">
                {t("desktop.systemLoading")}
              </div>
            }
          >
            <Show
              when={architecturalTiers().length > 0 || activeTarget()}
              fallback={
                <div class="mx-auto flex h-full max-w-lg flex-col items-center justify-center gap-4 px-6 text-center">
                  <p class="m-0 text-sm text-ink-muted">{t("desktop.systemEmpty")}</p>
                  <div class="flex flex-wrap items-center justify-center gap-2">
                    <Button
                      type="button"
                      class="primary-button h-8 px-3.5 text-xs"
                      onClick={() => applyWebPostgresStarter()}
                    >
                      <Icon name="plus" />
                      <span>{t("desktop.systemStarterWebPostgres")}</span>
                    </Button>
                    <Show when={props.onNavigateTab || props.onOpenSettings}>
                      <Button
                        type="button"
                        class="quiet-button h-8 px-3 text-xs"
                        onClick={() => openTabOrSettings("targets", "deployTargets")}
                      >
                        <Icon name="cloud" />
                        <span>{t("desktop.deployTargetsConnect")}</span>
                      </Button>
                      <Button
                        type="button"
                        class="quiet-button h-8 px-3 text-xs"
                        onClick={() => openTabOrSettings("signals", "monitoring")}
                      >
                        <Icon name="signal" />
                        <span>{t("desktop.systemConnectOtel")}</span>
                      </Button>
                    </Show>
                  </div>
                </div>
              }
            >
              <div class="mx-auto flex w-full max-w-5xl flex-col gap-5 px-6 py-6">
                <Show
                  when={
                    activeTarget() && activePromotion() && activePromotion()?.state !== "cancelled"
                  }
                >
                  <PromotionDock
                    target={activeTarget() as DeployTargetView}
                    promotion={activePromotion() as DeployPromotionView}
                    canManageTargets={canManageTargets()}
                    runnerConfigured={runnerConfigured()}
                    planning={planningTarget()}
                    applying={applyingPromo()}
                    detailsOpen={planDetailsOpen()}
                    onToggleDetails={() => setPlanDetailsOpen((open) => !open)}
                    onCloseDetails={() => setPlanDetailsOpen(false)}
                    onReplan={() => void runPlan()}
                    onReconcile={() => void runReconcile()}
                    onCancelPlan={() => void runCancelPlan()}
                    onApproveAndApply={() => void runApproveAndApply()}
                    onModelWithAi={() => handOffFullSystemToAi()}
                  />
                </Show>

                <Show when={(snapshot()?.summary.openIncidents ?? 0) > 0}>
                  <div class="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-line-danger/60 bg-danger-surface/65 px-4 py-2.5 text-xs">
                    <div class="flex items-center gap-2 text-danger">
                      <span class="size-2 rounded-full bg-[var(--color-danger)]" />
                      <strong class="font-medium">
                        {snapshot()?.summary.openIncidents} {t("desktop.systemStatIncidents")}
                      </strong>
                      <Show when={snapshot()?.recentIncidents[0]}>
                        {(inc) => <span class="truncate text-ink-soft">— {inc().title}</span>}
                      </Show>
                    </div>
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent text-xs font-medium text-danger hover:underline"
                      onClick={() => openTabOrSettings("signals", "monitoring")}
                    >
                      {t("desktop.systemNavSignals")} →
                    </button>
                  </div>
                </Show>

                <section class="grid gap-5 rounded-[12px] border border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_72%,transparent)] p-5">
                  <div class="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle pb-3.5 text-xs">
                    <div class="flex flex-wrap items-center gap-2.5">
                      <Show
                        when={activeTarget()}
                        fallback={<span class="font-medium text-ink">{props.projectName}</span>}
                      >
                        {(tgt) => (
                          <>
                            <ProviderIcon provider={tgt().provider} size={16} />
                            <strong class="font-semibold text-ink">{tgt().name}</strong>
                            <span class="rounded-pill bg-accent px-2 py-0.5 font-mono text-[10px] font-medium text-river-deep">
                              {tgt().environment}
                            </span>
                            <Show when={tgt().stackConfig?.["region"]}>
                              {(reg) => (
                                <span class="font-mono text-[11px] text-ink-faint">{reg()}</span>
                              )}
                            </Show>
                          </>
                        )}
                      </Show>
                      <Show when={snapshot()?.latestRelease}>
                        {(rel) => (
                          <span class="font-mono text-[11px] text-ink-muted">
                            · v{rel().version} ({rel().commitSha.slice(0, 7)})
                          </span>
                        )}
                      </Show>
                    </div>

                    <div class="flex flex-wrap items-center gap-2.5 font-mono text-[11px] text-ink-muted">
                      <Show when={snapshot()}>
                        {(snap) => (
                          <span class="inline-flex items-center gap-1.5 tabular-nums">
                            <span
                              class={`size-1.5 rounded-full ${
                                snap().summary.openIncidents > 0
                                  ? "bg-[var(--color-danger)]"
                                  : snap().summary.productionTraces > 0
                                    ? "bg-[var(--color-success)]"
                                    : "bg-ink-faint"
                              }`}
                            />
                            <span>
                              {t("desktop.systemStatsSummary", {
                                nodes: String(filteredNodes().length),
                                traces: String(snap().summary.productionTraces),
                              })}
                            </span>
                          </span>
                        )}
                      </Show>
                      <Show when={needsOtelWiring()}>
                        <span class="h-3 w-px bg-line-subtle" />
                        <button
                          type="button"
                          class="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-sans text-[11px] font-medium text-river-deep shadow-none hover:underline [&_svg]:size-3"
                          onClick={() => handOffOtelInstrumentationToAi()}
                        >
                          <Icon name="agent" />
                          <span>{t("desktop.systemInstrumentWithAi")}</span>
                        </button>
                      </Show>
                    </div>
                  </div>

                  <Show
                    when={architecturalTiers().length > 0}
                    fallback={
                      <div class="flex flex-wrap items-center justify-between gap-3 py-6 text-xs text-ink-muted">
                        <span>{t("desktop.systemEmpty")}</span>
                        <Button
                          type="button"
                          class="quiet-button h-7.5 px-3 text-xs"
                          onClick={() => applyWebPostgresStarter()}
                        >
                          <Icon name="plus" />
                          <span>{t("desktop.systemStarterWebPostgres")}</span>
                        </Button>
                      </div>
                    }
                  >
                    <div class="grid gap-5">
                      <For each={architecturalTiers()}>
                        {(tier, idx) => (
                          <div
                            class={
                              idx() > 0
                                ? "grid gap-2.5 border-t border-line-subtle pt-4"
                                : "grid gap-2.5"
                            }
                          >
                            <div class="flex items-center justify-between">
                              <span class="font-mono text-[10.5px] font-semibold tracking-[0.05em] text-ink-faint uppercase">
                                {tier.label}
                              </span>
                              <span class="font-mono text-[10.5px] tabular-nums text-ink-faint">
                                {tier.nodes.length}
                              </span>
                            </div>
                            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                              <For each={tier.nodes}>
                                {(node) => {
                                  const activeFocus = () => focusNodeId();
                                  const isConnected = () =>
                                    Boolean(activeFocus() && connectedNodeIds().has(node.id));
                                  return (
                                    <ArchitectureNodeCard
                                      node={node}
                                      selected={selectedNodeId() === node.id}
                                      connectedHighlight={
                                        isConnected() && selectedNodeId() !== node.id
                                      }
                                      dimmed={Boolean(activeFocus() && !isConnected())}
                                      planAction={planActionByNodeId().get(node.id)}
                                      connections={connectionsByNodeId().get(node.id) ?? []}
                                      onHoverChange={(hovered) =>
                                        setHoveredNodeId(hovered ? node.id : null)
                                      }
                                      onClick={() => {
                                        const nextId =
                                          selectedNodeId() === node.id ? null : node.id;
                                        setSelectedNodeId(nextId);
                                        if (props.orchestratorOpen) {
                                          props.onFocusForOrchestrator?.(
                                            nextId ? nodeToStudioFocus(node) : undefined,
                                          );
                                        }
                                      }}
                                    />
                                  );
                                }}
                              </For>
                            </div>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                </section>
              </div>
            </Show>
          </Show>
        </div>

        <Show when={!props.orchestratorOpen ? selectedNode() : undefined}>
          {(node) => (
            <NodeInspectorDrawer
              projectName={props.projectName}
              node={node()}
              liveUrl={activeTarget()?.liveUrls[0]}
              onClose={() => setSelectedNodeId(null)}
              onOpenAgents={props.onOpenAgents}
              onOpenReleases={
                props.onNavigateTab || props.onOpenSettings
                  ? () => openTabOrSettings("releases", "releases")
                  : undefined
              }
              onOpenTicket={props.onOpenTicket}
              onOpenStudioOrchestrator={(handoff) => openSystemChat(handoff)}
              onBuildWithOrchestrator={props.onBuildWithOrchestrator}
            />
          )}
        </Show>
      </div>
    </div>
  );
}
