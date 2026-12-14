import { createSignal, For, onCleanup, Show } from "solid-js";
import { ticketReference } from "../../planning/projects/contracts";
import { formatPlural, t } from "../i18n/client";
import { Button } from "../ui/button";
import { Icon, type IconName } from "../ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import type { SplitPaneSlot } from "./desktop-space-state";
import { type DesktopContext, useDesktopWorkspace } from "./kabiro-view-models";
import { loadDeveloperIDEWorkspace, loadRuntimeWorkspace } from "./runtime-navigation";
import { DockProfileMenu, DockProjectMenu } from "./top-dock-menus";

export type DockDragPayload =
  | { kind: "orchestrator" }
  | { kind: "agents" }
  | { kind: "system" }
  | { kind: "wiki" }
  | { kind: "ide" }
  | { kind: "preview" }
  | { kind: "ticket"; ticketID: string }
  | { kind: "draft"; tabID: string }
  | { kind: "pane"; slot: SplitPaneSlot };

export interface OpenTicketPill {
  id: string;
  kind?: "ticket" | "draft";
  ticketID: string;
  ref: string;
  title: string;
  active: boolean;
}

export const DOCK_DRAG_MIME = "application/x-kabiro-dock-item";

export function writeDockDragPayload(event: DragEvent, payload: DockDragPayload) {
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData(DOCK_DRAG_MIME, JSON.stringify(payload));
  event.dataTransfer.setData("text/plain", payload.kind);
}

export function readDockDragPayload(event: DragEvent): DockDragPayload | undefined {
  const raw = event.dataTransfer?.getData(DOCK_DRAG_MIME);
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as DockDragPayload;
  } catch {
    return undefined;
  }
}

type DockAppId = "home" | "agents" | "system" | "wiki" | "ide" | "preview";

type DockAppItem = {
  id: DockAppId;
  label: () => string;
  tooltip: () => string;
  kbd: string;
  icon: IconName;
  active: () => boolean;
  disabled: () => boolean;
  drag?: DockDragPayload;
  onClick: (beside: boolean) => void;
};

function prefetchDockAppChunk(id: DockAppId | "inbox") {
  if (id === "ide") void loadDeveloperIDEWorkspace().catch(() => {});
  else if (id === "preview") void loadRuntimeWorkspace().catch(() => {});
  else if (id === "agents") void import("../../agents/studio/agents-workspace").catch(() => {});
  else if (id === "system")
    void import("../../coding/system-topology/system-studio-workspace").catch(() => {});
  else if (id === "wiki")
    void import("../../planning/knowledge/knowledge-workspace").catch(() => {});
  else if (id === "inbox") void import("../../planning/inbox/workspace").catch(() => {});
}

function createDockApps(getDesktop: () => DesktopContext): ReadonlyArray<DockAppItem> {
  return [
    {
      id: "home",
      label: () => t("desktop.home"),
      tooltip: () => t("desktop.homeBoard"),
      kbd: "G,H",
      icon: "home",
      active: () => getDesktop().core.windowState.desktopSpace() === "board",
      disabled: () => false,
      onClick: () => getDesktop().commands.spaceActions.openHome(),
    },
    {
      id: "agents",
      label: () => t("desktop.agents"),
      tooltip: () => t("desktop.dockAgentsTooltip"),
      kbd: "G,A",
      icon: "agents",
      active: () => getDesktop().core.windowState.desktopSpace() === "agents",
      disabled: () => !getDesktop().core.board.selectedProject(),
      drag: { kind: "agents" },
      onClick: (beside) => getDesktop().derived.openAgentsSpace(beside),
    },
    {
      id: "system",
      label: () => t("common.system"),
      tooltip: () => t("desktop.dockSystemTooltip"),
      kbd: "G,S",
      icon: "system",
      active: () => getDesktop().core.windowState.desktopSpace() === "system",
      disabled: () =>
        !getDesktop().core.board.selectedProject() ||
        (!getDesktop().core.permissions.canDevelopProject() &&
          !getDesktop().core.permissions.canManageProject()),
      drag: { kind: "system" },
      onClick: (beside) => getDesktop().derived.openSystemSpace(beside),
    },
    {
      id: "wiki",
      label: () => t("common.wiki"),
      tooltip: () => t("desktop.dockWikiTooltip"),
      kbd: "G,W",
      icon: "knowledge",
      active: () => getDesktop().core.windowState.desktopSpace() === "wiki",
      disabled: () => !getDesktop().core.board.selectedProject(),
      drag: { kind: "wiki" },
      onClick: (beside) => void getDesktop().commands.openWikiSpace(beside),
    },
    {
      id: "ide",
      label: () => t("desktop.ide"),
      tooltip: () => t("desktop.dockIdeTooltip"),
      kbd: "G,I",
      icon: "ide",
      active: () => getDesktop().derived.activeSlots().includes("ide"),
      disabled: () =>
        !getDesktop().core.board.selectedProject() ||
        !getDesktop().core.permissions.canDevelopProject(),
      drag: { kind: "ide" },
      onClick: (beside) => void getDesktop().commands.spaceActions.openPersonalIDE(beside),
    },
    {
      id: "preview",
      label: () => t("common.preview"),
      tooltip: () => t("desktop.dockPreviewTooltip"),
      kbd: "G,P",
      icon: "preview",
      active: () => getDesktop().derived.activeSlots().includes("preview"),
      disabled: () =>
        !getDesktop().core.board.selectedProject() ||
        !getDesktop().commands.spaceActions.mainPreviewTarget(),
      drag: { kind: "preview" },
      onClick: (beside) => void getDesktop().commands.spaceActions.openLiveApp(beside),
    },
  ];
}

