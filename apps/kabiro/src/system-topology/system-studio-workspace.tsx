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
      /* Sidebar counts are supplemental and must never block the Studio */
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

  return (
    <div class="col-span-full grid h-full min-h-0 w-full grid-cols-[var(--history-panel-width)_minmax(0,1fr)] bg-window text-ink max-[760px]:grid-cols-1 max-[760px]:grid-rows-[auto_minmax(0,1fr)]">
      {/* Unified Studio Left Sidebar (matches Agents Studio & Settings grammar) */}
      <nav
        aria-label={t("desktop.systemNavAria")}
        class="flex flex-col gap-0.5 border-r border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_52%,transparent)] px-3 py-4 max-[760px]:flex-row max-[760px]:overflow-x-auto max-[760px]:border-r-0 max-[760px]:border-b max-[760px]:px-3 max-[760px]:py-2"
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
                class="flex min-h-[var(--control-height)] w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-xs border-0 bg-transparent px-2 py-1.5 text-left font-sans text-sm font-medium leading-[var(--leading-label)] text-ink-muted transition-[background-color,color] duration-[var(--duration-fast)] ease-standard aria-[current=page]:bg-accent aria-[current=page]:font-semibold aria-[current=page]:text-river-deep [&:hover:not([aria-current='page'])]:bg-code [&:hover:not([aria-current='page'])]:text-ink max-[760px]:w-auto max-[760px]:flex-none [&_svg]:size-3.5"
                onClick={() => setActiveTab(tab.id)}
              >
                <span class="flex min-w-0 flex-1 items-center gap-2">
                  <Icon name={tab.icon} />
                  <span class="min-w-0 flex-1 truncate">{t(tab.labelKey)}</span>
                </span>
                <Show when={badge()}>
                  {(b) => (
                    <span
                      class={`flex-none font-mono text-[11px] tabular-nums ${
                        b().danger ? "font-semibold text-danger" : "text-ink-faint"
                      }`}
                    >
                      {b().count}
                    </span>
                  )}
                </Show>
              </button>
            );
          }}
        </For>
      </nav>

      {/* Active Studio Surface */}
      <div class="min-h-0 min-w-0 overflow-hidden">
        <Switch>
          <Match when={activeTab() === "topology"}>
            <SystemCanvasWorkspace
              projectID={props.projectID}
              projectName={props.projectName}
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
              active={props.active !== false && activeTab() === "targets"}
              autoOpenNew={autoOpenNewTarget()}
              onAutoOpenConsumed={() => setAutoOpenNewTarget(false)}
              onTargetsChanged={() => setRefreshTrigger((n) => n + 1)}
            />
          </Match>
        </Switch>
      </div>
    </div>
  );
}
