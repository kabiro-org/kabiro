import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Show } from "solid-js";
import { ticketBoardStatus } from "#domain/interface";
import type { Change, Ticket } from "../../coding/change/contracts";
import type {
  PersonalCodingSessionSummary,
  PersonalCodingSpace,
} from "../../coding/workspace/contracts";
import type { InboxItem } from "../../planning/inbox/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { formatPlural, type TranslationKey, t } from "../i18n/client";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { Input } from "../ui/input";
import { HEADER_SWITCHER_TRIGGER_CLASS } from "../ui/menu";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import type { ChatTarget } from "./desktop-space-state";
import { type DesktopContext, isRunningProjectChange } from "./kabiro-view-models";
import {
  type CodingSwitcherSessions,
  type FlatCodingThreadEntry,
  matchesSwitcherText,
  resolveFlatCodingThreads,
  SpaceRowButton,
  spaceIconFor,
  spaceLabelFor,
  THREAD_META_CLASS,
  THREAD_ROW_CLASS,
} from "./window-header";

export const STAGE_DOT_CLASS =
  "orchestrator-stage-dot size-[7px] flex-none rounded-full bg-moss data-[stage=review]:bg-warning data-[stage=review]:shadow-[0_0_0_3px_var(--color-warning-soft)] data-[stage=building]:bg-river-deep data-[stage=building]:shadow-[var(--shadow-accent-ring)] data-[stage=spec]:bg-river data-[stage=ideas]:bg-moss data-[stage=done]:bg-success data-[stage=done]:shadow-[var(--shadow-success-ring)] data-[stage=cancelled]:bg-ink-faint";
const RUNNING_DOT_CLASS =
  "chat-thread-dot is-running flex-none size-[7px] rounded-full bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]";
export const TICKET_REF_CLASS =
  "orchestrator-ticket-ref flex-none text-river-deep font-mono text-[11px] font-semibold leading-[1.2] tracking-[0.01em]";

export type OrchestratorTicketStage =
  | "review"
  | "building"
  | "spec"
  | "ideas"
  | "done"
  | "cancelled";
export interface OrchestratorTicketStageInfo {
  readonly stage: OrchestratorTicketStage;
  readonly label: string;
  readonly status: string;
}
export interface RunningTaskEntry {
  readonly id: string;
  readonly kind: "ticket" | "coding";
  readonly ticketId?: string | undefined;
  readonly codingSpace?: PersonalCodingSpace | undefined;
  readonly codingSessionId?: string | undefined;
  readonly ref: string;
  readonly title: string;
  readonly summary: string;
}

export function resolveOrchestratorTicketStage(
  ticket: Ticket,
  reviewTicketID?: string,
): OrchestratorTicketStageInfo {
  if (ticket.state === "done")
    return { stage: "done", label: t("common.published"), status: t("common.published") };
  if (ticket.state === "cancelled")
    return { stage: "cancelled", label: t("common.cancelled"), status: t("common.cancelled") };
  if (reviewTicketID && ticket.id === reviewTicketID)
    return {
      stage: "review",
      label: t("common.review"),
      status: t("desktop.statusReadyForReview"),
    };
  if (ticket.state === "in-progress")
    return { stage: "building", label: t("common.building"), status: t("common.building") };
  if (ticket.state === "ready")
    return { stage: "spec", label: t("common.specs"), status: t("desktop.stageReadyForBuild") };
  return {
    stage: "ideas",
    label: t("common.ideas"),
    status: ticketBoardStatus({ ticketState: ticket.state }),
  };
}

