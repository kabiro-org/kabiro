import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import type { DesktopBackground } from "./artworks";
import type { Ticket } from "../../coding/change/contracts";
import { t } from "../i18n/client";
import { Icon } from "../ui/icon";
import { ticketReference } from "../../planning/projects/ticket-content";
import { TicketBoardContents } from "../../planning/tickets/ticket-board";
import { type ContextMenuItem, ContextMenuPopover, createContextMenu } from "../ui/context-menu";
import { Dialog, DialogBackdrop, DialogContent } from "../ui/dialog";
import { DesktopEmpty } from "../ui/workspace-chrome";
import { useDesktopWorkspace } from "./desktop-workspace-context";
import { HomeBrainDump } from "./home-brain-dump";
import { writeDockDragPayload } from "./top-dock";

function WallpaperOptionBody(props: { background: DesktopBackground | undefined }) {
  return (
    <>
      <span
        class="background-preview h-[2.8rem] w-[4.5rem] rounded-sm border border-[var(--line-inverse)] bg-cover bg-center shadow-card"
        style={{
          "background-image": props.background?.key
            ? `url("/art/${props.background.key}-thumb.jpg")`
            : undefined,
        }}
        aria-hidden="true"
      />
      <span class="background-copy grid min-w-0 gap-1">
        <strong class="overflow-hidden leading-[1.05] font-medium whitespace-normal">
          {props.background?.title}
        </strong>
        <small class="leading-[1.35] whitespace-normal">
          {props.background?.artist}, {props.background?.date}
        </small>
      </span>
    </>
  );
}

function WallpaperPickerPopover() {
  const { projectBoardModel: model } = useDesktopWorkspace();
  const open = () => model.activeMenu() === "wallpaper-menu";
  const saving = () => Boolean(model.backgroundSaves()[model.selectedProjectID() ?? ""]);

  return (
    <Dialog
      open={open()}
      onOpenChange={(next) => {
        if (!next) model.setActiveMenu("none");
      }}
    >
      <DialogBackdrop />
      <DialogContent
        class="floating-menu settings-menu wallpaper-menu grid max-h-[calc(100dvh-6rem)] w-[min(var(--menu-settings-width),calc(100vw-2rem))] gap-2 overflow-y-auto p-3"
        id="wallpaper-popover"
        aria-label={t("desktop.projectBackground")}
      >
        <Show when={open()}>
          <Show
            when={model.selectedProject()}
            fallback={
              <p class="background-hint m-0 mb-1.5 px-1 text-xs leading-[1.6] text-ink-muted">
                {t("desktop.selectProjectForBackground")}
              </p>
            }
          >
            {(project) => (
              <fieldset
                class="background-picker m-0 grid min-w-0 gap-2 border-0 p-0"
                aria-busy={saving() ? "true" : "false"}
              >
                <legend class="mb-1 px-1 font-mono text-xs font-medium tracking-[var(--tracking-label)] text-ink-muted uppercase">
                  {t("desktop.projectBackground")}
                </legend>
                <p class="background-hint m-0 mb-1.5 px-1 text-xs leading-[1.6] text-ink-muted">
                  {t("desktop.backgroundSharedWith", { project: project().name })}
                  <Show when={!model.canManageProject()}>
                    {" "}
                    {t("desktop.backgroundManagersOnly")}
                  </Show>
                </p>
                <div class="background-options grid gap-1.5" id="background-options">
                  <For each={model.backgroundChoices()}>
                    {(background, index) => (
                      <button
                        type="button"
                        class={`background-option background-${background.key} group grid min-h-[3.25rem] w-full grid-cols-[4.5rem_minmax(0,1fr)_auto] items-center gap-2 rounded-popover-item border border-transparent p-1.5 text-left transition-[translate,scale,color,border-color,background-color,box-shadow] duration-150 ease-standard hover:not-disabled:not-aria-disabled:border-line-accent hover:not-disabled:not-aria-disabled:bg-accent aria-pressed:border-line-accent aria-pressed:bg-accent [&[hidden]]:hidden`}
                        hidden={!model.backgroundPickerExpanded() && index() >= 2}
                        aria-pressed={
                          model.desktopBackgroundKey() === background.key ? "true" : "false"
                        }
                        disabled={!model.canManageProject()}
                        aria-disabled={saving() ? "true" : undefined}
                        onClick={() => void model.chooseDesktopBackground(background.key)}
                      >
                        <WallpaperOptionBody background={background} />
                        <span
                          class="background-selection size-2 rounded-full border border-line-strong group-aria-pressed:border-river-deep group-aria-pressed:bg-river-deep group-aria-pressed:shadow-[var(--shadow-accent-ring)]"
                          aria-hidden="true"
                        />
                      </button>
                    )}
                  </For>
                </div>
                <button
                  type="button"
                  class="background-expand group w-full rounded-popover-item bg-transparent p-0 text-left hover:bg-transparent aria-expanded:[&_svg]:rotate-180"
                  aria-expanded={model.backgroundPickerExpanded() ? "true" : "false"}
                  aria-controls="background-options"
                  onClick={() => model.setBackgroundPickerExpanded((expanded) => !expanded)}
                >
                  <Show when={!model.backgroundPickerExpanded()}>
                    <span
                      class="background-peek block h-8 overflow-hidden [mask-image:linear-gradient(#000,transparent)]"
                      aria-hidden="true"
                    >
                      <span
                        class={`background-option background-${model.backgroundChoices()[2]?.key} grid min-h-[3.25rem] w-full grid-cols-[4.5rem_minmax(0,1fr)_auto] items-center gap-2 rounded-popover-item border border-transparent p-1.5 text-left`}
                      >
                        <WallpaperOptionBody background={model.backgroundChoices()[2]} />
                      </span>
                    </span>
                  </Show>
                  <span class="background-expand-label flex min-h-9 items-center justify-center gap-2 rounded-popover-item p-1.5 font-medium group-hover:bg-accent">
                    {model.backgroundPickerExpanded()
                      ? t("desktop.showFewerBackgrounds")
                      : t("desktop.showAllBackgrounds", {
                          count: model.backgroundChoices().length,
                        })}
                    <Icon name="chevron" />
                  </span>
                </button>
                <Show when={saving()}>
                  <p
                    class="background-hint m-0 mb-1.5 px-1 text-xs leading-[1.6] text-ink-muted"
                    role="status"
                  >
                    {t("desktop.savingProjectBackground")}
                  </p>
                </Show>
              </fieldset>
            )}
          </Show>
        </Show>
      </DialogContent>
    </Dialog>
  );
}

