import { createEffect, createSignal, For, Show } from "solid-js";
import { type BoardStage, boardStages } from "#domain/interface/ticket-board";
import type { PrerequisiteView } from "#domain/ticket/dependency";
import { epicFamilyIds } from "#domain/ticket/epic";
import type { Ticket } from "../change/contracts";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import type { InboxItem } from "../inbox/contracts";
import type { Epic } from "../projects/contracts";
import { Dialog, DialogBackdrop, DialogContent } from "../ui/dialog";
import { Input } from "../ui/input";
import type { EpicEdit } from "./epic-controls";
import { EpicFolderCard, TicketBoardCard } from "./ticket-board-cards";

function EpicProgressSummary(props: {
  members: readonly Ticket[];
  ticketsIncomplete?: boolean | undefined;
}) {
  const doneCount = () => props.members.filter((ticket) => ticket.state === "done").length;
  const cancelledCount = () =>
    props.members.filter((ticket) => ticket.state === "cancelled").length;
  return (
    <span class="epic-progress text-xs text-ink-muted">
      {props.ticketsIncomplete
        ? t("tickets.epicProgressDoneLoaded", {
            done: doneCount(),
            total: props.members.length,
          })
        : t("tickets.epicProgressDone", {
            done: doneCount(),
            total: props.members.length,
          })}
      <Show when={cancelledCount() > 0}>
        {" · "}
        {t("tickets.epicProgressCancelled", { count: cancelledCount() })}
      </Show>
    </span>
  );
}

