import { useShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { Change, Ticket } from "../../coding/change/contracts";
import { VoiceInputButton } from "../../integrations/voice/client";
import { TextareaAttachments } from "../../planning/attachments/ui";
import { ticketReference } from "../../planning/projects/contracts";
import { TicketBoardContents } from "../../planning/tickets/ticket-board";
import { t } from "../i18n/client";
import { Icon } from "../ui/icon";
import { Textarea } from "../ui/input";
import { type ContextMenuItem, ContextMenuPopover, createContextMenu } from "../ui/menu";
import { notify } from "../ui/toast";
import { DesktopEmpty } from "../ui/workspace-chrome";
import { composerKeyDown, dictateIntoTextarea, resizeComposer } from "./assistant-composer-shared";
import { useDesktopWorkspace } from "./kabiro-view-models";
import { RunningTasksFooter } from "./orchestrator-chrome";
import { writeDockDragPayload } from "./top-dock";

export function ProjectBoard(props: { visible?: boolean }) {
  const {
    core: { signals, planning, board, windowState, pending },
    controllers: { workspaceActions },
    commands: { projectCommands, ticketCommands, spaceActions },
    derived,
  } = useDesktopWorkspace();
  const contextMenu = createContextMenu();
  const [exitingTicketIDs, setExitingTicketIDs] = createSignal<ReadonlySet<string>>(new Set());

  async function trashWithHitstop(ticket: Ticket) {
    if (exitingTicketIDs().has(ticket.id)) return;
    setExitingTicketIDs((prev) => new Set([...prev, ticket.id]));
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, reduced ? 1 : 110));
      await ticketCommands.ticketTrashCommand(ticket.id, "trash");
    } finally {
      setExitingTicketIDs((prev) => {
        if (!prev.has(ticket.id)) return prev;
        const next = new Set(prev);
        next.delete(ticket.id);
        return next;
      });
    }
  }

  function copyWithFeedback(text: string, label: string) {
    const opts = { id: "kabiro:copy-feedback", duration: 1_800 } as const;
    if (!navigator.clipboard?.writeText) return notify.error(t("common.copyFailed"), opts);
    void navigator.clipboard.writeText(text).then(
      () => notify.info(`${t("common.copied")} · ${label}`, opts),
      () => notify.error(t("common.copyFailed"), opts),
    );
  }

  const isVisible = () =>
    props.visible !== undefined ? props.visible : !windowState.workspaceVisible();

  useShortcut("n", () => projectCommands.openTicketDraft(), {
    allowInInput: false,
    when: () =>
      isVisible() &&
      Boolean(board.selectedProject()) &&
      windowState.activeMenu() === "none" &&
      !document.querySelector('dialog[open], [role="dialog"]'),
  });

  function openCanvasContextMenu(event: MouseEvent) {
    if (
      !board.selectedProject() ||
      (event.target as HTMLElement | null)?.closest(
        ".ticket-card, .home-brain-dump, .home-spotlight-matches, .home-history-bar, .home-wallpaper-anchor, button, input, textarea, a",
      )
    )
      return;
    contextMenu.open(event, t("desktop.homeActionsAria"), [
      {
        kind: "action",
        id: "toggle-history",
        label: t(
          signals.boardHistoryOpen() ? "desktop.paletteShowActiveWork" : "desktop.showHistory",
        ),
        icon: "history",
        onSelect: () => signals.setBoardHistoryOpen((open) => !open),
      },
      {
        kind: "action",
        id: "wallpaper",
        label: t("desktop.paletteChangeWallpaper"),
        icon: "preview",
        onSelect: () => windowState.setActiveMenu("profile-menu"),
      },
      { kind: "separator", id: "sep-trash" },
      {
        kind: "action",
        id: "trash",
        label: t("desktop.paletteOpenTrash"),
        icon: "trash",
        onSelect: () =>
          workspaceActions.openWorkspaceTab({
            id: "trash",
            view: "trash",
            label: t("common.trash"),
          }),
      },
    ]);
  }

  function openCardContextMenu(event: MouseEvent, ticket: Ticket) {
    const ref = ticketReference(ticket.id);
    const projectID = signals.selectedProjectID();
    const items: ContextMenuItem[] = [
      {
        kind: "action",
        id: "open-spec",
        label: t("desktop.openTicket"),
        icon: "ticket",
        onSelect: () => workspaceActions.selectTicket(ticket.id, false, true, true),
      },
      {
        kind: "action",
        id: "open-beside",
        label: t("desktop.openSideBySide"),
        icon: "ticket",
        onSelect: () => derived.openTicketBeside(ticket.id),
      },
      {
        kind: "action",
        id: "open-chat",
        label: t("desktop.openTicketChat"),
        icon: "agent",
        onSelect: () => void spaceActions.openTicketThread(ticket.id),
      },
      { kind: "separator", id: "sep-copy" },
      {
        kind: "action",
        id: "copy-ref",
        label: t("desktop.copyRef", { ref }),
        icon: "ticket",
        onSelect: () => copyWithFeedback(ref, ref),
      },
      ...(projectID
        ? [
            {
              kind: "action" as const,
              id: "copy-link",
              label: t("desktop.copyLink"),
              icon: "link" as const,
              onSelect: () =>
                copyWithFeedback(
                  `${location.origin}/projects/${encodeURIComponent(projectID)}/tickets/${encodeURIComponent(ticket.id)}`,
                  ref,
                ),
            },
          ]
        : []),
      ...(!ticket.trashedAt
        ? [
            { kind: "separator" as const, id: "sep-trash" },
            {
              kind: "action" as const,
              id: "move-to-trash",
              label: t("common.moveToTrash"),
              icon: "trash" as const,
              danger: true,
              onSelect: () => void trashWithHitstop(ticket),
            },
          ]
        : []),
    ];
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
        when={board.selectedProject()}
        fallback={
          derived.projectsLoading() ? null : (
            <DesktopEmpty onChoose={() => windowState.setProjectMenuOpen(true)} />
          )
        }
      >
        <Show when={signals.boardHistoryOpen()}>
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
                onClick={() => signals.setBoardHistoryOpen(false)}
              >
                {t("desktop.returnToActiveWork")}
              </button>
            </div>
          </div>
        </Show>

        <TicketBoardContents
          tickets={board.scopedTickets()}
          epics={board.epicList()}
          archivedTickets={board.historyTickets()}
          historyOpen={signals.boardHistoryOpen()}
          pending={pending()}
          selectedTicketID={signals.selectedTicketID()}
          stage={board.lane}
          status={board.boardStatus}
          blockers={board.blockersFor}
          reference={ticketReference}
          onSelect={workspaceActions.selectTicket}
          onCreateTicket={() => projectCommands.openTicketDraft()}
          needsYouItems={derived.needsYouItems()}
          onOpenInboxItem={(item, beside) => void derived.openInboxFromHome(item, beside)}
          onCardContextMenu={openCardContextMenu}
          onCardDragStart={(event, ticket) =>
            writeDockDragPayload(event, { kind: "ticket", ticketID: ticket.id })
          }
          epicID={planning.selectedEpicID()}
          onEpic={planning.setSelectedEpicID}
          onSaveEpic={projectCommands.saveEpic}
          canCreateEpic={false}
          ticketsIncomplete={
            planning.tickets.loading() ||
            planning.history.loading() ||
            (planning.tickets.data()?.length ?? 0) > planning.ticketLimit() ||
            (planning.history.data()?.length ?? 0) > planning.historyLimit()
          }
          loadingMore={planning.tickets.loading() || planning.history.loading()}
          onLoadMore={() => {
            planning.setTicketLimit((limit) => limit + 200);
            planning.setHistoryLimit((limit) => limit + 50);
          }}
          exitingTicketIDs={exitingTicketIDs()}
        />

        <Show when={!windowState.agentOpen()}>
          <div class="home-bottom-composer-dock pointer-events-none fixed bottom-4 left-1/2 z-12 w-[min(600px,calc(100vw-var(--space-8)))] -translate-x-1/2 animate-[window-in_var(--duration-normal)_var(--ease-spring)] max-[720px]:bottom-3 max-[720px]:w-[calc(100vw-var(--space-4))]">
            <HomeBrainDump
              projectID={signals.selectedProjectID()}
              projectName={board.selectedProject()?.name}
              busy={pending()}
              tickets={board.scopedTickets()}
              changes={signals.changes()}
              onOpenTicket={(ticketID, beside) =>
                beside
                  ? derived.openTicketBeside(ticketID)
                  : workspaceActions.selectTicket(ticketID)
              }
              onOpenThread={(ticketID) => void spaceActions.openTicketThread(ticketID)}
              onAskOrchestrator={derived.askFromHome}
            />
          </div>
        </Show>

        <Show when={board.boardHasMore()}>
          <div class="home-board-more flex justify-center pt-2 pb-4">
            <button
              type="button"
              class="home-board-more-button quiet-button"
              disabled={board.boardPageLoading()}
              onClick={() =>
                signals.boardHistoryOpen()
                  ? planning.setHistoryLimit((l) => l + 50)
                  : planning.setTicketLimit((l) => l + 200)
              }
            >
              {board.boardPageLabel()}
            </button>
          </div>
        </Show>
      </Show>
      <ContextMenuPopover state={contextMenu.state} onClose={contextMenu.close} />
    </section>
  );
}

