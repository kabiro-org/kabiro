import { createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type { SystemTopologySnapshot } from "#domain/system-topology-discovery";
import { t } from "../../app/i18n/client";
import {
  createChangeEffect,
  createLiveQuery,
  type LiveQuery,
  observeKabiroRead,
} from "../../app/realtime/reads";
import { Icon, type IconName } from "../../app/ui/icon";
import { KeepMounted } from "../../app/ui/workspace-chrome";
import { serverCall } from "../../platform/server-functions/result";
import { getProjectSystemTopology } from "../../platform/server-functions/system-topology";
import { SystemCanvasWorkspace, type SystemStudioTab } from "./system-canvas-workspace";
import { SystemReleasesPanel, SystemSignalsPanel } from "./system-panels";

export type StudioOrchestratorHandoff = {
  focus: StudioFocus;
  message?: string | undefined;
  mode?: "build" | "plan" | undefined;
  autoSend?: boolean | undefined;
  background?: boolean | undefined;
};

export type SystemStudioWorkspaceProps = {
  projectID: string;
  projectName: string;
  projectSlug?: string | undefined;
  initialTab?: SystemStudioTab | undefined;
  active?: boolean | undefined;
  orchestratorOpen?: boolean | undefined;
  personalWorkspaceID?: string | undefined;
  onFocusForOrchestrator?: ((focus: StudioFocus | undefined) => void) | undefined;
  onOpenStudioOrchestrator?: ((input: StudioOrchestratorHandoff) => void) | undefined;
  onOpenSettings?: ((category?: "monitoring" | "releases" | "environment") => void) | undefined;
  onOpenAgents?: ((target?: { kind: "agent" | "workflow"; id: string }) => void) | undefined;
  onOpenTicket?: ((ticketID: string, projectID?: string) => void) | undefined;
  onBuildWithOrchestrator: (input: { title: string; prompt: string }) => void;
  onCloseWindow?: (() => void) | undefined;
};

const TABS: ReadonlyArray<{
  id: SystemStudioTab;
  icon: IconName;
  labelKey: "desktop.systemNavTopology" | "desktop.systemNavReleases" | "desktop.systemNavSignals";
}> = [
  { id: "topology", icon: "system", labelKey: "desktop.systemNavTopology" },
  { id: "releases", icon: "release", labelKey: "desktop.systemNavReleases" },
  { id: "signals", icon: "signal", labelKey: "desktop.systemNavSignals" },
];

type EnrichedTopologySlice = Pick<
  SystemTopologySnapshot,
  "workspaceOverlayPaths" | "deliveryArtifacts" | "nodes" | "edges"
>;

const HYDRATED_TOPOLOGY_CACHE = new Map<string, EnrichedTopologySlice>();
const HYDRATED_TOPOLOGY_CACHE_MAX = 24;

function extractEnrichedTopologySlice(snap: SystemTopologySnapshot): EnrichedTopologySlice {
  return {
    workspaceOverlayPaths: snap.workspaceOverlayPaths,
    deliveryArtifacts: snap.deliveryArtifacts,
    nodes: snap.nodes,
    edges: snap.edges,
  };
}

function rememberEnrichedTopologySlice(projectID: string, snap: SystemTopologySnapshot): void {
  if (HYDRATED_TOPOLOGY_CACHE.has(projectID)) HYDRATED_TOPOLOGY_CACHE.delete(projectID);
  HYDRATED_TOPOLOGY_CACHE.set(projectID, extractEnrichedTopologySlice(snap));
  if (HYDRATED_TOPOLOGY_CACHE.size > HYDRATED_TOPOLOGY_CACHE_MAX) {
    const oldest = HYDRATED_TOPOLOGY_CACHE.keys().next().value;
    if (oldest !== undefined) {
      HYDRATED_TOPOLOGY_CACHE.delete(oldest);
    }
  }
}

function mergeEnrichedTopologySlice(
  base: SystemTopologySnapshot,
  enriched: EnrichedTopologySlice,
): SystemTopologySnapshot {
  const enrichedById = new Map(enriched.nodes.map((node) => [node.id, node]));
  const baseIds = new Set(base.nodes.map((node) => node.id));
  const mergedNodes = base.nodes.map((node) => {
    const prev = enrichedById.get(node.id);
    if (!prev?.repoPath || node.repoPath) return node;
    return { ...node, repoPath: prev.repoPath };
  });
  for (const node of enriched.nodes) {
    if (!baseIds.has(node.id) && (node.source === "repo" || node.source === "workspace")) {
      mergedNodes.push(node);
    }
  }
  const mergedNodeIds = new Set(mergedNodes.map((node) => node.id));
  const baseEdgeIds = new Set(base.edges.map((edge) => edge.id));
  const mergedEdges = [...base.edges];
  for (const edge of enriched.edges) {
    if (!baseEdgeIds.has(edge.id) && mergedNodeIds.has(edge.from) && mergedNodeIds.has(edge.to)) {
      mergedEdges.push(edge);
    }
  }
  const healthyNodes = mergedNodes.filter((n) => n.health === "healthy").length;
  const issueNodes = mergedNodes.filter(
    (n) => n.health === "degraded" || n.health === "error",
  ).length;
  return {
    ...base,
    workspaceOverlayPaths: enriched.workspaceOverlayPaths,
    deliveryArtifacts:
      base.deliveryArtifacts.length > 0 ? base.deliveryArtifacts : enriched.deliveryArtifacts,
    nodes: mergedNodes,
    edges: mergedEdges,
    summary: {
      ...base.summary,
      totalNodes: mergedNodes.length,
      healthyNodes,
      issueNodes,
    },
  };
}

export function SystemStudioWorkspace(props: SystemStudioWorkspaceProps) {
  const [activeTab, setActiveTab] = createSignal<SystemStudioTab>(props.initialTab ?? "topology");

  let forceFullNextFetch = false;
  let lastFetchWasFull = false;
  let studioFetchInFlight = 0;
  let enrichInFlight: AbortController | undefined;
  let enrichProjectID: string | undefined;
  let enrichPending = false;
  let personalCodingObservedKey = "";
  let disposed = false;

  const abortEnrichment = () => {
    enrichInFlight?.abort();
    enrichInFlight = undefined;
    enrichProjectID = undefined;
    enrichPending = false;
  };

  onCleanup(() => {
    disposed = true;
    abortEnrichment();
  });

  createChangeEffect(
    () => props.initialTab,
    (tab) => {
      if (tab) setActiveTab(tab);
    },
    { defer: true },
  );

  function scheduleBackgroundEnrichment(projectID: string) {
    if (disposed || !projectID) return;
    if (enrichInFlight && enrichProjectID === projectID) {
      enrichPending = true;
      return;
    }

    abortEnrichment();
    const controller = new AbortController();
    enrichInFlight = controller;
    enrichProjectID = projectID;
    enrichPending = false;

    void serverCall(
      getProjectSystemTopology({
        data: [projectID, { includeRepo: true }],
        signal: controller.signal,
      }),
    )
      .then((full) => {
        if (
          disposed ||
          controller.signal.aborted ||
          enrichInFlight !== controller ||
          untrack(() => props.projectID) !== projectID
        ) {
          return;
        }
        rememberEnrichedTopologySlice(projectID, full);
        if (studioFetchInFlight === 0 && untrack(() => props.active !== false)) {
          studioQuery.mutate(full);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (enrichInFlight === controller) {
          const rerun = enrichPending;
          enrichInFlight = undefined;
          enrichProjectID = undefined;
          enrichPending = false;
          if (rerun && !disposed && untrack(() => props.projectID) === projectID) {
            scheduleBackgroundEnrichment(projectID);
          }
        }
      });
  }

  observeKabiroRead(
    () => {
      if (!props.projectID || !props.personalWorkspaceID || props.active === false) {
        personalCodingObservedKey = "";
        return null;
      }
      return {
        projectId: props.projectID,
        scope: "personal-coding" as const,
        resourceId: props.personalWorkspaceID,
      };
    },
    async () => {
      const key = `${props.projectID}:${props.personalWorkspaceID ?? ""}`;
      if (personalCodingObservedKey !== key) {
        personalCodingObservedKey = key;
        return;
      }
      scheduleBackgroundEnrichment(props.projectID);
    },
  );

  // SSE reactivity: instant updates whenever OTLP topology, releases, incidents, or agents change.
  const studioQuery: LiveQuery<SystemTopologySnapshot | null> =
    createLiveQuery<SystemTopologySnapshot | null>({
      scope: () => (props.projectID && props.active !== false ? props.projectID : undefined),
      readSource: (projectId) => ({ projectId, scope: "system", resourceId: projectId }),
      staleCacheKey: (projectId) => `system-studio:${projectId}`,
      fetch: async (projectID, signal): Promise<SystemTopologySnapshot | null> => {
        const full = forceFullNextFetch || !HYDRATED_TOPOLOGY_CACHE.has(projectID);
        forceFullNextFetch = false;
        lastFetchWasFull = full;
        if (full) abortEnrichment();
        studioFetchInFlight += 1;
        try {
          const request = signal ? { signal } : {};
          const topo = await serverCall(
            getProjectSystemTopology({
              data: [projectID, { includeRepo: full }],
              ...request,
            }),
          ).catch(() => null);
          const previous = untrack(studioQuery.data);
          let mergedTopology: SystemTopologySnapshot | null = topo;
          if (topo) {
            if (full) {
              rememberEnrichedTopologySlice(projectID, topo);
            } else {
              const cached = HYDRATED_TOPOLOGY_CACHE.get(projectID);
              if (cached) {
                mergedTopology = mergeEnrichedTopologySlice(topo, cached);
              } else if (previous && previous.projectId === projectID) {
                mergedTopology = mergeEnrichedTopologySlice(
                  topo,
                  extractEnrichedTopologySlice(previous),
                );
              }
            }
          }
          lastFetchWasFull = full;
          return mergedTopology ?? previous ?? null;
        } finally {
          studioFetchInFlight = Math.max(0, studioFetchInFlight - 1);
        }
      },
      fallbackError: "",
      onSuccess: (_value, projectID) => {
        if (!lastFetchWasFull) scheduleBackgroundEnrichment(projectID);
      },
    });

  const refresh = () => {
    abortEnrichment();
    forceFullNextFetch = true;
    return studioQuery.reload();
  };

  const topology = () => studioQuery.data() ?? null;
  const loading = () =>
    studioQuery.loading() ||
    (Boolean(props.projectID && props.active !== false) && studioQuery.data() === undefined);

  createChangeEffect(
    () => props.projectID,
    () => {
      abortEnrichment();
    },
    { defer: true },
  );

  const counts = createMemo(() => ({
    openIncidents: topology()?.summary.openIncidents ?? 0,
    releases: topology()?.releases.length ?? 0,
  }));

  function tabBadge(id: SystemStudioTab): { count: number; danger: boolean } | null {
    const c = counts();
    if (id === "signals" && c.openIncidents > 0) return { count: c.openIncidents, danger: true };
    if (id === "releases" && c.releases > 0) return { count: c.releases, danger: false };
    return null;
  }

  const renderTabBar = () => (
    <nav
      aria-label={t("desktop.systemNavAria")}
      class={`flex h-11 min-w-0 items-stretch overflow-x-auto [scrollbar-width:none] ${
        props.orchestratorOpen ? "gap-3.5" : "gap-5"
      }`}
    >
      <For each={TABS}>
        {(tab) => {
          const active = () => activeTab() === tab.id;
          const badge = () => tabBadge(tab.id);
          return (
            <button
              type="button"
              aria-current={active() ? "page" : undefined}
              data-active={active() ? "true" : "false"}
              class="relative -mb-px inline-flex flex-none cursor-pointer items-center gap-1.5 rounded-none border-0 bg-transparent px-0 text-xs font-medium text-ink-muted shadow-none transition-colors hover:text-ink aria-[current=page]:text-ink [&_svg]:size-3.5"
              onClick={() => setActiveTab(tab.id)}
            >
              <Icon name={tab.icon} />
              <span>{t(tab.labelKey)}</span>
              <Show when={badge()}>
                {(b) => (
                  <span
                    class={`font-mono text-[10.5px] tabular-nums ${
                      b().danger ? "font-semibold text-danger" : "text-ink-faint"
                    }`}
                  >
                    {b().count}
                  </span>
                )}
              </Show>
              <Show when={active()}>
                <span class="pointer-events-none absolute right-0 bottom-0 left-0 h-[1.5px] bg-ink" />
              </Show>
            </button>
          );
        }}
      </For>
    </nav>
  );

  return (
    <div class="col-span-full flex h-full min-h-0 w-full flex-col bg-transparent text-ink">
      <KeepMounted
        active={activeTab() === "topology"}
        resetKey={props.projectID}
        class="flex h-full min-h-0 flex-1 flex-col"
      >
        <SystemCanvasWorkspace
          projectID={props.projectID}
          projectName={props.projectName}
          projectSlug={props.projectSlug}
          headerNav={renderTabBar()}
          active={props.active !== false && activeTab() === "topology"}
          sharedTopology={topology()}
          sharedLoading={loading()}
          orchestratorOpen={props.orchestratorOpen}
          personalWorkspaceID={props.personalWorkspaceID}
          onFocusForOrchestrator={props.onFocusForOrchestrator}
          onOpenStudioOrchestrator={props.onOpenStudioOrchestrator}
          onRefresh={() => refresh()}
          onNavigateTab={setActiveTab}
          onOpenSettings={props.onOpenSettings}
          onOpenAgents={props.onOpenAgents}
          onOpenTicket={(ticketID) => props.onOpenTicket?.(ticketID, props.projectID)}
          onBuildWithOrchestrator={props.onBuildWithOrchestrator}
          onCloseWindow={props.onCloseWindow}
        />
      </KeepMounted>

      <KeepMounted
        active={activeTab() === "releases"}
        resetKey={props.projectID}
        class="flex h-full min-h-0 flex-1 flex-col"
      >
        <SystemReleasesPanel
          projectID={props.projectID}
          headerNav={renderTabBar()}
          active={props.active !== false && activeTab() === "releases"}
          sharedTopology={topology()}
          onRefresh={() => refresh()}
          onOpenSignals={() => setActiveTab("signals")}
          onCloseWindow={props.onCloseWindow}
        />
      </KeepMounted>

      <KeepMounted
        active={activeTab() === "signals"}
        resetKey={props.projectID}
        class="flex h-full min-h-0 flex-1 flex-col"
      >
        <SystemSignalsPanel
          projectID={props.projectID}
          projectName={props.projectName}
          headerNav={renderTabBar()}
          active={props.active !== false && activeTab() === "signals"}
          sharedIncidents={topology()?.recentIncidents ?? null}
          onOpenStudioOrchestrator={props.onOpenStudioOrchestrator}
          onOpenMCP={() => props.onOpenSettings?.()}
          onOpenTicket={(ticketID, projectID) => props.onOpenTicket?.(ticketID, projectID)}
          onBuildWithOrchestrator={props.onBuildWithOrchestrator}
          onCloseWindow={props.onCloseWindow}
        />
      </KeepMounted>
    </div>
  );
}
