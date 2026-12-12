import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type { DeployPromotionView, DeployTargetView } from "#domain/deploy-targets";
import {
  SYSTEM_COMPONENT_CATALOG,
  type SystemComponentCatalogItem,
  type SystemTopologySnapshot,
} from "#domain/system-topology-discovery";
import { InfraBrandIcon, ProviderIcon } from "../deploy-targets/provider-icon";
import { AgentSessionAction } from "../../agents/studio/agent-session-action";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Button } from "../../app/ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import { PromotionDock } from "./promotion-dock";
import {
  detectInfraBrand,
  kindIcon,
  NodeInspectorDrawer,
  SystemArchitectureStack,
  SystemCanvasEmptyState,
} from "./system-architecture-stack";
import {
  buildFullSystemHandoff,
  buildOtelInstrumentationHandoff,
  buildWebPostgresStarterHandoff,
  createSystemCanvasState,
} from "./system-canvas-state";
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
  personalWorkspaceID?: string | undefined;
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
  onCloseWindow?: (() => void) | undefined;
};

type SystemCanvasToolbarProps = {
  headerNav?: JSX.Element | undefined;
  onCloseWindow?: (() => void) | undefined;
  orchestratorOpen?: boolean | undefined;
  environments: readonly string[];
  envFilter: string;
  onSelectEnv: (env: string) => void;
  targets: readonly DeployTargetView[];
  activeTarget: DeployTargetView | undefined;
  activePromotion: DeployPromotionView | undefined;
  onSelectTarget: (targetId: string) => void;
  addMenuOpen: boolean;
  onToggleAddMenu: () => void;
  onAddComponent: (entry: SystemComponentCatalogItem) => void;
  onHandOffFullSystem: () => void;
  loading: boolean;
  onRefresh: () => void;
  canManageTargetsNav: boolean;
  onOpenTargets: () => void;
  planningTarget: boolean;
  onPlan: () => void;
  onReconcile: () => void;
  sessionAction?: JSX.Element | undefined;
};

