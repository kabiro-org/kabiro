import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { Ticket } from "../../coding/change/contracts";
import type { PersonalCodingSpace } from "../../coding/workspace/contracts";
import type { InboxItem } from "../../planning/inbox/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { type TranslationKey, t } from "../i18n/client";
import { createChangeEffect } from "../realtime/reads";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { Input } from "../ui/input";
import { HEADER_SWITCHER_TRIGGER_CLASS } from "../ui/menu";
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
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(parsed)) return undefined;
  const diffSec = Math.max(0, Math.floor((Date.now() - parsed) / 1_000));
  if (diffSec < 60) return t("desktop.relativeNow");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t("desktop.relativeMinutes", { count: diffMin });
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return t("desktop.relativeHours", { count: diffHours });
  return t("desktop.relativeDays", { count: Math.floor(diffHours / 24) });
}

const cleanPreviewSnippet = (raw: string | undefined): string | undefined =>
  raw
    ?.replace(/\[@([^\]]+)\]\(kabiro-person:[^)]+\)/g, "@$1")
    .replace(/[#*_`>~]+/g, "")
    .replace(/\s+/g, " ")
    .trim() || undefined;

const SPACE_META: readonly {
  space: PersonalCodingSpace;
  labelKey: TranslationKey;
  keywordsKey: TranslationKey;
}[] = [
  { space: "system", labelKey: "common.system", keywordsKey: "desktop.paletteKeywordsSystem" },
  { space: "agents", labelKey: "desktop.agents", keywordsKey: "desktop.paletteKeywordsAgents" },
  { space: "ide", labelKey: "desktop.ide", keywordsKey: "desktop.paletteKeywordsIde" },
];

function useThreadListModel(
  getDesktop: () => DesktopContext,
  getCodingSessions: () => CodingSwitcherSessions | undefined,
  getFrozenOrder: () => readonly string[],
) {
  const [filterQuery, setFilterQuery] = createSignal("");
  const normalizedFilter = () => filterQuery().trim().toLowerCase();
  const matchesFilter = (title: string, ticketID?: string | null, extra?: string) =>
    matchesSwitcherText(
      normalizedFilter(),
      title,
      ticketID ? ticketReference(ticketID) : undefined,
      extra,
    );

  const runningBuilds = createMemo(() => {
    const { signals, board } = getDesktop().core;
    const projectID = signals.selectedProjectID();
    const tickets = board.ticketList();
    return signals
      .changes()
      .filter((change) => isRunningProjectChange(change, projectID))
      .map((change) => ({ change, ticket: tickets.find((c) => c.id === change.ticketId) }));
  });

  const needsTicketIDs = createMemo(
    () =>
      new Set(
        getDesktop()
          .derived.needsYouItems()
          .map((item) => item.ticketId)
          .filter((id): id is string => Boolean(id)),
      ),
  );

  const allTicketThreads = createMemo<Ticket[]>(() => {
    const runningIDs = new Set(runningBuilds().map((entry) => entry.change.ticketId));
    const needsIDs = needsTicketIDs();
    const list = getDesktop()
      .core.board.ticketList()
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
    if (!order.length) return list;
    const rank = new Map(order.map((id, idx) => [id, idx]));
    return [...list].sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999));
  });

  const flatCodingThreads = createMemo<FlatCodingThreadEntry[]>(() => {
    const { signals, permissions } = getDesktop().core;
    if (!permissions.canDevelopProject()) return [];
    const target = signals.chatTarget();
    const coding = getCodingSessions();
    return resolveFlatCodingThreads({
      spaces: SPACE_META.map(({ space, labelKey, keywordsKey }) => ({
        space,
        label: t(labelKey),
        keywords: `${t(keywordsKey)} coding`,
        sessions: coding?.sessionsFor(space) ?? [],
      })),
      activeSpace: target.kind === "coding" ? target.space : undefined,
      activeSessionId: coding?.activeSessionId(),
      query: normalizedFilter(),
    });
  });

  const filterInbox = (
    items: readonly InboxItem[],
    predicate: (item: InboxItem) => boolean,
    includeProject = false,
  ) =>
    items
      .filter(
        (item) =>
          predicate(item) &&
          matchesFilter(
            item.ticketTitle || item.title,
            item.ticketId,
            includeProject ? item.projectName : undefined,
          ),
      )
      .slice(0, 6);

  return {
    filterQuery,
    setFilterQuery,
    normalizedFilter,
    allTicketThreads,
    activeCodingThreads: createMemo(() => flatCodingThreads().filter((e) => e.state === "working")),
    idleCodingThreads: createMemo(() => flatCodingThreads().filter((e) => e.state !== "working")),
    filteredReadyToReview: createMemo(() =>
      filterInbox(getDesktop().derived.needsYouItems(), (item) => item.target === "review"),
    ),
    filteredNeedsYou: createMemo(() =>
      filterInbox(getDesktop().derived.needsYouItems(), (item) => item.target !== "review"),
    ),
    filteredOtherProjects: createMemo(() =>
      filterInbox(getDesktop().derived.otherProjectsNeedsYouItems(), () => true, true),
    ),
    filteredRunning: createMemo(() => {
      const shownNeeds = needsTicketIDs();
      return runningBuilds().filter(
        (entry) =>
          !shownNeeds.has(entry.change.ticketId) &&
          matchesFilter(entry.ticket?.title ?? t("desktop.activeBuild"), entry.change.ticketId),
      );
    }),
    ticketThreads: createMemo<Ticket[]>(() =>
      allTicketThreads()
        .filter((ticket) => matchesFilter(ticket.title, ticket.id))
        .slice(0, normalizedFilter() ? 12 : 8),
    ),
    showFilter: createMemo(
      () =>
        flatCodingThreads().length +
          getDesktop().derived.allNeedsYouItems().length +
          runningBuilds().length +
          allTicketThreads().length >
        4,
    ),
  };
}

