import { createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type { DeployPromotionView, DeployTargetView } from "#domain/deploy-targets";
import type { SystemTopologySnapshot } from "#domain/system-topology-discovery";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery, type LiveQuery } from "../../app/realtime/reads";
import { Icon, type IconName } from "../../app/ui/icon";
import { KeepMounted } from "../../app/ui/workspace-chrome";
import { listProjectDeployTargets } from "../../platform/server-functions/deploy-targets";
import { serverCall } from "../../platform/server-functions/result";
import { getProjectSystemTopology } from "../../platform/server-functions/system-topology";
import { DeployTargetSettings } from "../deploy-targets/settings";
import { SystemCanvasWorkspace, type SystemStudioTab } from "./system-canvas-workspace";
import { SystemReleasesPanel, SystemSignalsPanel } from "./system-panels";

export type SystemDeployData = {
  targets: DeployTargetView[];
  promotions: DeployPromotionView[];
  canManage: boolean;
  secretStoreConfigured: boolean;
  runnerConfigured: boolean;
  runnerMode: "kubernetes-pod" | "local-pulumi" | "disabled";
  oidcIssuerUrl: string | null;
  oidcPublicHttpsReady: boolean;
};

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
  onOpenSettings?:
    | ((category?: "monitoring" | "releases" | "environment" | "deployTargets") => void)
    | undefined;
  onOpenAgents?: ((target?: { kind: "agent" | "workflow"; id: string }) => void) | undefined;
  onOpenTicket?: ((ticketID: string, projectID?: string) => void) | undefined;
  onBuildWithOrchestrator: (input: { title: string; prompt: string }) => void;
  onCloseWindow?: (() => void) | undefined;
};

const TABS: ReadonlyArray<{
  id: SystemStudioTab;
  icon: IconName;
  labelKey:
    | "desktop.systemNavTopology"
    | "desktop.systemNavReleases"
    | "desktop.systemNavSignals"
    | "desktop.systemNavTargets";
}> = [
  { id: "topology", icon: "system", labelKey: "desktop.systemNavTopology" },
  { id: "releases", icon: "release", labelKey: "desktop.systemNavReleases" },
  { id: "signals", icon: "signal", labelKey: "desktop.systemNavSignals" },
  { id: "targets", icon: "cloud", labelKey: "desktop.systemNavTargets" },
];

type EnrichedTopologySlice = Pick<
  SystemTopologySnapshot,
  "workspaceOverlayPaths" | "nodes" | "edges"
>;

const HYDRATED_TOPOLOGY_CACHE = new Map<string, EnrichedTopologySlice>();
const HYDRATED_TOPOLOGY_CACHE_MAX = 24;
const LAST_ENRICHED_AT = new Map<string, number>();
const BACKGROUND_ENRICH_COOLDOWN_MS = 15_000;

function extractEnrichedTopologySlice(snap: SystemTopologySnapshot): EnrichedTopologySlice {
  return {
    workspaceOverlayPaths: snap.workspaceOverlayPaths,
    nodes: snap.nodes,
    edges: snap.edges,
  };
}

