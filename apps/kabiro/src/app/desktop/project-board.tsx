import { useShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { Change, Ticket } from "../../coding/change/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { TicketBoardContents } from "../../planning/tickets/ticket-board";
import { getDelivery } from "../../platform/server-functions/coding";
import { getTicketDetail } from "../../platform/server-functions/planning";
import { t } from "../i18n/client";
import { queryKeys } from "../realtime/query-keys";
import { usePreloadStore } from "../realtime/reads";
import { hasOpenDialog } from "../ui/client";
import { Icon, type IconName } from "../ui/icon";
import { type ContextMenuItem, ContextMenuPopover, createContextMenu } from "../ui/menu";
import { notify } from "../ui/toast";
import { DesktopEmpty } from "../ui/workspace-chrome";
import { searchTickets } from "./board-projection";
import { dictateIntoTextarea, resizeComposer, UnifiedChatComposer } from "./chat-primitives";
import { useDesktopShell } from "./desktop-space-state";
import { RunningTasksFooter } from "./orchestrator-chrome";
import { writeDockDragPayload } from "./top-dock";

const menuAction = (
  id: string,
  label: string,
  icon: IconName,
  onSelect: () => void,
  danger = false,
): ContextMenuItem => ({
  kind: "action",
  id,
  label,
  icon,
  onSelect,
  ...(danger ? { danger: true } : {}),
});

export function ProjectBoard(props: { visible?: boolean }) {
  const {
    store,
    setStore,
    changes,
    planning,
    board,
    projectSetup,
    windowState,
    pending,
    controllers: { workspaceActions },
    commands: { projectCommands, ticketCommands, spaceActions },
    derived,
  } = useDesktopShell();
  const contextMenu = createContextMenu();
  const preloads = usePreloadStore();
  const [exitingTicketIDs, setExitingTicketIDs] = createSignal<ReadonlySet<string>>(new Set());
  let ticketChunkWarmed = false;
  let prefetchTimer: ReturnType<typeof setTimeout> | undefined;

  const warmTicketWorkspaceChunk = () => {
    if (ticketChunkWarmed) return;
    ticketChunkWarmed = true;
    void import("../../planning/tickets/ticket-workspace").catch(() => {
      ticketChunkWarmed = false;
    });
  };

  onCleanup(() => {
    if (prefetchTimer) clearTimeout(prefetchTimer);
  });

  function prefetchTicket(ticketID: string) {
    const projectID = store.selectedProjectID;
    if (!projectID || !preloads) return;
    warmTicketWorkspaceChunk();
    if (prefetchTimer) clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      prefetchTimer = undefined;
      void preloads.preload(queryKeys.ticketDetail(projectID, ticketID), (signal) =>
        getTicketDetail({ signal, data: ticketID }),
      );
      const changeID = changes().findLast((c) => c.ticketId === ticketID)?.id;
      if (changeID) {
        void preloads.preload(queryKeys.delivery(projectID, changeID), (signal) =>
          getDelivery({ signal, data: changeID }),
        );
      }
    }, 60);
  }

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
      !hasOpenDialog(),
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
      menuAction(
        "toggle-history",
        t(store.boardHistoryOpen ? "desktop.paletteShowActiveWork" : "desktop.showHistory"),
        "history",
        () =>
          setStore((s) => {
            s.boardHistoryOpen = !s.boardHistoryOpen;
          }),
      ),
      menuAction("wallpaper", t("desktop.paletteChangeWallpaper"), "preview", () =>
        windowState.setActiveMenu("profile-menu"),
      ),
      { kind: "separator", id: "sep-trash" },
      menuAction("trash", t("desktop.paletteOpenTrash"), "trash", () =>
        workspaceActions.openWorkspaceTab({ id: "trash", view: "trash", label: t("common.trash") }),
      ),
    ]);
  }

  function openCardContextMenu(event: MouseEvent, ticket: Ticket) {
    const [ref, projectID] = [ticketReference(ticket.id), store.selectedProjectID];
    contextMenu.open(event, t("desktop.ticketActionsAria", { ref }), [
      menuAction("open-spec", t("desktop.openTicket"), "ticket", () =>
        workspaceActions.selectTicket(ticket.id, false, true, true),
      ),
      menuAction("open-beside", t("desktop.openSideBySide"), "ticket", () =>
        derived.openTicketBeside(ticket.id),
      ),
      menuAction(
        "open-chat",
        t("desktop.openTicketChat"),
        "agent",
        () => void spaceActions.openTicketThread(ticket.id),
      ),
      { kind: "separator", id: "sep-copy" },
      menuAction("copy-ref", t("desktop.copyRef", { ref }), "ticket", () =>
        copyWithFeedback(ref, ref),
      ),
      ...(projectID
        ? [
            menuAction("copy-link", t("desktop.copyLink"), "link", () =>
              copyWithFeedback(
                `${location.origin}/projects/${encodeURIComponent(projectID)}/tickets/${encodeURIComponent(ticket.id)}`,
                ref,
              ),
            ),
          ]
        : []),
      ...(!ticket.trashedAt
        ? [
            { kind: "separator" as const, id: "sep-trash" },
            menuAction(
              "move-to-trash",
              t("common.moveToTrash"),
              "trash",
              () => void trashWithHitstop(ticket),
              true,
            ),
          ]
        : []),
    ]);
  }

  return (
    <section
      class="kanban-desktop @container/board relative flex min-h-0 min-w-0 flex-1 flex-col border-0 bg-transparent shadow-none transition-[opacity,filter] duration-[var(--duration-normal)] ease-standard focus:outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus [&[hidden]]:hidden [&.obscured]:opacity-55 [&.obscured]:[filter:saturate(0.7)_blur(1px)]"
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
            <DesktopEmpty
              hasProjects={(planning.projects.data()?.length ?? 0) > 0}
              onChoose={() => windowState.setProjectMenuOpen(true)}
              onCreate={
                projectSetup
                  ? () => {
                      windowState.closeMenus();
                      projectSetup.open();
                    }
                  : undefined
              }
            />
          )
        }
      >
        <Show when={store.boardHistoryOpen}>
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
                onClick={() =>
                  setStore((s) => {
                    s.boardHistoryOpen = false;
                  })
                }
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
          historyOpen={store.boardHistoryOpen}
          pending={pending()}
          selectedTicketID={store.selectedTicketID}
          stage={board.lane}
          status={board.boardStatus}
          blockers={board.blockersFor}
          reference={ticketReference}
          onSelect={workspaceActions.selectTicket}
          onPrefetchTicket={prefetchTicket}
          onCreateTicket={() => projectCommands.openTicketDraft()}
          needsYouItems={derived.needsYouItems()}
          onOpenInboxItem={(item, beside) => void derived.openInboxFromHome(item, beside)}
          onCardContextMenu={openCardContextMenu}
          onCardDragStart={(e, ticket) =>
            writeDockDragPayload(e, { kind: "ticket", ticketID: ticket.id })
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
            planning.setTicketLimit((l) => l + 200);
            planning.setHistoryLimit((l) => l + 50);
          }}
          exitingTicketIDs={exitingTicketIDs()}
        />

        <Show when={!windowState.agentOpen()}>
          <div
            class={
              windowState.workspaceVisible()
                ? "home-bottom-composer-dock pointer-events-none sticky bottom-3 z-12 mx-auto mt-auto w-[min(600px,calc(100%-var(--space-6)))] pb-1 animate-[window-in_var(--duration-normal)_var(--ease-spring)]"
                : "home-bottom-composer-dock pointer-events-none fixed bottom-4 left-1/2 z-12 w-[min(600px,calc(100vw-var(--space-8)))] -translate-x-1/2 animate-[window-in_var(--duration-normal)_var(--ease-spring)] max-[720px]:bottom-3 max-[720px]:w-[calc(100vw-var(--space-4))]"
            }
          >
            <HomeBrainDump
              projectID={store.selectedProjectID}
              projectName={board.selectedProject()?.name}
              busy={pending()}
              tickets={board.scopedTickets()}
              changes={changes()}
              onOpenTicket={(id, beside) =>
                beside ? derived.openTicketBeside(id) : workspaceActions.selectTicket(id)
              }
              onOpenThread={(id) => void spaceActions.openTicketThread(id)}
              onAskOrchestrator={derived.askFromHome}
            />
          </div>
        </Show>

        <Show when={board.boardHasMore()}>
          <div
            class={`home-board-more flex justify-center pt-2 ${!windowState.agentOpen() && !windowState.workspaceVisible() ? "pb-24" : "pb-4"}`}
          >
            <button
              type="button"
              class="home-board-more-button quiet-button"
              disabled={board.boardPageLoading()}
              onClick={() =>
                store.boardHistoryOpen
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
  const [interim, setInterim] = createSignal("");
  let textareaRef: HTMLTextAreaElement | undefined;

  const syncHeight = (el = textareaRef) => {
    if (!el) return;
    if (!el.value) {
      el.style.height = "36px";
      el.style.overflowY = "hidden";
      return void setMultiline(false);
    }
    resizeComposer(el);
    const h = Math.min(200, Math.max(36, el.scrollHeight));
    el.style.height = `${h}px`;
    el.style.overflowY = el.scrollHeight > 200 ? "auto" : "hidden";
    setMultiline(h > 44 || el.value.includes("\n"));
  };
  const resetInput = () => {
    setText("");
    setInterim("");
    setMultiline(false);
    if (!textareaRef) return;
    textareaRef.value = "";
    textareaRef.form?.reset();
    textareaRef.style.height = "36px";
    textareaRef.style.overflowY = "hidden";
  };

  const isBusy = () => submitting() || props.busy || !props.projectID;
  const spotlightMatches = createMemo(() => {
    const [raw, q] = [text(), text().trim()];
    return raw.includes("\n") || q.length < 2 || q.length > 80
      ? []
      : searchTickets(props.tickets, q, { limit: 4 });
  });

  return (
    <div class="home-brain-dump-shell pointer-events-auto flex w-full min-w-0 flex-col items-center gap-2">
      <Show when={spotlightMatches().length > 0}>
        <section
          class="home-dump-spotlight flex w-full items-center gap-2 overflow-x-auto rounded-md border border-glass-border bg-window px-2.5 py-1.5 shadow-float [backdrop-filter:var(--backdrop-window)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          aria-label={t("desktop.matchingTicketsAria")}
        >
          <span class="flex-none font-sans text-xs font-semibold leading-none tracking-[0.04em] text-ink-faint uppercase">
            {t("desktop.jumpTo")}
          </span>
          <div class="inline-flex min-w-0 items-center gap-1.5">
            <For each={spotlightMatches()} keyed={(tk) => tk.id}>
              {(ticket) => (
                <button
                  type="button"
                  class="home-dump-spotlight-chip glass-lift inline-flex h-[26px] min-h-[26px] max-w-[240px] cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-glass-subtle px-2 text-xs text-ink shadow-none hover:border-line-accent hover:bg-river-soft"
                  title={t("desktop.openTicketWithTitle", {
                    ref: ticketReference(ticket().id),
                    title: ticket().title,
                  })}
                  onClick={(e) => {
                    resetInput();
                    props.onOpenTicket(ticket().id, e.altKey);
                  }}
                >
                  <span class="flex-none font-mono font-semibold text-river-deep">
                    {ticketReference(ticket().id)}
                  </span>
                  <span class="truncate">{ticket().title}</span>
                </button>
              )}
            </For>
          </div>
        </section>
      </Show>

      <Show when={interim()}>
        {(live) => (
          <div
            class="glass-chrome max-w-full rounded-pill px-3 py-1 text-xs text-ink-muted"
            aria-live="polite"
          >
            <span>{live()}</span>
          </div>
        )}
      </Show>

      <UnifiedChatComposer
        layout="home"
        formClass="home-brain-dump group/dump flex min-h-12 w-full flex-col rounded-xl border border-glass-border-strong bg-chrome [background-image:var(--glass-sheen)] px-2 py-1.5 text-ink shadow-window [backdrop-filter:var(--backdrop-popover)] transition-[border-color,box-shadow,background-color,border-radius] duration-150 ease-standard focus-within:border-line-accent focus-within:bg-chrome-hover focus-within:shadow-[var(--shadow-window),var(--shadow-selection-ring)] data-[listening=true]:border-danger data-[multiline=true]:rounded-lg data-[multiline=true]:px-2.5 data-[multiline=true]:py-2 has-[.attachment-file]:rounded-lg has-[.attachment-file]:px-2.5 has-[.attachment-file]:py-2"
        formAriaLabel={t("desktop.askOrchestratorAria")}
        dataListening={listening()}
        dataMultiline={multiline()}
        textareaName="brain-dump"
        ariaLabel={t("desktop.askOrchestratorAria")}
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
        textareaRef={(el) => {
          textareaRef = el;
        }}
        attachments={{ scopeKey: `home-dump:${props.projectID ?? "none"}`, privacy: "personal" }}
        voiceContextHint={
          props.projectName
            ? t("voice.contextHintProject", { project: props.projectName })
            : t("voice.contextHintDefault")
        }
        onTranscript={(tr) => {
          setInterim("");
          dictateIntoTextarea(textareaRef, tr, {
            fallback: text(),
            onValue: (next) => {
              setText(next);
              syncHeight();
            },
          });
        }}
        onInterim={setInterim}
        onListeningChange={(active) => {
          setListening(active);
          if (typeof requestAnimationFrame === "function")
            requestAnimationFrame(() => syncHeight());
          else syncHeight();
        }}
        onSubmit={async (e) => {
          e.preventDefault();
          const message = (textareaRef?.value ?? text()).trim();
          if (!message || isBusy()) return;
          setSubmitting(true);
          try {
            resetInput();
            await props.onAskOrchestrator(message);
          } finally {
            setSubmitting(false);
          }
        }}
        submit={{
          disabled: isBusy() || !text().trim(),
          ariaLabel: t("desktop.sendToOrchestratorAria"),
          title: t("desktop.sendEnterTitle"),
          class:
            "home-dump-send glass-lift inline-grid size-[34px] min-h-[34px] min-w-[34px] flex-none cursor-pointer place-items-center rounded-full border border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] bg-river-deep [background-image:var(--material-primary-sheen)] p-0 text-ink-inverse shadow-primary hover:not-disabled:[background-image:var(--material-primary-sheen-hover)] disabled:cursor-default disabled:opacity-35 [&_svg]:size-4",
        }}
      />

      <Show when={props.changes?.length}>
        <RunningTasksFooter
          projectID={props.projectID}
          changes={props.changes ?? []}
          tickets={props.tickets}
          variant="home"
          onOpenThread={(id) => (props.onOpenThread ?? props.onOpenTicket)(id)}
        />
      </Show>
    </div>
  );
}
