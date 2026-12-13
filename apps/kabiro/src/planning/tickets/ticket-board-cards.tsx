import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import {
  BOARD_STATUS_LABELS,
  type BoardStage,
  boardStages,
  type TicketBoardStatusCode,
} from "#domain/interface";
import { epicFamilyIds, type PrerequisiteView } from "#domain/ticket";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Dialog, DialogBackdrop, DialogContent } from "../../app/ui/dialog";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import type { Ticket } from "../../coding/change/contracts";
import type { InboxItem } from "../inbox/contracts";
import type { Epic } from "../projects/contracts";
import type { EpicEdit } from "./epic-controls";

const TICKET_CARD_BASE_CLASS = [
  "ticket-card glass-card m-0 mb-2 grid w-full gap-1.5 px-3 py-2.5 text-left text-ink",
  "transition-[translate,scale,color,border-color,background,box-shadow,opacity]",
  "duration-[var(--duration-fast)] ease-standard",
  "hover:border-line-accent hover:bg-card-hover hover:shadow-card-hover",
  "focus-within:border-line-accent focus-within:bg-card-hover focus-within:shadow-card-hover",
  "data-[dragging=true]:scale-[0.985] data-[dragging=true]:opacity-55",
  "data-[needs-you=true]:border-[color-mix(in_srgb,var(--color-warning)_44%,var(--glass-border))]",
  "data-[needs-you=true]:[box-shadow:var(--shadow-card),0_0_0_1px_color-mix(in_srgb,var(--color-warning)_18%,transparent)]",
  "data-[needs-you=true]:hover:border-[color-mix(in_srgb,var(--color-warning)_56%,var(--line-accent))]",
  "data-[needs-you=true]:hover:[box-shadow:var(--shadow-card-hover),0_0_0_2px_color-mix(in_srgb,var(--color-warning)_22%,transparent)]",
  "data-[needs-you=true]:focus-within:border-[color-mix(in_srgb,var(--color-warning)_56%,var(--line-accent))]",
  "data-[needs-you=true]:focus-within:[box-shadow:var(--shadow-card-hover),0_0_0_2px_color-mix(in_srgb,var(--color-warning)_22%,transparent)]",
  "has-[.ticket-card-body:focus-visible]:border-focus",
  "has-[.ticket-card-body:focus-visible]:[box-shadow:0_0_0_2px_color-mix(in_srgb,var(--color-focus)_36%,transparent),0_6px_18px_rgb(20_26_22/14%)]",
].join(" ");

const TICKET_CARD_SELECTED_CLASS =
  " selected border-line-accent bg-card-hover shadow-card-hover data-[needs-you=true]:border-[color-mix(in_srgb,var(--color-warning)_56%,var(--line-accent))] data-[needs-you=true]:[box-shadow:var(--shadow-card-hover),0_0_0_2px_color-mix(in_srgb,var(--color-warning)_22%,transparent)]";

const DEFAULT_HIDDEN_STATUSES = new Set(["Idea", "Requirements", "Implementation"]);