const buildStatusSummary = (change: Change): string =>
  t(
    change.state === "verifying"
      ? "desktop.verifyingBranch"
      : change.state === "delivering"
        ? "desktop.deliveringChanges"
        : change.buildTurnState === "queued"
          ? "desktop.queuedForCodingAgent"
          : "desktop.codingAgentWorking",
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
  onOpenCodingSession?: ((space: PersonalCodingSpace, sessionId: string) => void) | undefined;
}) {
  const runningTasks = createMemo<RunningTaskEntry[]>(() => {
    const projectID = props.projectID;
    if (!projectID) return [];
    const ticketsByID = new Map(props.tickets.map((ticket) => [ticket.id, ticket]));
    return [
      ...props.changes
        .filter((c) => isRunningProjectChange(c, projectID) && c.ticketId !== props.excludeTicketID)
        .map(
          (change): RunningTaskEntry => ({
            id: `change:${change.id}`,
            kind: "ticket",
            ticketId: change.ticketId,
            ref: ticketReference(change.ticketId),
            title: ticketsByID.get(change.ticketId)?.title ?? t("desktop.ticketImplementation"),
            summary: buildStatusSummary(change),
          }),
        ),
      ...(props.codingSessions ?? [])
        .filter((s) => s.state === "working" && s.id !== props.excludeCodingSessionId)
        .map(
          (s): RunningTaskEntry => ({
            id: `coding:${s.id}`,
            kind: "coding",
            codingSpace: s.space,
            codingSessionId: s.id,
            ref: spaceLabelFor(s.space),
            title: s.title,
            summary: t("desktop.sessionStateWorking"),
          }),
        ),
    ];
  });

  const [expanded, setExpanded] = createSignal<boolean>((prev) =>
    runningTasks().length === 0 ? false : (prev ?? false),
  );
  const openEntry = (task: RunningTaskEntry) =>
    task.kind === "coding" && task.codingSpace && task.codingSessionId
      ? props.onOpenCodingSession?.(task.codingSpace, task.codingSessionId)
      : task.ticketId && props.onOpenThread(task.ticketId);
  const label = () => {
    const tasks = runningTasks();
    if (!tasks.length) return "";
    if (tasks.length === 1 && tasks[0]) return `${tasks[0].ref} · ${tasks[0].summary}`;
    return formatPlural(
      tasks.length,
      props.excludeTicketID || props.excludeCodingSessionId
        ? { one: "desktop.otherTasksRunningOne", other: "desktop.otherTasksRunningOther" }
        : { one: "desktop.tasksRunningOne", other: "desktop.tasksRunningOther" },
    );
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
            const tasks = runningTasks();
            if (next && tasks.length === 1 && tasks[0]) return void openEntry(tasks[0]);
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
            <span class={RUNNING_DOT_CLASS} aria-hidden="true" />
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
                    openEntry(task());
                  }}
                >
                  <span class={RUNNING_DOT_CLASS} aria-hidden="true" />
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