type ThreadListModel = ReturnType<typeof useThreadListModel>;

function ThreadFilterInput(props: {
  value: string;
  onValueChange: (value: string) => void;
  variant: "menu" | "sidebar";
  ref?: ((element: HTMLInputElement) => void) | undefined;
}) {
  const input = (className: string) => (
    <Input
      ref={props.ref}
      type="search"
      class={className}
      aria-label={t("desktop.filterThreadsAria")}
      placeholder={t("desktop.filterThreadsPlaceholder")}
      value={props.value}
      onValueChange={props.onValueChange}
    />
  );
  return (
    <Show
      when={props.variant === "menu"}
      fallback={input(
        "w-full h-[30px] min-h-[30px] px-2.5 py-0 border border-line-subtle rounded-pill bg-input text-ink text-xs focus-visible:outline-2 focus-visible:outline-focus focus-visible:-outline-offset-1 focus-visible:border-line-accent",
      )}
    >
      <div class="chat-thread-filter -mx-1.5 -mt-1.5 mb-0.5 flex items-center gap-1.5 border-b border-line-subtle px-3 py-1.5">
        <span
          class="inline-grid size-3.5 flex-none place-items-center text-ink-faint [&_svg]:size-3.5"
          aria-hidden="true"
        >
          <Icon name="search" />
        </span>
        {input(
          "h-6 min-h-6 w-full border-0 bg-transparent px-0 py-0 text-xs text-ink shadow-none outline-none placeholder:text-ink-faint focus-visible:outline-none",
        )}
      </div>
    </Show>
  );
}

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
      } else {
        setFrozenTicketOrder(model.allTicketThreads().map((ticket) => ticket.id));
      }
    },
  );

  return (
    <Popover open={props.open} onOpenChange={props.onOpenChange}>
      <PopoverTrigger
        class={`chat-header-switcher-trigger ${HEADER_SWITCHER_TRIGGER_CLASS} font-semibold`}
        aria-label={props.triggerAriaLabel}
      >
        {props.trigger}
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={6}
        initialFocus={model.showFilter() ? "input" : ".chat-thread-row"}
        class="chat-thread-switcher glass-menu flex w-[min(340px,calc(100vw-24px))] max-h-[min(65vh,460px)] flex-col gap-0.5 overflow-y-auto shadow-float normal-case tracking-normal [&_.chat-thread-meta>small:empty]:hidden"
        aria-label={t("desktop.threadsAndNotificationsAria")}
        onKeyDown={(event) =>
          navigatePopoverList(event.currentTarget as HTMLElement, ".chat-thread-row", event, {
            allowFromInput: true,
            searchInput: filterRef,
            selectFirstOnEnter: true,
          })
        }
      >
        <Show when={model.showFilter()}>
          <ThreadFilterInput
            ref={(el) => {
              filterRef = el;
            }}
            variant="menu"
            value={model.filterQuery()}
            onValueChange={model.setFilterQuery}
          />
        </Show>
        <OrchestratorThreadSections
          desktop={props.desktop}
          codingSessions={props.codingSessions}
          model={model}
          stayInFullChat={false}
          onClose={() => props.onOpenChange(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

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
        <ThreadFilterInput
          variant="sidebar"
          value={model.filterQuery()}
          onValueChange={model.setFilterQuery}
        />
      </div>
      <div class="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-1.5 pb-3 [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent] [&_.chat-thread-meta>small:empty]:hidden">
        <OrchestratorThreadSections
          desktop={props.desktop}
          codingSessions={props.codingSessions}
          model={model}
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
  return t(item.target === "conversation" ? "desktop.statusNeedsYourReply" : "common.actionNeeded");
}

const THREAD_REF_CLASS =
  "chat-thread-ref flex-none font-mono text-[10.5px] font-semibold leading-none text-river-deep";

function ThreadGroup(props: { label: string; children: JSX.Element }) {
  return (
    <div class="chat-thread-group mt-1 flex flex-col gap-0.5 border-t border-line-subtle/75 pt-1.5 first:mt-0 first:border-t-0 first:pt-0">
      <div class="chat-thread-group-label px-2 py-0.5 font-sans text-[11px] font-medium leading-[1.2] text-ink-faint">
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
      <span class="inline-grid size-4 flex-none place-items-center" aria-hidden="true">
        <span class={`chat-thread-dot size-[7px] rounded-full ${props.dotClass}`} />
      </span>
      <span class={THREAD_META_CLASS}>
        <strong>
          <Show when={props.refCode}>{(ref) => <span class={THREAD_REF_CLASS}>{ref()}</span>}</Show>
          <span class="min-w-0 flex-1 truncate">{props.title}</span>
        </strong>
        <Show when={props.subtitle}>
          {(sub) => (
            <small class={props.shimmerSubtitle ? "text-shimmer!" : undefined}>{sub()}</small>
          )}
        </Show>
      </span>
      <Show when={props.stamp || props.active}>
        <span class="ms-auto flex flex-none items-center gap-1.5">
          <Show when={props.stamp}>
            {(stamp) => (
              <span class="flex-none font-sans text-[10px] font-normal tabular-nums text-ink-faint">
                {stamp()}
              </span>
            )}
          </Show>
          <Show when={props.active}>
            <span
              class="chat-thread-check inline-grid size-3.5 flex-none place-items-center text-river-deep [&_svg]:size-[13px]"
              aria-hidden="true"
            >
              <Icon name="check" />
            </span>
          </Show>
        </span>
      </Show>
    </Button>
  );
}

function CodingSessionRow(props: { entry: FlatCodingThreadEntry; onSelect: () => void }) {
  const stamp = () => formatRelativeStamp(props.entry.updatedAt);
  const subtitle = () => {
    const e = props.entry;
    if (e.state === "working") return `${e.spaceLabel} · ${t("desktop.sessionStateWorking")}`;
    if (e.state === "failed") return `${e.spaceLabel} · ${t("common.chatActivityFailed")}`;
    return e.title !== e.spaceLabel
      ? `${e.spaceLabel} · ${t("desktop.liveWorkspace")}`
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
      showCheck={props.entry.active}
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
  model: ThreadListModel;
  stayInFullChat: boolean;
  onClose: () => void;
}) {
  const { signals, board } = props.desktop.core;
  const { inboxState } = props.desktop.controllers;
  const { spaceActions } = props.desktop.commands;
  const { derived } = props.desktop;

  const selectTarget = (next: ChatTarget) => {
    void spaceActions.selectChatTarget(next, { openDock: !props.stayInFullChat });
    props.onClose();
  };
  const selectCodingEntry = (entry: FlatCodingThreadEntry) => {
    if (entry.sessionId && props.codingSessions) {
      props.codingSessions.onSelectSession(entry.space, entry.sessionId);
      props.onClose();
    } else {
      selectTarget({ kind: "coding", space: entry.space });
    }
  };

  const showOrchestrator = () =>
    matchesSwitcherText(
      props.model.normalizedFilter(),
      t("desktop.orchestrator"),
      board.selectedProject()?.name,
      t("desktop.paletteKeywordsAssistant"),
    );
  const activeCount = () =>
    props.model.filteredReadyToReview().length +
    props.model.filteredNeedsYou().length +
    props.model.filteredRunning().length +
    props.model.activeCodingThreads().length;
  const hasRecentThreads = () =>
    props.model.idleCodingThreads().length > 0 || props.model.ticketThreads().length > 0;
  const readyTicketIDs = () =>
    new Set(
      props.model
        .filteredReadyToReview()
        .map((item) => item.ticketId)
        .filter((id): id is string => Boolean(id)),
    );
  const hasAnyRows = () =>
    showOrchestrator() ||
    activeCount() > 0 ||
    hasRecentThreads() ||
    props.model.filteredOtherProjects().length > 0;

  return (
    <>
      <Show when={showOrchestrator()}>
        <SpaceRowButton
          icon="agent"
          iconClass="text-river-deep"
          rowClass="is-main"
          active={signals.chatTarget().kind === "orchestrator"}
          title={t("desktop.orchestrator")}
          subtitle={board.selectedProject()?.name}
          onClick={() => selectTarget({ kind: "orchestrator" })}
        />
      </Show>

      <Show when={activeCount() > 0}>
        <ThreadGroup label={t("desktop.groupActiveAndAttention", { count: activeCount() })}>
          <For each={props.model.filteredReadyToReview()} keyed={(item) => item.id}>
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
                      if (props.stayInFullChat && item().ticketId) {
                        selectTarget({ kind: "ticket", ticketID: item().ticketId ?? "" });
                      } else {
                        props.onClose();
                        void derived.openInboxFromHome(item(), false);
                      }
                    }}
                  />
                </div>
              );
            }}
          </For>

          <For each={props.model.filteredNeedsYou()} keyed={(item) => item.id}>
            {(item) => {
              const title = () => item().ticketTitle || item().title;
              return (
                <div class="chat-thread-item-wrap flex items-center gap-1">
                  <ThreadRowButton
                    rowClass="is-attention"
                    dotClass="is-amber bg-warning"
                    active={Boolean(
                      item().ticketId &&
                        signals.assistantTicketID() === item().ticketId &&
                        !readyTicketIDs().has(item().ticketId ?? ""),
                    )}
                    refCode={item().ticketId ? ticketReference(item().ticketId ?? "") : undefined}
                    title={title()}
                    subtitle={cleanPreviewSnippet(item().preview) ?? inboxKindTag(item())}
                    stamp={formatRelativeStamp(item().createdAt)}
                    onClick={() => {
                      if (
                        item().ticketId &&
                        (props.stayInFullChat ||
                          item().target === "conversation" ||
                          item().target === "coding")
                      ) {
                        selectTarget({ kind: "ticket", ticketID: item().ticketId ?? "" });
                      } else {
                        props.onClose();
                        void derived.openInboxFromHome(item(), false);
                      }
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

          <For each={props.model.filteredRunning()} keyed={(entry) => entry.change.id}>
            {(entry) => (
              <ThreadRowButton
                dotClass="is-running bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]"
                active={signals.assistantTicketID() === entry().change.ticketId}
                refCode={ticketReference(entry().change.ticketId)}
                title={entry().ticket?.title ?? t("desktop.activeBuild")}
                subtitle={buildStatusSummary(entry().change)}
                shimmerSubtitle
                onClick={() => selectTarget({ kind: "ticket", ticketID: entry().change.ticketId })}
              />
            )}
          </For>

          <For each={props.model.activeCodingThreads()} keyed={(entry) => entry.id}>
            {(entry) => (
              <CodingSessionRow entry={entry()} onSelect={() => selectCodingEntry(entry())} />
            )}
          </For>
        </ThreadGroup>
      </Show>

      <Show when={hasRecentThreads()}>
        <ThreadGroup label={t("desktop.groupRecentThreads")}>
          <For each={props.model.idleCodingThreads()} keyed={(entry) => entry.id}>
            {(entry) => (
              <CodingSessionRow entry={entry()} onSelect={() => selectCodingEntry(entry())} />
            )}
          </For>
          <For each={props.model.ticketThreads()} keyed={(ticket) => ticket.id}>
            {(ticket) => (
              <ThreadRowButton
                dotClass="bg-ink-faint"
                active={signals.assistantTicketID() === ticket().id}
                refCode={ticketReference(ticket().id)}
                title={ticket().title}
                subtitle={cleanPreviewSnippet(ticket().description)}
                onClick={() => selectTarget({ kind: "ticket", ticketID: ticket().id })}
              />
            )}
          </For>
        </ThreadGroup>
      </Show>

      <Show when={props.model.filteredOtherProjects().length > 0}>
        <ThreadGroup
          label={t("desktop.groupOtherProjects", {
            count: props.model.filteredOtherProjects().length,
          })}
        >
          <For each={props.model.filteredOtherProjects()} keyed={(item) => item.id}>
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
                  subtitle={`${item().projectName} · ${preview() ?? inboxKindTag(item())}`}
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

      <Show when={!hasAnyRows() && props.model.normalizedFilter()}>
        <p class="m-0 px-2.5 py-3 text-center text-xs text-ink-muted">
          {t("desktop.noThreadsMatching", { query: props.model.normalizedFilter() })}
        </p>
      </Show>
    </>
  );
}
