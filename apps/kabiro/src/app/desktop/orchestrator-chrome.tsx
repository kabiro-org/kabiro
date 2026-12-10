import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { Change, Ticket } from "../../coding/change/contracts";
import type { PersonalCodingSpace } from "../../coding/workspace/contracts";
import type { InboxItem } from "../../planning/inbox/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { formatPlural, t } from "../i18n/client";
import { createChangeEffect } from "../realtime/reads";
import { Button } from "../ui/button";
import { Icon, type IconName } from "../ui/icon";
import { Input } from "../ui/input";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import type { ChatTarget } from "./desktop-space-state";
import { type AssistantPanelModel, isRunningProjectChange } from "./kabiro-view-models";
import {
  CodingSpaceTreeItem,
  type CodingSwitcherSessions,
  matchesSwitcherText,
  resolveCodingSpaceTreeRow,
  SpaceRowButton,
  THREAD_META_CLASS,
  THREAD_ROW_CLASS,
} from "./window-header";

/**
 * Calm in-panel Thread & Needs-You Switcher built on `@ui-sdk/solid` `<Popover>`:
 * 1 Main Orchestrator + 2-level Studio/IDE Coding tree + automatic Ticket/Build Worker Threads.
 */
export function OrchestratorThreadSwitcher(props: {
  model: AssistantPanelModel;
  codingSessions?: CodingSwitcherSessions | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: JSX.Element;
  triggerAriaLabel?: string | undefined;
}) {
  let filterRef: HTMLInputElement | undefined;
  const [filterQuery, setFilterQuery] = createSignal("");
  // Linear stable-order principle: snapshot row order when opened so live background
  // sync never shifts items out from under the user's cursor while selecting.
  const [frozenTicketOrder, setFrozenTicketOrder] = createSignal<readonly string[]>([]);
  const [expandedSpaces, setExpandedSpaces] = createSignal<
    Partial<Record<PersonalCodingSpace, boolean>>
  >({});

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

  const hasMultiSessionSpace = createMemo(() => {
    const coding = props.codingSessions;
    if (!coding) return false;
    return (
      coding.sessionsFor("system").length >= 2 ||
      coding.sessionsFor("agents").length >= 2 ||
      coding.sessionsFor("ide").length >= 2
    );
  });

  const showFilter = createMemo(
    () =>
      hasMultiSessionSpace() ||
      props.model.needsYouItems().length + runningBuilds().length + allTicketThreads().length > 4,
  );

  const normalizedFilter = () => filterQuery().trim().toLowerCase();

  const matchesFilter = (title: string, ticketID?: string | null) =>
    matchesSwitcherText(
      normalizedFilter(),
      title,
      ticketID ? ticketReference(ticketID) : undefined,
    );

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

  createChangeEffect(
    () => props.open,
    (isOpen) => {
      if (!isOpen) {
        setFilterQuery("");
        setFrozenTicketOrder([]);
        setExpandedSpaces({});
        return;
      }
      setFrozenTicketOrder(allTicketThreads().map((ticket) => ticket.id));
    },
  );

  function handleSwitcherKeyDown(event: KeyboardEvent) {
    const panel = event.currentTarget as HTMLElement;
    if (event.target instanceof HTMLInputElement && event.key === "Enter") {
      const first = panel.querySelector<HTMLButtonElement>(".chat-thread-row");
      if (first && first.getClientRects().length > 0) {
        event.preventDefault();
        first.click();
      }
      return;
    }
    if (
      event.key === "ArrowUp" &&
      filterRef?.isConnected &&
      !(event.target instanceof HTMLInputElement)
    ) {
      const first = panel.querySelector<HTMLElement>(".chat-thread-row");
      if (first && event.target === first) {
        event.preventDefault();
        filterRef.focus({ preventScroll: true });
        return;
      }
    }
    navigatePopoverList(panel, ".chat-thread-row", event, { allowFromInput: true });
  }

  return (
    <Popover open={props.open} onOpenChange={props.onOpenChange}>
      <PopoverTrigger
        class="chat-header-switcher-trigger inline-flex items-center gap-1.5 min-w-0 max-w-full h-[30px] min-h-[30px] pointer-coarse:min-h-11 px-2 border border-transparent rounded-sm bg-transparent text-ink font-sans text-sm font-semibold leading-none cursor-pointer transition-[background-color,border-color] duration-[var(--duration-fast)] ease-standard hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:border-line-subtle data-[open]:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] data-[open]:border-line-subtle"
        aria-label={props.triggerAriaLabel}
      >
        {props.trigger}
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={4}
        initialFocus={showFilter() ? "input" : ".chat-thread-row"}
        class="chat-thread-switcher flex w-[min(320px,calc(100vw-24px))] max-h-[min(65vh,420px)] flex-col gap-1 overflow-y-auto p-1.5 shadow-window normal-case tracking-normal [&_.chat-thread-meta>small:empty]:hidden"
        aria-label={t("desktop.threadsAndNotificationsAria")}
        onKeyDown={handleSwitcherKeyDown}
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
          codingSessions={props.codingSessions}
          expandedSpaces={expandedSpaces()}
          onToggleSpaceExpanded={(space, next) =>
            setExpandedSpaces((prev) => ({ ...prev, [space]: next }))
          }
          normalizedFilter={normalizedFilter()}
          readyToReview={filteredReadyToReview()}
          needsYou={filteredNeedsYou()}
          runningBuilds={filteredRunning()}
          ticketThreads={ticketThreads()}
          onClose={() => props.onOpenChange(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

/**
 * Compact 1:1 Interactive Action Cards projected inside the Main Orchestrator stream:
 * - Surfaces active Needs-You items and live Running Builds with explicit thread refs (TCK-14).
 * - Automatically collapses resolved/handled items into calm 1-line receipts so the stream stays uncluttered.
 */
export function OrchestratorActionCards(props: { model: AssistantPanelModel }) {
  const [localReceipts, setLocalReceipts] = createSignal<CompletedReceipt[]>([]);
  const knownActive = new Map<string, { ticketID?: string | undefined; title: string }>();
  let trackedProjectID = props.model.selectedProjectID();

  createChangeEffect(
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
                <Button
                  variant="ghost"
                  size="sm"
                  class="running-tasks-row flex w-full items-center gap-1.5 rounded-menu-item px-2 py-1.5 text-left text-ink"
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
                  <span class="running-tasks-title flex-auto min-w-0 truncate text-xs font-medium text-ink">
                    {task().title}
                  </span>
                  <span class="running-tasks-status flex-none text-ink-faint text-[11px]">
                    {task().summary}
                  </span>
                </Button>
              )}
            </For>
          </PopoverContent>
        </Popover>
      </div>
    </Show>
  );
}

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

function buildStatusSummary(change: Change): string {
  if (change.state === "verifying") return t("desktop.verifyingBranch");
  if (change.state === "delivering") return t("desktop.deliveringChanges");
  if (change.buildTurnState === "queued") return t("desktop.queuedForCodingAgent");
  return t("desktop.codingAgentWorking");
}

function OrchestratorBroadcastCard(props: { item: InboxItem; model: AssistantPanelModel }) {
  const ticketID = () => props.item.ticketId ?? undefined;
  const title = () => props.item.ticketTitle || props.item.title;
  const isReview = () => props.item.target === "review" || props.item.target === "ticket";
  const ctaLabel = () => (isReview() ? t("desktop.ctaReview") : t("desktop.ctaReply"));
  const openAction = () => {
    const id = ticketID();
    if (id && (props.item.target === "conversation" || props.item.target === "coding")) {
      props.model.openTicketThread(id);
      return;
    }
    void props.model.openInboxItem(props.item, false);
  };
  return (
    <Button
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
          {inboxKindTag(props.item)}
        </span>
      </span>
      <span class="orchestrator-broadcast-body text-ink font-sans text-sm font-medium leading-[1.42] [overflow-wrap:anywhere]">
        {naturalInboxBroadcastCopy(props.item, title())}
      </span>
      <span class="orchestrator-broadcast-cta text-river-deep font-sans text-xs font-semibold leading-[1.2]">
        {ctaLabel()}
      </span>
    </Button>
  );
}

function OrchestratorReceiptPill(props: {
  receipt: CompletedReceipt;
  onOpenThread: (ticketID: string) => void;
}) {
  return (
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
        {props.receipt.label}
      </span>
      <Show when={props.receipt.ticketID}>
        {(id) => (
          <Button
            variant="link"
            size="xs"
            class="orchestrator-receipt-link font-mono text-[11px] font-semibold leading-none"
            onClick={() => props.onOpenThread(id())}
          >
            {t("desktop.ctaOpenThread")}
          </Button>
        )}
      </Show>
    </div>
  );
}

interface RunningBuildThread {
  readonly change: Change;
  readonly ticket: Ticket | undefined;
}

const THREAD_REF_CLASS =
  "chat-thread-ref flex-none font-mono text-[11px] font-semibold leading-none text-river-deep";

function ThreadGroup(props: { label: string; labelClass?: string; children: JSX.Element }) {
  return (
    <div class="chat-thread-group mt-0.5 flex flex-col gap-0.5 border-t border-line-subtle pt-1.5 first:mt-0 first:border-t-0 first:pt-0">
      <div
        class={`chat-thread-group-label px-2 py-0.5 font-mono text-[10px] font-semibold leading-[1.2] tracking-[0.06em] uppercase ${props.labelClass ?? "text-ink-faint"}`}
      >
        {props.label}
      </div>
      {props.children}
    </div>
  );
}

function ThreadRowButton(props: {
  dotClass: string;
  rowClass?: string;
  active: boolean;
  refCode?: string | undefined;
  title: string;
  subtitle?: string | undefined;
  onClick: () => void;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      class={props.rowClass ? `${THREAD_ROW_CLASS} ${props.rowClass}` : THREAD_ROW_CLASS}
      data-active={props.active ? "true" : "false"}
      onClick={props.onClick}
    >
      <span
        class={`chat-thread-dot flex-none size-[7px] rounded-full ${props.dotClass}`}
        aria-hidden="true"
      />
      <span class={THREAD_META_CLASS}>
        <strong>
          <Show when={props.refCode}>{(ref) => <span class={THREAD_REF_CLASS}>{ref()}</span>}</Show>
          <span>{props.title}</span>
        </strong>
        <Show when={props.subtitle}>{(sub) => <small>{sub()}</small>}</Show>
      </span>
    </Button>
  );
}

function OrchestratorThreadSections(props: {
  model: AssistantPanelModel;
  codingSessions?: CodingSwitcherSessions | undefined;
  expandedSpaces: Partial<Record<PersonalCodingSpace, boolean>>;
  onToggleSpaceExpanded: (space: PersonalCodingSpace, expanded: boolean) => void;
  normalizedFilter: string;
  readyToReview: readonly InboxItem[];
  needsYou: readonly InboxItem[];
  runningBuilds: readonly RunningBuildThread[];
  ticketThreads: readonly Ticket[];
  onClose: () => void;
}) {
  const target = () => props.model.chatTarget();
  const isCodingSpace = (space: PersonalCodingSpace) => {
    const current = target();
    return current.kind === "coding" && current.space === space;
  };
  const showIDEEntry = () => props.model.hasActiveIDE() || isCodingSpace("ide");
  const selectTarget = (next: ChatTarget) => {
    props.model.selectChatTarget(next);
    props.onClose();
  };

  const showOrchestrator = () =>
    matchesSwitcherText(
      props.normalizedFilter,
      t("desktop.orchestrator"),
      props.model.selectedProject()?.name,
      t("desktop.paletteKeywordsAssistant"),
    );

  const studioEntries = createMemo(() => {
    if (!props.model.canDevelopProject()) return [];
    const specs: Array<{
      space: PersonalCodingSpace;
      icon: IconName;
      title: string;
      keywords: string;
    }> = [
      {
        space: "system",
        icon: "system",
        title: t("desktop.system"),
        keywords: `${t("desktop.paletteKeywordsSystem")} coding`,
      },
      {
        space: "agents",
        icon: "agents",
        title: t("desktop.agents"),
        keywords: `${t("desktop.paletteKeywordsAgents")} coding`,
      },
      ...(showIDEEntry()
        ? [
            {
              space: "ide" as const,
              icon: "ide" as const,
              title: t("desktop.ide"),
              keywords: `${t("desktop.paletteKeywordsIde")} coding`,
            },
          ]
        : []),
    ];
    return specs
      .map((spec) => {
        const active = isCodingSpace(spec.space);
        const sessions = props.codingSessions?.sessionsFor(spec.space) ?? [];
        const tree = resolveCodingSpaceTreeRow({
          label: spec.title,
          subtitle: "",
          keywords: spec.keywords,
          active,
          sessions,
          manualExpanded: props.expandedSpaces[spec.space],
          query: props.normalizedFilter,
        });
        return { ...spec, active, tree };
      })
      .filter((entry) => entry.tree.visible);
  });

  return (
    <>
      <Show when={showOrchestrator()}>
        <SpaceRowButton
          icon="agent"
          iconClass="text-river-deep"
          rowClass="is-main"
          active={target().kind === "orchestrator"}
          title={t("desktop.orchestrator")}
          subtitle=""
          onClick={() => selectTarget({ kind: "orchestrator" })}
        />
      </Show>

      <Show when={studioEntries().length > 0}>
        <ThreadGroup label={t("desktop.groupStudioThreads")}>
          <For each={studioEntries()} keyed={(entry) => entry.space}>
            {(entry) => (
              <CodingSpaceTreeItem
                space={entry().space}
                icon={entry().icon}
                title={entry().title}
                subtitle=""
                active={entry().active}
                tree={entry().tree}
                activeSessionId={
                  props.codingSessions?.activeSpace() === entry().space
                    ? props.codingSessions?.activeSessionId()
                    : undefined
                }
                canCreateSession={
                  entry().space === "ide" && Boolean(props.codingSessions?.canCreateSession())
                }
                onSelectSpace={() => selectTarget({ kind: "coding", space: entry().space })}
                onToggleExpand={() =>
                  props.onToggleSpaceExpanded(entry().space, !entry().tree.expanded)
                }
                onNewSession={() => {
                  props.codingSessions?.onNewSession(entry().space);
                  props.onClose();
                }}
                onSelectSession={(sessionId) => {
                  props.codingSessions?.onSelectSession(entry().space, sessionId);
                  props.onClose();
                }}
              />
            )}
          </For>
        </ThreadGroup>
      </Show>

      <Show when={props.readyToReview.length > 0}>
        <ThreadGroup
          label={t("desktop.groupReadyToReview", { count: props.readyToReview.length })}
          labelClass="is-ready text-success"
        >
          <For each={props.readyToReview} keyed={(item) => item.id}>
            {(item) => (
              <div class="chat-thread-item-wrap flex items-center gap-1">
                <ThreadRowButton
                  rowClass="is-ready"
                  dotClass="is-ready bg-success"
                  active={Boolean(
                    item().ticketId && props.model.assistantTicketID() === item().ticketId,
                  )}
                  refCode={item().ticketId ? ticketReference(item().ticketId ?? "") : undefined}
                  title={item().ticketTitle || item().title}
                  subtitle={t("desktop.readyToReview")}
                  onClick={() => {
                    props.onClose();
                    void props.model.openInboxItem(item(), false);
                  }}
                />
              </div>
            )}
          </For>
        </ThreadGroup>
      </Show>

      <Show when={props.needsYou.length > 0}>
        <ThreadGroup
          label={t("desktop.groupNeedsYou", { count: props.needsYou.length })}
          labelClass="is-attention text-warning"
        >
          <For each={props.needsYou} keyed={(item) => item.id}>
            {(item) => {
              const title = () => item().ticketTitle || item().title;
              return (
                <div class="chat-thread-item-wrap flex items-center gap-1">
                  <ThreadRowButton
                    rowClass="is-attention"
                    dotClass="is-amber bg-warning"
                    active={Boolean(
                      item().ticketId && props.model.assistantTicketID() === item().ticketId,
                    )}
                    refCode={item().ticketId ? ticketReference(item().ticketId ?? "") : undefined}
                    title={title()}
                    subtitle={inboxKindTag(item())}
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
                  />
                  <Show when={!item().needsAction}>
                    <Button
                      variant="icon"
                      size="xs"
                      class="chat-thread-archive text-ink-faint hover:text-success"
                      aria-label={t("desktop.archiveItemAria", { title: title() })}
                      data-tip={t("common.dismiss")}
                      data-tip-speed="quick"
                      onClick={(event) => {
                        event.stopPropagation();
                        void props.model.archiveInboxItem(item());
                      }}
                    >
                      <Icon name="check" />
                    </Button>
                  </Show>
                </div>
              );
            }}
          </For>
        </ThreadGroup>
      </Show>

      <Show when={props.runningBuilds.length > 0}>
        <ThreadGroup label={t("desktop.groupWorking", { count: props.runningBuilds.length })}>
          <For each={props.runningBuilds} keyed={(entry) => entry.change.id}>
            {(entry) => (
              <ThreadRowButton
                dotClass="is-running bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]"
                active={props.model.assistantTicketID() === entry().change.ticketId}
                refCode={ticketReference(entry().change.ticketId)}
                title={entry().ticket?.title ?? t("desktop.activeBuild")}
                subtitle={buildStatusSummary(entry().change)}
                onClick={() => {
                  props.model.openTicketThread(entry().change.ticketId);
                  props.onClose();
                }}
              />
            )}
          </For>
        </ThreadGroup>
      </Show>

      <Show when={props.ticketThreads.length > 0}>
        <ThreadGroup label={t("desktop.ticketThreads")}>
          <For each={props.ticketThreads} keyed={(ticket) => ticket.id}>
            {(ticket) => (
              <ThreadRowButton
                dotClass="bg-ink-faint"
                active={props.model.assistantTicketID() === ticket().id}
                refCode={ticketReference(ticket().id)}
                title={ticket().title}
                onClick={() => {
                  props.model.openTicketThread(ticket().id);
                  props.onClose();
                }}
              />
            )}
          </For>
        </ThreadGroup>
      </Show>
    </>
  );
}
