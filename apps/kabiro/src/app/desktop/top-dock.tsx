import { createSignal, For, onCleanup, Show } from "solid-js";
import { ticketReference } from "../../planning/projects/contracts";
import { formatPlural, type TranslationKey, t } from "../i18n/client";
import { Button } from "../ui/button";
import { Icon, type IconName } from "../ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { loadDeveloperIDEWorkspace, loadRuntimeWorkspace } from "./desktop-space-actions";
import type { SplitPaneSlot } from "./desktop-space-state";
import { type DesktopContext, useDesktopWorkspace } from "./kabiro-view-models";
import { DockProfileMenu, DockProjectMenu } from "./top-dock-menus";

export type DockDragPayload =
  | { kind: "orchestrator" | "agents" | "system" | "wiki" | "ide" | "preview" }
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

const PREFETCHERS: Record<DockAppId | "inbox", () => Promise<unknown>> = {
  home: () => Promise.resolve(),
  ide: loadDeveloperIDEWorkspace,
  preview: loadRuntimeWorkspace,
  agents: () => import("../../agents/studio/agents-workspace"),
  system: () => import("../../coding/system-topology/system-studio-workspace"),
  wiki: () => import("../../planning/knowledge/knowledge-workspace"),
  inbox: () => import("../../planning/inbox/workspace"),
};
const prefetchDockAppChunk = (id: DockAppId | "inbox") => void PREFETCHERS[id]().catch(() => {});

function createDockApps(getDesktop: () => DesktopContext): ReadonlyArray<{
  id: DockAppId;
  label: TranslationKey;
  tooltip: TranslationKey;
  kbd: string;
  icon: IconName;
  active: () => boolean;
  disabled: () => boolean;
  drag?: DockDragPayload;
  onClick: (beside: boolean) => void;
}> {
  const noProject = () => !getDesktop().core.board.selectedProject();
  return [
    {
      id: "home",
      label: "desktop.home",
      tooltip: "desktop.homeBoard",
      kbd: "G,H",
      icon: "home",
      active: () => getDesktop().core.windowState.desktopSpace() === "board",
      disabled: () => false,
      onClick: () => getDesktop().commands.spaceActions.openHome(),
    },
    {
      id: "agents",
      label: "desktop.agents",
      tooltip: "desktop.dockAgentsTooltip",
      kbd: "G,A",
      icon: "agents",
      active: () => getDesktop().core.windowState.desktopSpace() === "agents",
      disabled: noProject,
      drag: { kind: "agents" },
      onClick: (beside) => getDesktop().derived.openAgentsSpace(beside),
    },
    {
      id: "system",
      label: "common.system",
      tooltip: "desktop.dockSystemTooltip",
      kbd: "G,S",
      icon: "system",
      active: () => getDesktop().core.windowState.desktopSpace() === "system",
      disabled: () =>
        noProject() ||
        (!getDesktop().core.permissions.canDevelopProject() &&
          !getDesktop().core.permissions.canManageProject()),
      drag: { kind: "system" },
      onClick: (beside) => getDesktop().derived.openSystemSpace(beside),
    },
    {
      id: "wiki",
      label: "common.wiki",
      tooltip: "desktop.dockWikiTooltip",
      kbd: "G,W",
      icon: "knowledge",
      active: () => getDesktop().core.windowState.desktopSpace() === "wiki",
      disabled: noProject,
      drag: { kind: "wiki" },
      onClick: (beside) => void getDesktop().commands.openWikiSpace(beside),
    },
    {
      id: "ide",
      label: "desktop.ide",
      tooltip: "desktop.dockIdeTooltip",
      kbd: "G,I",
      icon: "ide",
      active: () => getDesktop().derived.activeSlots().includes("ide"),
      disabled: () => noProject() || !getDesktop().core.permissions.canDevelopProject(),
      drag: { kind: "ide" },
      onClick: (beside) => void getDesktop().commands.spaceActions.openPersonalIDE(beside),
    },
    {
      id: "preview",
      label: "common.preview",
      tooltip: "desktop.dockPreviewTooltip",
      kbd: "G,P",
      icon: "preview",
      active: () => getDesktop().derived.activeSlots().includes("preview"),
      disabled: () => noProject() || !getDesktop().commands.spaceActions.mainPreviewTarget(),
      drag: { kind: "preview" },
      onClick: (beside) => void getDesktop().commands.spaceActions.openLiveApp(beside),
    },
  ];
}

