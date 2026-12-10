import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { Change, Ticket } from "../../coding/change/contracts";
import { insertDictatedText, VoiceInputButton } from "../../integrations/voice/client";
import { TextareaAttachments } from "../../planning/attachments/ui";
import { ticketReference } from "../../planning/projects/contracts";
import { TicketBoardContents } from "../../planning/tickets/ticket-board";
import { t } from "../i18n/client";
import { createChangeEffect } from "../realtime/reads";
import { Dialog, DialogBackdrop, DialogContent } from "../ui/dialog";
import { Icon } from "../ui/icon";
import { Textarea } from "../ui/input";
import { type ContextMenuItem, ContextMenuPopover, createContextMenu } from "../ui/menu";
import { DesktopEmpty } from "../ui/workspace-chrome";
import type { DesktopBackground } from "./artworks";
import { useDesktopWorkspace } from "./kabiro-view-models";
import { RunningTasksFooter } from "./orchestrator-chrome";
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
        onSelect: () => model.selectTicket(ticket.id, false, true, true),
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
          else model.selectTicket(ticket.id, false, true, true);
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

interface HomeBrainDumpProps {
  projectID: string | undefined;
  projectName: string | undefined;
  busy: boolean;
  tickets: readonly Ticket[];
  changes?: readonly Change[] | undefined;
  needsYouCount?: number | undefined;
  onOpenOrchestrator?: (() => void) | undefined;
  onOpenTicket: (ticketID: string, beside?: boolean) => void;
  onOpenThread?: ((ticketID: string) => void) | undefined;
  onAskOrchestrator: (message: string) => Promise<void>;
}

/**
 * Spatial-continuity Home Composer (bottom-center):
 * Rests calmly at the bottom of the Home Board when Chat is closed and hands off
 * directly into the Left Chat Side Panel's bottom composer on submit — zero double inputs.
 */
