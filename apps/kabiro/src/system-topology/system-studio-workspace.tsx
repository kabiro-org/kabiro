import { createEffect, createSignal, For, Match, Show, Switch } from "solid-js";
import { DeployTargetSettings } from "../deploy-targets/settings";
import { t } from "../i18n/client";
import { Icon, type IconName } from "../icon";
import { listProjectDeployTargets } from "../server-functions/deploy-targets";
import { serverCall } from "../server-functions/result";
import { getProjectSystemTopology } from "../server-functions/system-topology";
import { SystemCanvasWorkspace, type SystemStudioTab } from "./system-canvas-workspace";
import { SystemReleasesPanel } from "./system-releases-panel";
import { SystemSignalsPanel } from "./system-signals-panel";

export type SystemStudioWorkspaceProps = {
  projectID: string;
  projectName: string;
  projectSlug?: string | undefined;
  initialTab?: SystemStudioTab | undefined;
  active?: boolean | undefined;
  onOpenSettings?: (() => void) | undefined;
  onOpenAgents?: (() => void) | undefined;
  onOpenTicket?: ((ticketID: string, projectID?: string) => void) | undefined;
  onBuildWithOrchestrator: (input: { title: string; prompt: string }) => void;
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

export function SystemStudioWorkspace(props: SystemStudioWorkspaceProps) {
  const [activeTab, setActiveTab] = createSignal<SystemStudioTab>(props.initialTab ?? "topology");
  const [selectedTargetId, setSelectedTargetId] = createSignal<string | null>(null);
  const [autoOpenNewTarget, setAutoOpenNewTarget] = createSignal(false);
  const [refreshTrigger, setRefreshTrigger] = createSignal(0);
  const [counts, setCounts] = createSignal({ openIncidents: 0, targets: 0, releases: 0 });

  createEffect(
    () => props.initialTab,
    (tab) => {
      if (tab) setActiveTab(tab);
    },
  );

  async function refreshCounts() {
    if (!props.projectID) return;
    try {
      const [topo, deployData] = await Promise.all([
        serverCall(getProjectSystemTopology({ data: [props.projectID] })).catch(() => null),
        serverCall(listProjectDeployTargets({ data: [props.projectID] })).catch(() => null),
      ]);
      setCounts({
        openIncidents: topo?.summary.openIncidents ?? 0,
        targets: deployData?.targets.length ?? 0,
        releases: topo?.releases.length ?? 0,
      });
    } catch {
      /* Tab counts are supplemental and must never block the Studio */
    }
  }

  createEffect(
    () => [props.projectID, props.active, refreshTrigger()] as const,
    ([id, active]) => {
      if (!id || active === false) return;
      void refreshCounts();
    },
  );

  function tabBadge(id: SystemStudioTab): { count: number; danger: boolean } | null {
    const c = counts();
    if (id === "signals" && c.openIncidents > 0) return { count: c.openIncidents, danger: true };
    if (id === "targets" && c.targets > 0) return { count: c.targets, danger: false };
    if (id === "releases" && c.releases > 0) return { count: c.releases, danger: false };
    return null;
  }

  /** Vercel / Linear-style flush 44px underline tabs rendered inline inside the single top bar. */
  const renderTabBar = () => (
    <nav
      aria-label={t("desktop.systemNavAria")}
      class="flex h-11 flex-none items-stretch gap-5 overflow-x-auto"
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
    <div class="col-span-full flex h-full min-h-0 w-full flex-col bg-window text-ink">
      <Switch>
        <Match when={activeTab() === "topology"}>
          <SystemCanvasWorkspace
            projectID={props.projectID}
            projectName={props.projectName}
            projectSlug={props.projectSlug}
            headerNav={renderTabBar()}
            active={props.active !== false && activeTab() === "topology"}
            selectedTargetId={selectedTargetId()}
            refreshTrigger={refreshTrigger()}
            onNavigateTab={(tab) => {
              if (tab === "targets" && counts().targets === 0) {
                setAutoOpenNewTarget(true);
              }
              setActiveTab(tab);
            }}
            onOpenAgents={props.onOpenAgents}
            onOpenTicket={(ticketID) => props.onOpenTicket?.(ticketID, props.projectID)}
            onBuildWithOrchestrator={props.onBuildWithOrchestrator}
          />
        </Match>

        <Match when={activeTab() === "releases"}>
          <SystemReleasesPanel
            projectID={props.projectID}
            headerNav={renderTabBar()}
            active={props.active !== false && activeTab() === "releases"}
            onPlanReady={(targetID) => {
              setSelectedTargetId(targetID);
              setRefreshTrigger((n) => n + 1);
              setActiveTab("topology");
            }}
          />
        </Match>

        <Match when={activeTab() === "signals"}>
          <SystemSignalsPanel
            projectID={props.projectID}
            projectName={props.projectName}
            headerNav={renderTabBar()}
            active={props.active !== false && activeTab() === "signals"}
            onOpenMCP={() => props.onOpenSettings?.()}
            onOpenTicket={(ticketID, projectID) => props.onOpenTicket?.(ticketID, projectID)}
            onBuildWithOrchestrator={props.onBuildWithOrchestrator}
          />
        </Match>

        <Match when={activeTab() === "targets"}>
          <DeployTargetSettings
            projectID={props.projectID}
            projectSlug={props.projectSlug}
            headerNav={renderTabBar()}
            active={props.active !== false && activeTab() === "targets"}
            autoOpenNew={autoOpenNewTarget()}
            onAutoOpenConsumed={() => setAutoOpenNewTarget(false)}
            onTargetsChanged={() => setRefreshTrigger((n) => n + 1)}
          />
        </Match>
      </Switch>
    </div>
  );
}
