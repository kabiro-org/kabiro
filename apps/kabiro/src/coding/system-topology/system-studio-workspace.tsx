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
import type {
  ObservedOtelService,
  SystemTopologyNode,
  SystemTopologySnapshot,
} from "#domain/system-topology";
import { formatTime, t } from "../../app/i18n/client";
import { type AsyncRead, createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { PaneBoundary } from "../../app/ui/feedback";
import { Icon } from "../../app/ui/icon";
import {
  StudioChrome,
  type StudioWindowChrome,
  WINDOW_HEADER_TAB_CLASS,
  WINDOW_HEADER_TAB_INDICATOR_CLASS,
} from "../../app/ui/workspace-chrome";
import { rpc } from "../../platform/rpc/client";
import { NodeInspectorDrawer, SystemArchitectureStack } from "./system-panels";

const MonitoringSettings = lazy(() =>
  import("../../integrations/monitoring/settings").then((m) => ({ default: m.MonitoringSettings })),
);
const ReleaseSettings = lazy(() =>
  import("../releases/settings").then((m) => ({ default: m.ReleaseSettings })),
);

export type SystemStudioTab = "topology" | "releases" | "signals";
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

const TABS = [
  { id: "topology", icon: "system", labelKey: "desktop.systemNavTopology" },
  { id: "releases", icon: "release", labelKey: "common.releases" },
  { id: "signals", icon: "signal", labelKey: "desktop.systemNavSignals" },
] as const;
const TIERS = [
  ["edge", "desktop.systemTierEdge"],
  ["compute", "desktop.systemTierCompute"],
  ["data", "desktop.systemTierData"],
  ["delivery", "desktop.systemTierDelivery"],
] as const;

export function SystemStudioWorkspace(props: SystemStudioWorkspaceProps) {
  const [activeTab, setActiveTab] = createSignal<SystemStudioTab>((prev = "topology") => {
    const incoming = props.initialTab;
    return !incoming ? prev : typeof incoming === "string" ? incoming : incoming.tab;
  });
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | null>(() => {
    activeTab();
    return null;
  });
  const [refreshTick, setRefreshTick] = createSignal(0);

  const isActive = () =>
    Boolean(props.projectID && props.active !== false && activeTab() !== "signals");
  const studioQuery: AsyncRead<SystemTopologySnapshot | null> =
    createAsyncRead<SystemTopologySnapshot | null>({
      scope: () => (isActive() ? props.projectID : undefined),
      readSource: (projectId) => ({ projectId, scope: "system", resourceId: projectId }),
      shouldRefresh: isActive,
      fetch: async (projectID, signal) => {
        const topo = await rpc
          .getProjectSystemTopology(
            { projectId: projectID, options: { includeRepo: true } },
            signal,
          )
          .catch(() => null);
        const previous = untrack(studioQuery.data);
        return topo ?? (previous?.projectId === projectID ? previous : null);
      },
      fallbackError: "",
    });

  const topology = () => studioQuery.data() ?? null;
  const loading = () => studioQuery.loading() || (isActive() && studioQuery.data() === undefined);

  const graph = createMemo(() => {
    const nodes = topology()?.nodes ?? [];
    const labels = new Map(nodes.map((n) => [n.id, n.label]));
    const connectionsByNodeId = new Map<
      string,
      Array<{ targetId: string; targetLabel: string; detail?: string }>
    >();
    for (const e of topology()?.edges ?? []) {
      const targetLabel = labels.get(e.to);
      if (targetLabel)
        connectionsByNodeId.set(e.from, [
          ...(connectionsByNodeId.get(e.from) ?? []),
          { targetId: e.to, targetLabel, ...(e.label ? { detail: e.label } : {}) },
        ]);
    }
    const tiers = TIERS.map(([id, key]) => ({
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
      const list = byEnv.get(env) ?? [];
      if (!list.some((s) => s.name === svc.name && s.version === svc.version)) list.push(svc);
      byEnv.set(env, list);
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
  const nodeDraft = (n: SystemTopologyNode) => ({
    title: `System update: ${n.label}`,
    body: `Component: **${n.label}** (${n.tech || n.kind}) in ${props.projectName}${n.subtitle ? `\nRole: ${n.subtitle}` : ""}${n.evidencePaths.length ? `\n\nRelevant files:\n${n.evidencePaths.map((p) => `- \`${p}\``).join("\n")}` : ""}\n\nDescribe the intended architecture or runtime change and acceptance criteria:\n- `,
  });

  return (
    <div class="col-span-full flex h-full min-h-0 w-full flex-col bg-transparent text-ink">
      <StudioChrome
        windowChrome={props.windowChrome}
        hasActions={activeTab() !== "signals"}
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
              "flex h-[42px] min-w-0 items-stretch overflow-x-auto [scrollbar-width:none]",
              props.orchestratorOpen ? "gap-3.5" : "gap-5",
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
          <Show when={activeTab() !== "signals"}>
            <button
              type="button"
              class="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 text-xs font-medium text-ink-muted hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink [&_svg]:size-3.5"
              onClick={() => {
                if (!props.projectID) return;
                setRefreshTick((n) => n + 1);
                void studioQuery.reload();
              }}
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
                    when={
                      graph().tiers.length > 0 || (topology()?.deliveryArtifacts.length ?? 0) > 0
                    }
                    fallback={
                      <div class="mx-auto flex h-full max-w-lg flex-col items-center justify-center gap-4 px-6 text-center">
                        <p class="m-0 text-sm text-ink-muted">{t("desktop.systemEmpty")}</p>
                        <Button
                          type="button"
                          variant="quiet"
                          size="sm"
                          onClick={() => setActiveTab("signals")}
                        >
                          <Icon name="signal" />
                          <span>{t("desktop.systemConnectOtel")}</span>
                        </Button>
                      </div>
                    }
                  >
                    <div class="mx-auto flex w-full max-w-5xl flex-col gap-5 px-6 py-6">
                      <SystemArchitectureStack
                        projectName={props.projectName}
                        snapshot={topology()}
                        tiers={graph().tiers}
                        connectionsByNodeId={graph().connectionsByNodeId}
                        selectedNodeId={selectedNodeId()}
                        onSelectNode={(node) => {
                          const nextId = selectedNodeId() === node.id ? null : node.id;
                          setSelectedNodeId(nextId);
                          if (props.orchestratorOpen)
                            props.onFocusForOrchestrator?.(
                              nextId
                                ? {
                                    studio: "system",
                                    kind: node.kind === "datastore" ? "datastore" : "service",
                                    id: node.id,
                                    label: node.label,
                                    meta: { health: node.health, source: node.source },
                                  }
                                : undefined,
                            );
                        }}
                        onOpenIDE={props.onOpenIDE}
                        onOpenSignals={() => setActiveTab("signals")}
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
                  onOpenTicket={(tid) => props.onOpenTicket?.(tid, props.projectID)}
                  onEditInCoding={
                    props.canDevelop && props.onOpenCoding
                      ? () => {
                          const n = node();
                          const files = n.evidencePaths.length
                            ? ` Verified files: ${n.evidencePaths.map((p) => `\`${p}\``).join(", ")}.`
                            : "";
                          props.onOpenCoding?.(
                            `Inspect **${n.label}** (${n.tech || n.kind}) in ${props.projectName}.${files} Review its implementation, configuration, wiring, and \`.kabiro/system.json\` declaration, summarize concretely, and ask what changes I want to make.`,
                          );
                        }
                      : undefined
                  }
                  onDraftTicket={
                    props.onCreateTicketDraft
                      ? () => props.onCreateTicketDraft?.(nodeDraft(node()))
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
                        <div class="flex flex-wrap items-center justify-between gap-4 px-6 py-3 text-xs hover:bg-row-hover">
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
                onOpenTicket={(tid) => props.onOpenTicket?.(tid, props.projectID)}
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