export function TicketBoardCard(props: {
  ticket: Ticket;
  showStatus?: boolean;
  pending: boolean;
  selected: boolean;
  dragging: boolean;
  impacted: boolean;
  exiting: boolean;
  attentionItem: InboxItem | undefined;
  reference: (ticketID: string) => string;
  status: (ticket: Ticket) => string;
  blockers: (ticketID: string) => readonly PrerequisiteView[];
  onCloseEpic: () => void;
  onSelect: (ticketID: string) => void;
  onOpenInboxItem?: ((item: InboxItem, beside?: boolean) => void) | undefined;
  onCardDragStart?: ((event: DragEvent, ticket: Ticket) => void) | undefined;
  onDragStartState: (ticketID: string) => void;
  onDragEndState: () => void;
  onCardContextMenu?: ((event: MouseEvent, ticket: Ticket) => void) | undefined;
}) {
  const openCard = () => {
    props.onCloseEpic();
    const attention = props.attentionItem;
    if (attention && props.onOpenInboxItem) {
      props.onOpenInboxItem(attention);
      return;
    }
    props.onSelect(props.ticket.id);
  };

  return (
    <article
      class={`${TICKET_CARD_BASE_CLASS}${props.selected ? TICKET_CARD_SELECTED_CLASS : ""}`}
      data-ticket-id={props.ticket.id}
      data-needs-you={props.attentionItem ? "true" : undefined}
      data-dragging={props.dragging ? "true" : undefined}
      data-impact={props.impacted ? "accent" : undefined}
      data-exiting={props.exiting ? "true" : undefined}
      draggable={props.onCardDragStart ? "true" : "false"}
      onDragStart={(event) => {
        props.onDragStartState(props.ticket.id);
        props.onCardDragStart?.(event, props.ticket);
      }}
      onDragEnd={() => {
        props.onDragEndState();
      }}
      onContextMenu={(event) => props.onCardContextMenu?.(event, props.ticket)}
    >
      <button
        type="button"
        class="ticket-card-body grid w-full min-w-0 gap-1 border-0 bg-transparent p-0 text-left text-inherit [overflow-wrap:anywhere] hover:not-disabled:bg-transparent focus-visible:outline-none"
        disabled={props.pending}
        onClick={openCard}
      >
        <div class="ticket-card-meta flex min-w-0 items-center justify-between gap-1.5">
          <small class="font-mono text-xs font-normal text-ink-muted">
            {props.reference(props.ticket.id)}
          </small>
          <Show when={props.attentionItem}>
            {(item) => (
              <span class="ticket-needs-you-badge inline-flex flex-none items-center gap-1 whitespace-nowrap rounded-pill border border-[color-mix(in_srgb,var(--color-warning)_28%,transparent)] bg-warning-soft px-1.5 py-0.5 font-sans text-xs font-semibold leading-[1.2] text-warning">
                <span
                  class="ticket-needs-you-dot size-1.5 flex-none rounded-full bg-[color-mix(in_srgb,var(--color-warning)_58%,#e59a2e)] [box-shadow:0_0_0_2px_color-mix(in_srgb,#e59a2e_24%,transparent)]"
                  aria-hidden="true"
                />
                <span class="ticket-needs-you-label font-[inherit] text-inherit">
                  {needsYouCta(item())}
                </span>
              </span>
            )}
          </Show>
        </div>
        <strong class="text-md font-medium leading-[var(--leading-label)]">
          {props.ticket.title}
        </strong>
        <Show when={props.showStatus || !DEFAULT_HIDDEN_STATUSES.has(props.status(props.ticket))}>
          <span class="font-mono text-xs font-normal text-ink-muted">
            {formatLocalizedBoardStatus(props.status(props.ticket))}
          </span>
        </Show>
      </button>
      <Show when={props.blockers(props.ticket.id).length}>
        <div class="ticket-card-blockers grid gap-1 border-t border-line-subtle pt-1.5 text-xs">
          <small class="font-mono text-xs font-normal text-ink-muted">
            {t("tickets.blockedBy")}
          </small>
          <For each={props.blockers(props.ticket.id)}>
            {(prerequisite) => (
              <button
                type="button"
                class="dependency-link min-h-0 min-w-0 border-0 bg-transparent p-0 text-left text-ink [overflow-wrap:anywhere] hover:bg-transparent hover:underline"
                disabled={props.pending}
                onClick={() => {
                  props.onCloseEpic();
                  props.onSelect(prerequisite.id);
                }}
              >
                {prerequisite.title}
              </button>
            )}
          </For>
        </div>
      </Show>
    </article>
  );
}

