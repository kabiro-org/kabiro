import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { Change, Ticket } from "../../coding/change/contracts";
import { ticketReference } from "../../planning/projects/ticket-content";
import { formatPlural, t } from "../i18n/client";
import { Icon } from "../ui/icon";
import { Input } from "../ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { type AssistantPanelModel, isRunningProjectChange } from "./kabiro-view-models";
import {
  buildStatusSummary,
  type CompletedReceipt,
  OrchestratorBroadcastCard,
  OrchestratorReceiptPill,
} from "./orchestrator-broadcast-cards";
import {
  bindThreadSwitcherLayer,
  OrchestratorThreadSections,
} from "./orchestrator-thread-sections";

/**
 * Calm in-panel Thread & Needs-You Switcher (DeepSeek Super-agent Router pattern):
 * 1 Main Orchestrator + automatic Ticket/Build Worker Threads. Zero freeform side-chats.
 */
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
      .filter((change) => isRunningProjectChange(change, projectID))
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
      return bindThreadSwitcherLayer({
        getPanel: () => panelRef,
        getFilter: () => filterRef,
        shouldFocusFilter: showFilter,
        onClose: props.onClose,
      });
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
            <Input
              ref={(element) => {
                filterRef = element;
              }}
              type="search"
              class="w-full h-[30px] min-h-[30px] px-2.5 py-0 border border-line-subtle rounded-sm bg-input text-ink text-xs focus-visible:outline-2 focus-visible:outline-focus focus-visible:-outline-offset-1 focus-visible:border-line-accent"
              aria-label={t("desktop.filterThreadsAria")}
              placeholder={t("desktop.filterThreadsPlaceholder")}
              value={filterQuery()}
              onValueChange={(value) => setFilterQuery(value)}
            />
          </div>
        </Show>

        <OrchestratorThreadSections
          model={props.model}
          normalizedFilter={normalizedFilter()}
          readyToReview={filteredReadyToReview()}
          needsYou={filteredNeedsYou()}
          runningBuilds={filteredRunning()}
          ticketThreads={ticketThreads()}
          onClose={props.onClose}
        />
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
          {(item) => <OrchestratorBroadcastCard item={item()} model={props.model} />}
        </For>

        <Show when={overflowCount() > 0}>
          <p class="orchestrator-broadcast-overflow m-0 py-0 px-1 text-xs text-ink-faint">
            {t("desktop.moreInOrchestratorMenu", { count: overflowCount() })}
          </p>
        </Show>

        <For each={receipts()} keyed={(entry) => entry.id}>
          {(receipt) => (
            <OrchestratorReceiptPill
              receipt={receipt()}
              onOpenThread={(id) => props.model.openTicketThread(id)}
            />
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

  const runningTasks = createMemo<RunningTaskEntry[]>(() => {
    const projectID = props.projectID;
    if (!projectID) return [];
    const excluded = props.excludeTicketID;
    return props.changes
      .filter((change) => isRunningProjectChange(change, projectID) && change.ticketId !== excluded)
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
    () => runningTasks().length,
    (count) => {
      if (count === 0) setExpanded(false);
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
        class={`running-tasks-footer group/tasks relative flex items-center ${
          isHome()
            ? "is-home justify-center mt-1.5 p-0 border-t-0"
            : "pt-1 px-2 pb-1.5 border-t border-[color-mix(in_srgb,var(--line-subtle)_65%,transparent)]"
        }`}
        data-open={expanded() ? "true" : "false"}
      >
        <Popover
          open={expanded()}
          onOpenChange={(next) => {
            if (next) {
              const tasks = runningTasks();
              if (tasks.length === 1 && tasks[0]) {
                props.onOpenThread(tasks[0].ticketId);
                return;
              }
            }
            setExpanded(next);
          }}
        >
          <PopoverTrigger
            class={`running-tasks-trigger inline-flex items-center gap-1.5 max-w-full min-h-6 pointer-coarse:min-h-11 py-0.5 px-2 border rounded-pill text-ink-muted font-sans text-xs font-medium leading-[1.2] cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:border-line-subtle hover:bg-glass-subtle hover:text-ink ${
              isHome()
                ? "border-glass-border bg-[color-mix(in_srgb,var(--material-chrome)_86%,transparent)] [backdrop-filter:var(--backdrop-chrome)] shadow-control"
                : "border-transparent bg-transparent"
            }`}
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
          </PopoverTrigger>

          <PopoverContent
            side="top"
            align={isHome() ? "center" : "start"}
            sideOffset={6}
            class="running-tasks-popover glass-menu grid w-[min(380px,90vw)] gap-1"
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
          </PopoverContent>
        </Popover>
      </div>
    </Show>
  );
}
