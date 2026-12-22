import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { PersonalCodingSessionSummary } from "../../coding/workspace/contracts";
import type { InboxItem } from "../../planning/inbox/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { t } from "../i18n/client";
import { Button } from "../ui/button";
import { Icon, IconBox, type IconName } from "../ui/icon";
import { Input } from "../ui/input";
import { HEADER_SWITCHER_TRIGGER_CLASS } from "../ui/menu";
import { notificationSoundEnabled, setNotificationSoundEnabled } from "../ui/notification-sound";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { changeStatusLabel } from "./chat-primitives";
import { type ChatTarget, isRunningProjectChange, useDesktopShell } from "./desktop-space-state";

export interface CodingSwitcherSessions {
  readonly sessions: () => readonly PersonalCodingSessionSummary[];
  readonly activeSessionId: () => string | null | undefined;
  readonly canCreateSession: () => boolean;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onNewSession: () => void;
}

const matchesSwitcherText = (query: string, ...fields: readonly (string | undefined)[]) => {
  const needle = query.trim().toLowerCase();
  return !needle || fields.some((f) => f?.toLowerCase().includes(needle));
};

function resolveFlatCodingThreads(input: {
  readonly label: string;
  readonly keywords: string;
  readonly sessions: readonly PersonalCodingSessionSummary[];
  readonly active: boolean;
  readonly activeSessionId: string | null | undefined;
  readonly query: string;
}) {
  const needle = input.query.trim().toLowerCase();
  const entries = input.sessions.length
    ? input.sessions.flatMap((s, i) =>
        matchesSwitcherText(needle, s.title, input.label, input.keywords)
          ? [
              {
                id: `ide:${s.id}`,
                sessionId: s.id,
                title: s.title,
                spaceLabel: input.label,
                state: s.state,
                active:
                  input.active &&
                  (input.activeSessionId ? s.id === input.activeSessionId : i === 0),
                updatedAt: s.updatedAt,
              },
            ]
          : [],
      )
    : input.active || (needle && matchesSwitcherText(needle, input.label, input.keywords))
      ? [
          {
            id: "ide:default",
            sessionId: undefined as string | undefined,
            title: input.label,
            spaceLabel: input.label,
            state: "idle" as const,
            active: input.active,
            updatedAt: "",
          },
        ]
      : [];
  return entries.sort(
    (a, b) =>
      (a.state === "working" ? 0 : 1) - (b.state === "working" ? 0 : 1) ||
      b.updatedAt.localeCompare(a.updatedAt),
  );
}

const THREAD_ROW =
  "chat-thread-row flex-auto flex items-center gap-2 min-w-0 py-1.5 px-2 rounded-menu-item text-ink text-left cursor-pointer hover:bg-accent data-[active=true]:bg-[color-mix(in_srgb,var(--material-accent)_72%,transparent)] data-[active=true]:text-river-deep";
const THREAD_META =
  "chat-thread-meta flex flex-col gap-0.5 min-w-0 flex-auto text-left [&>strong]:flex [&>strong]:items-center [&>strong]:gap-1.5 [&>strong]:min-w-0 [&>strong]:text-sm [&>strong]:font-medium [&>strong]:text-ink [&>strong>span:last-child]:truncate [&>small]:truncate [&>small]:text-xs [&>small]:text-ink-faint [&>small]:font-normal [&>small]:normal-case [&>small]:tracking-normal";

type ThreadRow = {
  id: string;
  icon?: IconName | undefined;
  iconClass?: string | undefined;
  dotClass?: string | undefined;
  rowClass?: string | undefined;
  active: boolean;
  refCode?: string | undefined;
  title: string;
  subtitle?: string | undefined;
  shimmer?: boolean | undefined;
  onSelect: () => void;
  onArchive?: (() => void) | undefined;
};

