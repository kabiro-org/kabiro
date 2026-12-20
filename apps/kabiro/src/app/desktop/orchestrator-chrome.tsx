import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { Change, Ticket } from "../../coding/change/contracts";
import type { PersonalCodingSessionSummary } from "../../coding/workspace/contracts";
import type { InboxItem } from "../../planning/inbox/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { formatPlural, t } from "../i18n/client";
import { browserOnline } from "../realtime/reads";
import { Button } from "../ui/button";
import { Icon, IconBox, type IconName } from "../ui/icon";
import { Input } from "../ui/input";
import { HEADER_SWITCHER_TRIGGER_CLASS } from "../ui/menu";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { changeStatusLabel } from "./chat-primitives";
import {
  type ChatTarget,
  isRunningProjectChange,
  useDesktopAssistant,
  useDesktopShell,
} from "./desktop-space-state";
import {
  type CodingSwitcherSessions,
  type FlatCodingThreadEntry,
  matchesSwitcherText,
  resolveFlatCodingThreads,
} from "./window-header";

const RUNNING_DOT =
  "chat-thread-dot is-running flex-none size-[7px] rounded-full bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]";
const THREAD_ROW =
  "chat-thread-row flex-auto flex items-center gap-2 min-w-0 py-1.5 px-2 rounded-menu-item text-ink text-left cursor-pointer hover:bg-accent data-[active=true]:bg-[color-mix(in_srgb,var(--material-accent)_72%,transparent)] data-[active=true]:text-river-deep";
const THREAD_META =
  "chat-thread-meta flex flex-col gap-0.5 min-w-0 flex-auto text-left [&>strong]:flex [&>strong]:items-center [&>strong]:gap-1.5 [&>strong]:min-w-0 [&>strong]:text-sm [&>strong]:font-medium [&>strong]:text-ink [&>strong>span:last-child]:truncate [&>small]:truncate [&>small]:text-xs [&>small]:text-ink-faint [&>small]:font-normal [&>small]:normal-case [&>small]:tracking-normal";

type ThreadRow = {
  readonly id: string;
  readonly icon?: IconName | undefined;
  readonly iconClass?: string | undefined;
  readonly dotClass?: string | undefined;
  readonly rowClass?: string | undefined;
  readonly active: boolean;
  readonly refCode?: string | undefined;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly shimmer?: boolean | undefined;
  readonly stamp?: string | undefined;
  readonly working?: boolean | undefined;
  readonly onSelect: () => void;
  readonly onArchive?: (() => void) | undefined;
};

const formatStamp = (iso?: string) => {
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(parsed)) return undefined;
  const sec = Math.max(0, Math.floor((Date.now() - parsed) / 1_000));
  if (sec < 60) return t("desktop.relativeNow");
  const min = Math.floor(sec / 60);
  if (min < 60) return t("desktop.relativeMinutes", { count: min });
  const hrs = Math.floor(min / 60);
  return hrs < 24
    ? t("desktop.relativeHours", { count: hrs })
    : t("desktop.relativeDays", { count: Math.floor(hrs / 24) });
};