function SystemCanvasToolbar(props: SystemCanvasToolbarProps) {
  return (
    <header
      class={`flex h-11 flex-none items-center justify-between gap-2 border-b border-line-subtle ${
        props.orchestratorOpen ? "px-3.5" : "px-5"
      }`}
    >
      <div class="flex min-w-0 items-center gap-2">
        <Show
          when={props.headerNav}
          fallback={
            <h1 class="m-0 flex-none font-sans text-[13px] font-semibold tracking-[var(--tracking-tight)] text-ink">
              {t("desktop.systemTitle")}
            </h1>
          }
        >
          <h1 class="sr-only">{t("desktop.systemTitle")}</h1>
          {props.headerNav}
        </Show>
      </div>

      <div class="flex flex-none items-center gap-1.5">
        <Show when={props.environments.length > 1 && !props.orchestratorOpen}>
          <Menu>
            <MenuTrigger
              class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border border-line-subtle bg-transparent px-2.5 text-xs font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3"
              title={t("desktop.systemEnvFilter")}
            >
              <span>{props.envFilter === "all" ? t("desktop.systemEnvAll") : props.envFilter}</span>
              <Icon name="chevron" />
            </MenuTrigger>
            <MenuContent align="end" class="w-44">
              <MenuItem value="all" onSelect={() => props.onSelectEnv("all")}>
                {props.envFilter === "all"
                  ? `✓ ${t("desktop.systemEnvAll")}`
                  : t("desktop.systemEnvAll")}
              </MenuItem>
              <For each={props.environments}>
                {(env) => (
                  <MenuItem value={env} onSelect={() => props.onSelectEnv(env)}>
                    {props.envFilter === env ? `✓ ${env}` : env}
                  </MenuItem>
                )}
              </For>
            </MenuContent>
          </Menu>
        </Show>

        <Show when={props.targets.length > 0}>
          <Menu>
            <MenuTrigger
              class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-md border border-line-subtle bg-card px-2.5 text-xs font-medium text-ink transition-colors hover:border-line-accent [&_svg]:size-3"
              title={t("desktop.systemNavTargets")}
            >
              <Show when={props.activeTarget}>
                {(tgt) => <ProviderIcon provider={tgt().provider} size={13} />}
              </Show>
              <span
                class={`truncate ${props.orchestratorOpen ? "max-w-[84px]" : "max-w-[84px] sm:max-w-[140px]"}`}
              >
                {props.activeTarget?.name}
              </span>
              <Show when={props.activeTarget?.lastReleaseVersion}>
                {(ver) => <span class="font-mono text-[10.5px] text-ink-faint">v{ver()}</span>}
              </Show>
              <Icon name="chevron" />
            </MenuTrigger>
            <MenuContent align="end" class="w-56">
              <For each={props.targets}>
                {(item) => (
                  <MenuItem value={item.id} onSelect={() => props.onSelectTarget(item.id)}>
                    <span class="inline-flex items-center gap-2">
                      <ProviderIcon provider={item.provider} size={13} />
                      <span>
                        {item.id === props.activeTarget?.id ? `✓ ${item.name}` : item.name}
                      </span>
                    </span>
                  </MenuItem>
                )}
              </For>
            </MenuContent>
          </Menu>

          <Show when={props.activeTarget?.liveUrls[0]}>
            {(url) => (
              <a
                href={url()}
                target="_blank"
                rel="noopener noreferrer"
                title={url()}
                class="hidden h-7.5 items-center gap-1 rounded-md border border-line-subtle bg-card px-2.5 font-mono text-[11px] font-medium text-ink no-underline transition-colors hover:border-line-accent hover:text-river-deep md:inline-flex"
              >
                <span class="size-1.5 rounded-full bg-[var(--color-success)]" />
                <span>{t("desktop.deployTargetsVisitLive")}</span>
                <span>↗</span>
              </a>
            )}
          </Show>
        </Show>

        <div class="relative">
          <button
            type="button"
            aria-expanded={props.addMenuOpen ? "true" : "false"}
            aria-label={t("desktop.systemAddComponent")}
            title={t("desktop.systemAddComponent")}
            class={`inline-flex h-7.5 cursor-pointer items-center justify-center gap-1 rounded-[6px] border-0 bg-transparent text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5 ${
              props.orchestratorOpen ? "w-7.5 px-0 2xl:w-auto 2xl:px-2" : "px-2"
            }`}
            onClick={() => props.onToggleAddMenu()}
          >
            <Icon name="plus" />
            <span class={props.orchestratorOpen ? "hidden 2xl:inline" : "hidden sm:inline"}>
              {t("desktop.systemAddComponent")}
            </span>
          </button>

          <Show when={props.addMenuOpen}>
            <div
              role="menu"
              aria-label={t("desktop.systemAddComponentTitle")}
              class="absolute top-[calc(100%+6px)] right-0 z-20 grid w-72 gap-1 rounded-[10px] border border-line-strong bg-[rgb(var(--surface-rgb))]/98 p-2 text-left shadow-float backdrop-blur-md"
            >
              <p class="m-0 px-2 pt-1 pb-1.5 text-[11px] leading-snug text-ink-faint">
                {t("desktop.systemAddComponentMenuHint")}
              </p>
              <For each={SYSTEM_COMPONENT_CATALOG}>
                {(entry) => {
                  const brand = detectInfraBrand(entry.id, entry.label);
                  return (
                    <button
                      type="button"
                      role="menuitem"
                      class="flex cursor-pointer items-start gap-2.5 rounded-[6px] border-0 bg-transparent px-2 py-1.5 text-left shadow-none transition-colors hover:bg-code"
                      onClick={() => props.onAddComponent(entry)}
                    >
                      <span class="mt-0.5 inline-grid size-5.5 flex-none place-items-center rounded-[5px] bg-code text-ink-soft [&_svg]:size-3.5">
                        <Show when={brand} fallback={<Icon name={kindIcon(entry.kind)} />}>
                          {(b) => <InfraBrandIcon brand={b()} size={14} />}
                        </Show>
                      </span>
                      <span class="grid min-w-0">
                        <strong class="truncate text-xs font-medium text-ink">{entry.label}</strong>
                        <span class="truncate text-[11px] text-ink-muted">{entry.description}</span>
                      </span>
                    </button>
                  );
                }}
              </For>
            </div>
          </Show>
        </div>

        <Show when={!props.orchestratorOpen}>
          <button
            type="button"
            aria-label={t("desktop.systemModelWithAi")}
            title={t("desktop.systemModelWithAi")}
            class="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-[6px] border-0 bg-transparent px-2 text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
            onClick={() => props.onHandOffFullSystem()}
          >
            <Icon name="agent" />
            <span class="hidden md:inline">{t("desktop.systemModelWithAi")}</span>
          </button>
        </Show>

        <Menu>
          <MenuTrigger
            class="inline-grid size-7.5 cursor-pointer place-items-center rounded-md border-0 bg-transparent text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
            aria-label={t("desktop.systemMoreActions")}
          >
            <Icon name="more" />
          </MenuTrigger>
          <MenuContent align="end" class="w-48">
            <MenuItem value="refresh" disabled={props.loading} onSelect={() => props.onRefresh()}>
              {t("desktop.systemRefresh")}
            </MenuItem>
            <Show when={props.canManageTargetsNav}>
              <MenuItem value="manage-targets" onSelect={() => props.onOpenTargets()}>
                {t("desktop.deployTargetsManage")}
              </MenuItem>
            </Show>
          </MenuContent>
        </Menu>

        <Show
          when={props.activeTarget}
          fallback={
            <Show when={props.canManageTargetsNav}>
              <Button
                type="button"
                class="primary-button h-7.5 px-3 text-xs"
                onClick={() => props.onOpenTargets()}
              >
                <span>{t("desktop.deployTargetsConnect")}</span>
              </Button>
            </Show>
          }
        >
          <Show
            when={
              props.activePromotion?.state !== "plan_ready" &&
              props.activePromotion?.state !== "planning" &&
              props.activePromotion?.state !== "applying"
            }
          >
            <Button
              type="button"
              class="primary-button h-7.5 px-3 text-xs"
              disabled={props.planningTarget}
              onClick={() =>
                props.activePromotion?.state === "uncertain" ? props.onReconcile() : props.onPlan()
              }
            >
              <Icon name={props.activePromotion?.state === "uncertain" ? "refresh" : "play"} />
              <span>
                {props.activePromotion?.state === "uncertain"
                  ? t("desktop.deployTargetsReconcile")
                  : props.planningTarget
                    ? t("desktop.deployTargetsPlanning")
                    : t("desktop.deployTargetsPlan")}
              </span>
            </Button>
          </Show>
        </Show>

        {props.sessionAction}

        <Show when={props.onCloseWindow}>
          {(close) => (
            <button
              type="button"
              class="inline-grid size-7 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-ink-muted transition-colors hover:bg-code hover:text-ink [&_svg]:size-3.5"
              aria-label={t("desktop.closeWindow")}
              title={t("desktop.closeWindow")}
              onClick={() => close()()}
            >
              <Icon name="close" />
            </button>
          )}
        </Show>
      </div>
    </header>
  );
}

