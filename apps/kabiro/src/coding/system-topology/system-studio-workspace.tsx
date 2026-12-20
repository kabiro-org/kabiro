import {
  createMemo,
  createSignal,
  For,
  lazy,
  Match,
  Repeat,
  Show,
  Switch,
  untrack,
} from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import { SYSTEM_COMPONENT_CATALOG, type SystemTopologySnapshot } from "#domain/system-topology";
import { formatTime, t } from "../../app/i18n/client";
import { queryKeys } from "../../app/realtime/query-keys";
import { type AsyncRead, createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { PaneBoundary } from "../../app/ui/feedback";
import { Icon, type IconName } from "../../app/ui/icon";
import {
  HEADER_SWITCHER_TRIGGER_CLASS,
  HEADER_TRIGGER_CHEVRON_CLASS,
  MENU_ACTIVE_ITEM_CLASS,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "../../app/ui/menu";
import {
  StudioChrome,
  type StudioWindowChrome,
  WINDOW_HEADER_TAB_CLASS,
  WINDOW_HEADER_TAB_INDICATOR_CLASS,
} from "../../app/ui/workspace-chrome";
import { getProjectSystemTopology } from "../../platform/server-functions/coding";
import { NodeInspectorDrawer } from "./node-inspector";
import { SystemArchitectureStack, SystemComponentIcon } from "./system-panels";
import {
  addComponentRequest,
  deriveTopologyGraph,
  findingDraft,
  gitOpsRequest,
  groupObservedServices,
  inspectNodePrompt,
  mapArchitectureRequest,
  nodeDraft,
  nodeToStudioFocus,
  type SystemStudioTab,
  TABS,
} from "./system-view";

const MonitoringSettings = lazy(() =>
  import("../../integrations/monitoring/settings").then((m) => ({ default: m.MonitoringSettings })),
);
const ReleaseSettings = lazy(() =>
  import("../releases/settings").then((m) => ({ default: m.ReleaseSettings })),
);

export type { SystemStudioTab };
export type SystemStudioWorkspaceProps = {
  projectID: string;
  projectName: string;
  projectSlug?: string | undefined;
  canDevelop?: boolean | undefined;
  initialTab?: SystemStudioTab | { tab: SystemStudioTab; nonce: number } | undefined;
  active?: boolean | undefined;
  orchestratorOpen?: boolean | undefined;
  onFocusForOrchestrator?: ((focus: StudioFocus | undefined) => void) | undefined;
  onOpenStudioOrchestrator?:
    | ((input: { focus: StudioFocus; message?: string; autoSend?: boolean }) => void)
    | undefined;
  onOpenCoding?: ((prompt: string) => void) | undefined;
  onCreateTicketDraft?: ((input: { title: string; body: string }) => void) | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
  onOpenSettings?: ((category?: "monitoring" | "releases" | "environment") => void) | undefined;
  onOpenTicket?: ((ticketID: string, projectID?: string) => void) | undefined;
  windowChrome?: StudioWindowChrome | undefined;
};

export function SystemStudioWorkspace(props: SystemStudioWorkspaceProps) {
  const [activeTab, setActiveTab] = createSignal<SystemStudioTab>((prev = "topology") => {
    const incoming = props.initialTab;
    return !incoming ? prev : typeof incoming === "string" ? incoming : incoming.tab;
  });
  const [envFilter, setEnvFilter] = createSignal("all");
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = createSignal<string | null>(null);
  const [refreshTick, setRefreshTick] = createSignal(0);

  const isActive = () =>
    Boolean(props.projectID && props.active !== false && activeTab() === "topology");

  const studioQuery: AsyncRead<SystemTopologySnapshot | null> =
    createAsyncRead<SystemTopologySnapshot | null>({
      scope: () => (isActive() ? props.projectID : undefined),
      readSource: (projectId) => ({ projectId, scope: "system", resourceId: projectId }),
      preloadKey: (projectId) => queryKeys.systemStudio(projectId),
      shouldRefresh: isActive,
      fetch: async (projectID, signal): Promise<SystemTopologySnapshot | null> => {
        const topo = await getProjectSystemTopology({
          data: { projectId: projectID, options: { includeRepo: true } },
          ...(signal ? { signal } : {}),
        }).catch(() => null);
        const previous = untrack(studioQuery.data);
        return topo ?? (previous?.projectId === projectID ? previous : null);
      },
      fallbackError: "",
    });

  const refresh = () => studioQuery.reload();
  const topology = () => studioQuery.data() ?? null;
  const loading = () => studioQuery.loading() || (isActive() && studioQuery.data() === undefined);
  const focusNodeId = () => hoveredNodeId() ?? selectedNodeId();
  const graph = createMemo(() => deriveTopologyGraph(topology(), envFilter(), focusNodeId()));
  const selectedNode = createMemo(() =>
    selectedNodeId() ? graph().nodes.find((n) => n.id === selectedNodeId()) : undefined,
  );
  const envGroups = createMemo(() => groupObservedServices(topology()?.observedServices ?? []));
  const environments = () => topology()?.environments ?? [];
  const hasContent = () =>
    graph().tiers.length > 0 ||
    (topology()?.deliveryArtifacts.length ?? 0) > 0 ||
    (topology()?.runtime.apps.length ?? 0) > 0 ||
    (topology()?.runtime.containers.length ?? 0) > 0;
  const devIcon = (): IconName => (props.canDevelop ? "ide" : "ticket");

  const dispatch = (req: { prompt: string; title: string; body: string; focus: StudioFocus }) => {
    if (props.canDevelop && props.onOpenCoding) return props.onOpenCoding(req.prompt);
    if (props.onCreateTicketDraft)
      return props.onCreateTicketDraft({ title: req.title, body: req.body });
    props.onOpenStudioOrchestrator?.({
      focus: req.focus,
      message: `Help scope a Ticket for: ${req.title}\n\n${req.body}`,
      autoSend: false,
    });
  };
  const mapArch = () =>
    dispatch(mapArchitectureRequest(props.projectName, Boolean(topology()?.architecture)));
  const gitOps = () => dispatch(gitOpsRequest(props.projectName, topology()));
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
        windowChrome={props.windowChrome}
        hasActions={activeTab() !== "signals"}
        start={
          <div class="flex min-w-0 items-center gap-2">
            <Show when={activeTab() === "topology"}>
              <h1 class="sr-only">{t("desktop.systemTitle")}</h1>
            </Show>
            <span class="inline-flex flex-none items-center gap-1.5">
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
            <span
              class="hidden h-3.5 w-px flex-none bg-line-subtle sm:inline-block"
              aria-hidden="true"
            />
            <nav
              aria-label={t("desktop.systemNavAria")}
              class={[
                "flex h-[42px] min-w-0 items-stretch overflow-x-auto [scrollbar-width:none]",
                props.orchestratorOpen ? "gap-3.5" : "gap-4",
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
          </div>
        }
        actions={
          <Switch>
            <Match when={activeTab() === "topology"}>
              {environments().length > 1 && !props.orchestratorOpen && (
                <Menu>
                  <MenuTrigger
                    class={`${HEADER_SWITCHER_TRIGGER_CLASS} text-xs text-ink-muted hover:text-ink`}
                    title={t("desktop.systemEnvFilter")}
                  >
                    <span>{envFilter() === "all" ? t("desktop.systemEnvAll") : envFilter()}</span>
                    <span class={HEADER_TRIGGER_CHEVRON_CLASS} aria-hidden="true">
                      <Icon name="chevron" />
                    </span>
                  </MenuTrigger>
                  <MenuContent align="end" class="w-44" aria-label={t("desktop.systemEnvFilter")}>
                    <For
                      each={[
                        { value: "all", label: t("desktop.systemEnvAll") },
                        ...environments().map((env) => ({ value: env, label: env })),
                      ]}
                      keyed={(o) => o.value}
                    >
                      {(opt) => (
                        <MenuItem
                          value={opt().value}
                          class={MENU_ACTIVE_ITEM_CLASS}
                          data-selected={envFilter() === opt().value ? "true" : undefined}
                          onSelect={() => setEnvFilter(opt().value)}
                        >
                          <span class="min-w-0 flex-1 truncate">{opt().label}</span>
                          {envFilter() === opt().value && (
                            <span
                              class="ms-auto inline-grid size-3.5 flex-none place-items-center text-river-deep [&_svg]:size-[13px]"
                              aria-hidden="true"
                            >
                              <Icon name="check" />
                            </span>
                          )}
                        </MenuItem>
                      )}
                    </For>
                  </MenuContent>
                </Menu>
              )}
              {!topology()?.architecture && (
                <Button
                  type="button"
                  variant="quiet"
                  size="xs"
                  class="h-7 min-h-7 px-2.5 py-0 text-xs text-ink-muted hover:text-ink [&_svg]:size-3.5"
                  onClick={mapArch}
                >
                  <Icon name={devIcon()} />
                  <span>{t("desktop.systemMapArchitecture")}</span>
                </Button>
              )}
              <Menu>
                <MenuTrigger
                  aria-label={t("desktop.systemAddComponent")}
                  title={t("desktop.systemAddComponent")}
                  class={[
                    HEADER_SWITCHER_TRIGGER_CLASS,
                    "text-xs text-ink-muted hover:text-ink [&_svg]:size-3.5",
                    { "w-7 justify-center px-0 2xl:w-auto 2xl:px-2": props.orchestratorOpen },
                  ]}
                >
                  <Icon name="plus" />
                  <span class={props.orchestratorOpen ? "hidden 2xl:inline" : "hidden sm:inline"}>
                    {t("desktop.systemAddComponent")}
                  </span>
                </MenuTrigger>
                <MenuContent
                  align="end"
                  class="w-72"
                  aria-label={t("desktop.systemAddComponentTitle")}
                >
                  <p class="m-0 px-2 pt-1 pb-1.5 text-[11px] leading-snug text-ink-faint">
                    {t("desktop.systemAddComponentMenuHint")}
                  </p>
                  <For each={SYSTEM_COMPONENT_CATALOG}>
                    {(entry) => (
                      <MenuItem
                        value={entry.id}
                        class="items-start gap-2.5"
                        onSelect={() => {
                          setSelectedNodeId(null);
                          dispatch(addComponentRequest(entry));
                        }}
                      >
                        <SystemComponentIcon
                          kind={entry.kind}
                          boxClass="mt-0.5 inline-grid size-5.5 flex-none place-items-center rounded-[5px] bg-code text-ink-soft [&_svg]:size-3.5"
                        />
                        <span class="grid min-w-0">
                          <strong class="truncate text-xs font-medium text-ink">
                            {entry.label}
                          </strong>
                          <span class="truncate text-[11px] font-normal text-ink-faint">
                            {entry.description}
                          </span>
                        </span>
                      </MenuItem>
                    )}
                  </For>
                </MenuContent>
              </Menu>
              <Menu>
                <MenuTrigger
                  class="inline-grid size-7 cursor-pointer place-items-center rounded-pill border-0 bg-transparent text-ink-muted transition-colors hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
                  aria-label={t("desktop.systemMoreActions")}
                >
                  <Icon name="more" />
                </MenuTrigger>
                <MenuContent align="end" class="w-56" aria-label={t("desktop.systemMoreActions")}>
                  {topology()?.architecture && (
                    <MenuItem value="update-map" onSelect={mapArch}>
                      <Icon name={devIcon()} />
                      <span>{t("desktop.systemUpdateMap")}</span>
                    </MenuItem>
                  )}
                  <MenuItem value="gitops" onSelect={gitOps}>
                    <Icon name="release" />
                    <span>{t("desktop.systemGenerateGitOps")}</span>
                  </MenuItem>
                  <MenuItem value="refresh" disabled={loading()} onSelect={() => void refresh()}>
                    <Icon name="refresh" />
                    <span>{t("desktop.systemRefresh")}</span>
                  </MenuItem>
                </MenuContent>
              </Menu>
            </Match>
            <Match when={activeTab() === "releases"}>
              <button
                type="button"
                class="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink [&_svg]:size-3.5"
                onClick={() => {
                  if (!props.projectID) return;
                  setRefreshTick((n) => n + 1);
                  void refresh();
                }}
              >
                <Icon name="refresh" />
                <span>{t("desktop.systemRefresh")}</span>
              </button>
            </Match>
          </Switch>
        }
      />

      <Switch>
        <Match when={activeTab() === "topology"}>
          <div
            class={[
              "grid min-h-0 flex-1 grid-cols-1",
              selectedNode()
                ? props.orchestratorOpen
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
                    when={hasContent()}
                    fallback={
                      <div class="mx-auto flex h-full max-w-lg flex-col items-center justify-center gap-4 px-6 text-center">
                        <p class="m-0 text-sm text-ink-muted">{t("desktop.systemEmpty")}</p>
                        <div class="flex flex-wrap items-center justify-center gap-2">
                          <For
                            each={[
                              {
                                variant: "primary" as const,
                                icon: devIcon(),
                                label: t("desktop.systemMapArchitecture"),
                                onClick: mapArch,
                              },
                              {
                                variant: "quiet" as const,
                                icon: "release" as IconName,
                                label: t("desktop.systemGenerateGitOps"),
                                onClick: gitOps,
                              },
                              {
                                variant: "quiet" as const,
                                icon: "signal" as IconName,
                                label: t("desktop.systemConnectOtel"),
                                onClick: () => setActiveTab("signals"),
                              },
                            ]}
                          >
                            {(act) => (
                              <Button
                                type="button"
                                variant={act.variant}
                                size="sm"
                                onClick={act.onClick}
                              >
                                <Icon name={act.icon} />
                                <span>{act.label}</span>
                              </Button>
                            )}
                          </For>
                        </div>
                      </div>
                    }
                  >
                    <div class="mx-auto flex w-full max-w-5xl flex-col gap-5 px-6 py-6">
                      <SystemArchitectureStack
                        projectName={props.projectName}
                        canDevelop={Boolean(props.canDevelop)}
                        snapshot={topology()}
                        tiers={graph().tiers}
                        selection={{
                          selectedNodeId: selectedNodeId(),
                          focusNodeId: focusNodeId(),
                          connectedNodeIds: graph().connectedNodeIds,
                          connectionsByNodeId: graph().connectionsByNodeId,
                        }}
                        actions={{
                          onHoverNode: setHoveredNodeId,
                          onSelectNode: (node) => {
                            const nextId = selectedNodeId() === node.id ? null : node.id;
                            setSelectedNodeId(nextId);
                            if (props.orchestratorOpen)
                              props.onFocusForOrchestrator?.(
                                nextId ? nodeToStudioFocus(node) : undefined,
                              );
                          },
                          onMapSystem: mapArch,
                          onDraftFinding: props.onCreateTicketDraft
                            ? (f) => props.onCreateTicketDraft?.(findingDraft(f))
                            : undefined,
                          onOpenIDE: props.onOpenIDE,
                          onOpenSignals: () => setActiveTab("signals"),
                          onOpenEnvironments: () => props.onOpenSettings?.("environment"),
                          onFixFinding: (f) => {
                            const d = findingDraft(f);
                            dispatch({
                              prompt: f.actionPrompt,
                              title: d.title,
                              body: d.body,
                              focus: {
                                studio: "system",
                                kind: "topology",
                                id: `finding:${f.id}`,
                                label: f.title,
                              },
                            });
                          },
                        }}
                      />
                    </div>
                  </Show>
                }
              >
                <div class="mx-auto flex w-full max-w-5xl flex-col gap-5 px-6 py-6">
                  <Repeat count={3}>
                    {() => (
                      <div class="grid gap-3 border-t border-line-subtle pt-4 first:border-t-0 first:pt-0">
                        <div class="h-3 w-32 animate-pulse rounded-xs bg-code" />
                        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                          <div class="h-20 animate-pulse rounded-sm bg-code/70" />
                          <div class="h-20 animate-pulse rounded-sm bg-code/55" />
                        </div>
                      </div>
                    )}
                  </Repeat>
                </div>
              </Show>
            </div>
            <Show when={selectedNode()}>
              {(node) => (
                <NodeInspectorDrawer
                  node={node()}
                  onClose={() => setSelectedNodeId(null)}
                  onOpenIDE={props.onOpenIDE}
                  onOpenReleases={() => setActiveTab("releases")}
                  onOpenTicket={(tid) => props.onOpenTicket?.(tid, props.projectID)}
                  onEditInCoding={
                    props.canDevelop && props.onOpenCoding
                      ? () => props.onOpenCoding?.(inspectNodePrompt(props.projectName, node()))
                      : undefined
                  }
                  onDraftTicket={
                    props.onCreateTicketDraft
                      ? () => props.onCreateTicketDraft?.(nodeDraft(props.projectName, node()))
                      : undefined
                  }
                />
              )}
            </Show>
          </div>
        </Match>

        <Match when={activeTab() === "releases"}>
          <div class="min-h-0 flex-1 overflow-y-auto">
            <div class="grid w-full">
              <section class="grid border-b border-line-subtle">
                <div class="flex items-center justify-between bg-subpane px-6 py-1.5 font-mono text-[10.5px] font-medium uppercase tracking-[0.04em] text-ink-faint">
                  <span>{t("desktop.systemObservedVersionsTitle")}</span>
                  <span>{t("desktop.systemEnvMatrixTitle")}</span>
                </div>
                <Show
                  when={envGroups().length > 0}
                  fallback={
                    <div class="flex flex-wrap items-center justify-between gap-3 border-t border-line-subtle px-6 py-3 text-xs text-ink-muted">
                      <span>{t("desktop.systemObservedVersionsEmpty")}</span>
                      <button
                        type="button"
                        class="cursor-pointer border-0 bg-transparent p-0 text-xs font-medium text-river-deep hover:underline"
                        onClick={() => setActiveTab("signals")}
                      >
                        {t("desktop.systemConnectOtel")} →
                      </button>
                    </div>
                  }
                >
                  <div class="divide-y divide-line-subtle border-t border-line-subtle">
                    <For each={envGroups()} keyed={(g) => g.environment}>
                      {(group) => (
                        <div class="flex flex-wrap items-center justify-between gap-4 px-6 py-3 text-xs transition-colors hover:bg-row-hover">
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
              <div class="px-6 py-4">
                <PaneBoundary>
                  <ReleaseSettings
                    projectID={props.projectID}
                    active={props.active !== false}
                    refreshTick={refreshTick()}
                  />
                </PaneBoundary>
              </div>
            </div>
          </div>
        </Match>

        <Match when={activeTab() === "signals"}>
          <div class="min-h-0 flex-1">
            <PaneBoundary>
              <MonitoringSettings
                active={props.active !== false}
                embedded
                project={{ id: props.projectID, name: props.projectName }}
                onOpenTicket={(tid, pid) => props.onOpenTicket?.(tid, pid)}
                onFixIncident={
                  props.onOpenStudioOrchestrator
                    ? (item, hookName) =>
                        props.onOpenStudioOrchestrator?.({
                          focus: {
                            studio: "system",
                            kind: "incident",
                            id: item.id,
                            label: hookName,
                            subtitle: item.state,
                            meta: { incidentId: item.id, title: item.title.slice(0, 200) },
                          },
                          message: `Investigate and help fix "${item.title}" from ${hookName}.`,
                          autoSend: true,
                        })
                    : undefined
                }
              />
            </PaneBoundary>
          </div>
        </Match>
      </Switch>
    </div>
  );
}