function createHoverLens() {
  const [hoverLens, setHoverLens] = createSignal({ left: 0, width: 0, visible: false });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  onCleanup(clear);
  return {
    hoverLens,
    moveHoverLens(button: HTMLButtonElement) {
      clear();
      if (button.disabled) setHoverLens((p) => (p.visible ? { ...p, visible: false } : p));
      else setHoverLens({ left: button.offsetLeft, width: button.offsetWidth, visible: true });
    },
    hideHoverLens() {
      clear();
      timer = setTimeout(() => {
        timer = undefined;
        setHoverLens((p) => (p.visible ? { ...p, visible: false } : p));
      }, 75);
    },
  };
}

function ClosePillButton(props: { pill: OpenTicketPill; class?: string; onClose: () => void }) {
  return (
    <Button
      variant="icon"
      size="xs"
      class={`size-5 min-h-0 min-w-0 rounded-full text-ink-faint [&_svg]:size-[11px]${props.class ? ` ${props.class}` : ""}`}
      aria-label={t("desktop.closeTicketPill", {
        ref: props.pill.kind === "draft" ? props.pill.title : props.pill.ref,
      })}
      onClick={(event) => {
        event.stopPropagation();
        props.onClose();
      }}
    >
      <Icon name="close" />
    </Button>
  );
}

function DockOrchestratorButton(props: { desktop: DesktopContext }) {
  const needsYouCount = () => props.desktop.derived.allNeedsYouItems().length;
  const active = () => props.desktop.core.windowState.agentOpen();
  return (
    <div class="top-dock-left relative flex min-w-0 items-center gap-1.5 max-[640px]:gap-1">
      <Button
        class={`dock-icon-pill dock-orchestrator-button group relative inline-grid size-9 min-h-0 min-w-0 flex-none place-items-center rounded-full border border-glass-border bg-chrome [background-image:var(--glass-sheen)] p-0 text-ink shadow-control [backdrop-filter:var(--backdrop-chrome)] hover:not-disabled:border-glass-border-strong hover:not-disabled:bg-chrome-hover disabled:opacity-45 data-[active=true]:border-line-accent data-[active=true]:bg-[color-mix(in_srgb,var(--color-river-deep)_16%,var(--material-chrome-hover))] data-[active=true]:text-river-deep data-[active=true]:shadow-[var(--shadow-control-active),var(--shadow-selection-ring)] data-[active=true]:hover:not-disabled:bg-[color-mix(in_srgb,var(--color-river-deep)_22%,var(--material-chrome-hover))] [&_svg]:size-[15px] [&_svg]:flex-none${needsYouCount() > 0 ? " has-attention" : ""}`}
        aria-label={
          needsYouCount() > 0
            ? formatPlural(needsYouCount(), {
                one: "desktop.assistantNeedsAttentionOne",
                other: "desktop.assistantNeedsAttentionOther",
              })
            : t("desktop.kabiroAssistant")
        }
        aria-pressed={active() ? "true" : "false"}
        data-active={active() ? "true" : "false"}
        data-tip={
          needsYouCount() > 0
            ? t("desktop.orchestratorWaiting", { count: needsYouCount() })
            : t(active() ? "desktop.hideOrchestrator" : "desktop.openOrchestrator")
        }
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
        <Icon name={active() ? "agent-panel" : "agent"} weight={active() ? "duotone" : "regular"} />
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
    const active = all.find((p) => p.active);
    const firstDraft = all.find((p) => p.kind === "draft" && p.id !== active?.id);
    if (!active) {
      if (!firstDraft) return all.slice(0, 2);
      const other = all.find((p) => p.id !== firstDraft.id);
      return other ? [firstDraft, other] : [firstDraft];
    }
    if (firstDraft) return [active, firstDraft];
    const next = all.find((p) => p.id !== active.id);
    return next ? [active, next] : [active];
  };
  const overflowTicketPills = () => {
    const shown = new Set(visibleTicketPills().map((p) => p.id));
    return props.desktop.derived.openTicketPills().filter((p) => !shown.has(p.id));
  };
  const pillDisplayLabel = (pill: OpenTicketPill) => {
    if (pill.kind !== "draft") return pill.ref || ticketReference(pill.ticketID);
    const trimmed = pill.title.trim();
    return trimmed && trimmed !== t("common.newTicket") ? trimmed : pill.ref;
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
                <ClosePillButton
                  pill={pill()}
                  class="dock-ticket-pill-close pointer-coarse:size-8 pointer-coarse:min-h-[32px] pointer-coarse:min-w-[32px]"
                  onClose={() => props.desktop.derived.closeTicketPill(pill().ticketID)}
                />
              </div>
            );
          }}
        </For>
        <Show when={overflowTicketPills().length > 0}>
          <Popover open={ticketOverflowOpen()} onOpenChange={setTicketOverflowOpen}>
            <PopoverTrigger
              class="dock-ticket-overflow inline-flex h-[30px] items-center rounded-pill border border-transparent bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] px-2 font-mono text-xs font-medium text-ink-muted hover:bg-accent hover:text-river-deep max-[640px]:h-7"
              aria-label={t("desktop.moreOpenTicketsAria", { count: overflowTicketPills().length })}
            >
              {t("desktop.moreOpenTickets", { count: overflowTicketPills().length })}
            </PopoverTrigger>
            <PopoverContent
              class="floating-menu grid max-h-[calc(100dvh-72px)] w-[min(18rem,calc(100vw-24px))] gap-1"
              align="end"
              sideOffset={8}
              aria-label={t("desktop.moreOpenTicketsAria", { count: overflowTicketPills().length })}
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
                        class={`font-mono font-medium ${pill().kind === "draft" ? "text-warning" : "text-river-deep"}`}
                      >
                        {pill().ref || ticketReference(pill().ticketID)}
                      </span>
                      <span class="truncate text-ink-muted">{pill().title}</span>
                    </Button>
                    <ClosePillButton
                      pill={pill()}
                      onClose={() => props.desktop.derived.closeTicketPill(pill().ticketID)}
                    />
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

