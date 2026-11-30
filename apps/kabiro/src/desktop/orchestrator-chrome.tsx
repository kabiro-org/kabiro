import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { Change, Ticket } from "../change/contracts";
import { formatPlural, t } from "../i18n/client";
import { Icon } from "../icon";
import type { InboxItem } from "../inbox/contracts";
import { ticketReference } from "../projects/ticket-content";
import type { AssistantPanelModel } from "./assistant-panel-model";

interface CompletedReceipt {
  readonly id: string;
  readonly ticketID?: string | undefined;
  readonly ref?: string | undefined;
  readonly label: string;
}

function naturalInboxBroadcastCopy(item: InboxItem, title: string): string {
  const ref = item.ticketId ? ` (${ticketReference(item.ticketId)})` : "";
  if (item.target === "review") {
    return t("desktop.broadcastReview", { title, ref });
  }
  if (item.target === "coding") {
    return t("desktop.broadcastCoding", { title, ref });
  }
  if (item.target === "conversation") {
    return t("desktop.broadcastConversation", { title, ref });
  }
  return t("desktop.broadcastDefault", { title, ref });
}

function inboxKindTag(item: InboxItem): string {
  if (item.target === "review") return t("desktop.statusReadyForReview");
  if (item.target === "coding") return t("desktop.inboxKindBuildNeedsYou");
  if (item.target === "conversation") return t("desktop.statusNeedsYourReply");
  return t("desktop.statusReadyForReview");
}

function isRunningChange(change: Change, projectID: string | undefined): boolean {
  if (!projectID || change.projectId !== projectID) return false;
  return (
    change.buildTurnState === "running" ||
    change.buildTurnState === "queued" ||
    change.state === "working" ||
    change.state === "verifying" ||
    change.state === "delivering"
  );
}

function buildStatusSummary(change: Change): string {
  if (change.state === "verifying") return t("desktop.verifyingBranch");
  if (change.state === "delivering") return t("desktop.deliveringChanges");
  if (change.buildTurnState === "queued") return t("desktop.queuedForCodingAgent");
  return t("desktop.codingAgentWorking");
}

/**
 * Calm in-panel Thread & Needs-You Switcher (DeepSeek Super-agent Router pattern):
 * 1 Main Orchestrator + automatic Ticket/Build Worker Threads. Zero freeform side-chats.
 */
const THREAD_ROW_CLASS =
  "chat-thread-row flex-auto flex items-center gap-2 min-w-0 py-1.5 px-2 border border-transparent rounded-popover-item bg-transparent text-ink text-left cursor-pointer transition-[background-color] duration-[var(--duration-fast)] ease-standard hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] data-[active=true]:bg-river-soft data-[active=true]:border-line-accent";

const THREAD_META_CLASS =
  "chat-thread-meta flex flex-col gap-0.5 min-w-0 flex-auto [&>strong]:flex [&>strong]:items-center [&>strong]:gap-1.5 [&>strong]:min-w-0 [&>strong]:text-sm [&>strong]:font-medium [&>strong>span:last-child]:overflow-hidden [&>strong>span:last-child]:text-ellipsis [&>strong>span:last-child]:whitespace-nowrap [&>small]:text-xs [&>small]:text-ink-faint [&>small]:overflow-hidden [&>small]:text-ellipsis [&>small]:whitespace-nowrap [&>small]:font-normal [&>small]:normal-case [&>small]:tracking-normal";

const THREAD_REF_CLASS =
  "chat-thread-ref flex-none font-mono text-[11px] font-semibold leading-none text-river-deep";

