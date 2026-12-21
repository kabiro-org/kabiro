import { useShortcut } from "@ui-sdk/solid/shortcuts";
import { createSignal, Show } from "solid-js";
import { VoiceInputButton } from "../../integrations/voice/voice-input";
import { ticketReference } from "../../planning/projects/contracts";
import { TicketBoardContents } from "../../planning/tickets/ticket-board";
import { t } from "../i18n/client";
import { Button } from "../ui/button";
import { hasOpenDialog, resizeComposer } from "../ui/client";
import { Icon } from "../ui/icon";
import { DesktopEmpty } from "../ui/workspace-chrome";
import { ChatInput, dictateIntoTextarea } from "./chat-primitives";
import { useDesktopShell } from "./desktop-space-state";
import { writeDockDragPayload } from "./top-dock";

const HOME_TEXTAREA_CLASS =
  "block h-9 max-h-[200px] min-h-9 w-full resize-none overflow-hidden border-0 bg-transparent px-0 py-2 font-sans text-md leading-[1.45] font-normal text-ink shadow-none outline-none placeholder:text-ink-faint focus-visible:outline-none";

export function ProjectBoard(props: { visible?: boolean }) {
  const shell = useDesktopShell();
  const {
    store,
    setStore,
    selectedProjectID,
    selectedTicketID,
    planning,
    board,
    projectSetup,
    windowState,
    pending,
    routeProjectID,
    inbox,
    nav,
    commands: { project, space, conversation },
  } = shell;

  const isVisible = () =>
    props.visible !== undefined ? props.visible : !windowState.workspaceVisible();

  useShortcut("n", () => project.openTicketDraft(), {
    allowInInput: false,
    when: () =>
      isVisible() &&
      Boolean(board.selectedProject()) &&
      windowState.activeMenu() === "none" &&
      !hasOpenDialog(),
  });

  return (
    <section
      class="kanban-desktop @container/board relative flex min-h-0 min-w-0 flex-1 flex-col border-0 bg-transparent shadow-none transition-[opacity,filter] duration-[var(--duration-normal)] ease-standard focus:outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus [&[hidden]]:hidden [&.obscured]:opacity-55 [&.obscured]:[filter:saturate(0.7)_blur(1px)]"
      aria-label={t("desktop.ticketBoardAria")}
      tabindex="-1"
      hidden={!isVisible()}
      inert={!isVisible()}
    >
      <Show
        when={board.selectedProject()}
        fallback={
          planning.projectsQuery.loading() || routeProjectID() ? null : (
            <DesktopEmpty
              hasProjects={(planning.projects()?.length ?? 0) > 0}
              onChoose={() => windowState.setActiveMenu("project-menu")}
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
              <span aria-hidden="true">·</span>
              <button
                type="button"
                class="home-history-return cursor-pointer border-0 bg-transparent p-0 font-semibold text-river-deep shadow-none"
                onClick={() => {
                  setStore((s) => {
                    s.boardHistoryOpen = false;
                  });
                }}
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
          selectedTicketID={selectedTicketID()}
          stage={board.lane}
          status={board.boardStatus}
          blockers={board.blockersFor}
          reference={ticketReference}
          onSelect={nav.selectTicket}
          onCreateTicket={() => project.openTicketDraft()}
          needsYouItems={inbox
            .allNeedsYou()
            .filter((i) => !selectedProjectID() || i.projectId === selectedProjectID())}
          onOpenInboxItem={(item, beside) => void inbox.open(item, beside)}
          onCardDragStart={(e, ticket) =>
            writeDockDragPayload(e, { kind: "ticket", ticketID: ticket.id })
          }
          epicID={planning.selectedEpicID()}
          onEpic={planning.setSelectedEpicID}
          onSaveEpic={project.saveEpic}
          canCreateEpic={false}
          ticketsIncomplete={
            planning.boardQuery.loading() ||
            (planning.tickets()?.length ?? 0) > planning.ticketLimit() ||
            (planning.history()?.length ?? 0) > planning.historyLimit()
          }
          loadingMore={planning.boardQuery.loading()}
          onLoadMore={() => {
            planning.setTicketLimit((l) => l + 200);
            planning.setHistoryLimit((l) => l + 50);
          }}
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
              projectID={selectedProjectID()}
              projectName={board.selectedProject()?.name}
              busy={pending()}
              onAskOrchestrator={async (message) => {
                if (!selectedProjectID() || !message.trim()) return;
                await space.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
                await conversation.sendProjectMessage(message.trim());
              }}
            />
          </div>
        </Show>

        <Show when={board.boardHasMore()}>
          <div
            class={`home-board-more flex justify-center pt-2 ${!windowState.agentOpen() && !windowState.workspaceVisible() ? "pb-24" : "pb-4"}`}
          >
            <Button
              variant="quiet"
              size="md"
              class="home-board-more-button"
              disabled={Boolean(board.boardPageLoading())}
              onClick={() =>
                store.boardHistoryOpen
                  ? planning.setHistoryLimit((l) => l + 50)
                  : planning.setTicketLimit((l) => l + 200)
              }
            >
              {board.boardPageLabel()}
            </Button>
          </div>
        </Show>
      </Show>
    </section>
  );
}

function HomeBrainDump(props: {
  projectID: string | undefined;
  projectName: string | undefined;
  busy: boolean;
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

  return (
    <div class="home-brain-dump-shell pointer-events-auto flex w-full min-w-0 flex-col items-center gap-2">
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
      <form
        class="home-brain-dump group/dump flex min-h-12 w-full flex-col rounded-xl border border-glass-border-strong bg-chrome [background-image:var(--glass-sheen)] px-2 py-1.5 text-ink shadow-window [backdrop-filter:var(--backdrop-popover)] transition-[border-color,box-shadow,background-color,border-radius] duration-150 ease-standard focus-within:border-line-accent focus-within:bg-chrome-hover focus-within:shadow-[var(--shadow-window),var(--shadow-selection-ring)] data-[listening=true]:border-danger data-[multiline=true]:rounded-lg data-[multiline=true]:px-2.5 data-[multiline=true]:py-2 has-[.attachment-file]:rounded-lg has-[.attachment-file]:px-2.5 has-[.attachment-file]:py-2"
        aria-label={t("desktop.askOrchestratorAria")}
        data-listening={String(listening())}
        data-multiline={String(multiline())}
        onSubmit={async (e) => {
          e.preventDefault();
          const message = text().trim();
          if (!message || isBusy()) return;
          setSubmitting(true);
          try {
            resetInput();
            await props.onAskOrchestrator(message);
          } finally {
            setSubmitting(false);
          }
        }}
        onReset={() => queueMicrotask(() => textareaRef && resizeComposer(textareaRef))}
      >
        <div class="home-brain-dump-main flex w-full min-w-0 items-center gap-1.5 group-data-[multiline=true]/dump:items-end group-has-[.attachment-file]/dump:items-end [&>.attachment-composer]:block [&>.attachment-composer]:min-w-0 [&>.attachment-composer]:flex-1">
          <ChatInput
            name="brain-dump"
            replaceClass
            class={HOME_TEXTAREA_CLASS}
            ariaLabel={t("desktop.askOrchestratorAria")}
            placeholder={
              props.projectName
                ? t("desktop.askProjectPlaceholder", { project: props.projectName })
                : t("desktop.askOrchestratorPlaceholder")
            }
            disabled={isBusy()}
            autoResize={false}
            mentions={false}
            value={text()}
            onValueChange={(next) => {
              setText(next);
              syncHeight();
            }}
            ref={(el) => {
              textareaRef = el;
            }}
            attachments={{
              scopeKey: `home-dump:${props.projectID ?? "none"}`,
              privacy: "personal",
            }}
          />
          <div class="composer-actions flex flex-none items-center gap-1.5">
            <VoiceInputButton
              compact
              disabled={isBusy()}
              contextHint={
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
              onStateChange={(active) => {
                setListening(active);
                if (typeof requestAnimationFrame === "function")
                  requestAnimationFrame(() => syncHeight());
                else syncHeight();
              }}
            />
            <button
              type="submit"
              class="home-dump-send glass-lift inline-grid size-[34px] min-h-[34px] min-w-[34px] flex-none cursor-pointer place-items-center rounded-full border border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] bg-river-deep [background-image:var(--material-primary-sheen)] p-0 text-ink-inverse shadow-primary hover:not-disabled:[background-image:var(--material-primary-sheen-hover)] disabled:cursor-default disabled:opacity-35 [&_svg]:size-4"
              aria-label={t("desktop.sendToOrchestratorAria")}
              title={t("desktop.sendEnterTitle")}
              disabled={isBusy() || !text().trim()}
            >
              <Icon name="send" />
              <span class="sr-only">{t("desktop.sendToOrchestratorAria")}</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
