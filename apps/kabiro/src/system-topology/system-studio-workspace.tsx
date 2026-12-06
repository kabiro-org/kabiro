import { createSignal, For, Match, Switch } from "solid-js";
import { DeployTargetSettings } from "../deploy-targets/settings";
import { t } from "../i18n/client";
import { Icon, type IconName } from "../icon";
import { SystemCanvasWorkspace, type SystemStudioTab } from "./system-canvas-workspace";
import { SystemReleasesPanel } from "./system-releases-panel";
import { SystemSignalsPanel } from "./system-signals-panel";

export type SystemStudioWorkspaceProps = {
  projectID: string;
  projectName: string;
  projectSlug?: string | undefined;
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
  { id: "releases", icon: "check", labelKey: "desktop.systemNavReleases" },
  { id: "signals", icon: "inbox", labelKey: "desktop.systemNavSignals" },
  { id: "targets", icon: "link", labelKey: "desktop.systemNavTargets" },
];

export function SystemStudioWorkspace(props: SystemStudioWorkspaceProps) {
  const [activeTab, setActiveTab] = createSignal<SystemStudioTab>("topology");
  const [selectedTargetId, setSelectedTargetId] = createSignal<string | null>(null);
  const [refreshTrigger, setRefreshTrigger] = createSignal(0);

  return (
    <div class="col-span-full grid h-full min-h-0 w-full grid-cols-[184px_minmax(0,1fr)] bg-window text-ink max-[760px]:grid-cols-1 max-[760px]:grid-rows-[auto_minmax(0,1fr)]">
      {/* Slim Studio Left Navigation (mirrors Agents Studio) */}
      <nav
        aria-label={t("desktop.systemNavAria")}
        class="flex flex-col gap-0.5 border-r border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_46%,transparent)] p-3 max-[760px]:flex-row max-[760px]:overflow-x-auto max-[760px]:border-r-0 max-[760px]:border-b max-[760px]:px-3 max-[760px]:py-2"
      >
        <For each={TABS}>
          {(tab) => {
            const active = () => activeTab() === tab.id;
            return (
              <button
                type="button"
                data-active={active() ? "true" : "false"}
                class="flex cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent px-2.5 py-2 text-left text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink data-[active=true]:bg-card data-[active=true]:text-ink data-[active=true]:shadow-control max-[760px]:flex-none [&_svg]:size-3.5"
                onClick={() => setActiveTab(tab.id)}
              >
                <Icon name={tab.icon} />
                <span>{t(tab.labelKey)}</span>
              </button>
            );
          }}
        </For>
      </nav>

      {/* Active Studio Surface */}
      <div class="min-h-0 min-w-0 overflow-y-auto">
        <Switch>
          <Match when={activeTab() === "topology"}>
            <SystemCanvasWorkspace
              projectID={props.projectID}
              projectName={props.projectName}
              active={props.active !== false && activeTab() === "topology"}
              selectedTargetId={selectedTargetId()}
              refreshTrigger={refreshTrigger()}
              onNavigateTab={(tab) => setActiveTab(tab)}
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
            <div class="py-4">
              <DeployTargetSettings
                projectID={props.projectID}
                projectSlug={props.projectSlug}
                active={props.active !== false && activeTab() === "targets"}
                onTargetsChanged={() => setRefreshTrigger((n) => n + 1)}
              />
            </div>
          </Match>
        </Switch>
      </div>
    </div>
  );
}