export function EpicFolderCard(props: {
  epic: { id: string; title: string };
  tickets: readonly Ticket[];
  ticketsIncomplete?: boolean | undefined;
  onOpen: (id: string, element: HTMLElement) => void;
}) {
  const countText = () =>
    props.ticketsIncomplete
      ? t("tickets.boardLoadedCount", { count: props.tickets.length })
      : String(props.tickets.length);

  return (
    <article class="epic-stack relative m-0 mb-2 rounded-md border border-[color-mix(in_srgb,var(--line-subtle)_90%,rgb(255_255_255/40%))] bg-card [background-image:var(--glass-sheen)] [backdrop-filter:var(--backdrop-card)] [box-shadow:0_4px_16px_rgb(20_26_22/10%),0_var(--space-1)_0_calc(-1*var(--space-0-5))_var(--material-chrome),inset_0_1px_rgb(255_255_255/72%)] focus-within:border-line-accent focus-within:bg-card-hover focus-within:shadow-card-hover has-[.epic-stack-open:hover]:border-line-accent has-[.epic-stack-open:hover]:bg-window has-[.epic-stack-open:hover]:[box-shadow:0_8px_22px_rgb(25_32_27/9%),0_var(--space-1)_0_calc(-1*var(--space-0-5))_var(--material-chrome),inset_0_1px_rgb(255_255_255/74%)]">
      <button
        type="button"
        class="epic-stack-open flex w-full items-start justify-between gap-2 rounded-[inherit] border-0 bg-transparent px-3 py-2 text-left text-sm text-inherit focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus [&>span]:flex-1 [&>svg]:size-4 [&>svg]:flex-none [&>svg]:fill-none [&>svg]:stroke-current [&>svg]:[stroke-width:1.5]"
        data-epic-id={props.epic.id}
        aria-label={
          props.tickets[0]
            ? t("tickets.boardOpenEpicPreviewAria", {
                title: props.epic.title,
                preview: props.tickets[0].title,
                count: countText(),
              })
            : t("tickets.boardOpenEpicAria", {
                title: props.epic.title,
                count: countText(),
              })
        }
        aria-haspopup="dialog"
        onClick={(event) => props.onOpen(props.epic.id, event.currentTarget)}
      >
        <Icon name="folder" />
        <span class="epic-stack-label grid min-w-0 gap-1 [overflow-wrap:anywhere]">
          <strong class="font-medium">{props.epic.title}</strong>{" "}
          <Show when={props.tickets[0]}>
            <span class="epic-stack-preview text-sm text-ink-muted">{props.tickets[0]?.title}</span>
          </Show>
        </span>{" "}
        <small class="text-xs text-ink-muted">{countText()}</small>
      </button>
    </article>
  );
}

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

  createChangeEffect(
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

export const BOARD_STAGE_KEYS: Readonly<Record<BoardStage, TranslationKey>> = {
  ideas: "common.ideas",
  requirements: "common.specs",
  implementation: "common.building",
  review: "common.review",
};

const BOARD_STATUS_CODE_KEYS: Readonly<Record<TicketBoardStatusCode, TranslationKey>> = {
  delivered: "common.published",
  cancelled: "common.cancelled",
  completed: "tickets.statusCompleted",
  delivering: "common.publishing",
  cancelling: "tickets.statusCancelling",
  "review-needs-attention": "tickets.statusReviewNeedsAttention",
  "preparing-review": "tickets.statusPreparingReview",
  "independent-review": "tickets.statusIndependentReview",
  "change-starting": "tickets.statusChangeStarting",
  "change-failed": "tickets.statusChangeFailed",
  "needs-attention": "common.actionNeeded",
  implementation: "common.building",
  "implementation-paused": "tickets.statusImplementationPaused",
  stopped: "common.stopped",
  verified: "tickets.statusVerified",
  "verification-failed": "tickets.statusVerificationFailed",
  "verification-running": "tickets.statusVerificationRunning",
  "verification-starting": "tickets.statusVerificationStarting",
  "verification-pending": "tickets.statusVerificationPending",
  requirements: "tickets.statusRequirements",
  idea: "tickets.statusIdea",
};

const LEGACY_BOARD_STATUS_KEYS: ReadonlyMap<string, TranslationKey> = new Map(
  (Object.entries(BOARD_STATUS_LABELS) as [TicketBoardStatusCode, string][]).map(
    ([code, label]) => [label, BOARD_STATUS_CODE_KEYS[code]],
  ),
);

export function formatLocalizedBoardStatus(status: string): string {
  const key =
    BOARD_STATUS_CODE_KEYS[status as TicketBoardStatusCode] ?? LEGACY_BOARD_STATUS_KEYS.get(status);
  return key ? t(key) : status;
}

function needsYouCta(item: InboxItem): string {
  if (item.target === "review" || item.target === "ticket") return t("common.ctaReview");
  if (item.target === "coding") return t("common.ctaCheckBuild");
  return t("common.ctaReply");
}

export function indexNeedsYouByTicketID(
  items: readonly InboxItem[] | undefined,
): Map<string, InboxItem> {
  const map = new Map<string, InboxItem>();
  for (const item of items ?? []) {
    if (!item.ticketId) continue;
    const existing = map.get(item.ticketId);
    // Prioritize review CTA for review items so cards in REVIEW show "Review →".
    if (!existing || (existing.target !== "review" && item.target === "review")) {
      map.set(item.ticketId, item);
    }
  }
  return map;
}

export function emptyRootEpics(epics: readonly Epic[], tickets: readonly Ticket[]): Epic[] {
  return epics.filter((epic) => {
    if (epic.parentId && epics.some((parent) => parent.id === epic.parentId)) return false;
    const ids = epicFamilyIds(epics, epic.id);
    return !tickets.some((ticket) => ticket.epicId && ids.has(ticket.epicId));
  });
}

export function sortStageTickets(
  tickets: readonly Ticket[],
  stageId: BoardStage,
  stageOf: (ticket: Ticket) => BoardStage | "history",
  attention: ReadonlyMap<string, InboxItem>,
): Ticket[] {
  const stageTickets = tickets.filter((ticket) => stageOf(ticket) === stageId);
  if (attention.size === 0) return stageTickets;
  return [...stageTickets].sort(
    (a, b) => Number(attention.has(b.id)) - Number(attention.has(a.id)),
  );
}

type StageEntry = readonly [string, BoardStage | "history"];

function seedKnownStages(
  knownStages: Map<string, BoardStage | "history">,
  entries: readonly StageEntry[],
): void {
  knownStages.clear();
  for (const [id, stage] of entries) knownStages.set(id, stage);
}

function isDisjointReplacement(
  knownStages: ReadonlyMap<string, BoardStage | "history">,
  entries: readonly StageEntry[],
): boolean {
  return (
    knownStages.size > 0 && entries.length > 1 && entries.every(([id]) => !knownStages.has(id))
  );
}

function diffStageEntries(
  knownStages: Map<string, BoardStage | "history">,
  entries: readonly StageEntry[],
  onImpact: (ticketID: string) => void,
): void {
  const nextIDs = new Set<string>();
  for (const [id, stage] of entries) {
    nextIDs.add(id);
    const previousStage = knownStages.get(id);
    if (previousStage === undefined || previousStage !== stage) onImpact(id);
    knownStages.set(id, stage);
  }
  for (const id of [...knownStages.keys()]) {
    if (!nextIDs.has(id)) knownStages.delete(id);
  }
}

export function createStageImpactTracker(options: {
  tickets: () => readonly Ticket[];
  stage: (ticket: Ticket) => BoardStage | "history";
  incomplete: () => boolean;
}) {
  const [impactedTicketIDs, setImpactedTicketIDs] = createSignal<ReadonlySet<string>>(new Set());
  let stagesHydrated = false;
  const knownStages = new Map<string, BoardStage | "history">();
  const impactTimers = new Map<string, ReturnType<typeof setTimeout>>();

  onCleanup(() => {
    for (const timer of impactTimers.values()) clearTimeout(timer);
    impactTimers.clear();
  });

  function clearImpact(ticketID: string) {
    impactTimers.delete(ticketID);
    setImpactedTicketIDs((previous) => {
      if (!previous.has(ticketID)) return previous;
      const next = new Set(previous);
      next.delete(ticketID);
      return next;
    });
  }

  function triggerCardImpact(ticketID: string) {
    const existingTimer = impactTimers.get(ticketID);
    if (existingTimer) clearTimeout(existingTimer);
    setImpactedTicketIDs((previous) =>
      previous.has(ticketID) ? previous : new Set([...previous, ticketID]),
    );
    impactTimers.set(
      ticketID,
      setTimeout(() => clearImpact(ticketID), 450),
    );
  }

  createChangeEffect(
    () =>
      ({
        entries: options.tickets().map((ticket) => [ticket.id, options.stage(ticket)] as const),
        incomplete: options.incomplete(),
      }) as const,
    ({ entries, incomplete }) => {
      if (!stagesHydrated) {
        if (entries.length === 0 && incomplete) return;
        seedKnownStages(knownStages, entries);
        stagesHydrated = true;
        return;
      }
      // Treat a full disjoint replacement (e.g. switching projects) as a fresh baseline.
      if (isDisjointReplacement(knownStages, entries)) {
        seedKnownStages(knownStages, entries);
        return;
      }
      diffStageEntries(knownStages, entries, triggerCardImpact);
    },
  );

  return impactedTicketIDs;
}

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

function isEditableEventTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element) return false;
  return EDITABLE_TAGS.has(element.tagName) || element.isContentEditable;
}

