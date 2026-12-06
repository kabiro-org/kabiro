import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import type { DeployPromotionView, DeployTargetView } from "#domain/project/deploy-targets";
import type { SystemTopologySnapshot } from "#domain/project/system-topology";
import { t } from "../i18n/client";
import { NodeInspectorDrawer } from "./node-inspector";
import { PromotionDock } from "./promotion-dock";
import { SystemArchitectureStack, SystemCanvasEmptyState } from "./system-architecture-stack";
import {
  buildFullSystemHandoff,
  buildOtelInstrumentationHandoff,
  buildWebPostgresStarterHandoff,
} from "./system-canvas-helpers";
import { createSystemCanvasState } from "./system-canvas-state";
import { SystemCanvasToolbar } from "./system-canvas-toolbar";
import type { StudioOrchestratorHandoff, SystemDeployData } from "./system-studio-workspace";

export type SystemStudioTab = "topology" | "releases" | "signals" | "targets";

export type SystemCanvasWorkspaceProps = {
  projectID: string;
  projectName: string;
  projectSlug?: string | undefined;
  headerNav?: JSX.Element | undefined;
  active?: boolean | undefined;
  selectedTargetId?: string | null | undefined;
  refreshTrigger?: number | undefined;
  sharedTopology?: SystemTopologySnapshot | null | undefined;
  sharedDeployData?: SystemDeployData | null | undefined;
  sharedLoading?: boolean | undefined;
  orchestratorOpen?: boolean | undefined;
  onFocusForOrchestrator?: ((focus: StudioFocus | undefined) => void) | undefined;
  onOpenStudioOrchestrator?: ((input: StudioOrchestratorHandoff) => void) | undefined;
  onRefresh?: (() => Promise<void> | void) | undefined;
  onNavigateTab?: ((tab: SystemStudioTab) => void) | undefined;
  onOpenSettings?:
    | ((category?: "monitoring" | "releases" | "environment" | "deployTargets") => void)
    | undefined;
  onOpenAgents?: ((target?: { kind: "agent" | "workflow"; id: string }) => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  onBuildWithOrchestrator: (input: { title: string; prompt: string }) => void;
};

export function SystemCanvasWorkspace(props: SystemCanvasWorkspaceProps) {
  const s = createSystemCanvasState(props);
  const canManageNav = () => Boolean(props.onNavigateTab || props.onOpenSettings);

  return (
    <div class="col-span-full flex h-full min-h-0 w-full flex-col bg-transparent text-ink">
      <SystemCanvasToolbar
        headerNav={props.headerNav}
        orchestratorOpen={props.orchestratorOpen}
        environments={s.snapshot()?.environments ?? []}
        envFilter={s.envFilter()}
        onSelectEnv={s.setEnvFilter}
        targets={s.targets()}
        activeTarget={s.activeTarget()}
        activePromotion={s.activePromotion()}
        onSelectTarget={s.setSelectedTargetId}
        addMenuOpen={s.addMenuOpen()}
        onToggleAddMenu={() => s.setAddMenuOpen((open) => !open)}
        onAddComponent={s.handleAddComponent}
        onHandOffFullSystem={() =>
          s.openSystemChat(buildFullSystemHandoff(props.projectName, s.activeTarget()))
        }
        loading={s.loading()}
        onRefresh={() => void s.refreshData()}
        canManageTargetsNav={canManageNav()}
        onOpenTargets={() => s.openTabOrSettings("targets", "deployTargets")}
        planningTarget={s.runners.planningTarget()}
        onPlan={s.runners.runPlan}
        onReconcile={s.runners.runReconcile}
      />

      <Show when={s.error()}>
        {(msg) => (
          <div class="border-b border-line-danger bg-danger-surface px-6 py-2 text-xs text-danger">
            {msg()}
          </div>
        )}
      </Show>

      <div
        class={`grid min-h-0 flex-1 ${
          s.view.selectedNode() && !props.orchestratorOpen
            ? "grid-cols-1 lg:grid-cols-[minmax(0,1fr)_336px]"
            : "grid-cols-1"
        }`}
      >
        <div class="min-h-0 overflow-y-auto">
          <Show
            when={!s.loading() || s.snapshot()}
            fallback={
              <div class="grid h-full place-items-center text-xs text-ink-muted">
                {t("desktop.systemLoading")}
              </div>
            }
          >
            <Show
              when={s.view.architecturalTiers().length > 0 || s.activeTarget()}
              fallback={
                <SystemCanvasEmptyState
                  canManageNav={canManageNav()}
                  onApplyWebPostgresStarter={() =>
                    s.openSystemChat(buildWebPostgresStarterHandoff(s.activeTarget()))
                  }
                  onOpenTargets={() => s.openTabOrSettings("targets", "deployTargets")}
                  onOpenSignals={() => s.openTabOrSettings("signals", "monitoring")}
                />
              }
            >
              <div class="mx-auto flex w-full max-w-5xl flex-col gap-5 px-6 py-6">
                <Show
                  when={
                    s.activeTarget() &&
                    s.activePromotion() &&
                    s.activePromotion()?.state !== "cancelled"
                  }
                >
                  <PromotionDock
                    target={s.activeTarget() as DeployTargetView}
                    promotion={s.activePromotion() as DeployPromotionView}
                    canManageTargets={Boolean(s.deployData()?.canManage)}
                    runnerConfigured={Boolean(s.deployData()?.runnerConfigured)}
                    planning={s.runners.planningTarget()}
                    applying={s.runners.applyingPromo()}
                    detailsOpen={s.planDetailsOpen()}
                    onToggleDetails={() => s.setPlanDetailsOpen((open) => !open)}
                    onCloseDetails={() => s.setPlanDetailsOpen(false)}
                    onReplan={s.runners.runPlan}
                    onReconcile={s.runners.runReconcile}
                    onCancelPlan={s.runners.runCancelPlan}
                    onApproveAndApply={s.runners.runApproveAndApply}
                    onModelWithAi={() =>
                      s.openSystemChat(buildFullSystemHandoff(props.projectName, s.activeTarget()))
                    }
                  />
                </Show>

                <SystemArchitectureStack
                  projectName={props.projectName}
                  snapshot={s.snapshot()}
                  activeTarget={s.activeTarget()}
                  architecturalTiers={s.view.architecturalTiers()}
                  filteredNodeCount={s.view.filteredNodes().length}
                  needsOtelWiring={s.view.needsOtelWiring()}
                  selectedNodeId={s.selectedNodeId()}
                  focusNodeId={s.view.focusNodeId()}
                  connectedNodeIds={s.view.connectedNodeIds()}
                  planActionByNodeId={s.view.planActionByNodeId()}
                  connectionsByNodeId={s.view.connectionsByNodeId()}
                  onHoverNode={s.setHoveredNodeId}
                  onSelectNode={s.handleSelectNode}
                  onApplyWebPostgresStarter={() =>
                    s.openSystemChat(buildWebPostgresStarterHandoff(s.activeTarget()))
                  }
                  onInstrumentOtel={() =>
                    s.openSystemChat(buildOtelInstrumentationHandoff(props.projectName))
                  }
                  onOpenSignals={() => s.openTabOrSettings("signals", "monitoring")}
                />
              </div>
            </Show>
          </Show>
        </div>

        <Show when={!props.orchestratorOpen ? s.view.selectedNode() : undefined}>
          {(node) => (
            <NodeInspectorDrawer
              projectName={props.projectName}
              node={node()}
              liveUrl={s.activeTarget()?.liveUrls[0]}
              onClose={() => s.setSelectedNodeId(null)}
              onOpenAgents={props.onOpenAgents}
              onOpenReleases={
                canManageNav() ? () => s.openTabOrSettings("releases", "releases") : undefined
              }
              onOpenTicket={props.onOpenTicket}
              onOpenStudioOrchestrator={(handoff) => s.openSystemChat(handoff)}
              onBuildWithOrchestrator={props.onBuildWithOrchestrator}
            />
          )}
        </Show>
      </div>
    </div>
  );
}