function formatRelativeStamp(iso: string | undefined): string | undefined {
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
      .filter((c) => isRunningProjectChange(c, projectID))
      .map((change) => ({ change, ticket: tickets.find((c) => c.id === change.ticketId) }));
  });
  const needsTicketIDs = createMemo(
    () =>
      new Set(
        getDesktop()
          .derived.needsYouItems()
          .map((i) => i.ticketId)
          .filter((id): id is string => Boolean(id)),
      ),
  );
  const allTicketThreads = createMemo<Ticket[]>(() => {
    const runningIDs = new Set(runningBuilds().map((e) => e.change.ticketId));
    const needsIDs = needsTicketIDs();
    const list = getDesktop()
      .core.board.ticketList()
      .filter(
        (tk) =>
          !tk.trashedAt &&
          !tk.convertedToEpicId &&
          tk.state !== "done" &&
          tk.state !== "cancelled" &&
          !runningIDs.has(tk.id) &&
          !needsIDs.has(tk.id),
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
    pred: (i: InboxItem) => boolean,
    includeProject = false,
  ) =>
    items
      .filter(
        (i) =>
          pred(i) &&
          matchesFilter(
            i.ticketTitle || i.title,
            i.ticketId,
            includeProject ? i.projectName : undefined,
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
      filterInbox(getDesktop().derived.needsYouItems(), (i) => i.target === "review"),
    ),
    filteredNeedsYou: createMemo(() =>
      filterInbox(getDesktop().derived.needsYouItems(), (i) => i.target !== "review"),
    ),
    filteredOtherProjects: createMemo(() =>
      filterInbox(getDesktop().derived.otherProjectsNeedsYouItems(), () => true, true),
    ),
    filteredRunning: createMemo(() => {
      const shownNeeds = needsTicketIDs();
      return runningBuilds().filter(
        (e) =>
          !shownNeeds.has(e.change.ticketId) &&
          matchesFilter(e.ticket?.title ?? t("desktop.activeBuild"), e.change.ticketId),
      );
    }),
    ticketThreads: createMemo<Ticket[]>(() =>
      allTicketThreads()
        .filter((tk) => matchesFilter(tk.title, tk.id))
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
  const input = (cls: string) => (
    <Input
      ref={props.ref}
      type="search"
      class={cls}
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
  const handleOpenChange = (isOpen: boolean) => {
    if (isOpen) setFrozenTicketOrder(model.allTicketThreads().map((ticket) => ticket.id));
    else {
      model.setFilterQuery("");
      setFrozenTicketOrder([]);
    }
    props.onOpenChange(isOpen);
  };

  return (
    <Popover open={props.open} onOpenChange={handleOpenChange}>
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
          onClose={() => handleOpenChange(false)}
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
          <Show when={props.refCode}>
            {(ref) => (
              <span class="chat-thread-ref flex-none font-mono text-[10.5px] font-semibold leading-none text-river-deep">
                {ref()}
              </span>
            )}
          </Show>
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

function InboxThreadRow(props: {
  item: InboxItem;
  kind: "ready" | "needs" | "other";
  active: boolean;
  onSelect: () => void;
  onArchive?: (() => void) | undefined;
}) {
  const isReview = () => props.kind === "ready" || props.item.target === "review";
  const title = () => props.item.ticketTitle || props.item.title;
  const subtitle = () => {
    const preview = cleanPreviewSnippet(props.item.preview);
    if (props.kind === "ready") {
      return preview ? `${t("desktop.readyToReview")} · ${preview}` : t("desktop.readyToReview");
    }
    const detail = preview ?? inboxKindTag(props.item);
    return props.kind === "other" ? `${props.item.projectName} · ${detail}` : detail;
  };
  return (
    <div class="chat-thread-item-wrap flex items-center gap-1">
      <ThreadRowButton
        rowClass={isReview() ? "is-ready" : "is-attention"}
        dotClass={isReview() ? "is-ready bg-success" : "is-amber bg-warning"}
        active={props.active}
        refCode={props.item.ticketId ? ticketReference(props.item.ticketId) : undefined}
        title={title()}
        subtitle={subtitle()}
        stamp={formatRelativeStamp(props.item.createdAt)}
        onClick={props.onSelect}
      />
      <Show when={props.onArchive && !props.item.needsAction}>
        <Button
          variant="icon"
          size="xs"
          class="chat-thread-archive text-ink-faint hover:text-success"
          aria-label={t("desktop.archiveItemAria", { title: title() })}
          data-tip={t("common.dismiss")}
          data-tip-speed="quick"
          onClick={(e) => {
            e.stopPropagation();
            props.onArchive?.();
          }}
        >
          <Icon name="check" />
        </Button>
      </Show>
    </div>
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
    } else selectTarget({ kind: "coding", space: entry.space });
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
        .map((i) => i.ticketId)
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
            {(item) => (
              <InboxThreadRow
                item={item()}
                kind="ready"
                active={Boolean(item().ticketId && signals.assistantTicketID() === item().ticketId)}
                onSelect={() => {
                  if (props.stayInFullChat && item().ticketId)
                    selectTarget({ kind: "ticket", ticketID: item().ticketId ?? "" });
                  else {
                    props.onClose();
                    void derived.openInboxFromHome(item(), false);
                  }
                }}
              />
            )}
          </For>

          <For each={props.model.filteredNeedsYou()} keyed={(item) => item.id}>
            {(item) => (
              <InboxThreadRow
                item={item()}
                kind="needs"
                active={Boolean(
                  item().ticketId &&
                    signals.assistantTicketID() === item().ticketId &&
                    !readyTicketIDs().has(item().ticketId ?? ""),
                )}
                onSelect={() => {
                  if (
                    item().ticketId &&
                    (props.stayInFullChat ||
                      item().target === "conversation" ||
                      item().target === "coding")
                  )
                    selectTarget({ kind: "ticket", ticketID: item().ticketId ?? "" });
                  else {
                    props.onClose();
                    void derived.openInboxFromHome(item(), false);
                  }
                }}
                onArchive={() => void inboxState.inbox.mark(item(), "archive")}
              />
            )}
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
            {(item) => (
              <InboxThreadRow
                item={item()}
                kind="other"
                active={false}
                onSelect={() => {
                  props.onClose();
                  void derived.openCrossProjectInboxItem(item(), false);
                }}
              />
            )}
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