function SystemTopologySkeleton() {
  return (
    <div class="mx-auto flex w-full max-w-5xl flex-col gap-5 px-6 py-6">
      <For each={[0, 1, 2]}>
        {() => (
          <div class="grid gap-3 rounded-xl border border-line-subtle bg-card/50 p-4">
            <div class="h-3 w-32 animate-pulse rounded-xs bg-code" />
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div class="h-20 animate-pulse rounded-lg bg-code/70" />
              <div class="h-20 animate-pulse rounded-lg bg-code/55" />
            </div>
          </div>
        )}
      </For>
    </div>
  );
}

export function SystemCanvasWorkspace(props: SystemCanvasWorkspaceProps) {
  const s = createSystemCanvasState(props);
  const canManageNav = () => Boolean(props.onNavigateTab || props.onOpenSettings);

  return (
    <div class="col-span-full flex h-full min-h-0 w-full flex-col bg-transparent text-ink">
      <SystemCanvasToolbar
        headerNav={props.headerNav}
        onCloseWindow={props.onCloseWindow}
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
        sessionAction={
          <Show when={props.personalWorkspaceID}>
            <AgentSessionAction
              projectID={props.projectID}
              space="system"
              personalWorkspaceID={props.personalWorkspaceID}
              agentName={props.projectName}
              agentSlug={props.projectSlug ?? props.projectID}
              mastraRoot="infra"
              hasMastraInRepo={true}
              canPublishToRepo={false}
              publishing={false}
              capabilities={{
                tools: [],
                mcpServers: [],
                voice: null,
                channels: [],
                guardrails: { pii: [], promptInjection: false, customProcessors: [] },
                scorers: [],
                schedules: [],
                a2a: { enabled: false },
              }}
              installedMastraPackages={[]}
              configuredEnvKeys={[]}
              onPublishFastPath={async () => {}}
              onOpenIntegrate={() => {}}
              onViewOrchestrator={() =>
                s.openSystemChat({
                  focus: {
                    studio: "system",
                    kind: "topology",
                    id: "system-topology",
                    label: props.projectName,
                  },
                })
              }
              onOpenTicket={props.onOpenTicket}
            />
          </Show>
        }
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
          <Show when={!s.loading() || s.snapshot()} fallback={<SystemTopologySkeleton />}>
            <Show
              when={
                s.view.architecturalTiers().length > 0 ||
                s.activeTarget() ||
                s.pendingComponents().length > 0
              }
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
                <Show when={s.pendingComponents().length > 0}>
                  <div class="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    <For each={s.pendingComponents()}>
                      {(item) => {
                        const brand = detectInfraBrand(item.id, item.label);
                        return (
                          <div class="flex items-center justify-between gap-3 rounded-xl border border-dashed border-river-deep/75 bg-[color-mix(in_srgb,var(--color-river-deep)_8%,var(--material-panel))] px-3.5 py-3 shadow-[0_0_20px_color-mix(in_srgb,var(--color-river-deep)_18%,transparent)]">
                            <div class="flex min-w-0 items-center gap-2.5">
                              <span class="inline-grid size-7 flex-none animate-pulse place-items-center rounded-lg bg-accent text-river-deep [&_svg]:size-3.5">
                                <Show when={brand} fallback={<Icon name={kindIcon(item.kind)} />}>
                                  {(b) => <InfraBrandIcon brand={b()} size={15} />}
                                </Show>
                              </span>
                              <div class="grid min-w-0">
                                <span class="truncate text-xs font-semibold text-ink">
                                  {item.label}
                                </span>
                                <span class="inline-flex items-center gap-1.5 text-[11px] text-river-deep">
                                  <span class="size-1.5 animate-pulse rounded-full bg-river-deep" />
                                  <span>Building on session branch…</span>
                                </span>
                              </div>
                            </div>
                            <button
                              type="button"
                              class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
                              aria-label={`Dismiss ${item.label}`}
                              onClick={() => s.dismissPendingComponent(item.id)}
                            >
                              ×
                            </button>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </Show>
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
