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
import { Icon, type IconName } from "../ui/icon";
import { Input } from "../ui/input";
import { HEADER_SWITCHER_TRIGGER_CLASS } from "../ui/menu";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import {
  type ChatTarget,
  type DesktopContext,
  isRunningProjectChange,
  useDesktopWorkspace,
} from "./desktop-space-state";
import {
  type CodingSwitcherSessions,
  type FlatCodingThreadEntry,
  matchesSwitcherText,
  resolveFlatCodingThreads,
  spaceIconFor,
  spaceLabelFor,
} from "./window-header";

export const STAGE_DOT_CLASS =
  "orchestrator-stage-dot size-[7px] flex-none rounded-full bg-moss data-[stage=review]:bg-warning data-[stage=review]:shadow-[0_0_0_3px_var(--color-warning-soft)] data-[stage=building]:bg-river-deep data-[stage=building]:shadow-[var(--shadow-accent-ring)] data-[stage=spec]:bg-river data-[stage=ideas]:bg-moss data-[stage=done]:bg-success data-[stage=done]:shadow-[var(--shadow-success-ring)] data-[stage=cancelled]:bg-ink-faint";
export const TICKET_REF_CLASS =
  "orchestrator-ticket-ref flex-none text-river-deep font-mono text-[11px] font-semibold leading-[1.2] tracking-[0.01em]";
const RUNNING_DOT_CLASS =
  "chat-thread-dot is-running flex-none size-[7px] rounded-full bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]";
const THREAD_ROW_CLASS =
  "chat-thread-row flex-auto flex items-center gap-2 min-w-0 py-1.5 px-2 rounded-menu-item text-ink text-left cursor-pointer hover:bg-accent data-[active=true]:bg-[color-mix(in_srgb,var(--material-accent)_72%,transparent)] data-[active=true]:text-river-deep";
const THREAD_META_CLASS =
  "chat-thread-meta flex flex-col gap-0.5 min-w-0 flex-auto text-left [&>strong]:flex [&>strong]:items-center [&>strong]:gap-1.5 [&>strong]:min-w-0 [&>strong]:text-sm [&>strong]:font-medium [&>strong]:text-ink [&>strong>span:last-child]:truncate [&>small]:truncate [&>small]:text-xs [&>small]:text-ink-faint [&>small]:font-normal [&>small]:normal-case [&>small]:tracking-normal";

export type OrchestratorTicketStage =
  "review" | "building" | "spec" | "ideas" | "done" | "cancelled";

type RunningTaskEntry = {
  readonly id: string;
  readonly kind: "ticket" | "coding";
  readonly ticketId?: string | undefined;
  readonly codingSpace?: PersonalCodingSpace | undefined;
  readonly codingSessionId?: string | undefined;
  readonly ref: string;
  readonly title: string;
  readonly summary: string;
};

type ThreadRowSpec = {
  readonly id: string;
  readonly icon?: IconName | undefined;
  readonly iconClass?: string | undefined;
  readonly dotClass?: string | undefined;
  readonly rowClass?: string | undefined;
  readonly active: boolean;
  readonly refCode?: string | undefined;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly shimmerSubtitle?: boolean | undefined;
  readonly stamp?: string | undefined;
  readonly workingTag?: boolean | undefined;
  readonly onSelect: () => void;
  readonly onArchive?: (() => void) | undefined;
};

const STAGE_META = {
  done: ["common.published", "common.published"],
  cancelled: ["common.cancelled", "common.cancelled"],
  review: ["common.review", "desktop.statusReadyForReview"],
  building: ["common.building", "common.building"],
  spec: ["common.specs", "desktop.stageReadyForBuild"],
} as const;

