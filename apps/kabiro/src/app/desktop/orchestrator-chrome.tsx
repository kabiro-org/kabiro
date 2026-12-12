import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { Change, Ticket } from "../../coding/change/contracts";
import type { PersonalCodingSpace } from "../../coding/workspace/contracts";
import type { InboxItem } from "../../planning/inbox/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { formatPlural, t } from "../i18n/client";
import { createChangeEffect } from "../realtime/reads";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { Input } from "../ui/input";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import type { ChatTarget } from "./desktop-space-state";
import { type AssistantPanelModel, isRunningProjectChange } from "./kabiro-view-models";
import {
  type CodingSwitcherSessions,
  type FlatCodingThreadEntry,
  matchesSwitcherText,
  resolveFlatCodingThreads,
  SpaceRowButton,
  spaceIconFor,
  THREAD_META_CLASS,
  THREAD_ROW_CLASS,
} from "./window-header";

/**
 * Linear, flat in-panel Thread Switcher:
 * 1. Orchestrator anchor
 * 2. Active & waiting (unified: ready to review, needs you, running builds & working coding sessions)
 * 3. Threads (flat list of actually used Workspace sessions + recent Ticket threads)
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
  // Stable-order snapshot when opened so background sync never shifts rows under the cursor.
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
    if (order.length === 0) return list;
    const rank = new Map(order.map((id, idx) => [id, idx]));
    return [...list].sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999));
  });

  const normalizedFilter = () => filterQuery().trim().toLowerCase();

  const matchesFilter = (title: string, ticketID?: string | null) =>
    matchesSwitcherText(
      normalizedFilter(),
      title,
      ticketID ? ticketReference(ticketID) : undefined,
    );

  const flatCodingThreads = createMemo<FlatCodingThreadEntry[]>(() => {
    if (!props.model.canDevelopProject()) return [];
    const target = props.model.chatTarget();
    const activeSpace: PersonalCodingSpace | undefined =
      target.kind === "coding" ? target.space : undefined;
    const coding = props.codingSessions;
    const spaces: Array<{
      space: PersonalCodingSpace;
      label: string;
      keywords: string;
      sessions: ReturnType<CodingSwitcherSessions["sessionsFor"]>;
    }> = [
      {
        space: "system",
        label: t("desktop.system"),
        keywords: `${t("desktop.paletteKeywordsSystem")} coding`,
        sessions: coding?.sessionsFor("system") ?? [],
      },
      {
        space: "agents",
        label: t("desktop.agents"),
        keywords: `${t("desktop.paletteKeywordsAgents")} coding`,
        sessions: coding?.sessionsFor("agents") ?? [],
      },
      {
        space: "ide",
        label: t("desktop.ide"),
        keywords: `${t("desktop.paletteKeywordsIde")} coding`,
        sessions: coding?.sessionsFor("ide") ?? [],
      },
    ];
    return resolveFlatCodingThreads({
      spaces,
      activeSpace,
      activeSessionId: coding?.activeSessionId(),
      query: normalizedFilter(),
    });
  });

  const activeCodingThreads = createMemo(() =>
    flatCodingThreads().filter((entry) => entry.state === "working"),
  );
  const idleCodingThreads = createMemo(() =>
    flatCodingThreads().filter((entry) => entry.state !== "working"),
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

  const ticketThreads = createMemo<Ticket[]>(() => {
    const limit = normalizedFilter() ? 10 : 6;
    return allTicketThreads()
      .filter((ticket) => matchesFilter(ticket.title, ticket.id))
      .slice(0, limit);
  });

  const showFilter = createMemo(
    () =>
      flatCodingThreads().length +
        props.model.needsYouItems().length +
        runningBuilds().length +
        allTicketThreads().length >
      4,
  );

  createChangeEffect(
    () => props.open,
    (isOpen) => {
      if (!isOpen) {
        setFilterQuery("");
        setFrozenTicketOrder([]);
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
        class="chat-thread-switcher flex w-[min(340px,calc(100vw-24px))] max-h-[min(65vh,420px)] flex-col gap-1 overflow-y-auto p-1.5 shadow-window normal-case tracking-normal [&_.chat-thread-meta>small:empty]:hidden"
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
          normalizedFilter={normalizedFilter()}
          readyToReview={filteredReadyToReview()}
          needsYou={filteredNeedsYou()}
          runningBuilds={filteredRunning()}
          activeCodingThreads={activeCodingThreads()}
          idleCodingThreads={idleCodingThreads()}
          ticketThreads={ticketThreads()}
          onClose={() => props.onOpenChange(false)}
        />
      </PopoverContent>
    </Popover>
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
            <span class="running-tasks-label text-shimmer overflow-hidden text-ellipsis whitespace-nowrap">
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
                  <span class="running-tasks-status text-shimmer flex-none text-[11px]">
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

function inboxKindTag(item: InboxItem): string {
  if (item.target === "review") return t("desktop.statusReadyForReview");
  if (item.target === "coding") return t("desktop.inboxKindBuildNeedsYou");
  if (item.id.startsWith("question:")) return t("desktop.statusNeedsYourReply");
  if (item.id.startsWith("requirement:")) return t("tickets.reviewProposalPill");
  if (item.id.startsWith("design:")) return t("tickets.technicalNotes");
  if (item.id.startsWith("turn:")) return t("desktop.statusNeedsAttention");
  if (item.target === "conversation") return t("desktop.statusNeedsYourReply");
  return t("desktop.statusNeedsAttention");
}

function buildStatusSummary(change: Change): string {
  if (change.state === "verifying") return t("desktop.verifyingBranch");
  if (change.state === "delivering") return t("desktop.deliveringChanges");
  if (change.buildTurnState === "queued") return t("desktop.queuedForCodingAgent");
  return t("desktop.codingAgentWorking");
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
  shimmerSubtitle?: boolean | undefined;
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
        <Show when={props.subtitle}>
          {(sub) => (
            <small class={props.shimmerSubtitle ? "text-shimmer!" : undefined}>{sub()}</small>
          )}
        </Show>
      </span>
      <Show when={props.active}>
        <span
          class="chat-thread-check ms-auto flex-none text-river-deep [&_svg]:size-[14px]"
          aria-hidden="true"
        >
          <Icon name="check" />
        </span>
      </Show>
    </Button>
  );
}

function CodingSessionRow(props: { entry: FlatCodingThreadEntry; onSelect: () => void }) {
  const subtitle = () => {
    if (props.entry.state === "working") {
      return `${props.entry.spaceLabel} · ${t("desktop.sessionStateWorking")}`;
    }
    if (props.entry.state === "failed") {
      return `${props.entry.spaceLabel} · ${t("desktop.sessionStateFailed")}`;
    }
    return props.entry.title !== props.entry.spaceLabel ? props.entry.spaceLabel : undefined;
  };
  return (
    <SpaceRowButton
      icon={spaceIconFor(props.entry.space)}
      iconClass={
        props.entry.state === "working" || props.entry.active
          ? "text-river-deep"
          : props.entry.state === "failed"
            ? "text-danger"
            : "text-ink-muted"
      }
      active={props.entry.active}
      title={props.entry.title}
      subtitle={subtitle()}
      trailing={
        props.entry.state === "working" ? (
          <span class="text-shimmer flex-none font-mono text-[10.5px] font-medium">
            {t("desktop.sessionStateWorking")}
          </span>
        ) : undefined
      }
      onClick={props.onSelect}
    />
  );
}

function OrchestratorThreadSections(props: {
  model: AssistantPanelModel;
  codingSessions?: CodingSwitcherSessions | undefined;
  normalizedFilter: string;
  readyToReview: readonly InboxItem[];
  needsYou: readonly InboxItem[];
  runningBuilds: readonly RunningBuildThread[];
  activeCodingThreads: readonly FlatCodingThreadEntry[];
  idleCodingThreads: readonly FlatCodingThreadEntry[];
  ticketThreads: readonly Ticket[];
  onClose: () => void;
}) {
  const target = () => props.model.chatTarget();
  const selectTarget = (next: ChatTarget) => {
    props.model.selectChatTarget(next);
    props.onClose();
  };

  const selectCodingEntry = (entry: FlatCodingThreadEntry) => {
    if (entry.sessionId && props.codingSessions) {
      props.codingSessions.onSelectSession(entry.space, entry.sessionId);
      props.onClose();
      return;
    }
    selectTarget({ kind: "coding", space: entry.space });
  };

  const showOrchestrator = () =>
    matchesSwitcherText(
      props.normalizedFilter,
      t("desktop.orchestrator"),
      props.model.selectedProject()?.name,
      t("desktop.paletteKeywordsAssistant"),
    );

  const activeCount = () =>
    props.readyToReview.length +
    props.needsYou.length +
    props.runningBuilds.length +
    props.activeCodingThreads.length;

  const hasRecentThreads = () =>
    props.idleCodingThreads.length > 0 || props.ticketThreads.length > 0;

  const hasAnyRows = () => showOrchestrator() || activeCount() > 0 || hasRecentThreads();

  return (
    <>
      <Show when={showOrchestrator()}>
        <SpaceRowButton
          icon="agent"
          iconClass="text-river-deep"
          rowClass="is-main"
          active={target().kind === "orchestrator"}
          title={t("desktop.orchestrator")}
          onClick={() => selectTarget({ kind: "orchestrator" })}
        />
      </Show>

      <Show when={activeCount() > 0}>
        <ThreadGroup label={t("desktop.groupActiveAndAttention", { count: activeCount() })}>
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

          <For each={props.runningBuilds} keyed={(entry) => entry.change.id}>
            {(entry) => (
              <ThreadRowButton
                dotClass="is-running bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]"
                active={props.model.assistantTicketID() === entry().change.ticketId}
                refCode={ticketReference(entry().change.ticketId)}
                title={entry().ticket?.title ?? t("desktop.activeBuild")}
                subtitle={buildStatusSummary(entry().change)}
                shimmerSubtitle
                onClick={() => {
                  props.model.openTicketThread(entry().change.ticketId);
                  props.onClose();
                }}
              />
            )}
          </For>

          <For each={props.activeCodingThreads} keyed={(entry) => entry.id}>
            {(entry) => (
              <CodingSessionRow entry={entry()} onSelect={() => selectCodingEntry(entry())} />
            )}
          </For>
        </ThreadGroup>
      </Show>

      <Show when={hasRecentThreads()}>
        <ThreadGroup label={t("desktop.groupRecentThreads")}>
          <For each={props.idleCodingThreads} keyed={(entry) => entry.id}>
            {(entry) => (
              <CodingSessionRow entry={entry()} onSelect={() => selectCodingEntry(entry())} />
            )}
          </For>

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

      <Show when={!hasAnyRows() && props.normalizedFilter}>
        <p class="m-0 px-2.5 py-3 text-center text-xs text-ink-muted">
          {t("desktop.noThreadsMatching", { query: props.normalizedFilter })}
        </p>
      </Show>
    </>
  );
}