export function ProjectBoard(props: { visible?: boolean }) {
  // The model identity is stable; its accessors retain live state.
  const { projectBoardModel: model } = useDesktopWorkspace();
  const contextMenu = createContextMenu();
  const [copyFeedback, setCopyFeedback] = createSignal<
    { id: number; message: string; kind: "accent" | "danger" } | undefined
  >();
  const [exitingTicketIDs, setExitingTicketIDs] = createSignal<ReadonlySet<string>>(new Set());
  let copyFeedbackTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(copyFeedbackTimer));

  async function trashWithHitstop(ticket: Ticket) {
    if (exitingTicketIDs().has(ticket.id)) return;
    setExitingTicketIDs((previous) => new Set([...previous, ticket.id]));
    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, reducedMotion ? 1 : 110));
      await model.trashTicket(ticket);
    } finally {
      setExitingTicketIDs((previous) => {
        if (!previous.has(ticket.id)) return previous;
        const next = new Set(previous);
        next.delete(ticket.id);
        return next;
      });
    }
  }

  function copyWithFeedback(text: string, label: string) {
    const show = (message: string, kind: "accent" | "danger") => {
      clearTimeout(copyFeedbackTimer);
      setCopyFeedback({ id: Date.now(), message, kind });
      copyFeedbackTimer = setTimeout(() => setCopyFeedback(undefined), 1_800);
    };
    if (!navigator.clipboard?.writeText) {
      show(t("common.copyFailed"), "danger");
      return;
    }
    void navigator.clipboard.writeText(text).then(
      () => show(`${t("common.copied")} · ${label}`, "accent"),
      () => show(t("common.copyFailed"), "danger"),
    );
  }

  const isVisible = () => (props.visible !== undefined ? props.visible : !model.workspaceVisible());

  // Quiet keyboard shortcut "N" on Home to open the Blank Living Ticket Canvas without AI.
  createEffect(
    () => isVisible() && Boolean(model.selectedProject()),
    (active) => {
      if (!active || typeof window === "undefined") return;
      const onKeyDown = (event: KeyboardEvent) => {
        if (
          event.defaultPrevented ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.key.toLowerCase() !== "n"
        )
          return;
        const target = event.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable)
        )
          return;
        if (model.activeMenu() !== "none") return;
        event.preventDefault();
        model.openTicketDraft();
      };
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    },
  );

  function openCanvasContextMenu(event: MouseEvent) {
    if (!model.selectedProject()) return;
    if (
      (event.target as HTMLElement | null)?.closest(
        ".ticket-card, .home-brain-dump, .home-spotlight-matches, .home-history-bar, .home-wallpaper-anchor, button, input, textarea, a",
      )
    )
      return;
    contextMenu.open(event, t("desktop.homeActionsAria"), [
      {
        kind: "action",
        id: "toggle-history",
        label: model.boardHistoryOpen()
          ? t("desktop.paletteShowActiveWork")
          : t("desktop.showHistory"),
        icon: "history",
        onSelect: () => model.setBoardHistoryOpen((open) => !open),
      },
      {
        kind: "action",
        id: "wallpaper",
        label: t("desktop.paletteChangeWallpaper"),
        icon: "preview",
        onSelect: () => model.setActiveMenu("wallpaper-menu"),
      },
      { kind: "separator", id: "sep-trash" },
      {
        kind: "action",
        id: "trash",
        label: t("desktop.paletteOpenTrash"),
        icon: "trash",
        onSelect: () =>
          model.openWorkspaceTab({ id: "trash", view: "trash", label: t("common.trash") }),
      },
    ]);
  }

  function openCardContextMenu(event: MouseEvent, ticket: Ticket) {
    const ref = ticketReference(ticket.id);
    const projectID = model.selectedProjectID();
    const items: ContextMenuItem[] = [
      {
        kind: "action",
        id: "open-spec",
        label: t("desktop.openTicket"),
        icon: "ticket",
        onSelect: () => model.selectTicket(ticket.id, false, true, true, "document"),
      },
      {
        kind: "action",
        id: "open-beside",
        label: t("desktop.openSideBySide"),
        icon: "ticket",
        onSelect: () => model.openTicketBeside(ticket.id),
      },
      {
        kind: "action",
        id: "open-chat",
        label: t("desktop.openTicketChat"),
        icon: "agent",
        onSelect: () => {
          if (model.openTicketThread) model.openTicketThread(ticket.id);
          else model.selectTicket(ticket.id, false, true, true, "none");
        },
      },
      { kind: "separator", id: "sep-copy" },
      {
        kind: "action",
        id: "copy-ref",
        label: t("desktop.copyRef", { ref }),
        icon: "ticket",
        onSelect: () => copyWithFeedback(ref, ref),
      },
    ];
    if (projectID) {
      items.push({
        kind: "action",
        id: "copy-link",
        label: t("desktop.copyLink"),
        icon: "link",
        onSelect: () =>
          copyWithFeedback(
            `${location.origin}/projects/${encodeURIComponent(projectID)}/tickets/${encodeURIComponent(ticket.id)}`,
            ref,
          ),
      });
    }
    if (!ticket.trashedAt) {
      items.push(
        { kind: "separator", id: "sep-trash" },
        {
          kind: "action",
          id: "move-to-trash",
          label: t("desktop.moveToTrash"),
          icon: "trash",
          danger: true,
          onSelect: () => void trashWithHitstop(ticket),
        },
      );
    }
    contextMenu.open(event, t("desktop.ticketActionsAria", { ref }), items);
  }

  return (
    <section
      class="kanban-desktop relative flex min-h-0 min-w-0 flex-1 flex-col border-0 bg-transparent shadow-none transition-[opacity,filter] duration-[var(--duration-normal)] ease-standard focus:outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus [&[hidden]]:hidden [&.obscured]:opacity-55 [&.obscured]:[filter:saturate(0.7)_blur(var(--blur-obscured))]"
      aria-label={t("desktop.ticketBoardAria")}
      tabindex="-1"
      hidden={!isVisible()}
      inert={!isVisible()}
      onContextMenu={openCanvasContextMenu}
    >
      <Show
        when={model.selectedProject()}
        fallback={
          model.projectsLoading() ? null : (
            <DesktopEmpty onChoose={() => model.setProjectMenuOpen(true)} />
          )
        }
      >
        {/* WallpaperPicker triggered from canvas right-click or ⌘K */}
        <WallpaperPickerPopover />

        {/* Whisper-quiet History Pill Bar (only when viewing History) */}
        <Show when={model.boardHistoryOpen()}>
          <div class="home-history-bar-wrap flex justify-center px-4 pt-2">
            <div
              class="home-history-bar glass-chrome inline-flex items-center gap-2 rounded-pill bg-window px-3 py-1 text-xs text-ink-muted"
              role="status"
            >
              <Icon name="history" />
              <span>{t("desktop.viewingHistory")}</span>
              <span class="home-history-sep" aria-hidden="true">
                ·
              </span>
              <button
                type="button"
                class="home-history-return cursor-pointer border-0 bg-transparent p-0 font-semibold text-river-deep shadow-none"
                onClick={() => model.setBoardHistoryOpen(false)}
              >
                {t("desktop.returnToActiveWork")}
              </button>
            </div>
          </div>
        </Show>

        {/* 1. 4-Column Floating Translucent Board Overview — 100% free wallpaper from top */}
        <TicketBoardContents
          tickets={model.scopedTickets()}
          epics={model.epicList()}
          archivedTickets={model.historyTickets()}
          historyOpen={model.boardHistoryOpen()}
          pending={model.pending()}
          selectedTicketID={model.selectedTicketID()}
          stage={model.lane}
          status={model.boardStatus}
          blockers={model.blockersFor}
          reference={ticketReference}
          onSelect={model.selectTicket}
          onCreateTicket={() => model.openTicketDraft()}
          needsYouItems={model.needsYouItems()}
          onOpenInboxItem={(item, beside) => void model.openInboxItem(item, beside)}
          onCardContextMenu={openCardContextMenu}
          onCardDragStart={(event, ticket) =>
            writeDockDragPayload(event, { kind: "ticket", ticketID: ticket.id })
          }
          epicID={model.selectedEpicID()}
          onEpic={model.setSelectedEpicID}
          onSaveEpic={model.saveEpic}
          canCreateEpic={false}
          ticketsIncomplete={
            model.tickets.completeness() !== "complete" ||
            model.history.completeness() !== "complete" ||
            (model.tickets.data()?.length ?? 0) > model.ticketLimit() ||
            (model.history.data()?.length ?? 0) > model.historyLimit()
          }
          loadingMore={
            model.tickets.completeness() !== "complete" ||
            model.history.completeness() !== "complete"
          }
          onLoadMore={() => {
            model.setTicketLimit((limit) => limit + 200);
            model.setHistoryLimit((limit) => limit + 50);
          }}
          exitingTicketIDs={exitingTicketIDs()}
        />

        {/* 2. Bottom-Center Floating Composer (NEVER rendered when Chat is open — zero double inputs) */}
        <Show when={!model.chatOpen()}>
          <div class="home-bottom-composer-dock pointer-events-none fixed bottom-4 left-1/2 z-12 w-[min(600px,calc(100vw-var(--space-8)))] -translate-x-1/2 animate-[window-in_var(--duration-normal)_var(--ease-spring)] max-[720px]:bottom-3 max-[720px]:w-[calc(100vw-var(--space-4))]">
            <HomeBrainDump
              projectID={model.selectedProjectID()}
              projectName={model.selectedProject()?.name}
              busy={model.pending()}
              tickets={model.scopedTickets()}
              changes={model.changes?.()}
              needsYouCount={model.needsYouItems().length}
              onOpenOrchestrator={model.openOrchestrator}
              onOpenTicket={(ticketID, beside) => {
                if (beside) model.openTicketBeside(ticketID);
                else model.selectTicket(ticketID);
              }}
              onOpenThread={(ticketID) => {
                if (model.openTicketThread) model.openTicketThread(ticketID);
                else model.selectTicket(ticketID);
              }}
              onAskOrchestrator={model.askFromHome}
            />
          </div>
        </Show>

        {/* Subtle Load-More Footer (only when boardHasMore is true) */}
        <Show when={model.boardHasMore()}>
          <div class="home-board-more flex justify-center pt-2 pb-4">
            <button
              type="button"
              class="home-board-more-button quiet-button"
              disabled={model.boardPageLoading()}
              onClick={() => {
                if (model.boardHistoryOpen()) model.setHistoryLimit((limit) => limit + 50);
                else model.setTicketLimit((limit) => limit + 200);
              }}
            >
              {model.boardPageLabel()}
            </button>
          </div>
        </Show>
      </Show>
      <Show when={copyFeedback()}>
        {(feedback) => (
          <div
            class="pointer-events-none fixed bottom-20 left-1/2 z-[var(--layer-toast)] -translate-x-1/2"
            role="status"
            aria-live="polite"
          >
            <span
              class={`glass-chrome inline-flex items-center gap-1.5 rounded-pill px-3 py-1 text-xs font-medium ${
                feedback().kind === "danger"
                  ? "border-line-danger text-danger"
                  : "border-line-accent text-river-deep"
              }`}
              data-impact={feedback().kind}
            >
              {feedback().message}
            </span>
          </div>
        )}
      </Show>
      <ContextMenuPopover state={contextMenu.state} onClose={contextMenu.close} />
    </section>
  );
}