export function OrchestratorThreadSwitcher(props: {
  model: AssistantPanelModel;
  open: boolean;
  onClose: () => void;
}) {
  let panelRef: HTMLDivElement | undefined;
  let filterRef: HTMLInputElement | undefined;
  const [filterQuery, setFilterQuery] = createSignal("");
  // Linear stable-order principle: snapshot row order when opened so live background
  // sync never shifts items out from under the user's cursor while selecting.
  const [frozenTicketOrder, setFrozenTicketOrder] = createSignal<readonly string[]>([]);

  const runningBuilds = createMemo(() => {
    const projectID = props.model.selectedProjectID();
    const tickets = props.model.ticketList();
    return props.model
      .changes()
      .filter((change) => isRunningChange(change, projectID))
      .map((change) => ({
        change,
        ticket: tickets.find((candidate) => candidate.id === change.ticketId),
      }));
  });

  const allTicketThreads = createMemo<Ticket[]>(() => {
    const runningIDs = new Set(runningBuilds().map((entry) => entry.change.ticketId));
    const needsIDs = new Set(
      props.model
        .needsYouItems()
        .map((item) => item.ticketId)
        .filter((id): id is string => Boolean(id)),
    );
    const list = props.model
      .ticketList()
      .filter(
        (ticket) =>
          !ticket.trashedAt &&
          !ticket.convertedToEpicId &&
          ticket.state !== "done" &&
          ticket.state !== "cancelled" &&
          !runningIDs.has(ticket.id) &&
          !needsIDs.has(ticket.id),
      );
    const order = frozenTicketOrder();
    if (order.length === 0) return list.slice(0, 12);
    const rank = new Map(order.map((id, idx) => [id, idx]));
    return [...list].sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999)).slice(0, 12);
  });

  const showFilter = createMemo(
    () =>
      props.model.needsYouItems().length + runningBuilds().length + allTicketThreads().length > 4,
  );

  const normalizedFilter = () => filterQuery().trim().toLowerCase();

  const matchesFilter = (title: string, ticketID?: string | null) => {
    const needle = normalizedFilter();
    if (!needle) return true;
    const ref = ticketID ? ticketReference(ticketID).toLowerCase() : "";
    return title.toLowerCase().includes(needle) || ref.includes(needle);
  };

  const filteredReadyToReview = createMemo(() =>
    props.model
      .needsYouItems()
      .filter(
        (item) =>
          item.target === "review" && matchesFilter(item.ticketTitle || item.title, item.ticketId),
      )
      .slice(0, 6),
  );

  const filteredNeedsYou = createMemo(() =>
    props.model
      .needsYouItems()
      .filter(
        (item) =>
          item.target !== "review" && matchesFilter(item.ticketTitle || item.title, item.ticketId),
      )
      .slice(0, 6),
  );

  const filteredRunning = createMemo(() =>
    runningBuilds().filter((entry) =>
      matchesFilter(entry.ticket?.title ?? t("desktop.activeBuild"), entry.change.ticketId),
    ),
  );

  const ticketThreads = createMemo<Ticket[]>(() =>
    allTicketThreads()
      .filter((ticket) => matchesFilter(ticket.title, ticket.id))
      .slice(0, 8),
  );

  createEffect(
    () => props.open,
    (isOpen) => {
      if (!isOpen || typeof window === "undefined") {
        setFilterQuery("");
        setFrozenTicketOrder([]);
        return;
      }
      setFrozenTicketOrder(allTicketThreads().map((ticket) => ticket.id));
      queueMicrotask(() => {
        if (showFilter() && filterRef?.isConnected) {
          filterRef.focus({ preventScroll: true });
        } else {
          panelRef
            ?.querySelector<HTMLButtonElement>(".chat-thread-row")
            ?.focus({ preventScroll: true });
        }
      });
      const onPointerDown = (event: PointerEvent) => {
        const target = event.target as HTMLElement | null;
        if (
          target &&
          (panelRef?.contains(target) || target.closest(".chat-header-switcher-anchor"))
        )
          return;
        props.onClose();
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          const trigger = panelRef?.parentElement?.querySelector<HTMLButtonElement>(
            ".chat-header-switcher-trigger",
          );
          props.onClose();
          queueMicrotask(() => trigger?.focus({ preventScroll: true }));
          return;
        }
        if (!panelRef) return;
        const rows = [...panelRef.querySelectorAll<HTMLButtonElement>(".chat-thread-row")];
        if (rows.length === 0) return;
        const active = document.activeElement;
        if (active === filterRef) {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            rows[0]?.focus({ preventScroll: true });
          } else if (event.key === "Enter" && rows.length > 0) {
            event.preventDefault();
            rows[0]?.click();
          }
          return;
        }
        const index = rows.indexOf(active as HTMLButtonElement);
        if (index < 0) return;
        if (event.key === "ArrowDown") {
          event.preventDefault();
          rows[(index + 1) % rows.length]?.focus({ preventScroll: true });
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          if (index === 0 && filterRef?.isConnected) {
            filterRef.focus({ preventScroll: true });
          } else {
            rows[(index - 1 + rows.length) % rows.length]?.focus({ preventScroll: true });
          }
        } else if (event.key === "Home") {
          event.preventDefault();
          rows[0]?.focus({ preventScroll: true });
        } else if (event.key === "End") {
          event.preventDefault();
          rows.at(-1)?.focus({ preventScroll: true });
        }
      };
      document.addEventListener("pointerdown", onPointerDown, true);
      window.addEventListener("keydown", onKeyDown, true);
      return () => {
        document.removeEventListener("pointerdown", onPointerDown, true);
        window.removeEventListener("keydown", onKeyDown, true);
      };
    },
  );

  return (
    <Show when={props.open}>
      <div
        ref={panelRef}
        class="chat-thread-switcher glass-popover absolute top-[calc(100%+var(--space-1))] left-2 right-2 z-[var(--layer-menu)] flex flex-col gap-1.5 max-h-[min(65vh,420px)] overflow-y-auto shadow-window normal-case tracking-normal origin-top-left motion-reduce:animate-none"
        role="dialog"
        aria-label={t("desktop.threadsAndNotificationsAria")}
      >
        <Show when={showFilter()}>
          <div class="chat-thread-filter">
            <input
              ref={filterRef}
              type="search"
              class="w-full h-[30px] min-h-[30px] px-2.5 py-0 border border-line-subtle rounded-sm bg-input text-ink text-xs focus-visible:outline-2 focus-visible:outline-focus focus-visible:-outline-offset-1 focus-visible:border-line-accent"
              aria-label={t("desktop.filterThreadsAria")}
              placeholder={t("desktop.filterThreadsPlaceholder")}
              value={filterQuery()}
              onInput={(event) => setFilterQuery(event.currentTarget.value)}
            />
          </div>
        </Show>

        <Show when={!normalizedFilter() || "orchestrator".includes(normalizedFilter())}>
          <button
            type="button"
            class={`${THREAD_ROW_CLASS} is-main`}
            data-active={!props.model.assistantTicketID() ? "true" : "false"}
            onClick={() => {
              props.model.returnToOrchestrator();
              props.onClose();
            }}
          >
            <span
              class="chat-thread-icon inline-grid place-items-center flex-none text-river-deep [&_svg]:size-[14px]"
              aria-hidden="true"
            >
              <Icon name="agent" />
            </span>
            <span class={THREAD_META_CLASS}>
              <strong>{t("desktop.orchestrator")}</strong>
              <small>{props.model.selectedProject()?.name ?? t("desktop.projectAssistant")}</small>
            </span>
            <Show when={!props.model.assistantTicketID()}>
              <span
                class="chat-thread-check ms-auto text-river-deep [&_svg]:size-[14px]"
                aria-hidden="true"
              >
                <Icon name="check" />
              </span>
            </Show>
          </button>
        </Show>

        <Show when={filteredReadyToReview().length > 0}>
          <div class="chat-thread-group flex flex-col gap-0.5 pt-1 border-t border-line-subtle">
            <div class="chat-thread-group-label is-ready py-0.5 px-2 font-mono text-[10.5px] font-semibold leading-[1.2] tracking-[0.05em] uppercase text-success">
              {t("desktop.groupReadyToReview", { count: filteredReadyToReview().length })}
            </div>
            <For each={filteredReadyToReview()} keyed={(item) => item.id}>
              {(item) => {
                const refCode = () => {
                  const id = item().ticketId;
                  return id ? ticketReference(id) : undefined;
                };
                const title = () => item().ticketTitle || item().title;
                return (
                  <div class="chat-thread-item-wrap flex items-center gap-1">
                    <button
                      type="button"
                      class={`${THREAD_ROW_CLASS} is-ready`}
                      data-active={
                        item().ticketId && props.model.assistantTicketID() === item().ticketId
                          ? "true"
                          : "false"
                      }
                      onClick={() => {
                        props.onClose();
                        void props.model.openInboxItem(item(), false);
                      }}
                    >
                      <span
                        class="chat-thread-dot is-ready flex-none size-[7px] rounded-full bg-success"
                        aria-hidden="true"
                      />
                      <span class={THREAD_META_CLASS}>
                        <strong>
                          <Show when={refCode()}>
                            {(ref) => <span class={THREAD_REF_CLASS}>{ref()}</span>}
                          </Show>
                          <span>{title()}</span>
                        </strong>
                        <small>{t("desktop.readyToReview")}</small>
                      </span>
                    </button>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>

        <Show when={filteredNeedsYou().length > 0}>
          <div class="chat-thread-group flex flex-col gap-0.5 pt-1 border-t border-line-subtle">
            <div class="chat-thread-group-label is-attention py-0.5 px-2 font-mono text-[10.5px] font-semibold leading-[1.2] tracking-[0.05em] uppercase text-warning">
              {t("desktop.groupNeedsYou", { count: filteredNeedsYou().length })}
            </div>
            <For each={filteredNeedsYou()} keyed={(item) => item.id}>
              {(item) => {
                const refCode = () => {
                  const id = item().ticketId;
                  return id ? ticketReference(id) : undefined;
                };
                const title = () => item().ticketTitle || item().title;
                return (
                  <div class="chat-thread-item-wrap flex items-center gap-1">
                    <button
                      type="button"
                      class={`${THREAD_ROW_CLASS} is-attention`}
                      data-active={
                        item().ticketId && props.model.assistantTicketID() === item().ticketId
                          ? "true"
                          : "false"
                      }
                      onClick={() => {
                        props.onClose();
                        if (
                          item().ticketId &&
                          (item().target === "conversation" || item().target === "coding")
                        ) {
                          props.model.openTicketThread(item().ticketId ?? "");
                          return;
                        }
                        void props.model.openInboxItem(item(), false);
                      }}
                    >
                      <span
                        class="chat-thread-dot is-amber flex-none size-[7px] rounded-full bg-warning"
                        aria-hidden="true"
                      />
                      <span class={THREAD_META_CLASS}>
                        <strong>
                          <Show when={refCode()}>
                            {(ref) => <span class={THREAD_REF_CLASS}>{ref()}</span>}
                          </Show>
                          <span>{title()}</span>
                        </strong>
                        <small>{inboxKindTag(item())}</small>
                      </span>
                    </button>
                    <Show when={!item().needsAction}>
                      <button
                        type="button"
                        class="chat-thread-archive inline-grid place-items-center flex-none size-[26px] min-w-[26px] min-h-[26px] pointer-coarse:size-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11 p-0 border border-transparent rounded-xs bg-transparent text-ink-faint cursor-pointer hover:border-line-subtle hover:bg-glass-subtle hover:text-success [&_svg]:size-[13px]"
                        aria-label={t("desktop.archiveItemAria", { title: title() })}
                        title={t("common.dismiss")}
                        onClick={(event) => {
                          event.stopPropagation();
                          void props.model.archiveInboxItem(item());
                        }}
                      >
                        <Icon name="check" />
                      </button>
                    </Show>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>

        <Show when={filteredRunning().length > 0}>
          <div class="chat-thread-group flex flex-col gap-0.5 pt-1 border-t border-line-subtle">
            <div class="chat-thread-group-label py-0.5 px-2 font-mono text-[10.5px] font-semibold leading-[1.2] tracking-[0.05em] uppercase text-ink-faint">
              {t("desktop.groupWorking", { count: filteredRunning().length })}
            </div>
            <For each={filteredRunning()} keyed={(entry) => entry.change.id}>
              {(entry) => (
                <button
                  type="button"
                  class={THREAD_ROW_CLASS}
                  data-active={
                    props.model.assistantTicketID() === entry().change.ticketId ? "true" : "false"
                  }
                  onClick={() => {
                    props.model.openTicketThread(entry().change.ticketId);
                    props.onClose();
                  }}
                >
                  <span
                    class="chat-thread-dot is-running flex-none size-[7px] rounded-full bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]"
                    aria-hidden="true"
                  />
                  <span class={THREAD_META_CLASS}>
                    <strong>
                      <span class={THREAD_REF_CLASS}>
                        {ticketReference(entry().change.ticketId)}
                      </span>
                      <span>{entry().ticket?.title ?? t("desktop.activeBuild")}</span>
                    </strong>
                    <small>{buildStatusSummary(entry().change)}</small>
                  </span>
                </button>
              )}
            </For>
          </div>
        </Show>

        <Show when={ticketThreads().length > 0}>
          <div class="chat-thread-group flex flex-col gap-0.5 pt-1 border-t border-line-subtle">
            <div class="chat-thread-group-label py-0.5 px-2 font-mono text-[10.5px] font-semibold leading-[1.2] tracking-[0.05em] uppercase text-ink-faint">
              {t("desktop.ticketThreads")}
            </div>
            <For each={ticketThreads()} keyed={(ticket) => ticket.id}>
              {(ticket) => (
                <button
                  type="button"
                  class={THREAD_ROW_CLASS}
                  data-active={props.model.assistantTicketID() === ticket().id ? "true" : "false"}
                  onClick={() => {
                    props.model.openTicketThread(ticket().id);
                    props.onClose();
                  }}
                >
                  <span
                    class="chat-thread-dot flex-none size-[7px] rounded-full bg-ink-faint"
                    aria-hidden="true"
                  />
                  <span class={THREAD_META_CLASS}>
                    <strong>
                      <span class={THREAD_REF_CLASS}>{ticketReference(ticket().id)}</span>
                      <span>{ticket().title}</span>
                    </strong>
                  </span>
                </button>
              )}
            </For>
          </div>
        </Show>
      </div>
    </Show>
  );
}

/**
 * Compact 1:1 Interactive Action Cards projected inside the Main Orchestrator stream:
 * - Surfaces active Needs-You items and live Running Builds with explicit thread refs (TCK-14 ↗).
 * - Automatically collapses resolved/handled items into calm 1-line receipts so the stream stays uncluttered.
 */
export function OrchestratorActionCards(props: { model: AssistantPanelModel }) {
  const [localReceipts, setLocalReceipts] = createSignal<CompletedReceipt[]>([]);
  const knownActive = new Map<string, { ticketID?: string | undefined; title: string }>();
  let trackedProjectID = props.model.selectedProjectID();

  createEffect(
    () => [props.model.selectedProjectID(), props.model.needsYouItems()] as const,
    ([projectID, items]) => {
      if (projectID !== trackedProjectID) {
        knownActive.clear();
        trackedProjectID = projectID;
      }
      const currentIDs = new Set(items.map((item) => item.id));
      for (const [id, previous] of knownActive.entries()) {
        if (!currentIDs.has(id)) {
          knownActive.delete(id);
          const ref = previous.ticketID ? ticketReference(previous.ticketID) : undefined;
          const label = ref ? `${ref} · ${previous.title}` : previous.title;
          if (props.model.recordCompletedReceipt) {
            props.model.recordCompletedReceipt({
              id,
              ticketId: previous.ticketID ?? null,
              ref: ref ?? null,
              label,
            });
          } else {
            setLocalReceipts((existing) =>
              [
                {
                  id,
                  ticketID: previous.ticketID,
                  ref,
                  label,
                },
                ...existing.filter((entry) => entry.id !== id),
              ].slice(0, 3),
            );
          }
        }
      }
      for (const item of items) {
        knownActive.set(item.id, {
          ticketID: item.ticketId ?? undefined,
          title: item.ticketTitle || item.title,
        });
      }
    },
  );

  const receipts = createMemo<CompletedReceipt[]>(() => {
    const persisted = props.model.completedReceipts?.();
    if (persisted) {
      return persisted.slice(0, 3).map((entry) => ({
        id: entry.id,
        ticketID: entry.ticketId ?? undefined,
        ref: entry.ref ?? undefined,
        label: entry.label,
      }));
    }
    return localReceipts();
  });

  // Exclude any waiting Ticket that already has a persisted workerBroadcast message in the stream.
  const persistedBroadcastTicketIDs = createMemo(() => {
    const ids = new Set<string>();
    for (const entry of props.model.conversation()?.entries ?? []) {
      const broadcast = entry.payload?.["workerBroadcast"] as
        | { ticketId?: unknown; gate?: unknown }
        | undefined;
      if (broadcast && typeof broadcast.ticketId === "string" && broadcast.gate !== "delivered") {
        ids.add(broadcast.ticketId);
      }
    }
    return ids;
  });

  const filteredItems = createMemo(() =>
    props.model
      .needsYouItems()
      .filter((item) => !item.ticketId || !persistedBroadcastTicketIDs().has(item.ticketId)),
  );
  const visibleItems = createMemo(() => filteredItems().slice(0, 4));
  const overflowCount = () => Math.max(0, filteredItems().length - 4);
  const hasAnything = () => visibleItems().length > 0 || receipts().length > 0;

  return (
    <Show when={!props.model.assistantTicketID() && hasAnything()}>
      <section
        class="orchestrator-action-stream orchestrator-broadcast-stream flex flex-col items-start gap-1.5 mt-1.5 mb-1"
        aria-label={t("desktop.threadUpdatesAria")}
      >
        <For each={visibleItems()} keyed={(item) => item.id}>
          {(item) => {
            const ticketID = () => item().ticketId ?? undefined;
            const title = () => item().ticketTitle || item().title;
            const isReview = () => item().target === "review" || item().target === "ticket";
            const ctaLabel = () => (isReview() ? t("desktop.ctaReview") : t("desktop.ctaReply"));
            const openAction = () => {
              const id = ticketID();
              if (id && (item().target === "conversation" || item().target === "coding")) {
                props.model.openTicketThread(id);
                return;
              }
              void props.model.openInboxItem(item(), false);
            };
            return (
              <button
                type="button"
                class={`agent-message assistant orchestrator-broadcast-bubble relative min-w-0 shrink-0 grid gap-1 box-border w-fit max-w-[84%] self-start mt-2 first:mt-0 py-2.5 px-3.5 border rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-lg)_var(--radius-xs)] bg-card [background-image:var(--glass-sheen)] text-ink shadow-control text-left cursor-pointer transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-chrome-hover animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none ${
                  isReview()
                    ? "is-ready border-[color-mix(in_srgb,var(--color-success)_28%,var(--line-subtle))]"
                    : "is-attention border-[color-mix(in_srgb,var(--color-warning)_28%,var(--line-subtle))]"
                }`}
                onClick={openAction}
              >
                <span class="orchestrator-broadcast-eyebrow flex items-center gap-1.5 min-w-0">
                  <span
                    class={`chat-thread-dot flex-none size-[7px] rounded-full ${
                      isReview() ? "is-ready bg-success" : "is-amber bg-warning"
                    }`}
                    aria-hidden="true"
                  />
                  <Show when={ticketID()}>
                    {(id) => (
                      <span class="orchestrator-broadcast-ref flex-none text-river-deep font-mono text-[11px] font-semibold leading-none">
                        {ticketReference(id())}
                      </span>
                    )}
                  </Show>
                  <span class="orchestrator-broadcast-state text-ink-faint font-sans text-[11px] font-medium leading-[1.2]">
                    {inboxKindTag(item())}
                  </span>
                </span>
                <span class="orchestrator-broadcast-body text-ink font-sans text-sm font-medium leading-[1.42] [overflow-wrap:anywhere]">
                  {naturalInboxBroadcastCopy(item(), title())}
                </span>
                <span class="orchestrator-broadcast-cta text-river-deep font-sans text-xs font-semibold leading-[1.2]">
                  {ctaLabel()}
                </span>
              </button>
            );
          }}
        </For>

        <Show when={overflowCount() > 0}>
          <p class="orchestrator-broadcast-overflow m-0 py-0 px-1 text-xs text-ink-faint">
            {t("desktop.moreInOrchestratorMenu", { count: overflowCount() })}
          </p>
        </Show>

        <For each={receipts()} keyed={(entry) => entry.id}>
          {(receipt) => (
            <div
              class="orchestrator-action-receipt flex items-center gap-1.5 py-1 px-2.5 border border-line-subtle rounded-pill bg-glass-subtle text-xs text-ink-muted"
              role="status"
            >
              <span
                class="orchestrator-receipt-check inline-grid place-items-center text-success [&_svg]:size-[13px]"
                aria-hidden="true"
              >
                <Icon name="check" />
              </span>
              <span class="orchestrator-receipt-label flex-auto overflow-hidden text-ellipsis whitespace-nowrap">
                {receipt().label}
              </span>
              <Show when={receipt().ticketID}>
                {(id) => (
                  <button
                    type="button"
                    class="orchestrator-receipt-link border-0 p-0 min-h-0 bg-transparent text-river-deep font-mono text-[11px] font-semibold leading-none cursor-pointer"
                    onClick={() => props.model.openTicketThread(id())}
                  >
                    {t("desktop.ctaOpenThread")}
                  </button>
                )}
              </Show>
            </div>
          )}
        </For>
      </section>
    </Show>
  );
}

export interface RunningTaskEntry {
  readonly id: string;
  readonly ticketId: string;
  readonly ref: string;
  readonly title: string;
  readonly summary: string;
}

/**
 * Quiet Claude-Code / Codex-style Running Tasks footer docked BELOW the composer
 * (used under both the Chat Composer and the Home Brain-Dump Composer).
 * Hidden completely when idle; excludes the currently open thread to prevent double spinners.
 */
export function RunningTasksFooter(props: {
  projectID: string | undefined;
  changes: readonly Change[];
  tickets: readonly Ticket[];
  excludeTicketID?: string | undefined;
  variant?: "chat" | "home";
  onOpenThread: (ticketID: string) => void;
}) {
  const [expanded, setExpanded] = createSignal(false);
  let containerRef: HTMLDivElement | undefined;

  const runningTasks = createMemo<RunningTaskEntry[]>(() => {
    const projectID = props.projectID;
    if (!projectID) return [];
    const excluded = props.excludeTicketID;
    return props.changes
      .filter((change) => isRunningChange(change, projectID) && change.ticketId !== excluded)
      .map((change) => {
        const ticket = props.tickets.find((candidate) => candidate.id === change.ticketId);
        return {
          id: change.id,
          ticketId: change.ticketId,
          ref: ticketReference(change.ticketId),
          title: ticket?.title ?? t("desktop.ticketImplementation"),
          summary: buildStatusSummary(change),
        };
      });
  });

  createEffect(
    () => [expanded(), runningTasks().length] as const,
    ([isOpen, count]) => {
      if (count === 0 && isOpen) {
        setExpanded(false);
        return;
      }
      if (!isOpen) return;
      const handlePointerDown = (event: PointerEvent) => {
        if (containerRef && event.target instanceof Node && !containerRef.contains(event.target)) {
          setExpanded(false);
        }
      };
      const handleKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          setExpanded(false);
        }
      };
      window.addEventListener("pointerdown", handlePointerDown);
      window.addEventListener("keydown", handleKeyDown, true);
      return () => {
        window.removeEventListener("pointerdown", handlePointerDown);
        window.removeEventListener("keydown", handleKeyDown, true);
      };
    },
  );

  const label = () => {
    const tasks = runningTasks();
    if (tasks.length === 0) return "";
    if (tasks.length === 1) {
      const first = tasks[0];
      return first
        ? `${first.ref} · ${first.summary}`
        : formatPlural(1, {
            one: "desktop.tasksRunningOne",
            other: "desktop.tasksRunningOther",
          });
    }
    return props.excludeTicketID
      ? formatPlural(tasks.length, {
          one: "desktop.otherTasksRunningOne",
          other: "desktop.otherTasksRunningOther",
        })
      : formatPlural(tasks.length, {
          one: "desktop.tasksRunningOne",
          other: "desktop.tasksRunningOther",
        });
  };

  const isHome = () => props.variant === "home";

  return (
    <Show when={runningTasks().length > 0}>
      <div
        ref={(el) => {
          containerRef = el;
        }}
        class={`running-tasks-footer group/tasks relative flex items-center ${
          isHome()
            ? "is-home justify-center mt-1.5 p-0 border-t-0"
            : "pt-1 px-2 pb-1.5 border-t border-[color-mix(in_srgb,var(--line-subtle)_65%,transparent)]"
        }`}
        data-open={expanded() ? "true" : "false"}
      >
        <Show when={expanded()}>
          <section
            class={`running-tasks-popover glass-menu absolute bottom-[calc(100%+var(--space-1-5))] z-20 grid gap-1 motion-reduce:animate-none ${
              isHome()
                ? "left-1/2 right-auto -translate-x-1/2 w-[min(380px,90vw)]"
                : "left-0 right-0"
            }`}
            aria-label={t("desktop.runningBackgroundTasksAria")}
          >
            <For each={runningTasks()} keyed={(task) => task.id}>
              {(task) => (
                <button
                  type="button"
                  class="running-tasks-row flex items-center gap-1.5 w-full py-1.5 px-2 border-0 rounded-menu-item bg-transparent text-ink text-left cursor-pointer hover:bg-glass-subtle"
                  onClick={() => {
                    setExpanded(false);
                    props.onOpenThread(task().ticketId);
                  }}
                >
                  <span
                    class="chat-thread-dot is-running flex-none size-[7px] rounded-full bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]"
                    aria-hidden="true"
                  />
                  <span class="running-tasks-ref flex-none text-river-deep font-mono text-[11px] font-semibold leading-none">
                    {task().ref}
                  </span>
                  <span class="running-tasks-title flex-auto min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs font-medium">
                    {task().title}
                  </span>
                  <span class="running-tasks-status flex-none text-ink-faint text-[11px]">
                    {task().summary}
                  </span>
                </button>
              )}
            </For>
          </section>
        </Show>

        <button
          type="button"
          class={`running-tasks-trigger inline-flex items-center gap-1.5 max-w-full min-h-6 pointer-coarse:min-h-11 py-0.5 px-2 border rounded-pill text-ink-muted font-sans text-xs font-medium leading-[1.2] cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:border-line-subtle hover:bg-glass-subtle hover:text-ink ${
            isHome()
              ? "border-glass-border bg-[color-mix(in_srgb,var(--material-chrome)_86%,transparent)] [backdrop-filter:var(--backdrop-chrome)] shadow-control"
              : "border-transparent bg-transparent"
          }`}
          aria-expanded={expanded() ? "true" : "false"}
          onClick={() => {
            const tasks = runningTasks();
            if (tasks.length === 1 && tasks[0] && !expanded()) {
              props.onOpenThread(tasks[0].ticketId);
              return;
            }
            setExpanded((open) => !open);
          }}
        >
          <span
            class="chat-thread-dot is-running flex-none size-[7px] rounded-full bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]"
            aria-hidden="true"
          />
          <span class="running-tasks-label overflow-hidden text-ellipsis whitespace-nowrap">
            {label()}
          </span>
          <Show when={runningTasks().length > 1}>
            <span
              class="running-tasks-chevron inline-grid place-items-center transition-transform duration-[var(--duration-fast)] ease-standard group-data-[open=true]/tasks:rotate-180 [&_svg]:size-3"
              aria-hidden="true"
            >
              <Icon name="chevron" />
            </span>
          </Show>
        </button>
      </div>
    </Show>
  );
}