export function TopDock(props: { onOpenShortcuts?: (() => void) | undefined }) {
  const desktop = useDesktopWorkspace();
  const { hoverLens, moveHoverLens, hideHoverLens } = createHoverLens();
  const dockApps = createDockApps(() => desktop);
  return (
    <header class="top-dock-bar relative z-[var(--layer-topbar)] grid h-[var(--top-dock-height,44px)] min-h-[var(--top-dock-height,44px)] flex-none grid-cols-[minmax(196px,1fr)_minmax(0,auto)_minmax(196px,1fr)] items-center gap-2 px-0.5 has-[.floating-menu]:z-[calc(var(--layer-modal)+1)] max-[1024px]:grid-cols-[auto_minmax(0,1fr)_auto] max-[640px]:h-10 max-[640px]:min-h-10 max-[640px]:gap-1">
      <DockOrchestratorButton desktop={desktop} />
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
                aria-label={t(app.label)}
                aria-current={app.active() ? "page" : undefined}
                data-active={app.active() ? "true" : "false"}
                disabled={app.disabled()}
                data-tip={t(app.tooltip)}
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
                <span class="dock-app-label max-[820px]:hidden">{t(app.label)}</span>
              </Button>
            )}
          </For>
          <DockTicketPills desktop={desktop} onPointerEnter={hideHoverLens} />
        </div>
      </nav>
      <div class="top-dock-right relative flex min-w-0 items-center justify-self-end gap-1.5 max-[640px]:gap-1">
        <DockProjectMenu desktop={desktop} />
        <DockProfileMenu desktop={desktop} onOpenShortcuts={props.onOpenShortcuts} />
      </div>
    </header>
  );
}