function createHoverLens() {
  const [hoverLens, setHoverLens] = createSignal<{ left: number; width: number; visible: boolean }>(
    { left: 0, width: 0, visible: false },
  );
  let hideLensTimer: ReturnType<typeof setTimeout> | undefined;

  const clearHideLensTimer = () => {
    if (hideLensTimer !== undefined) {
      clearTimeout(hideLensTimer);
      hideLensTimer = undefined;
    }
  };
  onCleanup(clearHideLensTimer);

  const moveHoverLens = (button: HTMLButtonElement) => {
    clearHideLensTimer();
    if (button.disabled) {
      setHoverLens((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    setHoverLens({ left: button.offsetLeft, width: button.offsetWidth, visible: true });
  };

  const hideHoverLens = () => {
    clearHideLensTimer();
    hideLensTimer = setTimeout(() => {
      hideLensTimer = undefined;
      setHoverLens((prev) => (prev.visible ? { ...prev, visible: false } : prev));
    }, 75);
  };

  return { hoverLens, moveHoverLens, hideHoverLens };
}

function DockOrchestratorButton(props: { desktop: DesktopContext }) {
  const needsYouCount = () => props.desktop.derived.allNeedsYouItems().length;
  const orchestratorActive = () => props.desktop.core.windowState.agentOpen();
  const orchestratorTip = () => {
    if (needsYouCount() > 0) return t("desktop.orchestratorWaiting", { count: needsYouCount() });
    return orchestratorActive() ? t("desktop.hideOrchestrator") : t("desktop.openOrchestrator");
  };
  const orchestratorAriaLabel = () =>
    needsYouCount() > 0
      ? formatPlural(needsYouCount(), {
          one: "desktop.assistantNeedsAttentionOne",
          other: "desktop.assistantNeedsAttentionOther",
        })
      : t("desktop.kabiroAssistant");

  return (
    <div class="top-dock-left relative flex min-w-0 items-center gap-1.5 max-[640px]:gap-1">
      <Button
        class={`dock-icon-pill dock-orchestrator-button group relative inline-grid size-9 min-h-0 min-w-0 flex-none place-items-center rounded-full border border-glass-border bg-chrome [background-image:var(--glass-sheen)] p-0 text-ink shadow-control [backdrop-filter:var(--backdrop-chrome)] hover:not-disabled:border-glass-border-strong hover:not-disabled:bg-chrome-hover disabled:opacity-45 data-[active=true]:border-line-accent data-[active=true]:bg-[color-mix(in_srgb,var(--color-river-deep)_16%,var(--material-chrome-hover))] data-[active=true]:text-river-deep data-[active=true]:shadow-[var(--shadow-control-active),var(--shadow-selection-ring)] data-[active=true]:hover:not-disabled:bg-[color-mix(in_srgb,var(--color-river-deep)_22%,var(--material-chrome-hover))] [&_svg]:size-[15px] [&_svg]:flex-none${needsYouCount() > 0 ? " has-attention" : ""}`}
        aria-label={orchestratorAriaLabel()}
        aria-pressed={orchestratorActive() ? "true" : "false"}
        data-active={orchestratorActive() ? "true" : "false"}
        data-tip={orchestratorTip()}
        data-tip-kbd="⌘J"
        data-tip-speed={needsYouCount() > 0 ? "quick" : "normal"}
        disabled={!props.desktop.core.board.selectedProject()}
        draggable="false"
        onPointerEnter={() => prefetchDockAppChunk("inbox")}
        onFocus={() => prefetchDockAppChunk("inbox")}
        onClick={() =>
          void props.desktop.commands.spaceActions.openOrchestrator(true, { toggle: true })
        }
      >
        <Icon
          name={orchestratorActive() ? "agent-panel" : "agent"}
          weight={orchestratorActive() ? "duotone" : "regular"}
        />
        <Show
          when={needsYouCount() > 0}
          fallback={
            <Show when={props.desktop.derived.runningBuildCount() > 0}>
              <span
                class="dock-orchestrator-live absolute top-[7px] right-[7px] size-[7px] rounded-full bg-river shadow-[0_0_0_2px_var(--material-window)]"
                aria-hidden="true"
              />
            </Show>
          }
        >
          <span
            class="dock-orchestrator-badge pointer-events-none absolute -top-[3px] -right-1 inline-flex h-[17px] min-w-[17px] items-center justify-center rounded-pill border-2 border-window bg-warning px-1 font-mono text-[10px] font-semibold leading-none tracking-normal text-ink-inverse shadow-control"
            aria-hidden="true"
          >
            {needsYouCount() > 99 ? "99+" : needsYouCount()}
          </span>
        </Show>
      </Button>
    </div>
  );
}

function DockTicketPills(props: { desktop: DesktopContext; onPointerEnter: () => void }) {
  const [ticketOverflowOpen, setTicketOverflowOpen] = createSignal(false);
  const visibleTicketPills = () => {
    const all = props.desktop.derived.openTicketPills();
    if (all.length <= 2) return all;
    const active = all.find((pill) => pill.active);
    const firstDraft = all.find((pill) => pill.kind === "draft" && pill.id !== active?.id);
    if (!active) {
      if (firstDraft) {
        const other = all.find((pill) => pill.id !== firstDraft.id);
        return other ? [firstDraft, other] : [firstDraft];
      }
      return all.slice(0, 2);
    }
    if (firstDraft) return [active, firstDraft];
    const others = all.filter((pill) => pill.id !== active.id);
    return [active, ...(others[0] ? [others[0]] : [])];
  };
  const overflowTicketPills = () => {
    const shown = new Set(visibleTicketPills().map((pill) => pill.id));
    return props.desktop.derived.openTicketPills().filter((pill) => !shown.has(pill.id));
  };
  const pillDisplayLabel = (pill: OpenTicketPill) => {
    if (pill.kind !== "draft") return pill.ref || ticketReference(pill.ticketID);
    const trimmed = pill.title.trim();
    if (trimmed && trimmed !== t("common.newTicket")) return trimmed;
    return pill.ref;
  };

  return (
    <Show when={props.desktop.derived.openTicketPills().length > 0}>
      <span
        class="dock-divider relative z-10 mx-1 h-5 w-px flex-none bg-line-default"
        aria-hidden="true"
        onPointerEnter={props.onPointerEnter}
      />
      <div
        class="dock-ticket-pills relative z-10 inline-flex flex-none items-center gap-1"
        onPointerEnter={props.onPointerEnter}
      >
        <For each={visibleTicketPills()} keyed={(pill) => pill.id}>
          {(pill) => {
            const isDraft = () => pill().kind === "draft";
            return (
              <div
                class="dock-ticket-pill group/pill inline-flex h-[30px] items-center rounded-pill border border-transparent bg-[color-mix(in_srgb,var(--color-ink)_5%,transparent)] pr-1 pl-2 transition-[background-color,border-color] duration-150 ease-standard data-[draft=true]:border-dashed data-[draft=true]:border-[color-mix(in_srgb,var(--color-warning)_48%,transparent)] data-[draft=true]:bg-[color-mix(in_srgb,var(--color-warning)_9%,transparent)] data-[active=true]:border-solid data-[active=true]:border-line-accent data-[active=true]:bg-accent max-[640px]:h-7"
                data-active={pill().active ? "true" : "false"}
                data-draft={isDraft() ? "true" : undefined}
              >
                <Button
                  class="dock-ticket-pill-open inline-flex h-full min-h-0 items-center gap-1 whitespace-nowrap border-0 bg-transparent pr-1 pl-0 font-mono text-xs font-medium leading-none text-ink shadow-none focus-visible:outline-offset-0 group-data-[active=true]/pill:font-semibold group-data-[active=true]/pill:text-river-deep [&_svg]:size-[13px] [&_svg]:flex-none"
                  draggable="true"
                  onDragStart={(event) =>
                    writeDockDragPayload(
                      event,
                      isDraft()
                        ? { kind: "draft", tabID: pill().id }
                        : { kind: "ticket", ticketID: pill().ticketID },
                    )
                  }
                  data-tip={`${pill().ref} · ${pill().title}`}
                  aria-current={pill().active ? "page" : undefined}
                  onClick={(event) =>
                    props.desktop.derived.openTicketPill(pill().ticketID, event.altKey)
                  }
                >
                  <Show
                    when={isDraft()}
                    fallback={<Icon name="ticket" weight={pill().active ? "duotone" : "regular"} />}
                  >
                    <span class="size-1.5 flex-none rounded-full bg-warning" aria-hidden="true" />
                  </Show>
                  <span class="dock-ticket-ref max-w-[116px] truncate">
                    {pillDisplayLabel(pill())}
                  </span>
                </Button>
                <Button
                  variant="icon"
                  size="xs"
                  class="dock-ticket-pill-close size-5 min-h-0 min-w-0 pointer-coarse:size-8 pointer-coarse:min-h-[32px] pointer-coarse:min-w-[32px] rounded-full text-ink-faint [&_svg]:size-[11px]"
                  aria-label={t("desktop.closeTicketPill", {
                    ref: isDraft() ? pill().title : pill().ref,
                  })}
                  onClick={(event) => {
                    event.stopPropagation();
                    props.desktop.derived.closeTicketPill(pill().ticketID);
                  }}
                >
                  <Icon name="close" />
                </Button>
              </div>
            );
          }}
        </For>
        <Show when={overflowTicketPills().length > 0}>
          <Popover open={ticketOverflowOpen()} onOpenChange={setTicketOverflowOpen}>
            <PopoverTrigger
              class="dock-ticket-overflow inline-flex h-[30px] items-center rounded-pill border border-transparent bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] px-2 font-mono text-xs font-medium text-ink-muted hover:bg-accent hover:text-river-deep max-[640px]:h-7"
              aria-label={t("desktop.moreOpenTicketsAria", {
                count: overflowTicketPills().length,
              })}
            >
              {t("desktop.moreOpenTickets", { count: overflowTicketPills().length })}
            </PopoverTrigger>
            <PopoverContent
              class="floating-menu grid max-h-[calc(100dvh-72px)] w-[min(18rem,calc(100vw-24px))] gap-1"
              align="end"
              sideOffset={8}
              aria-label={t("desktop.moreOpenTicketsAria", {
                count: overflowTicketPills().length,
              })}
            >
              <For each={overflowTicketPills()} keyed={(pill) => pill.id}>
                {(pill) => (
                  <div class="flex items-center justify-between gap-1 rounded-popover-item px-2 py-1.5 hover:bg-accent">
                    <Button
                      class="flex min-w-0 flex-1 items-center gap-1.5 border-0 bg-transparent p-0 text-left text-xs text-ink shadow-none"
                      onClick={(event) => {
                        setTicketOverflowOpen(false);
                        props.desktop.derived.openTicketPill(pill().ticketID, event.altKey);
                      }}
                    >
                      <Show when={pill().kind === "draft"}>
                        <span
                          class="size-1.5 flex-none rounded-full bg-warning"
                          aria-hidden="true"
                        />
                      </Show>
                      <span
                        class={`font-mono font-medium ${
                          pill().kind === "draft" ? "text-warning" : "text-river-deep"
                        }`}
                      >
                        {pill().ref || ticketReference(pill().ticketID)}
                      </span>
                      <span class="truncate text-ink-muted">{pill().title}</span>
                    </Button>
                    <Button
                      variant="icon"
                      size="xs"
                      class="size-5 min-h-0 min-w-0 rounded-full text-ink-faint [&_svg]:size-[11px]"
                      aria-label={t("desktop.closeTicketPill", {
                        ref: pill().kind === "draft" ? pill().title : pill().ref,
                      })}
                      onClick={(event) => {
                        event.stopPropagation();
                        props.desktop.derived.closeTicketPill(pill().ticketID);
                      }}
                    >
                      <Icon name="close" />
                    </Button>
                  </div>
                )}
              </For>
            </PopoverContent>
          </Popover>
        </Show>
      </div>
    </Show>
  );
}

function DockAppNav(props: { desktop: DesktopContext }) {
  const { hoverLens, moveHoverLens, hideHoverLens } = createHoverLens();
  const dockApps = createDockApps(() => props.desktop);

  return (
    <nav
      class="top-dock-center flex max-w-full min-w-0 justify-center"
      aria-label={t("desktop.workspaceDockAria")}
    >
      <div
        class="top-dock-pill relative inline-flex h-10 max-w-full items-center gap-0.5 overflow-x-auto rounded-pill border border-glass-border-strong bg-chrome [background-image:var(--glass-sheen)] p-1 shadow-float [backdrop-filter:var(--backdrop-chrome)] [scrollbar-width:none] max-[640px]:h-10 max-[640px]:p-0.5 [&::-webkit-scrollbar]:hidden"
        onPointerLeave={hideHoverLens}
      >
        <span
          class="dock-hover-lens pointer-events-none absolute top-1 left-0 z-0 h-8 rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_7%,var(--material-chrome-hover))] opacity-0 shadow-[inset_0_1px_0_var(--glass-specular-top),inset_0_0_0_0.5px_var(--glass-border)] transition-[transform,width,opacity] duration-200 ease-glass-spring will-change-[transform,width,opacity] data-[visible=true]:opacity-72 motion-reduce:hidden pointer-coarse:hidden [@media(hover:none)]:hidden"
          aria-hidden="true"
          data-visible={hoverLens().visible ? "true" : "false"}
          style={{
            width: `${hoverLens().width}px`,
            transform: `translate3d(${hoverLens().left}px, 0, 0)`,
          }}
        />
        <For each={dockApps}>
          {(app) => (
            <Button
              class="dock-app-item relative z-10 inline-flex h-8 min-h-0 flex-none items-center justify-center gap-1.5 whitespace-nowrap rounded-pill border-0 bg-transparent px-3 text-sm font-medium text-ink-muted shadow-none transition-[background-color,color,scale] duration-150 ease-standard hover:not-disabled:text-ink focus-visible:outline-offset-0 active:not-disabled:scale-[var(--glass-press-scale)] disabled:opacity-38 data-[active=true]:bg-accent-strong data-[active=true]:font-semibold data-[active=true]:text-river-deep data-[active=true]:shadow-[inset_0_1px_0_var(--glass-specular-inner)] max-[820px]:w-[34px] max-[820px]:px-0 max-[640px]:size-9 motion-reduce:hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] [&_svg]:size-[15px] [&_svg]:flex-none"
              aria-label={app.label()}
              aria-current={app.active() ? "page" : undefined}
              data-active={app.active() ? "true" : "false"}
              disabled={app.disabled()}
              data-tip={app.tooltip()}
              data-tip-kbd={app.kbd}
              draggable={app.drag && !app.disabled() ? "true" : "false"}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch") moveHoverLens(event.currentTarget);
                if (!app.disabled()) prefetchDockAppChunk(app.id);
              }}
              onFocus={() => {
                if (!app.disabled()) prefetchDockAppChunk(app.id);
              }}
              onDragStart={(event) => {
                if (app.drag) writeDockDragPayload(event, app.drag);
              }}
              onClick={(event) => app.onClick(event.altKey)}
            >
              <Icon name={app.icon} weight={app.active() ? "duotone" : "regular"} />
              <span class="dock-app-label max-[820px]:hidden">{app.label()}</span>
            </Button>
          )}
        </For>

        <DockTicketPills desktop={props.desktop} onPointerEnter={hideHoverLens} />
      </div>
    </nav>
  );
}

export function TopDock(props: { onOpenShortcuts?: (() => void) | undefined }) {
  const desktop = useDesktopWorkspace();
  return (
    <header class="top-dock-bar relative z-[var(--layer-topbar)] grid h-[var(--top-dock-height,44px)] min-h-[var(--top-dock-height,44px)] flex-none grid-cols-[minmax(196px,1fr)_minmax(0,auto)_minmax(196px,1fr)] items-center gap-2 px-0.5 has-[.floating-menu]:z-[calc(var(--layer-modal)+1)] max-[1024px]:grid-cols-[auto_minmax(0,1fr)_auto] max-[640px]:h-10 max-[640px]:min-h-10 max-[640px]:gap-1">
      {/* Left: Personal Orchestrator sparkle icon only */}
      <DockOrchestratorButton desktop={desktop} />

      {/* Center: Floating Glass macOS-style App Dock + Active Ticket Pills */}
      <DockAppNav desktop={desktop} />

      {/* Right: Project Switcher + Calm Avatar menu */}
      <div class="top-dock-right relative flex min-w-0 items-center justify-self-end gap-1.5 max-[640px]:gap-1">
        <DockProjectMenu desktop={desktop} />
        <DockProfileMenu desktop={desktop} onOpenShortcuts={props.onOpenShortcuts} />
      </div>
    </header>
  );
}