function rememberEnrichedTopologySlice(projectID: string, snap: SystemTopologySnapshot): void {
  if (HYDRATED_TOPOLOGY_CACHE.has(projectID)) HYDRATED_TOPOLOGY_CACHE.delete(projectID);
  HYDRATED_TOPOLOGY_CACHE.set(projectID, extractEnrichedTopologySlice(snap));
  LAST_ENRICHED_AT.set(projectID, Date.now());
  if (HYDRATED_TOPOLOGY_CACHE.size > HYDRATED_TOPOLOGY_CACHE_MAX) {
    const oldest = HYDRATED_TOPOLOGY_CACHE.keys().next().value;
    if (oldest !== undefined) {
      HYDRATED_TOPOLOGY_CACHE.delete(oldest);
      LAST_ENRICHED_AT.delete(oldest);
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
  const [selectedTargetId, setSelectedTargetId] = createSignal<string | null>(null);
  const [autoOpenNewTarget, setAutoOpenNewTarget] = createSignal(false);

  let forceFullNextFetch = false;
  let lastFetchWasFull = false;
  let studioFetchInFlight = 0;
  let enrichmentController: AbortController | undefined;
  let enrichmentProjectID: string | undefined;
  let disposed = false;

  const abortEnrichment = () => {
    enrichmentController?.abort();
    enrichmentController = undefined;
    enrichmentProjectID = undefined;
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

  type SystemStudioData = {
    topology: SystemTopologySnapshot | null;
    deployData: SystemDeployData | null;
  };

  function scheduleBackgroundEnrichment(projectID: string) {
    if (disposed || !projectID) return;
    if (enrichmentController && enrichmentProjectID === projectID) return;
    const lastAt = LAST_ENRICHED_AT.get(projectID);
    if (lastAt !== undefined && Date.now() - lastAt < BACKGROUND_ENRICH_COOLDOWN_MS) return;

    abortEnrichment();
    const controller = new AbortController();
    enrichmentController = controller;
    enrichmentProjectID = projectID;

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
          enrichmentController !== controller ||
          untrack(() => props.projectID) !== projectID
        ) {
          return;
        }
        rememberEnrichedTopologySlice(projectID, full);
        const current = untrack(studioQuery.data);
        const mergedTopology =
          current?.topology && current.topology.projectId === projectID
            ? mergeEnrichedTopologySlice(current.topology, extractEnrichedTopologySlice(full))
            : full;
        if (studioFetchInFlight === 0 && untrack(() => props.active !== false)) {
          studioQuery.mutate({
            topology: mergedTopology,
            deployData: current?.deployData ?? null,
          });
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (enrichmentController === controller) {
          enrichmentController = undefined;
          enrichmentProjectID = undefined;
        }
      });
  }

  // SSE reactivity: instant updates whenever targets, promotions, OTLP topology, releases, incidents, or agents change.
  const studioQuery: LiveQuery<SystemStudioData> = createLiveQuery<SystemStudioData>({
    scope: () => (props.projectID && props.active !== false ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "system", resourceId: projectId }),
    staleCacheKey: (projectId) => `system-studio:${projectId}`,
    fetch: async (projectID, signal): Promise<SystemStudioData> => {
      const full = forceFullNextFetch;
      forceFullNextFetch = false;
      lastFetchWasFull = full;
      if (full) abortEnrichment();
      studioFetchInFlight += 1;
      try {
        const request = signal ? { signal } : {};
        const [topo, deploy] = await Promise.all([
          serverCall(
            getProjectSystemTopology({
              data: [projectID, { includeRepo: full }],
              ...request,
            }),
          ).catch(() => null),
          serverCall(listProjectDeployTargets({ data: [projectID], ...request })).catch(() => null),
        ]);
        const previous = untrack(studioQuery.data);
        let mergedTopology: SystemTopologySnapshot | null = topo;
        if (topo) {
          if (full) {
            rememberEnrichedTopologySlice(projectID, topo);
          } else {
            const cached = HYDRATED_TOPOLOGY_CACHE.get(projectID);
            if (cached) {
              mergedTopology = mergeEnrichedTopologySlice(topo, cached);
            } else if (previous?.topology && previous.topology.projectId === projectID) {
              mergedTopology = mergeEnrichedTopologySlice(
                topo,
                extractEnrichedTopologySlice(previous.topology),
              );
            }
          }
        }
        return {
          topology: mergedTopology ?? previous?.topology ?? null,
          deployData: deploy ?? previous?.deployData ?? null,
        };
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

  const topology = () => studioQuery.data()?.topology ?? null;
  const deployData = () => studioQuery.data()?.deployData ?? null;
  const loading = () =>
    studioQuery.loading() ||
    (Boolean(props.projectID && props.active !== false) && studioQuery.data() === undefined);

  createChangeEffect(
    () => props.projectID,
    () => {
      abortEnrichment();
      setSelectedTargetId(null);
    },
    { defer: true },
  );

  const counts = createMemo(() => ({
    openIncidents: topology()?.summary.openIncidents ?? 0,
    targets: deployData()?.targets.length ?? 0,
    releases: topology()?.releases.length ?? 0,
  }));

  function tabBadge(id: SystemStudioTab): { count: number; danger: boolean } | null {
    const c = counts();
    if (id === "signals" && c.openIncidents > 0) return { count: c.openIncidents, danger: true };
    if (id === "targets" && c.targets > 0) return { count: c.targets, danger: false };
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
          selectedTargetId={selectedTargetId()}
          sharedTopology={topology()}
          sharedDeployData={deployData()}
          sharedLoading={loading()}
          orchestratorOpen={props.orchestratorOpen}
          personalWorkspaceID={props.personalWorkspaceID}
          onFocusForOrchestrator={props.onFocusForOrchestrator}
          onOpenStudioOrchestrator={props.onOpenStudioOrchestrator}
          onRefresh={() => refresh()}
          onNavigateTab={(tab) => {
            if (tab === "targets" && counts().targets === 0) {
              setAutoOpenNewTarget(true);
            }
            setActiveTab(tab);
          }}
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
          sharedDeployData={deployData()}
          onRefresh={() => refresh()}
          onPlanReady={(targetID) => {
            setSelectedTargetId(targetID);
            void studioQuery.reload();
            setActiveTab("topology");
          }}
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
          sharedIncidents={topology()?.recentIncidents}
          onOpenStudioOrchestrator={props.onOpenStudioOrchestrator}
          onOpenMCP={() => props.onOpenSettings?.()}
          onOpenTicket={(ticketID, projectID) => props.onOpenTicket?.(ticketID, projectID)}
          onBuildWithOrchestrator={props.onBuildWithOrchestrator}
          onCloseWindow={props.onCloseWindow}
        />
      </KeepMounted>

      <KeepMounted
        active={activeTab() === "targets"}
        resetKey={props.projectID}
        class="flex h-full min-h-0 flex-1 flex-col"
      >
        <DeployTargetSettings
          projectID={props.projectID}
          projectSlug={props.projectSlug}
          headerNav={renderTabBar()}
          active={props.active !== false && activeTab() === "targets"}
          autoOpenNew={autoOpenNewTarget()}
          sharedDeployData={deployData()}
          sharedLoading={loading()}
          onAutoOpenConsumed={() => setAutoOpenNewTarget(false)}
          onTargetsChanged={() => void studioQuery.reload()}
          onCloseWindow={props.onCloseWindow}
        />
      </KeepMounted>
    </div>
  );
}
