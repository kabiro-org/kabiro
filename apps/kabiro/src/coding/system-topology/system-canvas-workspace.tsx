import type { JSX } from "@solidjs/web";
import { For, Repeat, Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import {
  SYSTEM_COMPONENT_CATALOG,
  type SystemComponentCatalogItem,
  type SystemTopologySnapshot,
} from "#domain/system-topology-discovery";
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
import {
  NodeInspectorDrawer,
  SystemArchitectureStack,
  SystemCanvasEmptyState,
  SystemComponentIcon,
} from "./system-architecture-stack";
import {
  buildFindingTicketDraft,
  buildInspectNodePrompt,
  buildNodeTicketDraft,
  createSystemCanvasState,
} from "./system-canvas-state";
import type { StudioOrchestratorHandoff } from "./system-studio-workspace";

export type SystemStudioTab = "topology" | "releases" | "signals";

export type SystemCanvasWorkspaceProps = {
  projectID: string;
  projectName: string;
  projectSlug?: string | undefined;
  canDevelop?: boolean | undefined;
  headerNav?: JSX.Element | undefined;
  active?: boolean | undefined;
  sharedTopology: SystemTopologySnapshot | null;
  sharedLoading?: boolean | undefined;
  orchestratorOpen?: boolean | undefined;
  onFocusForOrchestrator?: ((focus: StudioFocus | undefined) => void) | undefined;
  onOpenStudioOrchestrator?: ((input: StudioOrchestratorHandoff) => void) | undefined;
  onOpenCoding?: ((prompt: string) => void) | undefined;
  onCreateTicketDraft?: ((input: { title: string; body: string }) => void) | undefined;
  onOpenIDE?: ((target?: { path: string; line?: number }) => void) | undefined;
  onRefresh: () => Promise<void> | void;
  onNavigateTab?: ((tab: SystemStudioTab) => void) | undefined;
  onOpenSettings?: ((category?: "monitoring" | "releases" | "environment") => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
  windowChrome?: StudioWindowChrome | undefined;
};

function SystemCanvasToolbar(props: {
  headerNav?: JSX.Element | undefined;
  windowChrome?: StudioWindowChrome | undefined;
  orchestratorOpen?: boolean | undefined;
  environments: readonly string[];
  envFilter: string;
  onSelectEnv: (env: string) => void;
  onAddComponent: (entry: SystemComponentCatalogItem) => void;
  onGenerateGitOps: () => void;
  hasArchitecture: boolean;
  canDevelop: boolean;
  onMapSystem: () => void;
  loading: boolean;
  onRefresh: () => void;
}) {
  const envOptions = () => [
    { value: "all", label: t("desktop.systemEnvAll") },
    ...props.environments.map((env) => ({ value: env, label: env })),
  ];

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
                <For each={envOptions()} keyed={(o) => o.value}>
                  {(option) => (
                    <MenuItem
                      value={option().value}
                      class={MENU_ACTIVE_ITEM_CLASS}
                      data-selected={props.envFilter === option().value ? "true" : undefined}
                      onSelect={() => props.onSelectEnv(option().value)}
                    >
                      <span class="min-w-0 flex-1 truncate">{option().label}</span>
                      <Show when={props.envFilter === option().value}>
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

          <Button
            type="button"
            variant={props.hasArchitecture ? "ghost" : "quiet"}
            size="xs"
            class="h-7 min-h-7 px-2.5 py-0 text-xs text-ink-muted hover:text-ink [&_svg]:size-3.5"
            onClick={() => props.onMapSystem()}
          >
            <Icon name={props.canDevelop ? "ide" : "ticket"} />
            <span>
              {t(
                props.hasArchitecture ? "desktop.systemUpdateMap" : "desktop.systemMapArchitecture",
              )}
            </span>
          </Button>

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
                {(entry) => (
                  <MenuItem
                    value={entry.id}
                    class="items-start gap-2.5"
                    onSelect={() => props.onAddComponent(entry)}
                  >
                    <SystemComponentIcon
                      id={entry.id}
                      label={entry.label}
                      kind={entry.kind}
                      brandSize={14}
                      boxClass="mt-0.5 inline-grid size-5.5 flex-none place-items-center rounded-[5px] bg-code text-ink-soft [&_svg]:size-3.5"
                    />
                    <span class="grid min-w-0">
                      <strong class="truncate text-xs font-medium text-ink">{entry.label}</strong>
                      <span class="truncate text-[11px] font-normal text-ink-faint">
                        {entry.description}
                      </span>
                    </span>
                  </MenuItem>
                )}
              </For>
            </MenuContent>
          </Menu>

          <Button
            type="button"
            variant="ghost"
            size="xs"
            class="h-7 min-h-7 px-2 py-0 text-xs text-ink-muted hover:text-ink [&_svg]:size-3.5"
            aria-label={t("desktop.systemGenerateGitOps")}
            data-tip={t("desktop.systemGenerateGitOps")}
            data-tip-speed="quick"
            onClick={() => props.onGenerateGitOps()}
          >
            <Icon name="release" />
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
      <Repeat count={3}>
        {() => (
          <div class="grid gap-3 rounded-xl border border-line-subtle bg-card/50 p-4">
            <div class="h-3 w-32 animate-pulse rounded-xs bg-code" />
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div class="h-20 animate-pulse rounded-lg bg-code/70" />
              <div class="h-20 animate-pulse rounded-lg bg-code/55" />
            </div>
          </div>
        )}
      </Repeat>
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
        windowChrome={props.windowChrome}
        orchestratorOpen={props.orchestratorOpen}
        environments={s.snapshot()?.environments ?? []}
        envFilter={s.envFilter()}
        onSelectEnv={s.setEnvFilter}
        onAddComponent={s.handleAddComponent}
        onGenerateGitOps={s.handleGitOps}
        hasArchitecture={Boolean(s.snapshot()?.architecture)}
        canDevelop={Boolean(props.canDevelop)}
        onMapSystem={s.handleMapArchitecture}
        loading={s.loading()}
        onRefresh={() => void s.refreshData()}
      />

      <div
        class={`grid min-h-0 flex-1 ${
          s.view.selectedNode()
            ? props.orchestratorOpen
              ? "grid-cols-1 2xl:grid-cols-[minmax(0,1fr)_340px]"
              : "grid-cols-1 lg:grid-cols-[minmax(0,1fr)_356px]"
            : "grid-cols-1"
        }`}
      >
        <div class="min-h-0 overflow-y-auto">
          <Show when={!s.loading() || s.snapshot()} fallback={<SystemTopologySkeleton />}>
            <Show
              when={
                s.view.architecturalTiers().length > 0 ||
                (s.snapshot()?.deliveryArtifacts.length ?? 0) > 0 ||
                (s.snapshot()?.runtime.apps.length ?? 0) > 0 ||
                (s.snapshot()?.runtime.containers.length ?? 0) > 0
              }
              fallback={
                <SystemCanvasEmptyState
                  canManageNav={canManageNav()}
                  canDevelop={Boolean(props.canDevelop)}
                  onMapSystem={s.handleMapArchitecture}
                  onGenerateGitOps={s.handleGitOps}
                  onOpenSignals={() => s.openTabOrSettings("signals", "monitoring")}
                />
              }
            >
              <div class="mx-auto flex w-full max-w-5xl flex-col gap-5 px-6 py-6">
                <SystemArchitectureStack
                  projectName={props.projectName}
                  canDevelop={Boolean(props.canDevelop)}
                  snapshot={s.snapshot()}
                  architecturalTiers={s.view.architecturalTiers()}
                  selectedNodeId={s.selectedNodeId()}
                  focusNodeId={s.view.focusNodeId()}
                  connectedNodeIds={s.view.connectedNodeIds()}
                  connectionsByNodeId={s.view.connectionsByNodeId()}
                  onHoverNode={s.setHoveredNodeId}
                  onSelectNode={s.handleSelectNode}
                  onMapSystem={s.handleMapArchitecture}
                  onCreateTicketDraft={props.onCreateTicketDraft}
                  onOpenIDE={props.onOpenIDE}
                  onOpenSignals={() => s.openTabOrSettings("signals", "monitoring")}
                  onOpenEnvironments={() => props.onOpenSettings?.("environment")}
                  onFixFinding={(finding) => {
                    const draft = buildFindingTicketDraft(finding);
                    s.runCodingOrTicket({
                      prompt: finding.actionPrompt,
                      ticketTitle: draft.title,
                      ticketBody: draft.body,
                      focus: {
                        studio: "system",
                        kind: "topology",
                        id: `finding:${finding.id}`,
                        label: finding.title,
                      },
                    });
                  }}
                />
              </div>
            </Show>
          </Show>
        </div>

        <Show when={s.view.selectedNode()}>
          {(node) => (
            <NodeInspectorDrawer
              projectName={props.projectName}
              node={node()}
              onClose={() => s.setSelectedNodeId(null)}
              onOpenIDE={props.onOpenIDE}
              onOpenReleases={
                canManageNav() ? () => s.openTabOrSettings("releases", "releases") : undefined
              }
              onOpenTicket={props.onOpenTicket}
              onEditInCoding={
                props.canDevelop && props.onOpenCoding
                  ? () => props.onOpenCoding?.(buildInspectNodePrompt(props.projectName, node()))
                  : undefined
              }
              onDraftTicket={
                props.onCreateTicketDraft
                  ? () =>
                      props.onCreateTicketDraft?.(buildNodeTicketDraft(props.projectName, node()))
                  : undefined
              }
            />
          )}
        </Show>
      </div>
    </div>
  );
}