function ChatThreadRow(props: { item: ThreadRow }) {
  const row = () => (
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
              <span class="chat-thread-ref flex-none font-mono text-xs font-semibold leading-none text-river-deep">
                {ref()}
              </span>
            )}
          </Show>
          <span class="min-w-0 flex-1 truncate">{props.item.title}</span>
        </strong>
        <Show when={props.item.subtitle}>
          {(sub) => <small class={props.item.shimmer ? "text-shimmer" : undefined}>{sub()}</small>}
        </Show>
      </span>
      <Show when={props.item.active}>
        <IconBox
          name="check"
          class="chat-thread-check ms-auto size-3.5 flex-none text-river-deep [&_svg]:size-[13px]"
        />
      </Show>
    </Button>
  );
  return (
    <Show when={props.item.onArchive} fallback={row()}>
      {(onArchive) => (
        <div class="chat-thread-item-wrap flex items-center gap-1">
          {row()}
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

export function OrchestratorThreadSwitcher(props: {
  codingSessions?: CodingSwitcherSessions | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: JSX.Element;
  triggerAriaLabel?: string | undefined;
}) {
  let filterRef: HTMLInputElement | undefined;
  const shell = useDesktopShell();
  const {
    permissions,
    store,
    selectedProjectID,
    assistantTicketID,
    changes,
    board,
    windowState,
    commands,
    inbox,
  } = shell;
  const [filterQuery, setFilterQuery] = createSignal("");
  const q = () => filterQuery().trim().toLowerCase();
  const [settledOpen, setSettledOpen] = createSignal(false);
  const matches = (title: string, tid?: string | null, extra?: string) =>
    matchesSwitcherText(q(), title, tid ? ticketReference(tid) : undefined, extra);
  const settledSessions = createMemo(() =>
    shell
      .sessions()
      .filter((s) => Boolean(s.settledAt) && matches(s.title || t("desktop.islandUntitledSession")))
      .slice(0, 12),
  );
  const setOpen = (isOpen: boolean) => {
    if (!isOpen) setFilterQuery("");
    props.onOpenChange(isOpen);
  };
  const close = () => setOpen(false);
  const selectTarget = (next: ChatTarget) => {
    void commands.space.selectChatTarget(next, { openDock: true });
    close();
  };

  const runningBuilds = createMemo(() => {
    const byId = board.ticketIndex().byID;
    return changes()
      .filter((c) => isRunningProjectChange(c, selectedProjectID()))
      .map((change) => ({ change, ticket: byId.get(change.id) }));
  });
  const ideVisible = () => windowState.hasPane("ide") || store.chatTarget.kind === "coding";
  const flatCoding = createMemo(() =>
    permissions.canDevelopProject() && ideVisible()
      ? resolveFlatCodingThreads({
          label: t("desktop.ide"),
          keywords: `${t("desktop.paletteKeywordsIde")} coding`,
          sessions: props.codingSessions?.sessions() ?? [],
          active: store.chatTarget.kind === "coding",
          activeSessionId: props.codingSessions?.activeSessionId(),
          query: q(),
        })
      : [],
  );

  const inboxRow = (
    item: InboxItem,
    cross: boolean,
    activeTicket: string | undefined,
  ): ThreadRow => {
    const isReview = item.target === "review";
    const preview = item.preview.trim();
    return {
      id: `${cross ? "other" : isReview ? "ready" : "needs"}:${item.id}`,
      rowClass: isReview ? "is-ready" : "is-attention",
      dotClass: isReview ? "is-ready bg-success" : "is-amber bg-warning",
      active: !cross && Boolean(item.ticketId && activeTicket === item.ticketId),
      refCode: item.ticketId ? ticketReference(item.ticketId) : undefined,
      title: item.ticketTitle || item.title,
      subtitle: cross
        ? `${item.projectName} · ${preview || t("common.actionNeeded")}`
        : preview || t(isReview ? "desktop.readyToReview" : "common.actionNeeded"),
      onSelect: () => {
        if (cross) {
          close();
          void inbox.openCrossProject(item, false);
        } else if (item.ticketId && (item.target === "conversation" || item.target === "coding")) {
          selectTarget({ kind: "ticket", ticketID: item.ticketId });
        } else {
          close();
          void inbox.open(item, false);
        }
      },
      onArchive:
        !cross && !item.needsAction ? () => void inbox.client.mark(item, "archive") : undefined,
    };
  };

  const codingRow = (e: ReturnType<typeof flatCoding>[number]): ThreadRow => ({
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
          : t("desktop.liveWorkspace"),
    shimmer: e.state === "working",
    onSelect: () => {
      if (e.sessionId && props.codingSessions) {
        props.codingSessions.onSelectSession(e.sessionId);
        close();
      } else selectTarget({ kind: "coding" });
    },
  });

  const groups = createMemo(() => {
    const activeTicket = assistantTicketID();
    const pid = selectedProjectID();
    const allNeeds = inbox.allNeedsYou();
    const needs = allNeeds.filter((i) => !pid || i.projectId === pid);
    const needsIDs = new Set(needs.flatMap((i) => (i.ticketId ? [i.ticketId] : [])));
    const runIDs = new Set(runningBuilds().map((e) => e.change.id));
    const activeRows: ThreadRow[] = [
      ...needs
        .filter((i) => matches(i.ticketTitle || i.title, i.ticketId))
        .slice(0, 10)
        .map((i) => inboxRow(i, false, activeTicket)),
      ...runningBuilds()
        .filter(
          (e) =>
            !needsIDs.has(e.change.id) &&
            matches(e.ticket?.title ?? t("desktop.activeBuild"), e.change.id),
        )
        .map(
          (e): ThreadRow => ({
            id: `run:${e.change.id}`,
            dotClass: "is-running bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]",
            active: activeTicket === e.change.id,
            refCode: ticketReference(e.change.id),
            title: e.ticket?.title ?? t("desktop.activeBuild"),
            subtitle: changeStatusLabel(e.change),
            shimmer: true,
            onSelect: () => selectTarget({ kind: "ticket", ticketID: e.change.id }),
          }),
        ),
      ...flatCoding()
        .filter((e) => e.state === "working")
        .map(codingRow),
    ];
    const recentRows: ThreadRow[] = board
      .ticketList()
      .filter(
        (tk) =>
          !tk.trashedAt &&
          !tk.convertedToEpicId &&
          tk.state !== "done" &&
          tk.state !== "cancelled" &&
          !runIDs.has(tk.id) &&
          !needsIDs.has(tk.id) &&
          matches(tk.title, tk.id),
      )
      .slice(0, q() ? 10 : 4)
      .map(
        (tk): ThreadRow => ({
          id: `tk:${tk.id}`,
          active: activeTicket === tk.id,
          refCode: ticketReference(tk.id),
          title: tk.title,
          onSelect: () => selectTarget({ kind: "ticket", ticketID: tk.id }),
        }),
      );
    const ideRows = flatCoding()
      .filter((e) => e.state !== "working")
      .map(codingRow);
    const otherRows = (pid ? allNeeds.filter((i) => i.projectId !== pid) : [])
      .filter((i) => matches(i.ticketTitle || i.title, i.ticketId, i.projectName))
      .slice(0, 6)
      .map((i) => inboxRow(i, true, activeTicket));

    const activeSessionRows: ThreadRow[] = shell
      .sessions()
      .filter((s) => !s.settledAt && matches(s.title || t("desktop.islandUntitledSession")))
      .slice(0, q() ? 12 : 6)
      .map(
        (s): ThreadRow => ({
          id: `sess:${s.id}`,
          dotClass: s.running
            ? "is-running bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]"
            : s.needsReply
              ? "is-amber bg-warning"
              : "bg-line-strong",
          active: store.chatTarget.kind === "orchestrator" && store.activeSessionID === s.id,
          title: s.title || t("desktop.islandUntitledSession"),
          subtitle: s.preview || undefined,
          shimmer: s.running,
          onSelect: () => {
            close();
            void commands.space.selectSession(s.id, { dock: true });
          },
          onArchive: () => void commands.space.settleSession(s.id, true),
        }),
      );

    return [
      {
        id: "active",
        label: t("desktop.groupActiveAndAttention", { count: activeRows.length }),
        items: activeRows,
      },
      { id: "sessions", label: t("desktop.islandGroupActive"), items: activeSessionRows },
      { id: "recent", label: t("common.tickets"), items: recentRows },
      { id: "ide", label: t("desktop.groupIdeSessions"), items: ideRows },
      {
        id: "other",
        label: t("desktop.groupOtherProjects", { count: otherRows.length }),
        items: otherRows,
      },
    ].filter((g) => g.items.length > 0);
  });

  const showMain = () =>
    matchesSwitcherText(
      q(),
      t("desktop.kabiroAssistant"),
      board.selectedProject()?.name,
      t("desktop.projectAssistant"),
      t("desktop.orchestrator"),
      t("desktop.paletteKeywordsAssistant"),
    );
  const showFilter = createMemo(
    () =>
      flatCoding().length +
        inbox.allNeedsYou().length +
        runningBuilds().length +
        shell.sessions().filter((s) => !s.settledAt).length +
        board.ticketList().length >
      8,
  );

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
        initialFocus={showFilter() ? "input" : ".chat-thread-row"}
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
        <Show when={showFilter()}>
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
              value={filterQuery()}
              onValueChange={setFilterQuery}
            />
          </div>
        </Show>
        <div class="flex items-center justify-between gap-1.5 border-b border-line-subtle px-2 py-1">
          <Button
            variant="ghost"
            size="xs"
            class="h-6 min-h-6 px-1.5 text-xs font-medium text-river-deep"
            onClick={() => {
              close();
              commands.space.startNewSession({ dock: true });
            }}
          >
            <Icon name="plus" />
            <span>{t("desktop.islandNewSession")}</span>
          </Button>
          <Button
            variant="icon"
            size="xs"
            class="size-6 min-h-0 min-w-0 rounded-pill text-ink-muted hover:text-ink"
            aria-label={t(
              notificationSoundEnabled() ? "desktop.soundMuteAria" : "desktop.soundUnmuteAria",
            )}
            data-tip={t(
              notificationSoundEnabled() ? "desktop.soundMuteAria" : "desktop.soundUnmuteAria",
            )}
            aria-pressed={notificationSoundEnabled() ? "true" : "false"}
            onClick={() => setNotificationSoundEnabled(!notificationSoundEnabled())}
          >
            <Icon name={notificationSoundEnabled() ? "sound-on" : "sound-off"} />
          </Button>
        </div>
        <Show when={showMain()}>
          <ChatThreadRow
            item={{
              id: "main:orchestrator",
              rowClass: "is-main",
              active: store.chatTarget.kind === "orchestrator" && !store.activeSessionID,
              title: t("desktop.kabiroAssistant"),
              subtitle: board.selectedProject()?.name || t("desktop.projectAssistantRole"),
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
        <Show when={settledSessions().length > 0}>
          <div class="chat-thread-group mt-1 flex flex-col gap-0.5 border-t border-line-subtle/75 pt-1.5">
            <button
              type="button"
              class="flex w-full cursor-pointer items-center gap-1.5 border-0 bg-transparent px-2 py-1 text-left font-mono text-xs font-medium text-ink-faint hover:text-ink-muted [&_svg]:size-3"
              aria-expanded={settledOpen() ? "true" : "false"}
              onClick={() => setSettledOpen((v) => !v)}
            >
              <Icon name={settledOpen() ? "chevron" : "chevron-right"} />
              <span>{t("desktop.islandGroupSettled", { count: settledSessions().length })}</span>
            </button>
            <Show when={settledOpen()}>
              <For each={settledSessions()} keyed={(s) => s.id}>
                {(s) => (
                  <ChatThreadRow
                    item={{
                      id: `settled:${s().id}`,
                      active:
                        store.chatTarget.kind === "orchestrator" &&
                        store.activeSessionID === s().id,
                      title: s().title || t("desktop.islandUntitledSession"),
                      onSelect: () => {
                        close();
                        void commands.space.selectSession(s().id, { dock: true });
                      },
                    }}
                  />
                )}
              </For>
            </Show>
          </div>
        </Show>
        <Show when={!showMain() && !groups().length && !settledSessions().length && q()}>
          <p class="m-0 px-2.5 py-3 text-center text-xs text-ink-muted">
            {t("desktop.noThreadsMatching", { query: q() })}
          </p>
        </Show>
      </PopoverContent>
    </Popover>
  );
}
