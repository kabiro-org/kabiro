import { createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type { SystemTopologySnapshot } from "#domain/system-topology-discovery";
import { t } from "../../app/i18n/client";
import { createChangeEffect, createLiveQuery, type LiveQuery } from "../../app/realtime/reads";
import { Icon, type IconName } from "../../app/ui/icon";
import {
  KeepMounted,
  type StudioWindowChrome,
  WINDOW_HEADER_TAB_CLASS,
  WINDOW_HEADER_TAB_INDICATOR_CLASS,
} from "../../app/ui/workspace-chrome";
import { getProjectSystemTopology } from "../../platform/server-functions/coding";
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
  codingChatOpen?: boolean | undefined;
  personalWorkspaceID?: string | undefined;
  onFocusForOrchestrator?: ((focus: StudioFocus | undefined) => void) | undefined;
  onOpenStudioOrchestrator?: ((input: StudioOrchestratorHandoff) => void) | undefined;
  onOpenSettings?: ((category?: "monitoring" | "releases" | "environment") => void) | undefined;
  onOpenAgents?: ((target?: { kind: "agent" | "workflow"; id: string }) => void) | undefined;
  onOpenTicket?: ((ticketID: string, projectID?: string) => void) | undefined;
  onBuildWithOrchestrator?: ((input: { title: string; prompt: string }) => void) | undefined;
  windowChrome?: StudioWindowChrome | undefined;
};

const TABS: ReadonlyArray<{
  id: SystemStudioTab;
  icon: IconName;
  labelKey: "desktop.systemNavTopology" | "common.releases" | "desktop.systemNavSignals";
}> = [
  { id: "topology", icon: "system", labelKey: "desktop.systemNavTopology" },
  { id: "releases", icon: "release", labelKey: "common.releases" },
  { id: "signals", icon: "signal", labelKey: "desktop.systemNavSignals" },
];

const OTLP_REFRESH_COALESCE_MS = 1_500;

export function SystemStudioWorkspace(props: SystemStudioWorkspaceProps) {
  const [activeTab, setActiveTab] = createSignal<SystemStudioTab>(
    untrack(() => props.initialTab ?? "topology"),
  );

  createChangeEffect(
    () => props.initialTab,
    (tab) => {
      if (tab) setActiveTab(tab);
    },
    { defer: true },
  );

  const isActive = () => Boolean(props.projectID && props.active !== false);
  let lastFetchedProjectID = "";
  let lastFetchAt = 0;
  let pendingRefreshTimer: ReturnType<typeof setTimeout> | undefined;

  const clearPendingRefresh = () => {
    if (pendingRefreshTimer !== undefined) {
      clearTimeout(pendingRefreshTimer);
      pendingRefreshTimer = undefined;
    }
  };

  onCleanup(clearPendingRefresh);

  createChangeEffect(
    () => (isActive() ? props.projectID : undefined),
    (activeProjectID) => {
      clearPendingRefresh();
      if (!activeProjectID || activeProjectID !== lastFetchedProjectID) {
        lastFetchedProjectID = "";
        lastFetchAt = 0;
      }
    },
    { defer: true },
  );

  // SSE reactivity: updates when OTLP topology, releases, incidents, or agents change,
  // gated on active visibility and coalescing rapid OTLP refresh bursts cleanly.
  const studioQuery: LiveQuery<SystemTopologySnapshot | null> =
    createLiveQuery<SystemTopologySnapshot | null>({
      scope: () => (isActive() ? props.projectID : undefined),
      readSource: (projectId) => ({ projectId, scope: "system", resourceId: projectId }),
      staleCacheKey: (projectId) => `system-studio:${projectId}`,
      shouldRefresh: () => {
        if (!isActive()) return false;
        const currentProjectID = untrack(() => props.projectID);
        if (lastFetchedProjectID !== currentProjectID) return true;
        const elapsed = Date.now() - lastFetchAt;
        if (elapsed >= OTLP_REFRESH_COALESCE_MS) return true;
        if (pendingRefreshTimer === undefined) {
          pendingRefreshTimer = setTimeout(() => {
            pendingRefreshTimer = undefined;
            if (!untrack(isActive) || untrack(() => props.projectID) !== currentProjectID) return;
            void studioQuery.reload();
          }, OTLP_REFRESH_COALESCE_MS - elapsed);
        }
        return false;
      },
      fetch: async (projectID, signal): Promise<SystemTopologySnapshot | null> => {
        clearPendingRefresh();
        lastFetchedProjectID = projectID;
        lastFetchAt = Date.now();
        try {
          const topo = await getProjectSystemTopology({
            data: [projectID, { includeRepo: true }],
            ...(signal ? { signal } : {}),
          }).catch(() => null);
          const previous = untrack(studioQuery.data);
          return topo ?? (previous?.projectId === projectID ? previous : null);
        } finally {
          if (!signal?.aborted) {
            lastFetchedProjectID = projectID;
            lastFetchAt = Date.now();
          }
        }
      },
      fallbackError: "",
    });

  const refresh = () => {
    clearPendingRefresh();
    return studioQuery.reload();
  };

  const topology = () => studioQuery.data() ?? null;
  const loading = () => studioQuery.loading() || (isActive() && studioQuery.data() === undefined);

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
    <div class="flex min-w-0 items-center gap-2">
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
      <span class="hidden h-3.5 w-px flex-none bg-line-subtle sm:inline-block" aria-hidden="true" />
      <nav
        aria-label={t("desktop.systemNavAria")}
        class={`flex h-[42px] min-w-0 items-stretch overflow-x-auto [scrollbar-width:none] ${
          props.orchestratorOpen ? "gap-3.5" : "gap-4"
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
                class={WINDOW_HEADER_TAB_CLASS}
                onClick={() => setActiveTab(tab.id)}
              >
                <Icon name={tab.icon} weight={active() ? "duotone" : "regular"} />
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
                  <span class={WINDOW_HEADER_TAB_INDICATOR_CLASS} />
                </Show>
              </button>
            );
          }}
        </For>
      </nav>
    </div>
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
          codingChatOpen={props.codingChatOpen}
          personalWorkspaceID={props.personalWorkspaceID}
          onFocusForOrchestrator={props.onFocusForOrchestrator}
          onOpenStudioOrchestrator={props.onOpenStudioOrchestrator}
          onRefresh={() => refresh()}
          onNavigateTab={setActiveTab}
          onOpenSettings={props.onOpenSettings}
          onOpenAgents={props.onOpenAgents}
          onOpenTicket={(ticketID) => props.onOpenTicket?.(ticketID, props.projectID)}
          windowChrome={props.windowChrome}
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
          windowChrome={props.windowChrome}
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
          windowChrome={props.windowChrome}
        />
      </KeepMounted>
    </div>
  );
}
