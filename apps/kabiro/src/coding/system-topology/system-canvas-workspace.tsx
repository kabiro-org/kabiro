import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import {
  SYSTEM_COMPONENT_CATALOG,
  type SystemComponentCatalogItem,
  type SystemTopologySnapshot,
} from "#domain/system-topology-discovery";
import { AgentSessionAction } from "../../agents/studio/agent-session-action";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import {
  HEADER_SWITCHER_TRIGGER_CLASS,
  HEADER_TRIGGER_CHEVRON_CLASS,
  MENU_ACTIVE_ITEM_CLASS,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "../../app/ui/menu";
import {
  type StudioWindowChrome,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import { InfraBrandIcon } from "./infra-brand-icon";
import {
  detectInfraBrand,
  kindIcon,
  NodeInspectorDrawer,
  SystemArchitectureStack,
  SystemCanvasEmptyState,
} from "./system-architecture-stack";
import {
  buildGitOpsHandoff,
  buildOtelInstrumentationHandoff,
  buildWebPostgresStarterHandoff,
  createSystemCanvasState,
} from "./system-canvas-state";
import type { StudioOrchestratorHandoff } from "./system-studio-workspace";

export type SystemStudioTab = "topology" | "releases" | "signals";

export type SystemCanvasWorkspaceProps = {
  projectID: string;
  projectName: string;
  projectSlug?: string | undefined;
  headerNav?: JSX.Element | undefined;
  active?: boolean | undefined;
  sharedTopology: SystemTopologySnapshot | null;
  sharedLoading?: boolean | undefined;
  orchestratorOpen?: boolean | undefined;
  codingChatOpen?: boolean | undefined;
  personalWorkspaceID?: string | undefined;
  onFocusForOrchestrator?: ((focus: StudioFocus | undefined) => void) | undefined;
  onOpenStudioOrchestrator?: ((input: StudioOrchestratorHandoff) => void) | undefined;
  onRefresh: () => Promise<void> | void;
  onNavigateTab?: ((tab: SystemStudioTab) => void) | undefined;
  onOpenSettings?: ((category?: "monitoring" | "releases" | "environment") => void) | undefined;
  onOpenAgents?: ((target?: { kind: "agent" | "workflow"; id: string }) => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  windowChrome?: StudioWindowChrome | undefined;
};

type SystemCanvasToolbarProps = {
  headerNav?: JSX.Element | undefined;
  windowChrome?: StudioWindowChrome | undefined;
  orchestratorOpen?: boolean | undefined;
  environments: readonly string[];
  envFilter: string;
  onSelectEnv: (env: string) => void;
  onAddComponent: (entry: SystemComponentCatalogItem) => void;
  onGenerateGitOps: () => void;
  loading: boolean;
  onRefresh: () => void;
  sessionAction?: JSX.Element | undefined;
};

function SystemCanvasToolbar(props: SystemCanvasToolbarProps) {
  return (
    <WindowChromeBar
      draggable={props.windowChrome?.draggable}
      onDragStart={props.windowChrome?.onDragStart}
      onContextMenu={props.windowChrome?.onContextMenu}
      start={
        <Show
          when={props.headerNav}
          fallback={
            <h1 class="m-0 flex-none font-sans text-sm font-semibold tracking-[var(--tracking-tight)] text-ink">
              {t("desktop.systemTitle")}
            </h1>
          }
        >
          <h1 class="sr-only">{t("desktop.systemTitle")}</h1>
          {props.headerNav}
        </Show>
      }
      actions={
        <>
          <Show when={props.environments.length > 1 && !props.orchestratorOpen}>
            <Menu>
              <MenuTrigger
                class={`${HEADER_SWITCHER_TRIGGER_CLASS} text-xs text-ink-muted hover:text-ink`}
                title={t("desktop.systemEnvFilter")}
              >
                <span>
                  {props.envFilter === "all" ? t("desktop.systemEnvAll") : props.envFilter}
                </span>
                <span class={HEADER_TRIGGER_CHEVRON_CLASS} aria-hidden="true">
                  <Icon name="chevron" />
                </span>
              </MenuTrigger>
              <MenuContent align="end" class="w-44" aria-label={t("desktop.systemEnvFilter")}>
                <MenuItem
                  value="all"
                  class={MENU_ACTIVE_ITEM_CLASS}
                  data-selected={props.envFilter === "all" ? "true" : undefined}
                  onSelect={() => props.onSelectEnv("all")}
                >
                  <span class="min-w-0 flex-1 truncate">{t("desktop.systemEnvAll")}</span>
                  <Show when={props.envFilter === "all"}>
                    <span
                      class="ms-auto inline-grid size-3.5 flex-none place-items-center text-river-deep [&_svg]:size-[13px]"
                      aria-hidden="true"
                    >
                      <Icon name="check" />
                    </span>
                  </Show>
                </MenuItem>
                <For each={props.environments}>
                  {(env) => (
                    <MenuItem
                      value={env}
                      class={MENU_ACTIVE_ITEM_CLASS}
                      data-selected={props.envFilter === env ? "true" : undefined}
                      onSelect={() => props.onSelectEnv(env)}
                    >
                      <span class="min-w-0 flex-1 truncate">{env}</span>
                      <Show when={props.envFilter === env}>
                        <span
                          class="ms-auto inline-grid size-3.5 flex-none place-items-center text-river-deep [&_svg]:size-[13px]"
                          aria-hidden="true"
                        >
                          <Icon name="check" />
                        </span>
                      </Show>
                    </MenuItem>
                  )}
                </For>
              </MenuContent>
            </Menu>
          </Show>

          <Menu>
            <MenuTrigger
              aria-label={t("desktop.systemAddComponent")}
              title={t("desktop.systemAddComponent")}
              class={`${HEADER_SWITCHER_TRIGGER_CLASS} text-xs text-ink-muted hover:text-ink [&_svg]:size-3.5 ${
                props.orchestratorOpen ? "w-7 justify-center px-0 2xl:w-auto 2xl:px-2" : ""
              }`}
            >
              <Icon name="plus" />
              <span class={props.orchestratorOpen ? "hidden 2xl:inline" : "hidden sm:inline"}>
                {t("desktop.systemAddComponent")}
              </span>
            </MenuTrigger>
            <MenuContent align="end" class="w-72" aria-label={t("desktop.systemAddComponentTitle")}>
              <p class="m-0 px-2 pt-1 pb-1.5 text-[11px] leading-snug text-ink-faint">
                {t("desktop.systemAddComponentMenuHint")}
              </p>
              <For each={SYSTEM_COMPONENT_CATALOG}>
                {(entry) => {
                  const brand = detectInfraBrand(entry.id, entry.label);
                  return (
                    <MenuItem
                      value={entry.id}
                      class="items-start gap-2.5"
                      onSelect={() => props.onAddComponent(entry)}
                    >
                      <span class="mt-0.5 inline-grid size-5.5 flex-none place-items-center rounded-[5px] bg-code text-ink-soft [&_svg]:size-3.5">
                        <Show when={brand} fallback={<Icon name={kindIcon(entry.kind)} />}>
                          {(b) => <InfraBrandIcon brand={b()} size={14} />}
                        </Show>
                      </span>
                      <span class="grid min-w-0">
                        <strong class="truncate text-xs font-medium text-ink">{entry.label}</strong>
                        <span class="truncate text-[11px] font-normal text-ink-faint">
                          {entry.description}
                        </span>
                      </span>
                    </MenuItem>
                  );
                }}
              </For>
            </MenuContent>
          </Menu>

          <Button
            type="button"
            class="quiet-button h-7 px-2.5 text-xs"
            onClick={() => props.onGenerateGitOps()}
          >
            <Icon name="agent" />
            <span class={props.orchestratorOpen ? "hidden 2xl:inline" : "hidden md:inline"}>
              {t("desktop.systemGenerateGitOps")}
            </span>
          </Button>

          <Menu>
            <MenuTrigger
              class="inline-grid size-7 cursor-pointer place-items-center rounded-pill border-0 bg-transparent text-ink-muted transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink data-[open]:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] [&_svg]:size-3.5"
              aria-label={t("desktop.systemMoreActions")}
            >
              <Icon name="more" />
            </MenuTrigger>
            <MenuContent align="end" class="w-48" aria-label={t("desktop.systemMoreActions")}>
              <MenuItem value="refresh" disabled={props.loading} onSelect={() => props.onRefresh()}>
                <Icon name="refresh" />
                <span>{t("desktop.systemRefresh")}</span>
              </MenuItem>
            </MenuContent>
          </Menu>

          {props.sessionAction}
        </>
      }
      windowControls={
        <WindowControlCluster
          hasActions
          onSwap={props.windowChrome?.onSwap}
          onClose={props.windowChrome?.onClose}
          closeLabel={props.windowChrome?.closeLabel}
        />
      }
    />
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
  const openGitOpsHandoff = () =>
    s.openSystemChat(buildGitOpsHandoff(props.projectName, s.snapshot()?.deliveryArtifacts ?? []));

  return (
    <div class="col-span-full flex h-full min-h-0 w-full flex-col bg-transparent text-ink">
      <SystemCanvasToolbar
        headerNav={props.headerNav}
        windowChrome={props.windowChrome}
        orchestratorOpen={props.orchestratorOpen}
        environments={s.snapshot()?.environments ?? []}
        envFilter={s.envFilter()}
        onSelectEnv={s.setEnvFilter}
        onAddComponent={s.handleAddComponent}
        onGenerateGitOps={openGitOpsHandoff}
        loading={s.loading()}
        onRefresh={() => void s.refreshData()}
        sessionAction={
          <Show when={props.personalWorkspaceID}>
            <AgentSessionAction
              projectID={props.projectID}
              space="system"
              active={props.active}
              chatOpen={props.codingChatOpen}
              personalWorkspaceID={props.personalWorkspaceID}
              agentName={props.projectName}
              hasMastraInRepo={true}
              canPublishToRepo={false}
              publishing={false}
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
                (s.snapshot()?.deliveryArtifacts.length ?? 0) > 0 ||
                s.pendingComponents().length > 0
              }
              fallback={
                <SystemCanvasEmptyState
                  canManageNav={canManageNav()}
                  onApplyWebPostgresStarter={() =>
                    s.openSystemChat(buildWebPostgresStarterHandoff())
                  }
                  onGenerateGitOps={openGitOpsHandoff}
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

                <SystemArchitectureStack
                  projectName={props.projectName}
                  snapshot={s.snapshot()}
                  architecturalTiers={s.view.architecturalTiers()}
                  filteredNodeCount={s.view.filteredNodes().length}
                  needsOtelWiring={s.view.needsOtelWiring()}
                  selectedNodeId={s.selectedNodeId()}
                  focusNodeId={s.view.focusNodeId()}
                  connectedNodeIds={s.view.connectedNodeIds()}
                  connectionsByNodeId={s.view.connectionsByNodeId()}
                  onHoverNode={s.setHoveredNodeId}
                  onSelectNode={s.handleSelectNode}
                  onApplyWebPostgresStarter={() =>
                    s.openSystemChat(buildWebPostgresStarterHandoff())
                  }
                  onGenerateGitOps={openGitOpsHandoff}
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
              onClose={() => s.setSelectedNodeId(null)}
              onOpenAgents={props.onOpenAgents}
              onOpenReleases={
                canManageNav() ? () => s.openTabOrSettings("releases", "releases") : undefined
              }
              onOpenTicket={props.onOpenTicket}
              onOpenStudioOrchestrator={(handoff) => s.openSystemChat(handoff)}
            />
          )}
        </Show>
      </div>
    </div>
  );
}