export function EpicFolderDialog(props: {
  selected: Epic | undefined;
  epics: readonly Epic[];
  members: readonly Ticket[];
  pending: boolean;
  selectedTicketID: string | undefined;
  draggingTicketID: string | undefined;
  impactedTicketIDs: ReadonlySet<string>;
  exitingTicketIDs?: ReadonlySet<string> | undefined;
  needsYouByTicketID: ReadonlyMap<string, InboxItem>;
  ticketsIncomplete?: boolean | undefined;
  loadingMore?: boolean | undefined;
  stage: (ticket: Ticket) => BoardStage | "history";
  status: (ticket: Ticket) => string;
  blockers: (ticketID: string) => readonly PrerequisiteView[];
  reference: (ticketID: string) => string;
  onSelectTicket: (ticketID: string) => void;
  onOpenInboxItem?: ((item: InboxItem, beside?: boolean) => void) | undefined;
  onCardContextMenu?: ((event: MouseEvent, ticket: Ticket) => void) | undefined;
  onCardDragStart?: ((event: DragEvent, ticket: Ticket) => void) | undefined;
  onDragStartState: (ticketID: string) => void;
  onDragEndState: () => void;
  onOpenEpic: (id: string, element: HTMLElement) => void;
  onSelectEpic: (id: string) => void;
  onClose: () => void;
  onEditEpic: () => void;
  onSelectedEpicChanged: () => void;
  onSaveEpic: (input: EpicEdit, current?: Epic) => Promise<boolean>;
  onLoadMore?: (() => void) | undefined;
  boardElement: () => HTMLDivElement | undefined;
  consumeOpener: () => { element: HTMLElement | undefined; epicID: string };
  ensureOpener: (id: string) => void;
}) {
  const [editingTitle, setEditingTitle] = createSignal(false);
  const [titleDraft, setTitleDraft] = createSignal("");
  let dialogContent: HTMLDivElement | undefined;
  let titleInput: HTMLInputElement | undefined;
  let savingTitle = false;
  let cancellingTitle = false;

  const startTitleEdit = (current: Epic) => {
    if (props.pending) return;
    cancellingTitle = false;
    savingTitle = false;
    setTitleDraft(current.title);
    setEditingTitle(true);
    queueMicrotask(() => {
      titleInput?.focus({ preventScroll: true });
      titleInput?.select();
    });
  };

  const cancelTitleEdit = () => {
    cancellingTitle = true;
    setEditingTitle(false);
  };

  const commitTitleEdit = async (current: Epic) => {
    if (cancellingTitle || savingTitle || !editingTitle()) return;
    const nextTitle = titleDraft().trim();
    setEditingTitle(false);
    if (!nextTitle || nextTitle === current.title) return;
    savingTitle = true;
    try {
      await props.onSaveEpic(
        {
          title: nextTitle,
          description: current.description,
          parentId: current.parentId,
        },
        current,
      );
    } finally {
      savingTitle = false;
    }
  };

  createEffect(
    () => props.selected?.id,
    (id) => {
      props.onSelectedEpicChanged();
      setEditingTitle(false);
      if (id) {
        props.ensureOpener(id);
        queueMicrotask(() => {
          if (props.selected?.id !== id || !dialogContent) return;
          dialogContent.scrollTop = 0;
          (
            dialogContent.querySelector<HTMLElement>(".epic-folder-content button") ??
            dialogContent.querySelector<HTMLElement>(".epic-folder-actions button:last-child")
          )?.focus({ preventScroll: true });
        });
      } else {
        const { element, epicID } = props.consumeOpener();
        const target = element?.isConnected
          ? element
          : props
              .boardElement()
              ?.querySelector<HTMLButtonElement>(`[data-epic-id="${CSS.escape(epicID)}"]`);
        target?.focus({ preventScroll: true });
      }
    },
  );

  return (
    <Dialog
      open={Boolean(props.selected)}
      dismissible={!editingTitle()}
      onDismissAttempt={(details) => {
        if (editingTitle() && details.reason === "escape-key") {
          cancelTitleEdit();
        }
      }}
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogBackdrop />
      <DialogContent
        ref={dialogContent}
        class="epic-folder glass-window box-border max-h-[min(80vh,720px)] w-[min(920px,calc(100vw-48px))] overflow-auto overscroll-contain rounded-xl p-6 max-[760px]:max-h-[calc(100dvh-var(--space-4))] max-[760px]:w-[calc(100vw-var(--space-4))] max-[760px]:p-4 [&_.ticket-card-body:focus-visible]:outline-none [&_.ticket-card:has(.ticket-card-body:focus-visible)]:outline-2 [&_.ticket-card:has(.ticket-card-body:focus-visible)]:outline-offset-2 [&_.ticket-card:has(.ticket-card-body:focus-visible)]:outline-focus"
        aria-labelledby="epic-folder-title"
        finalFocus="none"
      >
        <Show when={props.selected}>
          {(epic) => (
            <>
              <header class="epic-folder-heading flex flex-col items-start gap-1.5">
                <Show when={props.epics.find((parent) => parent.id === epic().parentId)}>
                  {(parent) => (
                    <div class="epic-folder-parent min-w-0 pointer-coarse:[&>button]:min-h-[44px] pointer-coarse:[&>button]:min-w-[44px] [&_.workspace-action]:max-w-full [&_.workspace-action]:text-left [&_.workspace-action]:whitespace-normal [&_.workspace-action]:[overflow-wrap:anywhere]">
                      <button
                        type="button"
                        class="epic-folder-breadcrumb inline-flex min-h-[24px] max-w-full items-center gap-1 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_72%,transparent)] px-2.5 py-0.5 text-left font-sans text-xs font-medium leading-[1.2] text-ink-muted transition-[background,color,border-color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-line-default hover:not-disabled:bg-card-hover hover:not-disabled:text-ink"
                        onClick={() => props.onSelectEpic(parent().id)}
                      >
                        <span aria-hidden="true">↑</span>
                        <span>{parent().title}</span>
                      </button>
                    </div>
                  )}
                </Show>
                <div class="epic-folder-title-row flex w-full flex-wrap items-start gap-2.5">
                  <div class="epic-folder-title min-w-0 max-w-full flex-[0_1_auto] text-left">
                    <Show
                      when={editingTitle()}
                      fallback={
                        <h2
                          id="epic-folder-title"
                          class="m-0 mb-0.5 text-xl font-semibold leading-[1.25] [overflow-wrap:anywhere]"
                        >
                          <button
                            type="button"
                            class="epic-folder-title-button -mx-1.5 -my-1 inline-block min-h-0 max-w-full cursor-text rounded-xs border border-transparent bg-transparent px-1.5 py-1 text-left [font:inherit] leading-[inherit] text-inherit [overflow-wrap:anywhere] transition-[background,border-color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-line-subtle hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)]"
                            title={t("tickets.epicRenameHint")}
                            disabled={props.pending}
                            onClick={() => startTitleEdit(epic())}
                          >
                            {epic().title}
                          </button>
                        </h2>
                      }
                    >
                      <h2
                        id="epic-folder-title"
                        class="epic-folder-title-editing m-0 mb-0.5 min-w-[min(360px,100%)] text-xl font-semibold leading-[1.25] [overflow-wrap:anywhere]"
                      >
                        <span class="sr-only">{epic().title}</span>
                        <Input
                          ref={titleInput}
                          type="text"
                          class="epic-folder-title-input min-h-[34px] w-full rounded-xs border border-line-accent bg-document px-2 py-1 font-sans text-xl font-semibold leading-[1.25] text-ink shadow-focus"
                          aria-label={t("tickets.epicTitleLabel")}
                          value={titleDraft()}
                          onValueChange={setTitleDraft}
                          onBlur={() => void commitTitleEdit(epic())}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" && !event.isComposing) {
                              event.preventDefault();
                              void commitTitleEdit(epic());
                              return;
                            }
                            if (event.key === "Escape") {
                              event.preventDefault();
                              event.stopPropagation();
                              cancelTitleEdit();
                            }
                          }}
                        />
                      </h2>
                    </Show>
                    <EpicProgressSummary
                      members={props.members}
                      ticketsIncomplete={props.ticketsIncomplete}
                    />
                  </div>
                  <div class="epic-folder-actions inline-flex flex-none items-center gap-1.5 pt-0.5 pointer-coarse:[&>button]:min-h-[44px] pointer-coarse:[&>button]:min-w-[44px]">
                    <Show when={props.ticketsIncomplete && props.onLoadMore}>
                      <button
                        type="button"
                        class="workspace-action"
                        disabled={props.pending || props.loadingMore}
                        onClick={() => props.onLoadMore?.()}
                      >
                        {props.loadingMore
                          ? t("tickets.boardLoadingTickets")
                          : t("tickets.boardShowMoreTickets")}
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="workspace-action epic-folder-edit h-[30px] min-h-[30px] rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] px-2.5 text-xs font-medium text-ink-muted hover:not-disabled:border-line-default hover:not-disabled:bg-card-hover hover:not-disabled:text-ink"
                      aria-label={t("tickets.epicEditorEditTitle")}
                      disabled={props.pending}
                      onClick={() => props.onEditEpic()}
                    >
                      {t("common.edit")}
                    </button>
                    <button
                      type="button"
                      class="bare-icon epic-folder-close inline-grid size-[30px] min-h-[30px] min-w-[30px] place-items-center rounded-full border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_5%,transparent)] p-0 text-ink-muted hover:not-disabled:border-line-default hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_10%,transparent)] hover:not-disabled:text-ink"
                      aria-label={t("tickets.epicCloseAria")}
                      title={t("tickets.epicCloseAria")}
                      onClick={() => props.onClose()}
                    >
                      <Icon name="close" />
                    </button>
                  </div>
                </div>
              </header>
              <Show when={epic().description}>
                <p class="epic-folder-description mt-2 mb-0 max-w-[65ch] text-left text-sm leading-[var(--leading-body)] text-ink-muted [overflow-wrap:anywhere]">
                  {epic().description}
                </p>
              </Show>
              <div class="epic-folder-content epic-folder-grid mt-4 flex flex-wrap justify-center gap-3 [&>.epic-stack]:m-0 [&>.epic-stack]:min-w-0 [&>.epic-stack]:flex-[0_1_17rem] [&>.epic-stack]:content-start [&>.ticket-card]:m-0 [&>.ticket-card]:min-w-0 [&>.ticket-card]:flex-[0_1_17rem] [&>.ticket-card]:content-start [&_.epic-stack-open]:[overflow-wrap:anywhere] [&_.ticket-card-body]:[overflow-wrap:anywhere]">
                <For
                  each={props.epics.filter((child) => child.parentId === epic().id)}
                  keyed={(child) => child.id}
                >
                  {(child) => (
                    <EpicFolderCard
                      epic={child()}
                      tickets={props.members.filter(
                        (ticket) =>
                          ticket.epicId &&
                          epicFamilyIds(props.epics, child().id).has(ticket.epicId),
                      )}
                      ticketsIncomplete={props.ticketsIncomplete}
                      onOpen={props.onOpenEpic}
                    />
                  )}
                </For>
                <For
                  each={[...boardStages.map((stage) => stage.id), "history"].flatMap((stage) =>
                    props.members.filter(
                      (ticket) => ticket.epicId === epic().id && props.stage(ticket) === stage,
                    ),
                  )}
                  keyed={(ticket) => ticket.id}
                >
                  {(ticket) => (
                    <TicketBoardCard
                      ticket={ticket()}
                      showStatus
                      pending={props.pending}
                      selected={props.selectedTicketID === ticket().id}
                      dragging={props.draggingTicketID === ticket().id}
                      impacted={props.impactedTicketIDs.has(ticket().id)}
                      exiting={Boolean(props.exitingTicketIDs?.has(ticket().id))}
                      attentionItem={props.needsYouByTicketID.get(ticket().id)}
                      reference={props.reference}
                      status={props.status}
                      blockers={props.blockers}
                      onCloseEpic={props.onClose}
                      onSelect={props.onSelectTicket}
                      onOpenInboxItem={props.onOpenInboxItem}
                      onCardDragStart={props.onCardDragStart}
                      onDragStartState={props.onDragStartState}
                      onDragEndState={props.onDragEndState}
                      onCardContextMenu={props.onCardContextMenu}
                    />
                  )}
                </For>
                <Show
                  when={
                    !props.members.length &&
                    !props.epics.some((child) => child.parentId === epic().id)
                  }
                >
                  <p class="epic-folder-empty m-0 text-center text-sm leading-[var(--leading-body)] text-ink-muted [overflow-wrap:anywhere]">
                    {props.ticketsIncomplete
                      ? t("tickets.epicEmptyLoaded")
                      : t("tickets.epicEmpty")}
                  </p>
                </Show>
              </div>
            </>
          )}
        </Show>
      </DialogContent>
    </Dialog>
  );
}