export function resolveOrchestratorTicketStage(
  ticket: Ticket,
  reviewTicketID?: string,
): { stage: OrchestratorTicketStage; label: string; status: string } {
  const stage =
    ticket.state === "done"
      ? "done"
      : ticket.state === "cancelled"
        ? "cancelled"
        : reviewTicketID && ticket.id === reviewTicketID
          ? "review"
          : ticket.state === "in-progress"
            ? "building"
            : ticket.state === "ready"
              ? "spec"
              : "ideas";
  if (stage === "ideas")
    return {
      stage,
      label: t("common.ideas"),
      status: ticketBoardStatus({ ticketState: ticket.state }),
    };
  const [labelKey, statusKey] = STAGE_META[stage];
  return { stage, label: t(labelKey), status: t(statusKey) };
}

export const changeStatusLabel = (
  change: Pick<Change, "state" | "buildTurnState">,
  includeQueued = true,
): string =>
  t(
    change.state === "verifying"
      ? "desktop.verifyingBranch"
      : change.state === "delivering"
        ? "desktop.deliveringChanges"
        : includeQueued && change.buildTurnState === "queued"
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
    const byId = new Map(props.tickets.map((tk) => [tk.id, tk]));
    return [
      ...props.changes
        .filter((c) => isRunningProjectChange(c, projectID) && c.ticketId !== props.excludeTicketID)
        .map(
          (c): RunningTaskEntry => ({
            id: `change:${c.id}`,
            kind: "ticket",
            ticketId: c.ticketId,
            ref: ticketReference(c.ticketId),
            title: byId.get(c.ticketId)?.title ?? t("desktop.ticketImplementation"),
            summary: changeStatusLabel(c),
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
            <span class="running-tasks-label text-shimmer truncate">{label()}</span>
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

const cleanPreview = (raw: string | undefined): string | undefined =>
  raw
    ?.replace(/\[@([^\]]+)\]\(kabiro-person:[^)]+\)/g, "@$1")
    .replace(/[#*_`>~]+/g, "")
    .replace(/\s+/g, " ")
    .trim() || undefined;

const SPACE_META: readonly [PersonalCodingSpace, TranslationKey, TranslationKey][] = [
  ["system", "common.system", "desktop.paletteKeywordsSystem"],
  ["agents", "desktop.agents", "desktop.paletteKeywordsAgents"],
  ["ide", "desktop.ide", "desktop.paletteKeywordsIde"],
];

function inboxKindTag(item: InboxItem): string {
  if (item.target === "review") return t("desktop.statusReadyForReview");
  if (item.target === "coding") return t("desktop.inboxKindBuildNeedsYou");
  if (item.id.startsWith("question:")) return t("desktop.statusNeedsYourReply");
  if (item.id.startsWith("requirement:")) return t("tickets.reviewProposalPill");
  if (item.id.startsWith("design:")) return t("tickets.chapterTechnicalDesign");
  if (item.id.startsWith("turn:")) return t("common.actionNeeded");
  return t(item.target === "conversation" ? "desktop.statusNeedsYourReply" : "common.actionNeeded");
}

function buildThreadListState(
  desktop: DesktopContext,
  getCodingSessions: () => CodingSwitcherSessions | undefined,
  getFrozenOrder: () => readonly string[],
) {
  const [filterQuery, setFilterQuery] = createSignal("");
  const q = () => filterQuery().trim().toLowerCase();
  const matches = (title: string, ticketID?: string | null, extra?: string) =>
    matchesSwitcherText(q(), title, ticketID ? ticketReference(ticketID) : undefined, extra);

  const runningBuilds = createMemo(() => {
    const pid = desktop.core.signals.selectedProjectID();
    const tickets = desktop.core.board.ticketList();
    return desktop.core.signals
      .changes()
      .filter((c) => isRunningProjectChange(c, pid))
      .map((change) => ({ change, ticket: tickets.find((c) => c.id === change.ticketId) }));
  });
  const needsTicketIDs = createMemo(
    () =>
      new Set(
        desktop.derived
          .needsYouItems()
          .map((i) => i.ticketId)
          .filter((id): id is string => Boolean(id)),
      ),
  );
  const allTicketThreads = createMemo<Ticket[]>(() => {
    const runningIDs = new Set(runningBuilds().map((e) => e.change.ticketId));
    const needsIDs = needsTicketIDs();
    const list = desktop.core.board
      .ticketList()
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
  const flatCoding = createMemo<FlatCodingThreadEntry[]>(() => {
    if (!desktop.core.permissions.canDevelopProject()) return [];
    const target = desktop.core.signals.chatTarget();
    const coding = getCodingSessions();
    return resolveFlatCodingThreads({
      spaces: SPACE_META.map(([space, labelKey, kwKey]) => ({
        space,
        label: t(labelKey),
        keywords: `${t(kwKey)} coding`,
        sessions: coding?.sessionsFor(space) ?? [],
      })),
      activeSpace: target.kind === "coding" ? target.space : undefined,
      activeSessionId: coding?.activeSessionId(),
      query: q(),
    });
  });

  const filterInbox = (
    items: readonly InboxItem[],
    pred: (i: InboxItem) => boolean,
    withProj = false,
  ) =>
    items
      .filter(
        (i) =>
          pred(i) &&
          matches(i.ticketTitle || i.title, i.ticketId, withProj ? i.projectName : undefined),
      )
      .slice(0, 6);

  return {
    filterQuery,
    setFilterQuery,
    q,
    allTicketThreads,
    flatCoding,
    runningBuilds,
    needsTicketIDs,
    ready: createMemo(() =>
      filterInbox(desktop.derived.needsYouItems(), (i) => i.target === "review"),
    ),
    needs: createMemo(() =>
      filterInbox(desktop.derived.needsYouItems(), (i) => i.target !== "review"),
    ),
    otherProjects: createMemo(() =>
      filterInbox(desktop.derived.otherProjectsNeedsYouItems(), () => true, true),
    ),
    running: createMemo(() => {
      const shownNeeds = needsTicketIDs();
      return runningBuilds().filter(
        (e) =>
          !shownNeeds.has(e.change.ticketId) &&
          matches(e.ticket?.title ?? t("desktop.activeBuild"), e.change.ticketId),
      );
    }),
    tickets: createMemo(() =>
      allTicketThreads()
        .filter((tk) => matches(tk.title, tk.id))
        .slice(0, q() ? 12 : 8),
    ),
    showFilter: createMemo(
      () =>
        flatCoding().length +
          desktop.derived.allNeedsYouItems().length +
          runningBuilds().length +
          allTicketThreads().length >
        4,
    ),
  };
}

type ThreadListState = ReturnType<typeof buildThreadListState>;

function ThreadFilterInput(props: {
  value: string;
  onValueChange: (value: string) => void;
  variant: "menu" | "sidebar";
  ref?: ((el: HTMLInputElement) => void) | undefined;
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

function ChatThreadRow(props: { item: ThreadRowSpec }) {
  const row = (
    <Button
      variant="ghost"
      size="sm"
      class={props.item.rowClass ? `${THREAD_ROW_CLASS} ${props.item.rowClass}` : THREAD_ROW_CLASS}
      data-active={props.item.active ? "true" : "false"}
      onClick={props.item.onSelect}
    >
      <Show
        when={props.item.icon}
        fallback={
          <span class="inline-grid size-4 flex-none place-items-center" aria-hidden="true">
            <span class={`chat-thread-dot size-[7px] rounded-full ${props.item.dotClass ?? ""}`} />
          </span>
        }
      >
        {(icon) => (
          <span
            class={`chat-thread-icon inline-grid size-4 place-items-center flex-none ${props.item.iconClass ?? ""} [&_svg]:size-[14px]`}
            aria-hidden="true"
          >
            <Icon name={icon()} />
          </span>
        )}
      </Show>
      <span class={THREAD_META_CLASS}>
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
          {(sub) => (
            <small class={props.item.shimmerSubtitle ? "text-shimmer!" : undefined}>{sub()}</small>
          )}
        </Show>
      </span>
      <Show when={props.item.workingTag || props.item.stamp || props.item.active}>
        <span class="ms-auto flex flex-none items-center gap-1.5">
          <Show when={props.item.workingTag}>
            <span class="text-shimmer flex-none font-sans text-[10.5px] font-medium">
              {t("desktop.sessionStateWorking")}
            </span>
          </Show>
          <Show when={!props.item.workingTag ? props.item.stamp : undefined}>
            {(stamp) => (
              <span class="flex-none font-sans text-[10px] font-normal tabular-nums text-ink-faint">
                {stamp()}
              </span>
            )}
          </Show>
          <Show when={props.item.active}>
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
  return (
    <Show when={props.item.onArchive} fallback={row}>
      {(onArchive) => (
        <div class="chat-thread-item-wrap flex items-center gap-1">
          {row}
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

function OrchestratorThreadSections(props: {
  codingSessions?: CodingSwitcherSessions | undefined;
  model: ThreadListState;
  stayInFullChat: boolean;
  onClose: () => void;
}) {
  const desktop = useDesktopWorkspace();
  const { signals, board } = desktop.core;
  const { inboxState } = desktop.controllers;
  const { spaceActions } = desktop.commands;
  const { derived } = desktop;

  const selectTarget = (next: ChatTarget) => {
    void spaceActions.selectChatTarget(next, { openDock: !props.stayInFullChat });
    props.onClose();
  };
  const codingRow = (e: FlatCodingThreadEntry): ThreadRowSpec => ({
    id: `coding:${e.id}`,
    icon: spaceIconFor(e.space),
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
    workingTag: e.state === "working",
    stamp: formatRelativeStamp(e.updatedAt),
    onSelect: () => {
      if (e.sessionId && props.codingSessions) {
        props.codingSessions.onSelectSession(e.space, e.sessionId);
        props.onClose();
      } else selectTarget({ kind: "coding", space: e.space });
    },
  });
  const inboxRow = (
    item: InboxItem,
    kind: "ready" | "needs" | "other",
    active: boolean,
    onSelect: () => void,
    onArchive?: () => void,
  ): ThreadRowSpec => {
    const isReview = kind === "ready" || item.target === "review";
    const preview = cleanPreview(item.preview);
    return {
      id: `${kind}:${item.id}`,
      rowClass: isReview ? "is-ready" : "is-attention",
      dotClass: isReview ? "is-ready bg-success" : "is-amber bg-warning",
      active,
      refCode: item.ticketId ? ticketReference(item.ticketId) : undefined,
      title: item.ticketTitle || item.title,
      subtitle:
        kind === "ready"
          ? preview
            ? `${t("desktop.readyToReview")} · ${preview}`
            : t("desktop.readyToReview")
          : kind === "other"
            ? `${item.projectName} · ${preview ?? inboxKindTag(item)}`
            : (preview ?? inboxKindTag(item)),
      stamp: formatRelativeStamp(item.createdAt),
      onSelect,
      onArchive: !item.needsAction ? onArchive : undefined,
    };
  };

  const showOrchestrator = () =>
    matchesSwitcherText(
      props.model.q(),
      t("desktop.orchestrator"),
      board.selectedProject()?.name,
      t("desktop.paletteKeywordsAssistant"),
    );

  const groups = createMemo(() => {
    const activeTicket = signals.assistantTicketID();
    const readyIDs = new Set(
      props.model
        .ready()
        .map((i) => i.ticketId)
        .filter((id): id is string => Boolean(id)),
    );
    const activeRows: ThreadRowSpec[] = [
      ...props.model.ready().map((item) =>
        inboxRow(item, "ready", Boolean(item.ticketId && activeTicket === item.ticketId), () => {
          if (props.stayInFullChat && item.ticketId)
            selectTarget({ kind: "ticket", ticketID: item.ticketId });
          else {
            props.onClose();
            void derived.openInboxFromHome(item, false);
          }
        }),
      ),
      ...props.model.needs().map((item) =>
        inboxRow(
          item,
          "needs",
          Boolean(item.ticketId && activeTicket === item.ticketId && !readyIDs.has(item.ticketId)),
          () => {
            if (
              item.ticketId &&
              (props.stayInFullChat || item.target === "conversation" || item.target === "coding")
            )
              selectTarget({ kind: "ticket", ticketID: item.ticketId });
            else {
              props.onClose();
              void derived.openInboxFromHome(item, false);
            }
          },
          () => void inboxState.inbox.mark(item, "archive"),
        ),
      ),
      ...props.model.running().map(
        (e): ThreadRowSpec => ({
          id: `run:${e.change.id}`,
          dotClass: "is-running bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]",
          active: activeTicket === e.change.ticketId,
          refCode: ticketReference(e.change.ticketId),
          title: e.ticket?.title ?? t("desktop.activeBuild"),
          subtitle: changeStatusLabel(e.change),
          shimmerSubtitle: true,
          onSelect: () => selectTarget({ kind: "ticket", ticketID: e.change.ticketId }),
        }),
      ),
      ...props.model
        .flatCoding()
        .filter((e) => e.state === "working")
        .map(codingRow),
    ];
    const recentRows: ThreadRowSpec[] = [
      ...props.model
        .flatCoding()
        .filter((e) => e.state !== "working")
        .map(codingRow),
      ...props.model.tickets().map(
        (tk): ThreadRowSpec => ({
          id: `tk:${tk.id}`,
          dotClass: "bg-ink-faint",
          active: activeTicket === tk.id,
          refCode: ticketReference(tk.id),
          title: tk.title,
          subtitle: cleanPreview(tk.description),
          onSelect: () => selectTarget({ kind: "ticket", ticketID: tk.id }),
        }),
      ),
    ];
    const otherRows = props.model.otherProjects().map((item) =>
      inboxRow(item, "other", false, () => {
        props.onClose();
        void derived.openCrossProjectInboxItem(item, false);
      }),
    );
    return [
      ...(activeRows.length
        ? [
            {
              id: "active",
              label: t("desktop.groupActiveAndAttention", { count: activeRows.length }),
              items: activeRows,
            },
          ]
        : []),
      ...(recentRows.length
        ? [{ id: "recent", label: t("desktop.groupRecentThreads"), items: recentRows }]
        : []),
      ...(otherRows.length
        ? [
            {
              id: "other",
              label: t("desktop.groupOtherProjects", { count: otherRows.length }),
              items: otherRows,
            },
          ]
        : []),
    ];
  });

  return (
    <>
      <Show when={showOrchestrator()}>
        <ChatThreadRow
          item={{
            id: "main:orchestrator",
            icon: "agent",
            iconClass: "text-river-deep",
            rowClass: "is-main",
            active: signals.chatTarget().kind === "orchestrator",
            title: t("desktop.orchestrator"),
            subtitle: board.selectedProject()?.name,
            onSelect: () => selectTarget({ kind: "orchestrator" }),
          }}
        />
      </Show>
      <For each={groups()} keyed={(g) => g.id}>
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
      <Show when={!showOrchestrator() && groups().length === 0 && props.model.q()}>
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
  const desktop = useDesktopWorkspace();
  let filterRef: HTMLInputElement | undefined;
  const [frozenOrder, setFrozenOrder] = createSignal<readonly string[]>([]);
  const model = buildThreadListState(desktop, () => props.codingSessions, frozenOrder);
  const handleOpenChange = (isOpen: boolean) => {
    setFrozenOrder(isOpen ? model.allTicketThreads().map((tk) => tk.id) : []);
    if (!isOpen) model.setFilterQuery("");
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
  codingSessions?: CodingSwitcherSessions | undefined;
}) {
  const desktop = useDesktopWorkspace();
  const model = buildThreadListState(
    desktop,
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
          codingSessions={props.codingSessions}
          model={model}
          stayInFullChat
          onClose={() => {}}
        />
      </div>
    </aside>
  );
}