function isTriageKeyCandidate(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return false;
  return event.key === "j" || event.key === "k" || event.key === "Escape";
}

function nextCardIndex(key: "j" | "k", index: number, total: number): number {
  if (key === "j") return index < 0 ? 0 : (index + 1) % total;
  return index < 0 ? total - 1 : (index - 1 + total) % total;
}

function handleBoardTriageKeyDown(event: KeyboardEvent, board: HTMLDivElement | undefined): void {
  if (!isTriageKeyCandidate(event)) return;
  if (!board?.isConnected || board.offsetParent === null) return;
  if (document.querySelector('dialog[open], [role="dialog"], [role="menu"]')) return;
  if (isEditableEventTarget(event.target)) return;
  const cards = [...board.querySelectorAll<HTMLButtonElement>(".ticket-card-body:not(:disabled)")];
  if (cards.length === 0) return;
  const active = document.activeElement as HTMLButtonElement | null;
  const index = active ? cards.indexOf(active) : -1;
  if (event.key === "Escape") {
    if (index >= 0) {
      event.preventDefault();
      active?.blur();
    }
    return;
  }
  event.preventDefault();
  const nextCard = cards[nextCardIndex(event.key as "j" | "k", index, cards.length)];
  nextCard?.focus({ preventScroll: false });
  nextCard?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

export function createBoardKeyboardTriage(options: {
  historyOpen: () => boolean;
  board: () => HTMLDivElement | undefined;
}): void {
  // Linear keyboard triage: J/K step cleanly across visible board cards, Enter opens the focused card.
  createEffect(options.historyOpen, (historyOpen) => {
    if (historyOpen || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => handleBoardTriageKeyDown(event, options.board());
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });
}