function HomeBrainDump(props: HomeBrainDumpProps) {
  const [text, setText] = createSignal("");
  const [submitting, setSubmitting] = createSignal(false);
  const [multiline, setMultiline] = createSignal(false);
  const [listening, setListening] = createSignal(false);
  const [interimTranscript, setInterimTranscript] = createSignal("");
  let textareaRef: HTMLTextAreaElement | undefined;
  let textareaResizeObserver: ResizeObserver | undefined;

  function bindTextareaRef(element: HTMLTextAreaElement) {
    textareaRef = element;
    textareaResizeObserver?.disconnect();
    if (typeof ResizeObserver !== "undefined") {
      textareaResizeObserver = new ResizeObserver(() => {
        syncHeight(element);
      });
      textareaResizeObserver.observe(element);
    }
  }

  onCleanup(() => {
    textareaResizeObserver?.disconnect();
  });

  function syncHeight(el?: HTMLTextAreaElement) {
    const target = el ?? textareaRef;
    if (!target) return;
    if (!target.value) {
      target.style.height = "36px";
      target.style.overflowY = "hidden";
      setMultiline(false);
      return;
    }
    const maxHeight = 200;
    target.style.height = "auto";
    const measured = target.scrollHeight;
    const nextHeight = Math.min(maxHeight, Math.max(36, measured));
    target.style.height = `${nextHeight}px`;
    target.style.overflowY = measured > maxHeight ? "auto" : "hidden";
    setMultiline(nextHeight > 44 || target.value.includes("\n"));
  }

  function handleVoiceTranscript(transcript: string) {
    setInterimTranscript("");
    if (textareaRef) {
      const next = insertDictatedText(textareaRef, transcript);
      setText(next);
      syncHeight(textareaRef);
    } else {
      const base = text().trim();
      setText(base ? `${base} ${transcript}` : transcript);
    }
  }

  function resetInput() {
    setText("");
    setInterimTranscript("");
    setMultiline(false);
    if (textareaRef) {
      textareaRef.value = "";
      textareaRef.dispatchEvent(new Event("input", { bubbles: true }));
      textareaRef.form?.reset();
      textareaRef.style.height = "36px";
      textareaRef.style.overflowY = "hidden";
    }
  }

  async function submitToOrchestrator(event?: SubmitEvent) {
    event?.preventDefault();
    const message = (textareaRef?.value ?? text()).trim();
    if (!message || submitting() || props.busy || !props.projectID) return;
    setSubmitting(true);
    try {
      resetInput();
      await props.onAskOrchestrator(message);
    } finally {
      setSubmitting(false);
    }
  }

  const hasContent = () => Boolean(text().trim());
  const isBusy = () => submitting() || props.busy || !props.projectID;

  createChangeEffect(
    () => [text(), hasContent(), listening()] as const,
    () => {
      if (typeof requestAnimationFrame === "undefined") {
        syncHeight();
        return;
      }
      const frame = requestAnimationFrame(() => syncHeight());
      return () => cancelAnimationFrame(frame);
    },
  );

  const spotlightMatches = createMemo(() => {
    const raw = text();
    if (raw.includes("\n")) return [];
    const query = raw.trim();
    if (query.length < 2 || query.length > 80) return [];
    const needle = query.toLowerCase();
    const ranked: Array<{ ticket: Ticket; score: number }> = [];
    for (const ticket of props.tickets) {
      const ref = ticketReference(ticket.id).toLowerCase();
      const title = ticket.title.toLowerCase();
      if (ref === needle) ranked.push({ ticket, score: 0 });
      else if (ref.includes(needle)) ranked.push({ ticket, score: 1 });
      else if (title.startsWith(needle)) ranked.push({ ticket, score: 2 });
      else if (title.includes(needle)) ranked.push({ ticket, score: 3 });
    }
    ranked.sort((a, b) => a.score - b.score);
    return ranked.slice(0, 4).map((entry) => entry.ticket);
  });

  function handleKeyDown(event: KeyboardEvent) {
    if (event.key !== "Enter" || event.isComposing) return;
    if (event.metaKey || event.ctrlKey || !event.shiftKey) {
      event.preventDefault();
      void submitToOrchestrator();
    }
  }

  return (
    <div class="home-brain-dump-shell pointer-events-auto flex w-full min-w-0 flex-col items-center gap-2">
      {/* Upward-floating Spotlight Ticket match bar */}
      <Show when={spotlightMatches().length > 0}>
        <section
          class="home-dump-spotlight flex w-full items-center gap-2 overflow-x-auto rounded-md border border-glass-border bg-window px-2.5 py-1.5 shadow-float [backdrop-filter:var(--backdrop-window)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          aria-label={t("desktop.matchingTicketsAria")}
        >
          <span class="home-dump-spotlight-label flex-none font-sans text-xs font-semibold leading-none tracking-[0.04em] text-ink-faint uppercase">
            {t("desktop.jumpTo")}
          </span>
          <div class="home-dump-spotlight-list inline-flex min-w-0 items-center gap-1.5">
            <For each={spotlightMatches()} keyed={(ticket) => ticket.id}>
              {(ticket) => (
                <button
                  type="button"
                  class="home-dump-spotlight-chip inline-flex h-[26px] min-h-[26px] max-w-[240px] cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-glass-subtle px-2 text-xs text-ink shadow-none hover:border-line-accent hover:bg-river-soft"
                  title={t("desktop.openTicketWithTitle", {
                    ref: ticketReference(ticket().id),
                    title: ticket().title,
                  })}
                  onClick={(event) => {
                    resetInput();
                    props.onOpenTicket(ticket().id, event.altKey);
                  }}
                >
                  <span class="home-dump-spotlight-ref flex-none font-mono font-semibold text-river-deep">
                    {ticketReference(ticket().id)}
                  </span>
                  <span class="home-dump-spotlight-title overflow-hidden text-ellipsis whitespace-nowrap">
                    {ticket().title}
                  </span>
                </button>
              )}
            </For>
          </div>
        </section>
      </Show>

      <Show when={interimTranscript()}>
        {(live) => (
          <div
            class="home-dump-interim-pill glass-chrome max-w-full rounded-pill px-3 py-1 text-xs text-ink-muted"
            aria-live="polite"
          >
            <span class="home-dump-interim">{live()}</span>
          </div>
        )}
      </Show>

      <form
        class="home-brain-dump group/dump flex min-h-12 w-full flex-col rounded-xl border border-glass-border-strong bg-chrome [background-image:var(--glass-sheen)] px-2 py-1.5 text-ink shadow-window [backdrop-filter:var(--backdrop-popover)] transition-[border-color,box-shadow,background-color,border-radius] duration-150 ease-standard focus-within:border-line-accent focus-within:bg-chrome-hover focus-within:shadow-[var(--shadow-window),var(--shadow-selection-ring)] data-[listening=true]:border-danger data-[multiline=true]:rounded-lg data-[multiline=true]:px-2.5 data-[multiline=true]:py-2 has-[.attachment-file]:rounded-lg has-[.attachment-file]:px-2.5 has-[.attachment-file]:py-2"
        data-listening={listening() ? "true" : "false"}
        data-multiline={multiline() ? "true" : "false"}
        aria-label={t("desktop.askOrchestratorAria")}
        onSubmit={(event) => void submitToOrchestrator(event)}
      >
        <div class="home-brain-dump-main flex w-full min-w-0 items-center gap-1.5 group-data-[multiline=true]/dump:items-end group-has-[.attachment-file]/dump:items-end [&>.attachment-composer]:block [&>.attachment-composer]:min-w-0 [&>.attachment-composer]:flex-1">
          <TextareaAttachments
            disabled={isBusy()}
            scopeKey={`home-dump:${props.projectID ?? "none"}`}
          >
            <Textarea
              ref={bindTextareaRef}
              rows={1}
              name="brain-dump"
              class="block h-9 max-h-[200px] min-h-9 w-full resize-none overflow-hidden border-0 bg-transparent px-0 py-2 font-sans text-md leading-[1.45] font-normal text-ink shadow-none outline-none placeholder:text-ink-faint focus-visible:outline-none"
              aria-label={t("desktop.askOrchestratorAria")}
              placeholder={
                props.projectName
                  ? t("desktop.askProjectPlaceholder", { project: props.projectName })
                  : t("desktop.askOrchestratorPlaceholder")
              }
              disabled={isBusy()}
              value={text()}
              onValueChange={(next) => {
                setText(next);
                if (textareaRef) syncHeight(textareaRef);
              }}
              onKeyDown={handleKeyDown}
            />
          </TextareaAttachments>

          <div class="home-brain-dump-actions inline-flex flex-none items-center gap-1">
            <VoiceInputButton
              compact
              disabled={isBusy()}
              contextHint={
                props.projectName
                  ? t("voice.contextHintProject", { project: props.projectName })
                  : t("voice.contextHintDefault")
              }
              onTranscript={handleVoiceTranscript}
              onInterim={(preview) => {
                setInterimTranscript(preview);
              }}
              onStateChange={(active) => {
                setListening(active);
              }}
            />

            <button
              type="submit"
              class="home-dump-send inline-grid size-[34px] min-h-[34px] min-w-[34px] flex-none cursor-pointer place-items-center rounded-full border border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] bg-river-deep [background-image:var(--material-primary-sheen)] p-0 text-ink-inverse shadow-primary hover:not-disabled:[background-image:var(--material-primary-sheen-hover)] disabled:cursor-default disabled:opacity-35 [&_svg]:size-4 [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:2]"
              aria-label={t("desktop.sendToOrchestratorAria")}
              title={t("desktop.sendEnterTitle")}
              disabled={isBusy() || !hasContent()}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 19V5m0 0-6 6m6-6 6 6" />
              </svg>
            </button>
          </div>
        </div>
      </form>
      <Show when={props.changes && props.changes.length > 0}>
        <RunningTasksFooter
          projectID={props.projectID}
          changes={props.changes ?? []}
          tickets={props.tickets}
          variant="home"
          onOpenThread={(ticketID) => {
            if (props.onOpenThread) props.onOpenThread(ticketID);
            else props.onOpenTicket(ticketID);
          }}
        />
      </Show>
    </div>
  );
}
