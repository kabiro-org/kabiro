import { useNavigate } from "@tanstack/solid-router";
import {
  createMemo,
  createSignal,
  For,
  lazy,
  Match,
  onCleanup,
  Show,
  Switch,
  untrack,
} from "solid-js";
import type { ContextItem } from "#domain/conversation";
import type {
  ObservedOtelService,
  SystemTopologyNode,
  SystemTopologySnapshot,
} from "#domain/system-topology";
import { useDesktopShell, useStudioWindowChrome } from "../../app/desktop/desktop-space-state";
import { formatTime, t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { PaneBoundary } from "../../app/ui/feedback";
import { Icon } from "../../app/ui/icon";
import {
  StudioChrome,
  WINDOW_HEADER_TAB_CLASS,
  WINDOW_HEADER_TAB_INDICATOR_CLASS,
} from "../../app/ui/workspace-chrome";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { NodeInspectorDrawer, SYSTEM_TIERS, SystemArchitectureStack } from "./system-panels";

const MonitoringSettings = lazy(() =>
  import("../../integrations/monitoring/settings").then((m) => ({ default: m.MonitoringSettings })),
);
const ReleaseSettings = lazy(() =>
  import("../releases/settings").then((m) => ({ default: m.ReleaseSettings })),
);

export type SystemStudioTab = "topology" | "releases" | "signals";

export async function openWorkspaceWithDraft(
  openWorkspace: () => Promise<void>,
  seedDraft: () => void,
  canSeed: () => boolean,
) {
  await openWorkspace();
  if (canSeed()) seedDraft();
}

const TABS = [
  { id: "topology", icon: "system", labelKey: "desktop.systemNavTopology" },
  { id: "releases", icon: "release", labelKey: "common.releases" },
  { id: "signals", icon: "signal", labelKey: "desktop.systemNavSignals" },
] as const;

const nodeFocus = (node: SystemTopologyNode): ContextItem => ({
  kind: node.kind === "datastore" ? "datastore" : "service",
  id: node.id,
  label: node.label,
  subtitle: node.tech || undefined,
  meta: { health: node.health, source: node.source },
});

export function SystemStudioWorkspace(props: {
  projectID: string;
  initialTab?: SystemStudioTab | undefined;
}) {
  const {
    permissions,
    board,
    studio,
    coding,
    windowState,
    selectedProjectID,
    personalWorkspaceID,
    requestComposer,
    commands: { project, runtime, space },
  } = useDesktopShell();
  const windowChrome = useStudioWindowChrome();
  const paneActive = () =>
    windowState.workspaceVisible() && windowState.desktopSpace() === "system";
  const orchestratorOpen = () => windowState.agentOpen();
  const projectName = () => board.selectedProject()?.name ?? t("common.project");
  const canDevelop = () => permissions.canDevelopProject();
  const openIDE = (file?: { path: string; line?: number }) =>
    file?.path ? void runtime.openIDEFile(file.path, file.line) : void space.openPersonalIDE();
  const openStudioOrchestrator = async (req: { focus: ContextItem; message?: string }) => {
    if (!selectedProjectID()) return;
    const trimmed = req.message?.trim();
    studio.resetDismissedPassive();
    studio.setActiveContextItem(req.focus);
    await space.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
    requestComposer({ ...(trimmed ? { text: trimmed, replace: true } : {}), focus: true });
  };

  const navigate = useNavigate();
  const activeTab = (): SystemStudioTab => props.initialTab ?? "topology";
  const setActiveTab = (tab: SystemStudioTab) => {
    void navigate({
      to: "/projects/$projectId/system",
      params: { projectId: props.projectID },
      search: (prev) => ({ ...(prev as Record<string, unknown>), tab }),
    });
  };
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | null>(() => {
    activeTab();
    return null;
  });
  createChangeEffect(
    activeTab,
    (tab) => {
      if (tab !== "topology") studio.setActiveContextItem(undefined);
    },
    { defer: true },
  );
  onCleanup(() => {
    const cur = untrack(studio.activeContextItem);
    if (cur && ["service", "datastore", "topology", "release", "incident"].includes(cur.kind))
      studio.setActiveContextItem(undefined);
  });

  const queryScope = createMemo(() => {
    if (!props.projectID || !paneActive() || activeTab() === "signals") return undefined;
    return { projectID: props.projectID, includeRepo: activeTab() === "topology" };
  });
  const studioQuery = createAsyncRead<
    SystemTopologySnapshot,
    { projectID: string; includeRepo: boolean }
  >({
    scope: queryScope,
    readSource: ({ projectID }) => ({
      projectId: projectID,
      scope: "system",
      resourceId: projectID,
    }),
    fetch: ({ projectID, includeRepo }, signal) =>
      rpc.getProjectSystemTopology({ projectId: projectID, options: { includeRepo } }, signal),
    fallbackError: t("desktop.systemEmpty"),
  });

  const topology = () => studioQuery.data() ?? null;
  const loading = () =>
    studioQuery.loading() || (Boolean(queryScope()) && studioQuery.data() === undefined);

  const graph = createMemo(() => {
    const nodes = topology()?.nodes ?? [];
    const labels = new Map(nodes.map((n) => [n.id, n.label]));
    const connectionsByNodeId = new Map<
      string,
      Array<{ targetId: string; targetLabel: string; detail?: string }>
    >();
    for (const e of topology()?.edges ?? []) {
      const targetLabel = labels.get(e.to);
      if (!targetLabel) continue;
      let list = connectionsByNodeId.get(e.from);
      if (!list) {
        list = [];
        connectionsByNodeId.set(e.from, list);
      }
      list.push({ targetId: e.to, targetLabel, ...(e.label ? { detail: e.label } : {}) });
    }
    const tiers = SYSTEM_TIERS.map(([id, key]) => ({
      id,
      label: t(key),
      nodes: nodes.filter((n) => n.tier === id),
    })).filter((tier) => tier.nodes.length > 0);
    return { nodes, tiers, connectionsByNodeId };
  });

  const selectedNode = createMemo(() =>
    selectedNodeId() ? graph().nodes.find((n) => n.id === selectedNodeId()) : undefined,
  );
  const envGroups = createMemo(() => {
    const byEnv = new Map<string, ObservedOtelService[]>();
    for (const svc of topology()?.observedServices ?? []) {
      const env = svc.environment || "default";
      let list = byEnv.get(env);
      if (!list) {
        list = [];
        byEnv.set(env, list);
      }
      if (!list.some((s) => s.name === svc.name && s.version === svc.version)) list.push(svc);
    }
    return [...byEnv.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([environment, services]) => ({ environment, services }));
  });
  const tabBadge = (id: SystemStudioTab) => {
    const [inc, rel] = [topology()?.summary.openIncidents ?? 0, topology()?.releases.length ?? 0];
    return id === "signals" && inc > 0
      ? { count: inc, danger: true }
      : id === "releases" && rel > 0
        ? { count: rel, danger: false }
        : null;
  };

  return (
    <div class="col-span-full flex h-full min-h-0 w-full flex-col bg-transparent text-ink">
      <StudioChrome
        windowChrome={windowChrome()}
        hasActions={activeTab() === "topology"}
        start={
          <span class="inline-flex min-w-0 items-center gap-1.5">
            <Show when={activeTab() === "topology"}>
              <h1 class="sr-only">{t("desktop.systemTitle")}</h1>
            </Show>
            <span
              class="desktop-pane-icon inline-grid size-4 flex-none place-items-center text-ink-muted [&_svg]:size-[15px]"
              aria-hidden="true"
            >
              <Icon name="system" />
            </span>
            <strong class="hidden text-sm font-semibold text-ink sm:inline">
              {t("common.system")}
            </strong>
          </span>
        }
        center={
          <nav
            aria-label={t("desktop.systemNavAria")}
            class={[
              "flex h-[42px] min-w-0 items-stretch overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
              orchestratorOpen() ? "gap-3.5" : "gap-5",
            ]}
          >
            <For each={TABS}>
              {(tab) => {
                const active = () => activeTab() === tab.id;
                return (
                  <button
                    type="button"
                    aria-current={active() ? "page" : undefined}
                    data-active={String(active())}
                    class={WINDOW_HEADER_TAB_CLASS}
                    onClick={() => setActiveTab(tab.id)}
                  >
                    <Icon name={tab.icon} weight={active() ? "duotone" : "regular"} />
                    <span>{t(tab.labelKey)}</span>
                    <Show when={tabBadge(tab.id)}>
                      {(b) => (
                        <span
                          class={[
                            "font-mono text-[10.5px] tabular-nums",
                            b().danger ? "font-semibold text-danger" : "text-ink-faint",
                          ]}
                        >
                          {b().count}
                        </span>
                      )}
                    </Show>
                    {active() && <span class={WINDOW_HEADER_TAB_INDICATOR_CLASS} />}
                  </button>
                );
              }}
            </For>
          </nav>
        }
        actions={
          <Show when={activeTab() === "topology"}>
            <button
              type="button"
              class="inline-flex h-7 min-h-0 cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 text-xs font-medium text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink [&_svg]:size-3.5"
              onClick={() => void studioQuery.reload()}
            >
              <Icon name="refresh" />
              <span>{t("desktop.systemRefresh")}</span>
            </button>
          </Show>
        }
      />

      <Switch>
        <Match when={activeTab() === "topology"}>
          <div
            class={[
              "grid min-h-0 flex-1 grid-cols-1",
              selectedNode()
                ? orchestratorOpen()
                  ? "2xl:grid-cols-[minmax(0,1fr)_340px]"
                  : "lg:grid-cols-[minmax(0,1fr)_356px]"
                : undefined,
            ]}
          >
            <div class="min-h-0 overflow-y-auto">
              <Show
                when={loading() && !topology()}
                fallback={
                  <Show
                    when={
                      graph().tiers.length > 0 || (topology()?.deliveryArtifacts.length ?? 0) > 0
                    }
                    fallback={
                      <div class="mx-auto flex h-full max-w-xl flex-col items-center justify-center gap-5 px-6 py-10 text-center">
                        <div
                          class="flex flex-wrap items-center justify-center gap-2 text-xs text-ink-faint select-none"
                          aria-hidden="true"
                        >
                          <span class="inline-flex items-center gap-1.5 rounded-sm border border-dashed border-line-default bg-subpane/70 px-3 py-1.5 font-mono text-[11px]">
                            <Icon name="preview" />
                            <span>{t("desktop.systemKindApp")}</span>
                          </span>
                          <span class="opacity-60">→</span>
                          <span class="inline-flex items-center gap-1.5 rounded-sm border border-dashed border-line-default bg-subpane/70 px-3 py-1.5 font-mono text-[11px]">
                            <Icon name="ide" />
                            <span>{t("desktop.systemKindService")}</span>
                          </span>
                          <span class="opacity-60">→</span>
                          <span class="inline-flex items-center gap-1.5 rounded-sm border border-dashed border-line-default bg-subpane/70 px-3 py-1.5 font-mono text-[11px]">
                            <Icon name="database" />
                            <span>{t("desktop.systemKindDatastore")}</span>
                          </span>
                        </div>
                        <div class="grid gap-1.5">
                          <h2 class="m-0 font-sans text-md font-semibold text-ink">
                            {t("desktop.systemEmptyTitle")}
                          </h2>
                          <p class="m-0 max-w-[46ch] text-xs leading-relaxed text-ink-muted">
                            {t("desktop.systemEmpty")}
                          </p>
                        </div>
                        <div class="flex flex-wrap items-center justify-center gap-2">
                          <Show when={canDevelop()}>
                            <Button
                              type="button"
                              variant="primary"
                              size="sm"
                              onClick={() =>
                                void openWorkspaceWithDraft(
                                  () => space.openPersonalIDE(),
                                  () => {
                                    coding.setDraft(t("desktop.systemMapWithKabiroPrompt"));
                                  },
                                  () =>
                                    selectedProjectID() === props.projectID &&
                                    windowState.desktopSpace() === "ide" &&
                                    Boolean(personalWorkspaceID()) &&
                                    coding.sessionKey().startsWith(`${personalWorkspaceID()}:`) &&
                                    !coding.draft()?.trim(),
                                )
                              }
                            >
                              <Icon name="ide" />
                              <span>{t("desktop.systemMapWithKabiro")}</span>
                            </Button>
                          </Show>
                          <Button
                            type="button"
                            variant={canDevelop() ? "quiet" : "primary"}
                            size="sm"
                            onClick={() => setActiveTab("signals")}
                          >
                            <Icon name="signal" />
                            <span>{t("desktop.systemConnectOtel")}</span>
                          </Button>
                        </div>
                      </div>
                    }
                  >
                    <div class="mx-auto flex w-full max-w-5xl flex-col gap-5 px-6 pt-6 pb-24">
                      <SystemArchitectureStack
                        projectName={projectName()}
                        snapshot={topology()}
                        tiers={graph().tiers}
                        connectionsByNodeId={graph().connectionsByNodeId}
                        selectedNodeId={selectedNodeId()}
                        onSelectNode={(node) => {
                          const nextId = selectedNodeId() === node.id ? null : node.id;
                          setSelectedNodeId(nextId);
                          studio.resetDismissedPassive();
                          studio.setActiveContextItem(nextId ? nodeFocus(node) : undefined);
                        }}
                        onOpenIDE={canDevelop() ? openIDE : undefined}
                        onOpenSignals={() => setActiveTab("signals")}
                      />
                    </div>
                  </Show>
                }
              >
                <div class="mx-auto flex w-full max-w-5xl px-6 py-6 text-xs text-ink-muted">
                  {t("common.loading")}
                </div>
              </Show>
            </div>
            <Show when={selectedNode()}>
              {(node) => (
                <NodeInspectorDrawer
                  node={node()}
                  onClose={() => {
                    setSelectedNodeId(null);
                    studio.setActiveContextItem(undefined);
                  }}
                  onOpenIDE={canDevelop() ? openIDE : undefined}
                  onDraftTicket={() =>
                    project.openTicketDraft({
                      id: crypto.randomUUID(),
                      title: `System update: ${node().label}`.slice(0, 140),
                      description:
                        `Component: **${node().label}** (${node().tech || node().kind}) in ${projectName()}${node().subtitle ? `\nRole: ${node().subtitle}` : ""}${
                          node().evidencePaths.length
                            ? `\n\nRelevant files:\n${node()
                                .evidencePaths.map((p) => `- \`${p}\``)
                                .join("\n")}`
                            : ""
                        }\n\nDescribe the intended architecture or runtime change and acceptance criteria:\n- `.slice(
                          0,
                          10_000,
                        ),
                    })
                  }
                  onDiscuss={() => void openStudioOrchestrator({ focus: nodeFocus(node()) })}
                />
              )}
            </Show>
          </div>
        </Match>

        <Match when={activeTab() === "releases"}>
          <div class="min-h-0 flex-1 overflow-y-auto">
            <div class="mx-auto flex w-full max-w-[var(--settings-canvas-max,52rem)] flex-col gap-6 px-6 pt-5 pb-24 max-[760px]:px-4">
              <ol class="m-0 grid list-none grid-cols-1 gap-2 border-b border-line-subtle p-0 pb-5 sm:grid-cols-3">
                <li class="grid gap-0.5 rounded-sm border border-line-subtle bg-subpane px-3 py-2">
                  <span class="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-ink-faint">
                    01 · {t("desktop.systemFlowStepPublishTitle")}
                  </span>
                  <span class="text-xs text-ink-muted">
                    {t("desktop.systemFlowStepPublishDesc")}
                  </span>
                </li>
                <li class="grid gap-0.5 rounded-sm border border-line-subtle bg-subpane px-3 py-2">
                  <span class="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-ink-faint">
                    02 · {t("desktop.systemFlowStepDeployTitle")}
                  </span>
                  <span class="text-xs text-ink-muted">
                    {t("desktop.systemFlowStepDeployDesc")}
                  </span>
                </li>
                <li class="grid gap-0.5 rounded-sm border border-line-subtle bg-subpane px-3 py-2">
                  <span class="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-ink-faint">
                    03 · {t("desktop.systemFlowStepObserveTitle")}
                  </span>
                  <span class="text-xs text-ink-muted">
                    {t("desktop.systemFlowStepObserveDesc")}
                  </span>
                </li>
              </ol>
              <section class="grid gap-2.5 border-b border-line-subtle pb-5">
                <div class="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 class="m-0 font-sans text-md font-semibold leading-[var(--leading-label)] tracking-[-0.015em] text-ink">
                    {t("desktop.systemObservedVersionsTitle")}
                  </h2>
                  <span class="font-mono text-[10.5px] font-medium uppercase tracking-[0.04em] text-ink-faint">
                    {t("desktop.systemEnvMatrixTitle")}
                  </span>
                </div>
                <Show
                  when={envGroups().length > 0}
                  fallback={
                    <div class="flex flex-wrap items-center justify-between gap-3 rounded-sm border border-line-subtle bg-subpane px-3.5 py-3 text-xs text-ink-muted">
                      <span class="max-w-[62ch] leading-relaxed">
                        {t("desktop.systemObservedVersionsEmpty")}
                      </span>
                      <button
                        type="button"
                        class="min-h-0 flex-none cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-river-deep hover:underline"
                        onClick={() => setActiveTab("signals")}
                      >
                        {t("desktop.systemConnectOtel")} →
                      </button>
                    </div>
                  }
                >
                  <div class="divide-y divide-line-subtle border-y border-line-subtle">
                    <For each={envGroups()} keyed={(g) => g.environment}>
                      {(group) => (
                        <div class="flex flex-wrap items-center justify-between gap-4 px-2 py-3 text-xs hover:bg-row-hover">
                          <div class="flex min-w-0 flex-wrap items-center gap-2.5">
                            <span class="rounded-pill bg-accent px-2 py-0.5 font-mono text-[10px] font-medium text-river-deep">
                              {group().environment}
                            </span>
                            <For
                              each={group().services}
                              keyed={(svc) => `${svc.name}:${svc.version ?? ""}`}
                            >
                              {(svc) => (
                                <span class="inline-flex items-center gap-1.5 rounded-xs border border-line-subtle bg-subpane px-2 py-0.5 font-mono text-[11px] text-ink">
                                  <span
                                    class={[
                                      "size-1.5 rounded-full",
                                      svc().errors > 0
                                        ? "bg-[var(--color-warning)]"
                                        : "bg-[var(--color-success)]",
                                    ]}
                                  />
                                  <span>{svc().name}</span>
                                  {svc().version && (
                                    <span class="text-ink-muted">{svc().version}</span>
                                  )}
                                </span>
                              )}
                            </For>
                          </div>
                          <Show when={group().services[0]?.lastSeenAt}>
                            {(at) => (
                              <span class="font-mono text-[11px] tabular-nums text-ink-faint">
                                {formatTime(at())}
                              </span>
                            )}
                          </Show>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </section>
              <PaneBoundary>
                <ReleaseSettings projectID={props.projectID} active={paneActive()} />
              </PaneBoundary>
            </div>
          </div>
        </Match>

        <Match when={activeTab() === "signals"}>
          <div class="min-h-0 flex-1">
            <PaneBoundary>
              <MonitoringSettings
                active={paneActive()}
                embedded
                project={{ id: props.projectID, name: projectName() }}
                onFixIncident={(item, hookName) =>
                  void openStudioOrchestrator({
                    focus: {
                      kind: "incident",
                      id: item.id,
                      label: hookName,
                      meta: { incidentId: item.id, title: item.title.slice(0, 200) },
                    },
                    message: t("desktop.studioIncidentPrompt", {
                      title: item.title,
                      source: hookName,
                    }),
                  })
                }
              />
            </PaneBoundary>
          </div>
        </Match>
      </Switch>
    </div>
  );
}
