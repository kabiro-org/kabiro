import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { Change, Ticket } from "../../coding/change/contracts";
import type { PersonalCodingSpace } from "../../coding/workspace/contracts";
import type { InboxItem } from "../../planning/inbox/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { t } from "../i18n/client";
import { createChangeEffect } from "../realtime/reads";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { Input } from "../ui/input";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import type { ChatTarget } from "./desktop-space-state";
import { type DesktopContext, isRunningProjectChange } from "./kabiro-view-models";
import { buildStatusSummary, RunningTasksFooter } from "./orchestrator-objects";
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

export { RunningTasksFooter };

function formatRelativeStamp(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return undefined;
  const diffSec = Math.max(0, Math.floor((Date.now() - parsed) / 1_000));
  if (diffSec < 60) return t("desktop.relativeNow");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t("desktop.relativeMinutes", { count: diffMin });
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return t("desktop.relativeHours", { count: diffHours });
  return t("desktop.relativeDays", { count: Math.floor(diffHours / 24) });
}

function cleanPreviewSnippet(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/\[@([^\]]+)\]\(kabiro-person:[^)]+\)/g, "@$1")
    .replace(/[#*_`>~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || undefined;
}

function useThreadListModel(
  getDesktop: () => DesktopContext,
  getCodingSessions: () => CodingSwitcherSessions | undefined,
  getFrozenOrder: () => readonly string[],
) {
  const [filterQuery, setFilterQuery] = createSignal("");

  const runningBuilds = createMemo(() => {
    const { signals, board } = getDesktop().core;
    const projectID = signals.selectedProjectID();
    const tickets = board.ticketList();
    return signals
      .changes()
      .filter((change) => isRunningProjectChange(change, projectID))
      .map((change) => ({
        change,
        ticket: tickets.find((candidate) => candidate.id === change.ticketId),
      }));
  });

  const allTicketThreads = createMemo<Ticket[]>(() => {
    const { board } = getDesktop().core;
    const { derived } = getDesktop();
    const runningIDs = new Set(runningBuilds().map((entry) => entry.change.ticketId));
    const needsIDs = new Set(
      derived
        .needsYouItems()
        .map((item) => item.ticketId)
        .filter((id): id is string => Boolean(id)),
    );
    const list = board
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
    const order = getFrozenOrder();
    if (order.length === 0) return list;
    const rank = new Map(order.map((id, idx) => [id, idx]));
    return [...list].sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999));
  });

  const normalizedFilter = () => filterQuery().trim().toLowerCase();

  const matchesFilter = (title: string, ticketID?: string | null, extra?: string) =>
    matchesSwitcherText(
      normalizedFilter(),
      title,
      ticketID ? ticketReference(ticketID) : undefined,
      extra,
    );

  const flatCodingThreads = createMemo<FlatCodingThreadEntry[]>(() => {
    const { signals, permissions } = getDesktop().core;
    if (!permissions.canDevelopProject()) return [];
    const target = signals.chatTarget();
    const activeSpace: PersonalCodingSpace | undefined =
      target.kind === "coding" ? target.space : undefined;
    const coding = getCodingSessions();
    const spaces: Array<{
      space: PersonalCodingSpace;
      label: string;
      keywords: string;
      sessions: ReturnType<CodingSwitcherSessions["sessionsFor"]>;
    }> = [
      {
        space: "system",
        label: t("common.system"),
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
    getDesktop()
      .derived.needsYouItems()
      .filter(
        (item) =>
          item.target === "review" && matchesFilter(item.ticketTitle || item.title, item.ticketId),
      )
      .slice(0, 6),
  );

  const filteredNeedsYou = createMemo(() =>
    getDesktop()
      .derived.needsYouItems()
      .filter(
        (item) =>
          item.target !== "review" && matchesFilter(item.ticketTitle || item.title, item.ticketId),
      )
      .slice(0, 6),
  );

  const filteredOtherProjects = createMemo(() =>
    getDesktop()
      .derived.otherProjectsNeedsYouItems()
      .filter((item) =>
        matchesFilter(item.ticketTitle || item.title, item.ticketId, item.projectName),
      )
      .slice(0, 6),
  );

  const filteredRunning = createMemo(() => {
    const shownNeedsIDs = new Set(
      getDesktop()
        .derived.needsYouItems()
        .map((item) => item.ticketId)
        .filter((id): id is string => Boolean(id)),
    );
    return runningBuilds().filter(
      (entry) =>
        !shownNeedsIDs.has(entry.change.ticketId) &&
        matchesFilter(entry.ticket?.title ?? t("desktop.activeBuild"), entry.change.ticketId),
    );
  });

  const ticketThreads = createMemo<Ticket[]>(() => {
    const limit = normalizedFilter() ? 12 : 8;
    return allTicketThreads()
      .filter((ticket) => matchesFilter(ticket.title, ticket.id))
      .slice(0, limit);
  });

  const showFilter = createMemo(
    () =>
      flatCodingThreads().length +
        getDesktop().derived.allNeedsYouItems().length +
        runningBuilds().length +
        allTicketThreads().length >
      4,
  );

  return {
    filterQuery,
    setFilterQuery,
    normalizedFilter,
    allTicketThreads,
    flatCodingThreads,
    activeCodingThreads,
    idleCodingThreads,
    filteredReadyToReview,
    filteredNeedsYou,
    filteredOtherProjects,
    filteredRunning,
    ticketThreads,
    showFilter,
  };
}

/**
 * Linear, flat in-panel Thread Switcher (Split View):
 * 1. Orchestrator anchor
 * 2. Active & waiting (ready to review, needs you, running builds & working coding sessions)
 * 3. Threads (Personal Coding sessions + recent Ticket threads)
 * 4. Other projects (only when waiting items exist in another project)
 */
export function OrchestratorThreadSwitcher(props: {
  desktop: DesktopContext;
  codingSessions?: CodingSwitcherSessions | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: JSX.Element;
  triggerAriaLabel?: string | undefined;
}) {
  let filterRef: HTMLInputElement | undefined;
  const [frozenTicketOrder, setFrozenTicketOrder] = createSignal<readonly string[]>([]);
  const model = useThreadListModel(
    () => props.desktop,
    () => props.codingSessions,
    frozenTicketOrder,
  );

  createChangeEffect(
    () => props.open,
    (isOpen) => {
      if (!isOpen) {
        model.setFilterQuery("");
        setFrozenTicketOrder([]);
        return;
      }
      setFrozenTicketOrder(model.allTicketThreads().map((ticket) => ticket.id));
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
        initialFocus={model.showFilter() ? "input" : ".chat-thread-row"}
        class="chat-thread-switcher flex w-[min(340px,calc(100vw-24px))] max-h-[min(65vh,460px)] flex-col gap-1 overflow-y-auto p-1.5 shadow-window normal-case tracking-normal [&_.chat-thread-meta>small:empty]:hidden"
        aria-label={t("desktop.threadsAndNotificationsAria")}
        onKeyDown={handleSwitcherKeyDown}
      >
        <Show when={model.showFilter()}>
          <div class="chat-thread-filter">
            <Input
              ref={(element) => {
                filterRef = element;
              }}
              type="search"
              class="w-full h-[30px] min-h-[30px] px-2.5 py-0 border border-line-subtle rounded-sm bg-input text-ink text-xs focus-visible:outline-2 focus-visible:outline-focus focus-visible:-outline-offset-1 focus-visible:border-line-accent"
              aria-label={t("desktop.filterThreadsAria")}
              placeholder={t("desktop.filterThreadsPlaceholder")}
              value={model.filterQuery()}
              onValueChange={(value) => model.setFilterQuery(value)}
            />
          </div>
        </Show>

        <OrchestratorThreadSections
          desktop={props.desktop}
          codingSessions={props.codingSessions}
          normalizedFilter={model.normalizedFilter()}
          readyToReview={model.filteredReadyToReview()}
          needsYou={model.filteredNeedsYou()}
          otherProjects={model.filteredOtherProjects()}
          runningBuilds={model.filteredRunning()}
          activeCodingThreads={model.activeCodingThreads()}
          idleCodingThreads={model.idleCodingThreads()}
          ticketThreads={model.ticketThreads()}
          stayInFullChat={false}
          onClose={() => props.onOpenChange(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

/**
 * Persistent Telegram-Desktop left sidebar shown when Chat is expanded full-width.
 */
export function TelegramThreadsSidebar(props: {
  desktop: DesktopContext;
  codingSessions?: CodingSwitcherSessions | undefined;
}) {
  const model = useThreadListModel(
    () => props.desktop,
    () => props.codingSessions,
    () => [],
  );

  return (
    <aside
      class="telegram-threads-sidebar flex h-full w-[272px] min-w-[236px] flex-none flex-col border-r border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_32%,transparent)]"
      aria-label={t("desktop.threadsSidebarAria")}
    >
      <div class="flex flex-none items-center px-2.5 pt-2.5 pb-1.5">
        <Input
          type="search"
          class="w-full h-[30px] min-h-[30px] px-2.5 py-0 border border-line-subtle rounded-pill bg-input text-ink text-xs focus-visible:outline-2 focus-visible:outline-focus focus-visible:-outline-offset-1 focus-visible:border-line-accent"
          aria-label={t("desktop.filterThreadsAria")}
          placeholder={t("desktop.filterThreadsPlaceholder")}
          value={model.filterQuery()}
          onValueChange={(value) => model.setFilterQuery(value)}
        />
      </div>
      <div class="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-1.5 pb-3 [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent] [&_.chat-thread-meta>small:empty]:hidden">
        <OrchestratorThreadSections
          desktop={props.desktop}
          codingSessions={props.codingSessions}
          normalizedFilter={model.normalizedFilter()}
          readyToReview={model.filteredReadyToReview()}
          needsYou={model.filteredNeedsYou()}
          otherProjects={model.filteredOtherProjects()}
          runningBuilds={model.filteredRunning()}
          activeCodingThreads={model.activeCodingThreads()}
          idleCodingThreads={model.idleCodingThreads()}
          ticketThreads={model.ticketThreads()}
          stayInFullChat
          onClose={() => {}}
        />
      </div>
    </aside>
  );
}

function inboxKindTag(item: InboxItem): string {
  if (item.target === "review") return t("desktop.statusReadyForReview");
  if (item.target === "coding") return t("desktop.inboxKindBuildNeedsYou");
  if (item.id.startsWith("question:")) return t("desktop.statusNeedsYourReply");
  if (item.id.startsWith("requirement:")) return t("tickets.reviewProposalPill");
  if (item.id.startsWith("design:")) return t("tickets.chapterTechnicalDesign");
  if (item.id.startsWith("turn:")) return t("common.actionNeeded");
  if (item.target === "conversation") return t("desktop.statusNeedsYourReply");
  return t("common.actionNeeded");
}

interface RunningBuildThread {
  readonly change: Change;
  readonly ticket: Ticket | undefined;
}

const THREAD_REF_CLASS =
  "chat-thread-ref flex-none font-mono text-[10.5px] font-semibold leading-none text-river-deep";

function ThreadGroup(props: { label: string; labelClass?: string; children: JSX.Element }) {
  return (
    <div class="chat-thread-group mt-1 flex flex-col gap-0.5 border-t border-line-subtle/75 pt-1.5 first:mt-0 first:border-t-0 first:pt-0">
      <div
        class={`chat-thread-group-label px-2 py-0.5 font-sans text-[11px] font-medium leading-[1.2] ${props.labelClass ?? "text-ink-faint"}`}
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
  stamp?: string | undefined;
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
          <span class="min-w-0 flex-1 truncate">{props.title}</span>
          <Show when={props.stamp}>
            {(stamp) => (
              <span class="ms-auto flex-none font-sans text-[10px] font-normal tabular-nums text-ink-faint">
                {stamp()}
              </span>
            )}
          </Show>
        </strong>
        <Show when={props.subtitle}>
          {(sub) => (
            <small class={props.shimmerSubtitle ? "text-shimmer!" : undefined}>{sub()}</small>
          )}
        </Show>
      </span>
      <Show when={props.active && !props.stamp}>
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
  const stamp = () => formatRelativeStamp(props.entry.updatedAt);
  const subtitle = () => {
    if (props.entry.state === "working") {
      return `${props.entry.spaceLabel} · ${t("desktop.sessionStateWorking")}`;
    }
    if (props.entry.state === "failed") {
      return `${props.entry.spaceLabel} · ${t("common.chatActivityFailed")}`;
    }
    return props.entry.title !== props.entry.spaceLabel
      ? `${props.entry.spaceLabel} · ${t("desktop.liveWorkspace")}`
      : t("desktop.liveWorkspace");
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
      showCheck={false}
      title={props.entry.title}
      subtitle={subtitle()}
      trailing={
        props.entry.state === "working" ? (
          <span class="text-shimmer flex-none font-sans text-[10.5px] font-medium">
            {t("desktop.sessionStateWorking")}
          </span>
        ) : stamp() ? (
          <span class="flex-none font-sans text-[10px] tabular-nums text-ink-faint">{stamp()}</span>
        ) : undefined
      }
      onClick={props.onSelect}
    />
  );
}

function OrchestratorThreadSections(props: {
  desktop: DesktopContext;
  codingSessions?: CodingSwitcherSessions | undefined;
  normalizedFilter: string;
  readyToReview: readonly InboxItem[];
  needsYou: readonly InboxItem[];
  otherProjects: readonly InboxItem[];
  runningBuilds: readonly RunningBuildThread[];
  activeCodingThreads: readonly FlatCodingThreadEntry[];
  idleCodingThreads: readonly FlatCodingThreadEntry[];
  ticketThreads: readonly Ticket[];
  stayInFullChat: boolean;
  onClose: () => void;
}) {
  const { signals, board } = props.desktop.core;
  const { inboxState } = props.desktop.controllers;
  const { spaceActions } = props.desktop.commands;
  const { derived } = props.desktop;

  const target = () => signals.chatTarget();
  const selectTarget = (next: ChatTarget) => {
    void spaceActions.selectChatTarget(next, { openDock: !props.stayInFullChat });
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
      board.selectedProject()?.name,
      t("desktop.paletteKeywordsAssistant"),
    );

  const activeCount = () =>
    props.readyToReview.length +
    props.needsYou.length +
    props.runningBuilds.length +
    props.activeCodingThreads.length;

  const hasRecentThreads = () =>
    props.idleCodingThreads.length > 0 || props.ticketThreads.length > 0;

  const hasAnyRows = () =>
    showOrchestrator() || activeCount() > 0 || hasRecentThreads() || props.otherProjects.length > 0;

  return (
    <>
      <Show when={showOrchestrator()}>
        <SpaceRowButton
          icon="agent"
          iconClass="text-river-deep"
          rowClass="is-main"
          active={target().kind === "orchestrator"}
          title={t("desktop.orchestrator")}
          subtitle={board.selectedProject()?.name}
          onClick={() => selectTarget({ kind: "orchestrator" })}
        />
      </Show>

      <Show when={activeCount() > 0}>
        <ThreadGroup label={t("desktop.groupActiveAndAttention", { count: activeCount() })}>
          <For each={props.readyToReview} keyed={(item) => item.id}>
            {(item) => {
              const preview = () => cleanPreviewSnippet(item().preview);
              return (
                <div class="chat-thread-item-wrap flex items-center gap-1">
                  <ThreadRowButton
                    rowClass="is-ready"
                    dotClass="is-ready bg-success"
                    active={Boolean(
                      item().ticketId && signals.assistantTicketID() === item().ticketId,
                    )}
                    refCode={item().ticketId ? ticketReference(item().ticketId ?? "") : undefined}
                    title={item().ticketTitle || item().title}
                    subtitle={
                      preview()
                        ? `${t("desktop.readyToReview")} · ${preview()}`
                        : t("desktop.readyToReview")
                    }
                    stamp={formatRelativeStamp(item().createdAt)}
                    onClick={() => {
                      props.onClose();
                      if (props.stayInFullChat && item().ticketId) {
                        void spaceActions.selectChatTarget(
                          { kind: "ticket", ticketID: item().ticketId ?? "" },
                          { openDock: false },
                        );
                        return;
                      }
                      void derived.openInboxFromHome(item(), false);
                    }}
                  />
                </div>
              );
            }}
          </For>

          <For each={props.needsYou} keyed={(item) => item.id}>
            {(item) => {
              const title = () => item().ticketTitle || item().title;
              const preview = () => cleanPreviewSnippet(item().preview);
              return (
                <div class="chat-thread-item-wrap flex items-center gap-1">
                  <ThreadRowButton
                    rowClass="is-attention"
                    dotClass="is-amber bg-warning"
                    active={Boolean(
                      item().ticketId && signals.assistantTicketID() === item().ticketId,
                    )}
                    refCode={item().ticketId ? ticketReference(item().ticketId ?? "") : undefined}
                    title={title()}
                    subtitle={preview() ?? inboxKindTag(item())}
                    stamp={formatRelativeStamp(item().createdAt)}
                    onClick={() => {
                      props.onClose();
                      if (
                        item().ticketId &&
                        (props.stayInFullChat ||
                          item().target === "conversation" ||
                          item().target === "coding")
                      ) {
                        void spaceActions.selectChatTarget(
                          { kind: "ticket", ticketID: item().ticketId ?? "" },
                          { openDock: !props.stayInFullChat },
                        );
                        return;
                      }
                      void derived.openInboxFromHome(item(), false);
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
                        void inboxState.inbox.mark(item(), "archive");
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
                active={signals.assistantTicketID() === entry().change.ticketId}
                refCode={ticketReference(entry().change.ticketId)}
                title={entry().ticket?.title ?? t("desktop.activeBuild")}
                subtitle={buildStatusSummary(entry().change)}
                shimmerSubtitle
                onClick={() => {
                  void spaceActions.selectChatTarget(
                    { kind: "ticket", ticketID: entry().change.ticketId },
                    { openDock: !props.stayInFullChat },
                  );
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
                active={signals.assistantTicketID() === ticket().id}
                refCode={ticketReference(ticket().id)}
                title={ticket().title}
                subtitle={cleanPreviewSnippet(ticket().description)}
                onClick={() => {
                  void spaceActions.selectChatTarget(
                    { kind: "ticket", ticketID: ticket().id },
                    { openDock: !props.stayInFullChat },
                  );
                  props.onClose();
                }}
              />
            )}
          </For>
        </ThreadGroup>
      </Show>

      <Show when={props.otherProjects.length > 0}>
        <ThreadGroup label={t("desktop.groupOtherProjects", { count: props.otherProjects.length })}>
          <For each={props.otherProjects} keyed={(item) => item.id}>
            {(item) => {
              const preview = () => cleanPreviewSnippet(item().preview);
              const isReview = () => item().target === "review";
              return (
                <ThreadRowButton
                  rowClass={isReview() ? "is-ready" : "is-attention"}
                  dotClass={isReview() ? "is-ready bg-success" : "is-amber bg-warning"}
                  active={false}
                  refCode={item().ticketId ? ticketReference(item().ticketId ?? "") : undefined}
                  title={item().ticketTitle || item().title}
                  subtitle={
                    preview()
                      ? `${item().projectName} · ${preview()}`
                      : `${item().projectName} · ${inboxKindTag(item())}`
                  }
                  stamp={formatRelativeStamp(item().createdAt)}
                  onClick={() => {
                    props.onClose();
                    void derived.openCrossProjectInboxItem(item(), false);
                  }}
                />
              );
            }}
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