function HomeBrainDump(props: {
  projectID: string | undefined;
  projectName: string | undefined;
  busy: boolean;
  tickets: readonly Ticket[];
  changes?: readonly Change[] | undefined;
  onOpenTicket: (ticketID: string, beside?: boolean) => void;
  onOpenThread?: ((ticketID: string) => void) | undefined;
  onAskOrchestrator: (message: string) => Promise<void>;
}) {
  const [text, setText] = createSignal("");
  const [submitting, setSubmitting] = createSignal(false);
  const [multiline, setMultiline] = createSignal(false);
  const [listening, setListening] = createSignal(false);
  const [interimTranscript, setInterimTranscript] = createSignal("");
  let textareaRef: HTMLTextAreaElement | undefined;
  let textareaResizeObserver: ResizeObserver | undefined;

  function syncHeight(el = textareaRef) {
    if (!el) return;
    if (!el.value) {
      el.style.height = "36px";
      el.style.overflowY = "hidden";
      setMultiline(false);
      return;
    }
    resizeComposer(el);
    const measured = el.scrollHeight;
    const nextHeight = Math.min(200, Math.max(36, measured));
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = measured > 200 ? "auto" : "hidden";
    setMultiline(nextHeight > 44 || el.value.includes("\n"));
  }

  onSettled(() => () => textareaResizeObserver?.disconnect());

  function resetInput() {
    setText("");
    setInterimTranscript("");
    setMultiline(false);
    if (!textareaRef) return;
    textareaRef.value = "";
    textareaRef.dispatchEvent(new Event("input", { bubbles: true }));
    textareaRef.form?.reset();
    textareaRef.style.height = "36px";
    textareaRef.style.overflowY = "hidden";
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

  const isBusy = () => submitting() || props.busy || !props.projectID;

  const rankTicket = (ticket: Ticket, needle: string): number => {
    const ref = ticketReference(ticket.id).toLowerCase();
    if (ref === needle) return 0;
    if (ref.includes(needle)) return 1;
    const title = ticket.title.toLowerCase();
    if (title.startsWith(needle)) return 2;
    return title.includes(needle) ? 3 : -1;
  };

  const spotlightMatches = createMemo(() => {
    const raw = text();
    const query = raw.trim();
    if (raw.includes("\n") || query.length < 2 || query.length > 80) return [];
    const needle = query.toLowerCase();
    return props.tickets
      .map((ticket) => ({ ticket, score: rankTicket(ticket, needle) }))
      .filter((entry) => entry.score >= 0)
      .sort((a, b) => a.score - b.score)
      .slice(0, 4)
      .map((e) => e.ticket);
  });

  return (
    <div class="home-brain-dump-shell pointer-events-auto flex w-full min-w-0 flex-col items-center gap-2">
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
                  <span class="home-dump-spotlight-title truncate">{ticket().title}</span>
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
              ref={(el) => {
                textareaRef = el;
                textareaResizeObserver?.disconnect();
                if (typeof ResizeObserver !== "undefined") {
                  textareaResizeObserver = new ResizeObserver(() => syncHeight(el));
                  textareaResizeObserver.observe(el);
                }
              }}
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
                syncHeight();
              }}
              onKeyDown={composerKeyDown}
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
              onTranscript={(transcript) => {
                setInterimTranscript("");
                dictateIntoTextarea(textareaRef, transcript, {
                  fallback: text(),
                  onValue: (next) => {
                    setText(next);
                    syncHeight();
                  },
                });
              }}
              onInterim={setInterimTranscript}
              onStateChange={(active) => {
                setListening(active);
                if (typeof requestAnimationFrame === "function")
                  requestAnimationFrame(() => syncHeight());
                else syncHeight();
              }}
            />

            <button
              type="submit"
              class="home-dump-send inline-grid size-[34px] min-h-[34px] min-w-[34px] flex-none cursor-pointer place-items-center rounded-full border border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] bg-river-deep [background-image:var(--material-primary-sheen)] p-0 text-ink-inverse shadow-primary hover:not-disabled:[background-image:var(--material-primary-sheen-hover)] disabled:cursor-default disabled:opacity-35 [&_svg]:size-4"
              aria-label={t("desktop.sendToOrchestratorAria")}
              title={t("desktop.sendEnterTitle")}
              disabled={isBusy() || !text().trim()}
            >
              <Icon name="send" />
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
          onOpenThread={(ticketID) => (props.onOpenThread ?? props.onOpenTicket)(ticketID)}
        />
      </Show>
    </div>
  );
}
