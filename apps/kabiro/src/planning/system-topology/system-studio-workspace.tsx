import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import type { DeployPromotionView, DeployTargetView } from "#domain/project/deploy-targets";
import type { SystemTopologySnapshot } from "#domain/project/system-topology";
import { zeroQueries } from "#zero-schema";
import { useZeroQuery } from "#zero-solid";
import { DeployTargetSettings } from "../../coding/deploy-targets/settings";
import { t } from "../../app/i18n/client";
import { Icon, type IconName } from "../../app/ui/icon";
import { listProjectDeployTargets } from "../../platform/server-functions/deploy-targets";
import { serverCall } from "../../platform/server-functions/result";
import { getProjectSystemTopology } from "../../platform/server-functions/system-topology";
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
  const [topology, setTopology] = createSignal<SystemTopologySnapshot | null>(null);
  const [deployData, setDeployData] = createSignal<SystemDeployData | null>(null);
  const [loading, setLoading] = createSignal(true);

  createEffect(
    () => props.initialTab,
    (tab) => {
      if (tab) setActiveTab(tab);
    },
  );

  async function refreshAll(silent = false) {
    if (!props.projectID) return;
    if (!silent) setLoading(true);
    try {
      const [topo, deploy] = await Promise.all([
        serverCall(getProjectSystemTopology({ data: [props.projectID] })).catch(() => null),
        serverCall(listProjectDeployTargets({ data: [props.projectID] })).catch(() => null),
      ]);
      if (topo) setTopology(topo);
      if (deploy) setDeployData(deploy);
    } finally {
      if (!silent) setLoading(false);
    }
  }

  const activeProjectId = createMemo(() =>
    props.projectID && props.active !== false ? props.projectID : null,
  );
  const zeroTargets = useZeroQuery(() => {
    const projectId = activeProjectId();
    return projectId ? zeroQueries.deploy.targetsByProject({ projectId }) : null;
  });
  const zeroPromotions = useZeroQuery(() => {
    const projectId = activeProjectId();
    return projectId ? zeroQueries.deploy.promotionsByProject({ projectId }) : null;
  });
  const zeroReleases = useZeroQuery(() => {
    const projectId = activeProjectId();
    return projectId ? zeroQueries.releases.byProject({ projectId }) : null;
  });
  const zeroIncidents = useZeroQuery(() => {
    const projectId = activeProjectId();
    return projectId ? zeroQueries.monitoring.incidentsByProject({ projectId }) : null;
  });
  const zeroRuns = useZeroQuery(() => {
    const projectId = activeProjectId();
    return projectId ? zeroQueries.projectAgents.runsByProject({ projectId }) : null;
  });
  const zeroAgents = useZeroQuery(() => {
    const projectId = activeProjectId();
    return projectId ? zeroQueries.projectAgents.byProject({ projectId }) : null;
  });
  const zeroProjects = useZeroQuery(() => (activeProjectId() ? zeroQueries.projects.list() : null));
  const zeroMemberships = useZeroQuery(() =>
    activeProjectId() ? zeroQueries.memberships.list() : null,
  );
  const zeroSystemSignature = createMemo(() => {
    const projectId = activeProjectId();
    if (!projectId) return "";
    const targets = (zeroTargets.data() ?? [])
      .map((item) => `${item.id}:${item.state}:${item.updatedAt}:${item.completedAt ?? ""}`)
      .join("|");
    const promotions = (zeroPromotions.data() ?? [])
      .map((item) => `${item.id}:${item.state}:${item.updatedAt}:${item.completedAt ?? ""}`)
      .join("|");
    const releases = (zeroReleases.data() ?? [])
      .map((item) => `${item.id}:${item.state}:${item.publishedAt ?? ""}:${item.endedAt ?? ""}`)
      .join("|");
    const incidents = (zeroIncidents.data() ?? [])
      .map((item) => `${item.id}:${item.state}:${item.occurrences}:${item.lastSeenAt}`)
      .join("|");
    const runs = (zeroRuns.data() ?? [])
      .map((item) => `${item.id}:${item.status}:${item.source}:${item.createdAt}`)
      .join("|");
    const agents = (zeroAgents.data() ?? [])
      .map((item) => `${item.id}:${item.updatedAt}`)
      .join("|");
    const projectUpdated = (zeroProjects.data() ?? [])
      .filter((item) => item.id === projectId)
      .map((item) => `${item.updatedAt}`)
      .join("|");
    const membership = (zeroMemberships.data() ?? [])
      .filter((item) => item.projectId === projectId)
      .map((item) => `${item.role}:${item.manageProject}`)
      .join("|");
    return `${projectId}::${targets}#${promotions}#${releases}#${incidents}#${runs}#${agents}#${projectUpdated}#${membership}`;
  });
  let lastZeroSystemSignature = "";

  createEffect(
    () => [props.projectID, props.active] as const,
    ([id, active]) => {
      lastZeroSystemSignature = "";
      if (!id || active === false) return;
      void refreshAll(false);
    },
  );

  // Zero reactivity: instant updates whenever targets, promotions, OTLP topology, releases, incidents, or agents change.
  createEffect(zeroSystemSignature, (signature) => {
    if (!signature) return;
    if (!lastZeroSystemSignature) {
      lastZeroSystemSignature = signature;
      return;
    }
    if (signature !== lastZeroSystemSignature) {
      lastZeroSystemSignature = signature;
      void refreshAll(true);
    }
  });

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
            onRefresh={() => refreshAll(false)}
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
            onRefresh={() => refreshAll(false)}
            onPlanReady={(targetID) => {
              setSelectedTargetId(targetID);
              void refreshAll(true);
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
            onTargetsChanged={() => void refreshAll(true)}
          />
        </Match>
      </Switch>
    </div>
  );
}