const cleanPreview = (raw?: string) =>
  raw
    ?.replace(/\[@([^\]]+)\]\(kabiro-person:[^)]+\)/g, "@$1")
    .replace(/[#*_`>~]+/g, "")
    .replace(/\s+/g, " ")
    .trim() || undefined;

const INBOX_PREFIX_TAGS = [
  ["question:", "desktop.statusNeedsYourReply"],
  ["requirement:", "tickets.reviewProposalPill"],
  ["design:", "tickets.chapterTechnicalDesign"],
  ["turn:", "common.actionNeeded"],
] as const;

const inboxKindTag = (item: InboxItem) =>
  item.target === "review"
    ? t("desktop.statusReadyForReview")
    : item.target === "coding"
      ? t("desktop.inboxKindBuildNeedsYou")
      : t(
          INBOX_PREFIX_TAGS.find(([p]) => item.id.startsWith(p))?.[1] ??
            (item.target === "conversation"
              ? "desktop.statusNeedsYourReply"
              : "common.actionNeeded"),
        );

export function RunningTasksFooter(props: {
  projectID: string | undefined;
  changes: readonly Change[];
  tickets: readonly Ticket[];
  codingSessions?: readonly PersonalCodingSessionSummary[] | undefined;
  excludeTicketID?: string | undefined;
  excludeCodingSessionId?: string | undefined;
  variant?: "chat" | "home";
  onOpenThread: (ticketID: string) => void;
  onOpenCodingSession?: ((sessionId: string) => void) | undefined;
}) {
  const tasks = createMemo(() => {
    const pid = props.projectID;
    if (!pid) return [];
    const byId = new Map(props.tickets.map((tk) => [tk.id, tk]));
    return [
      ...props.changes
        .filter((c) => isRunningProjectChange(c, pid) && c.ticketId !== props.excludeTicketID)
        .map((c) => ({
          id: `change:${c.id}`,
          ref: ticketReference(c.ticketId),
          title: byId.get(c.ticketId)?.title ?? t("desktop.ticketImplementation"),
          summary: changeStatusLabel(c),
          open: () => props.onOpenThread(c.ticketId),
        })),
      ...(props.codingSessions ?? [])
        .filter((s) => s.state === "working" && s.id !== props.excludeCodingSessionId)
        .map((s) => ({
          id: `coding:${s.id}`,
          ref: t("desktop.ide"),
          title: s.title,
          summary: t("desktop.sessionStateWorking"),
          open: () => props.onOpenCodingSession?.(s.id),
        })),
    ];
  });
  const [expanded, setExpanded] = createSignal<boolean>((prev) =>
    tasks().length === 0 ? false : (prev ?? false),
  );
  const label = () => {
    const list = tasks();
    if (!list.length) return "";
    if (list.length === 1 && list[0]) return `${list[0].ref} · ${list[0].summary}`;
    return formatPlural(
      list.length,
      props.excludeTicketID || props.excludeCodingSessionId
        ? { one: "desktop.otherTasksRunningOne", other: "desktop.otherTasksRunningOther" }
        : { one: "desktop.tasksRunningOne", other: "desktop.tasksRunningOther" },
    );
  };
  const isHome = () => props.variant === "home";

  return (
    <Show when={tasks().length > 0}>
      <div
        class={[
          "running-tasks-footer group/tasks relative flex items-center",
          isHome()
            ? "is-home justify-center mt-1.5 p-0 border-t-0"
            : "pt-1 px-2 pb-1.5 border-t border-[color-mix(in_srgb,var(--line-subtle)_65%,transparent)]",
        ]}
        data-open={expanded() ? "true" : "false"}
      >
        <Popover
          open={expanded()}
          onOpenChange={(next) => {
            const list = tasks();
            if (next && list.length === 1 && list[0]) return void list[0].open();
            setExpanded(next);
          }}
        >
          <PopoverTrigger
            class={`running-tasks-trigger inline-flex items-center gap-1.5 max-w-full min-h-6 pointer-coarse:min-h-11 py-0.5 px-2 border rounded-pill text-ink-muted font-sans text-xs font-medium leading-[1.2] cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:border-line-subtle hover:bg-glass-subtle hover:text-ink ${isHome() ? "border-glass-border bg-[color-mix(in_srgb,var(--material-chrome)_86%,transparent)] [backdrop-filter:var(--backdrop-chrome)] shadow-control" : "border-transparent bg-transparent"}`}
          >
            <span class={RUNNING_DOT} aria-hidden="true" />
            <span class="running-tasks-label text-shimmer truncate">{label()}</span>
            <Show when={tasks().length > 1}>
              <IconBox
                name="chevron"
                class="running-tasks-chevron transition-transform duration-[var(--duration-fast)] ease-standard group-data-[open=true]/tasks:rotate-180 [&_svg]:size-3"
              />
            </Show>
          </PopoverTrigger>
          <PopoverContent
            side="top"
            align={isHome() ? "center" : "start"}
            sideOffset={6}
            class="running-tasks-popover glass-menu grid w-[min(380px,90vw)] gap-1"
            aria-label={t("desktop.runningBackgroundTasksAria")}
          >
            <For each={tasks()} keyed={(task) => task.id}>
              {(task) => (
                <Button
                  variant="ghost"
                  size="sm"
                  class="running-tasks-row flex w-full items-center gap-1.5 rounded-menu-item px-2 py-1.5 text-left text-ink"
                  onClick={() => {
                    setExpanded(false);
                    task().open();
                  }}
                >
                  <span class={RUNNING_DOT} aria-hidden="true" />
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

function ChatThreadRow(props: { item: ThreadRow }) {
  const renderRow = () => (
    <Button
      variant="ghost"
      size="sm"
      class={props.item.rowClass ? `${THREAD_ROW} ${props.item.rowClass}` : THREAD_ROW}
      data-active={props.item.active ? "true" : "false"}
      onClick={props.item.onSelect}
    >
      <Show
        when={props.item.icon}
        fallback={
          <span class="inline-grid size-4 flex-none place-items-center" aria-hidden="true">
            <span class={["chat-thread-dot size-[7px] rounded-full", props.item.dotClass ?? ""]} />
          </span>
        }
      >
        {(icon) => (
          <IconBox
            name={icon()}
            class={`chat-thread-icon size-4 [&_svg]:size-[14px] ${props.item.iconClass ?? ""}`}
          />
        )}
      </Show>
      <span class={THREAD_META}>
        <strong>
          <Show when={props.item.refCode}>
            {(ref) => (
              <span class="chat-thread-ref flex-none font-mono text-[10.5px] font-semibold leading-none text-river-deep">
                {ref()}
              </span>
            )}
          </Show>
          <span class="min-w-0 flex-1 truncate">{props.item.title}</span>
        </strong>
        <Show when={props.item.subtitle}>
          {(sub) => <small class={props.item.shimmer ? "text-shimmer!" : undefined}>{sub()}</small>}
        </Show>
      </span>
      <Show when={props.item.working || props.item.stamp || props.item.active}>
        <span class="ms-auto flex flex-none items-center gap-1.5">
          <Show when={props.item.working}>
            <span class="text-shimmer flex-none font-sans text-[10.5px] font-medium">
              {t("desktop.sessionStateWorking")}
            </span>
          </Show>
          <Show when={!props.item.working ? props.item.stamp : undefined}>
            {(stamp) => (
              <span class="flex-none font-sans text-[10px] font-normal tabular-nums text-ink-faint">
                {stamp()}
              </span>
            )}
          </Show>
          <Show when={props.item.active}>
            <IconBox
              name="check"
              class="chat-thread-check size-3.5 text-river-deep [&_svg]:size-[13px]"
            />
          </Show>
        </span>
      </Show>
    </Button>
  );
  return (
    <Show when={props.item.onArchive} fallback={renderRow()}>
      {(onArchive) => (
        <div class="chat-thread-item-wrap flex items-center gap-1">
          {renderRow()}
          <Button
            variant="icon"
            size="xs"
            class="chat-thread-archive text-ink-faint hover:text-success"
            aria-label={t("desktop.archiveItemAria", { title: props.item.title })}
            data-tip={t("common.dismiss")}
            data-tip-speed="quick"
            onClick={(e) => {
              e.stopPropagation();
              onArchive()();
            }}
          >
            <Icon name="check" />
          </Button>
        </div>
      )}
    </Show>
  );
}

function buildInboxRow(
  item: InboxItem,
  kind: "ready" | "needs" | "other",
  active: boolean,
  onSelect: () => void,
  onArchive?: () => void,
): ThreadRow {
  const isReview = kind === "ready" || item.target === "review";
  const preview = cleanPreview(item.preview);
  const subtitle =
    kind === "ready"
      ? preview
        ? `${t("desktop.readyToReview")} · ${preview}`
        : t("desktop.readyToReview")
      : kind === "other"
        ? `${item.projectName} · ${preview ?? inboxKindTag(item)}`
        : (preview ?? inboxKindTag(item));
  return {
    id: `${kind}:${item.id}`,
    rowClass: isReview ? "is-ready" : "is-attention",
    dotClass: isReview ? "is-ready bg-success" : "is-amber bg-warning",
    active,
    refCode: item.ticketId ? ticketReference(item.ticketId) : undefined,
    title: item.ticketTitle || item.title,
    subtitle,
    stamp: formatStamp(item.createdAt),
    onSelect,
    onArchive: !item.needsAction ? onArchive : undefined,
  };
}

function createThreadListModel(
  getCoding: () => CodingSwitcherSessions | undefined,
  getFrozen: () => readonly string[],
) {
  const { permissions, store, assistantTicketID, changes, board, commands, controllers, derived } =
    useDesktopShell();
  const [filterQuery, setFilterQuery] = createSignal("");
  const q = () => filterQuery().trim().toLowerCase();
  const matches = (title: string, ticketID?: string | null, extra?: string) =>
    matchesSwitcherText(q(), title, ticketID ? ticketReference(ticketID) : undefined, extra);

  const runningBuilds = createMemo(() => {
    const [pid, tickets] = [store.selectedProjectID, board.ticketList()];
    return changes()
      .filter((c) => isRunningProjectChange(c, pid))
      .map((change) => ({ change, ticket: tickets.find((tk) => tk.id === change.ticketId) }));
  });
  const needsIDs = createMemo(
    () => new Set(derived.needsYouItems().flatMap((i) => (i.ticketId ? [i.ticketId] : []))),
  );
  const allTickets = createMemo<Ticket[]>(() => {
    const runningIDs = new Set(runningBuilds().map((e) => e.change.ticketId));
    const list = board
      .ticketList()
      .filter(
        (tk) =>
          !tk.trashedAt &&
          !tk.convertedToEpicId &&
          tk.state !== "done" &&
          tk.state !== "cancelled" &&
          !runningIDs.has(tk.id) &&
          !needsIDs().has(tk.id),
      );
    const order = getFrozen();
    if (!order.length) return list;
    const rank = new Map(order.map((id, idx) => [id, idx]));
    return [...list].sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999));
  });
  const flatCoding = createMemo<FlatCodingThreadEntry[]>(() => {
    if (!permissions.canDevelopProject()) return [];
    const coding = getCoding();
    return resolveFlatCodingThreads({
      label: t("desktop.ide"),
      keywords: `${t("desktop.paletteKeywordsIde")} coding`,
      sessions: coding?.sessions() ?? [],
      active: store.chatTarget.kind === "coding",
      activeSessionId: coding?.activeSessionId(),
      query: q(),
    });
  });

  const buildGroups = (stayInFullChat: boolean, onClose: () => void) => {
    const selectTarget = (next: ChatTarget) => {
      void commands.spaceActions.selectChatTarget(next, { openDock: !stayInFullChat });
      onClose();
    };
    const codingRow = (e: FlatCodingThreadEntry): ThreadRow => ({
      id: `coding:${e.id}`,
      icon: "ide",
      iconClass:
        e.state === "working" || e.active
          ? "text-river-deep"
          : e.state === "failed"
            ? "text-danger"
            : "text-ink-muted",
      active: e.active,
      title: e.title,
      subtitle:
        e.state === "working"
          ? `${e.spaceLabel} · ${t("desktop.sessionStateWorking")}`
          : e.state === "failed"
            ? `${e.spaceLabel} · ${t("common.chatActivityFailed")}`
            : e.title !== e.spaceLabel
              ? `${e.spaceLabel} · ${t("desktop.liveWorkspace")}`
              : t("desktop.liveWorkspace"),
      working: e.state === "working",
      stamp: formatStamp(e.updatedAt),
      onSelect: () => {
        const coding = getCoding();
        if (e.sessionId && coding) {
          coding.onSelectSession(e.sessionId);
          onClose();
        } else selectTarget({ kind: "coding" });
      },
    });
    const filterInbox = (
      items: readonly InboxItem[],
      pred: (i: InboxItem) => boolean,
      proj = false,
    ) =>
      items
        .filter(
          (i) =>
            pred(i) &&
            matches(i.ticketTitle || i.title, i.ticketId, proj ? i.projectName : undefined),
        )
        .slice(0, 6);
    const activeTicket = assistantTicketID();
    const ready = filterInbox(derived.needsYouItems(), (i) => i.target === "review");
    const readyIDs = new Set(ready.flatMap((i) => (i.ticketId ? [i.ticketId] : [])));
    const openInbox = (item: InboxItem, preferThread: boolean) => {
      if (item.ticketId && preferThread)
        return selectTarget({ kind: "ticket", ticketID: item.ticketId });
      onClose();
      void derived.openInboxFromHome(item, false);
    };
    const activeRows: ThreadRow[] = [
      ...ready.map((i) =>
        buildInboxRow(i, "ready", Boolean(i.ticketId && activeTicket === i.ticketId), () =>
          openInbox(i, stayInFullChat),
        ),
      ),
      ...filterInbox(derived.needsYouItems(), (i) => i.target !== "review").map((i) =>
        buildInboxRow(
          i,
          "needs",
          Boolean(i.ticketId && activeTicket === i.ticketId && !readyIDs.has(i.ticketId)),
          () =>
            openInbox(i, stayInFullChat || i.target === "conversation" || i.target === "coding"),
          () => void controllers.inboxState.inbox.mark(i, "archive"),
        ),
      ),
      ...runningBuilds()
        .filter(
          (e) =>
            !needsIDs().has(e.change.ticketId) &&
            matches(e.ticket?.title ?? t("desktop.activeBuild"), e.change.ticketId),
        )
        .map(
          (e): ThreadRow => ({
            id: `run:${e.change.id}`,
            dotClass: "is-running bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]",
            active: activeTicket === e.change.ticketId,
            refCode: ticketReference(e.change.ticketId),
            title: e.ticket?.title ?? t("desktop.activeBuild"),
            subtitle: changeStatusLabel(e.change),
            shimmer: true,
            onSelect: () => selectTarget({ kind: "ticket", ticketID: e.change.ticketId }),
          }),
        ),
      ...flatCoding()
        .filter((e) => e.state === "working")
        .map(codingRow),
    ];
    const recentTicketRows: ThreadRow[] = allTickets()
      .filter((tk) => matches(tk.title, tk.id))
      .slice(0, q() ? 12 : 8)
      .map(
        (tk): ThreadRow => ({
          id: `tk:${tk.id}`,
          icon: "ticket",
          iconClass: activeTicket === tk.id ? "text-river-deep" : "text-ink-faint",
          active: activeTicket === tk.id,
          refCode: ticketReference(tk.id),
          title: tk.title,
          subtitle: cleanPreview(tk.description),
          onSelect: () => selectTarget({ kind: "ticket", ticketID: tk.id }),
        }),
      );
    const ideRows: ThreadRow[] = flatCoding()
      .filter((e) => e.state !== "working")
      .map(codingRow);
    const otherRows = filterInbox(derived.otherProjectsNeedsYouItems(), () => true, true).map(
      (item) =>
        buildInboxRow(item, "other", false, () => {
          onClose();
          void derived.openCrossProjectInboxItem(item, false);
        }),
    );
    return {
      selectTarget,
      groups: [
        {
          id: "active",
          label: t("desktop.groupActiveAndAttention", { count: activeRows.length }),
          items: activeRows,
        },
        { id: "recent", label: t("common.tickets"), items: recentTicketRows },
        { id: "ide", label: t("desktop.groupIdeSessions"), items: ideRows },
        {
          id: "other",
          label: t("desktop.groupOtherProjects", { count: otherRows.length }),
          items: otherRows,
        },
      ].filter((g) => g.items.length > 0),
    };
  };

  return {
    filterQuery,
    setFilterQuery,
    q,
    allTickets,
    showMain: () =>
      matchesSwitcherText(
        q(),
        board.selectedProject()?.name,
        t("desktop.projectAssistant"),
        t("desktop.orchestrator"),
        t("desktop.paletteKeywordsAssistant"),
      ),
    showFilter: createMemo(
      () =>
        flatCoding().length +
          derived.allNeedsYouItems().length +
          runningBuilds().length +
          allTickets().length >
        4,
    ),
    buildGroups,
  };
}

function ThreadSections(props: {
  model: ReturnType<typeof createThreadListModel>;
  stayInFullChat: boolean;
  onClose: () => void;
}) {
  const { store, board } = useDesktopShell();
  const data = createMemo(() => props.model.buildGroups(props.stayInFullChat, props.onClose));
  return (
    <>
      <Show when={props.model.showMain()}>
        <ChatThreadRow
          item={{
            id: "main:orchestrator",
            icon: "agent",
            iconClass: "text-river-deep",
            rowClass: "is-main",
            active: store.chatTarget.kind === "orchestrator",
            title: board.selectedProject()?.name || t("desktop.projectAssistant"),
            subtitle: t("desktop.projectAssistantRole"),
            onSelect: () => data().selectTarget({ kind: "orchestrator" }),
          }}
        />
      </Show>
      <For each={data().groups} keyed={(g) => g.id}>
        {(group) => (
          <div class="chat-thread-group mt-1 flex flex-col gap-0.5 border-t border-line-subtle/75 pt-1.5 first:mt-0 first:border-t-0 first:pt-0">
            <div class="chat-thread-group-label px-2 py-0.5 font-sans text-[11px] font-medium leading-[1.2] text-ink-faint">
              {group().label}
            </div>
            <For each={group().items} keyed={(i) => i.id}>
              {(item) => <ChatThreadRow item={item()} />}
            </For>
          </div>
        )}
      </For>
      <Show when={!props.model.showMain() && !data().groups.length && props.model.q()}>
        <p class="m-0 px-2.5 py-3 text-center text-xs text-ink-muted">
          {t("desktop.noThreadsMatching", { query: props.model.q() })}
        </p>
      </Show>
    </>
  );
}

export function OrchestratorThreadSwitcher(props: {
  codingSessions?: CodingSwitcherSessions | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: JSX.Element;
  triggerAriaLabel?: string | undefined;
}) {
  let filterRef: HTMLInputElement | undefined;
  const [frozen, setFrozen] = createSignal<readonly string[]>([]);
  const model = createThreadListModel(() => props.codingSessions, frozen);
  const setOpen = (isOpen: boolean) => {
    setFrozen(isOpen ? model.allTickets().map((tk) => tk.id) : []);
    if (!isOpen) model.setFilterQuery("");
    props.onOpenChange(isOpen);
  };

  return (
    <Popover open={props.open} onOpenChange={setOpen}>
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
        onKeyDown={(e) =>
          navigatePopoverList(e.currentTarget as HTMLElement, ".chat-thread-row", e, {
            allowFromInput: true,
            searchInput: filterRef,
            selectFirstOnEnter: true,
          })
        }
      >
        <Show when={model.showFilter()}>
          <div class="chat-thread-filter -mx-1.5 -mt-1.5 mb-0.5 flex items-center gap-1.5 border-b border-line-subtle px-3 py-1.5">
            <IconBox name="search" class="size-3.5 text-ink-faint [&_svg]:size-3.5" />
            <Input
              ref={(el) => {
                filterRef = el;
              }}
              type="search"
              class="h-6 min-h-6 w-full border-0 bg-transparent px-0 py-0 text-xs text-ink shadow-none outline-none placeholder:text-ink-faint focus-visible:outline-none"
              aria-label={t("desktop.filterThreadsAria")}
              placeholder={t("desktop.filterThreadsPlaceholder")}
              value={model.filterQuery()}
              onValueChange={model.setFilterQuery}
            />
          </div>
        </Show>
        <ThreadSections model={model} stayInFullChat={false} onClose={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}

export function TelegramThreadsSidebar(props: {
  codingSessions?: CodingSwitcherSessions | undefined;
}) {
  const model = createThreadListModel(
    () => props.codingSessions,
    () => [],
  );
  return (
    <aside
      class="telegram-threads-sidebar flex h-full w-[272px] min-w-[236px] flex-none flex-col border-r border-line-subtle bg-subpane"
      aria-label={t("desktop.threadsSidebarAria")}
    >
      <div class="flex flex-none items-center px-2.5 pt-2.5 pb-1.5">
        <Input
          type="search"
          class="w-full h-[30px] min-h-[30px] px-2.5 py-0 border border-line-subtle rounded-pill bg-input text-ink text-xs focus-visible:outline-2 focus-visible:outline-focus focus-visible:-outline-offset-1 focus-visible:border-line-accent"
          aria-label={t("desktop.filterThreadsAria")}
          placeholder={t("desktop.filterThreadsPlaceholder")}
          value={model.filterQuery()}
          onValueChange={model.setFilterQuery}
        />
      </div>
      <div class="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-1.5 pb-3 [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent] [&_.chat-thread-meta>small:empty]:hidden">
        <ThreadSections model={model} stayInFullChat onClose={() => {}} />
      </div>
    </aside>
  );
}

export function ProjectAssistantWelcome() {
  const { store, board, changes, derived, modelRelayConfigured, commands } = useDesktopShell();
  const { assistantPending } = useDesktopAssistant();
  const projectName = () => board.selectedProject()?.name || t("desktop.projectAssistant");
  const waitingItems = createMemo(() => derived.needsYouItems().slice(0, 4));
  const runningBuilds = createMemo(() => {
    const pid = store.selectedProjectID;
    const waitingTicketIDs = new Set(
      waitingItems().flatMap((i) => (i.ticketId ? [i.ticketId] : [])),
    );
    return changes()
      .filter((c) => isRunningProjectChange(c, pid) && !waitingTicketIDs.has(c.ticketId))
      .slice(0, 3)
      .map((change) => ({ change, ticket: board.ticketIndex().byID.get(change.ticketId) }));
  });
  const starters = () =>
    [
      {
        id: "idea",
        label: t("desktop.starterIdeaLabel"),
        prompt: t("desktop.starterIdeaPrompt"),
        autoSend: false,
      },
      {
        id: "status",
        label: t("desktop.starterStatusLabel"),
        prompt: t("desktop.starterStatusPrompt"),
        autoSend: true,
      },
      {
        id: "architecture",
        label: t("desktop.starterArchitectureLabel"),
        prompt: t("desktop.starterArchitecturePrompt"),
        autoSend: true,
      },
    ] as const;

  function triggerStarter(starter: ReturnType<typeof starters>[number]) {
    if (starter.autoSend && modelRelayConfigured() && browserOnline() && !assistantPending())
      void commands.conversationCommands.sendProjectMessage(starter.prompt);
    else
      commands.composerRequests.requestComposer({
        text: starter.prompt,
        replace: true,
        focus: true,
      });
  }

  return (
    <div class="agent-empty project-assistant-welcome mx-auto my-auto flex w-full max-w-[34rem] flex-col gap-3 px-3 py-6">
      <div class="flex items-start gap-2.5">
        <span class="mt-0.5 inline-grid size-7 flex-none place-items-center rounded-full border border-line-subtle bg-subpane text-river-deep">
          <IconBox name="agent" class="size-3.5 [&_svg]:size-3.5" />
        </span>
        <div class="grid min-w-0 gap-1">
          <p class="m-0 font-sans text-sm font-semibold text-ink">
            {t("desktop.projectWelcomeHeading", { project: projectName() })}
          </p>
          <p class="m-0 text-xs leading-[1.5] text-ink-muted">{t("desktop.emptyProjectChat")}</p>
        </div>
      </div>

      <Show when={waitingItems().length > 0 || runningBuilds().length > 0}>
        <div class="grid divide-y divide-line-subtle rounded-md border border-line-subtle bg-subpane">
          <For each={waitingItems()} keyed={(item) => item.id}>
            {(item) => (
              <button
                type="button"
                class="flex w-full cursor-pointer items-center gap-2 border-0 bg-transparent px-3 py-2 text-left text-xs text-ink transition-colors hover:bg-row-hover"
                onClick={() => void derived.openInboxFromHome(item(), false)}
              >
                <span
                  class={[
                    "size-1.5 flex-none rounded-full",
                    item().target === "review" ? "bg-success" : "bg-warning",
                  ]}
                  aria-hidden="true"
                />
                <Show when={item().ticketId}>
                  {(id) => (
                    <span class="flex-none font-mono text-[11px] font-semibold text-river-deep">
                      {ticketReference(id())}
                    </span>
                  )}
                </Show>
                <span class="min-w-0 flex-1 truncate font-medium">
                  {item().ticketTitle || item().title}
                </span>
                <span class="flex-none text-[11px] font-medium text-river-deep">
                  {t(item().target === "review" ? "common.ctaReview" : "common.ctaReply")}
                </span>
              </button>
            )}
          </For>
          <For each={runningBuilds()} keyed={(b) => b.change.id}>
            {(entry) => (
              <button
                type="button"
                class="flex w-full cursor-pointer items-center gap-2 border-0 bg-transparent px-3 py-2 text-left text-xs text-ink transition-colors hover:bg-row-hover"
                onClick={() => void commands.spaceActions.openTicketThread(entry().change.ticketId)}
              >
                <span
                  class="size-1.5 flex-none rounded-full bg-river-deep animate-pulse motion-reduce:animate-none"
                  aria-hidden="true"
                />
                <span class="flex-none font-mono text-[11px] font-semibold text-river-deep">
                  {ticketReference(entry().change.ticketId)}
                </span>
                <span class="min-w-0 flex-1 truncate font-medium">
                  {entry().ticket?.title ?? t("desktop.activeBuild")}
                </span>
                <span class="text-shimmer flex-none text-[11px]">
                  {changeStatusLabel(entry().change)}
                </span>
              </button>
            )}
          </For>
        </div>
      </Show>

      <div class="flex flex-wrap gap-1.5 pl-9">
        <For each={starters()} keyed={(s) => s.id}>
          {(starter) => (
            <button
              type="button"
              class="project-starter-chip inline-flex cursor-pointer items-center gap-1 rounded-pill border border-line-subtle bg-subpane px-2.5 py-1 text-xs font-medium text-ink-muted transition-colors hover:border-line-accent hover:bg-row-hover hover:text-ink active:scale-[0.98]"
              onClick={() => triggerStarter(starter())}
            >
              <span>{starter().label}</span>
            </button>
          )}
        </For>
      </div>
    </div>
  );
}
