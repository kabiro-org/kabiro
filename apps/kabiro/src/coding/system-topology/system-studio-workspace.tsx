import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  Show,
  Switch,
  untrack,
} from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type { DeployPromotionView, DeployTargetView } from "#domain/deploy-targets";
import type { SystemTopologySnapshot } from "#domain/system-topology-discovery";
import { t } from "../../app/i18n/client";
import { createLiveQuery, type LiveQuery } from "../../app/realtime/reads";
import { Icon, type IconName } from "../../app/ui/icon";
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
};

export type SystemStudioWorkspaceProps = {
  projectID: string;
  projectName: string;
  projectSlug?: string | undefined;
  initialTab?: SystemStudioTab | undefined;
  active?: boolean | undefined;
  orchestratorOpen?: boolean | undefined;
  onFocusForOrchestrator?: ((focus: StudioFocus | undefined) => void) | undefined;
  onOpenStudioOrchestrator?: ((input: StudioOrchestratorHandoff) => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
  onOpenAgents?: ((target?: { kind: "agent" | "workflow"; id: string }) => void) | undefined;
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

  createEffect(
    () => props.initialTab,
    (tab) => {
      if (tab) setActiveTab(tab);
    },
  );

  type SystemStudioData = {
    topology: SystemTopologySnapshot | null;
    deployData: SystemDeployData | null;
  };

  // SSE reactivity: instant updates whenever targets, promotions, OTLP topology, releases, incidents, or agents change.
  const studioQuery: LiveQuery<SystemStudioData> = createLiveQuery<SystemStudioData>({
    scope: () => (props.projectID && props.active !== false ? props.projectID : undefined),
    readSource: (projectId) => ({ projectId, scope: "system", resourceId: projectId }),
    fetch: async (projectID, signal): Promise<SystemStudioData> => {
      const request = signal ? { signal } : {};
      const [topo, deploy] = await Promise.all([
        serverCall(getProjectSystemTopology({ data: [projectID], ...request })).catch(() => null),
        serverCall(listProjectDeployTargets({ data: [projectID], ...request })).catch(() => null),
      ]);
      const previous = untrack(studioQuery.data);
      return {
        topology: topo ?? previous?.topology ?? null,
        deployData: deploy ?? previous?.deployData ?? null,
      };
    },
    fallbackError: "",
  });

  const topology = () => studioQuery.data()?.topology ?? null;
  const deployData = () => studioQuery.data()?.deployData ?? null;
  const loading = () =>
    studioQuery.loading() ||
    (Boolean(props.projectID && props.active !== false) && studioQuery.data() === undefined);

  createEffect(
    () => props.projectID,
    () => {
      setSelectedTargetId(null);
    },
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
      <Switch>
        <Match when={activeTab() === "topology"}>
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
            onFocusForOrchestrator={props.onFocusForOrchestrator}
            onOpenStudioOrchestrator={props.onOpenStudioOrchestrator}
            onRefresh={() => studioQuery.reload()}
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
            sharedTopology={topology()}
            sharedDeployData={deployData()}
            onRefresh={() => studioQuery.reload()}
            onPlanReady={(targetID) => {
              setSelectedTargetId(targetID);
              void studioQuery.reload();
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
            sharedIncidents={topology()?.recentIncidents}
            onOpenStudioOrchestrator={props.onOpenStudioOrchestrator}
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
            sharedDeployData={deployData()}
            sharedLoading={loading()}
            onAutoOpenConsumed={() => setAutoOpenNewTarget(false)}
            onTargetsChanged={() => void studioQuery.reload()}
          />
        </Match>
      </Switch>
    </div>
  );
}
