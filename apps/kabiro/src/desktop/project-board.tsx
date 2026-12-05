import { createEffect, createSignal, onCleanup, Show, untrack } from "solid-js";
import type { Ticket } from "../change/contracts";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { ticketReference } from "../projects/ticket-content";
import { TicketBoardContents } from "../tickets/ticket-board";
import { type ContextMenuItem, ContextMenuPopover, createContextMenu } from "../ui/context-menu";
import { DesktopEmpty } from "../workspace-chrome";
import { HomeBrainDump } from "./home-brain-dump";
import type { ProjectBoardModel } from "./kabiro-view-models";
import { writeDockDragPayload } from "./top-dock";
import { WallpaperPickerPopover } from "./wallpaper-picker-popover";

export type { ProjectBoardModel };

export function ProjectBoard(props: { model: ProjectBoardModel; visible?: boolean }) {
  // The model identity is stable; its accessors retain live state.
  const model = untrack(() => props.model);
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
        <WallpaperPickerPopover
          open={model.activeMenu() === "wallpaper-menu"}
          onClose={() => model.setActiveMenu("none")}
          selectedProject={model.selectedProject}
          selectedProjectID={model.selectedProjectID}
          canManageProject={model.canManageProject}
          backgroundSaves={model.backgroundSaves}
          backgroundChoices={model.backgroundChoices}
          backgroundPickerExpanded={model.backgroundPickerExpanded}
          desktopBackgroundKey={model.desktopBackgroundKey}
          chooseDesktopBackground={model.chooseDesktopBackground}
          setBackgroundPickerExpanded={model.setBackgroundPickerExpanded}
        />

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
