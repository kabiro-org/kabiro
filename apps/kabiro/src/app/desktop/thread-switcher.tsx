import type { JSX } from "@solidjs/web";
import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { PersonalCodingSessionSummary } from "../../coding/workspace/contracts";
import type { InboxItem } from "../../planning/inbox/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { formatPlural, formatRelativeTime, t } from "../i18n/client";
import { Button } from "../ui/button";
import { KBD_CLASS } from "../ui/client";
import { Icon, IconBox, type IconName } from "../ui/icon";
import { Input } from "../ui/input";
import { HEADER_SWITCHER_TRIGGER_CLASS } from "../ui/menu";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import {
  dismissPushPrompt,
  enablePushNotifications,
  pushBusy,
  shouldOfferPushSoftPrompt,
} from "../ui/pwa";
import { notify } from "../ui/toast";
import { changeStatusLabel } from "./chat-primitives";

type Opt<T> = T | undefined;
const matchesQuery = (query: string, ...fields: readonly (string | undefined | null)[]) => {
  const needle = query.trim().toLowerCase();
  return !needle || fields.some((f) => f?.toLowerCase().includes(needle));
};

const ROW_CLASS =
  "chat-thread-row flex min-w-0 flex-1 items-center gap-2.5 py-1.5 px-2.5 rounded-menu-item bg-transparent text-ink text-left cursor-pointer hover:bg-transparent data-[active=true]:text-river-deep";
const META_CLASS =
  "chat-thread-meta flex flex-col gap-0.5 min-w-0 flex-auto text-left [&>strong]:flex [&>strong]:items-center [&>strong]:gap-1.5 [&>strong]:min-w-0 [&>strong]:text-sm [&>strong]:font-medium [&>strong]:text-ink [&>strong>span:first-child]:truncate [&>small]:truncate [&>small]:text-xs [&>small]:text-ink-faint [&>small]:font-normal";
const ROW_ACTION_CLASS =
  "size-6 min-h-0 min-w-0 flex-none rounded-pill text-ink-faint pointer-coarse:size-8 pointer-coarse:min-h-8 pointer-coarse:min-w-8";
const RUN_DOT = "is-running bg-river-deep shadow-[0_0_0_3px_var(--color-river-soft)]";

const TICKET_STATE_DOT: Readonly<Record<string, string>> = {
  review: "bg-success",
  in_review: "bg-success",
  building: RUN_DOT,
  in_progress: "bg-river",
  failed: "bg-danger",
};
const codingStatusDot = (state: PersonalCodingSessionSummary["state"]) =>
  state === "working" ? RUN_DOT : state === "failed" ? "bg-danger" : undefined;
const codingSubtitle = (state: PersonalCodingSessionSummary["state"]) =>
  state === "working"
    ? t("desktop.workspaceWorking")
    : state === "failed"
      ? t("common.stateFailed")
      : undefined;

type SessionSummary = {
  id: string;
  title: string;
  preview?: Opt<string>;
  running?: Opt<boolean>;
  needsReply?: Opt<boolean>;
  settledAt?: Opt<string | null>;
  updatedAt?: Opt<string>;
};
type TicketSummary = {
  id: string;
  title: string;
  state: string;
  trashedAt?: Opt<number | null>;
  updatedAt?: Opt<string | number | null>;
};
export type SwitcherBuildSummary = {
  id: string;
  title: string;
  state: string;
  deliveryState?: Opt<string | null>;
  buildTurnState?: Opt<string | null>;
};
type ThreadRow = {
  id: string;
  icon?: Opt<IconName>;
  dotClass?: Opt<string>;
  statusDotClass?: Opt<string>;
  rowClass?: Opt<string>;
  active: boolean;
  title: string;
  subtitle?: Opt<string>;
  time?: Opt<string>;
  shimmer?: Opt<boolean>;
  onSelect: () => void;
  onArchive?: Opt<() => void>;
  onRename?: Opt<(title: string) => void>;
  onDelete?: Opt<() => void>;
};

function SwitcherRow(p: { item: ThreadRow }) {
  const [renaming, setRenaming] = createSignal(false);
  const [draft, setDraft] = createSignal("");
  const commit = () => {
    const next = draft().trim();
    setRenaming(false);
    if (next && next !== p.item.title) p.item.onRename?.(next);
  };
  const actions = (): readonly [IconName, string, string, () => void, string?][] => [
    ...(p.item.onRename
      ? [
          [
            "pencil",
            t("workspace.ideAgentRenameSession"),
            "hover:text-ink",
            () => {
              setDraft(p.item.title);
              setRenaming(true);
            },
          ] as [IconName, string, string, () => void],
        ]
      : []),
    ...(p.item.onDelete
      ? [
          ["trash", t("workspace.ideAgentDeleteSession"), "hover:text-danger", p.item.onDelete] as [
            IconName,
            string,
            string,
            () => void,
          ],
        ]
      : []),
    ...(p.item.onArchive
      ? [
          [
            "archive",
            t("desktop.archiveItemAria", { title: p.item.title }),
            "chat-thread-archive hover:text-ink",
            p.item.onArchive,
            t("desktop.islandSettle"),
          ] as [IconName, string, string, () => void, string],
        ]
      : []),
  ];

  return (
    <Show
      when={!renaming()}
      fallback={
        <form
          class="flex flex-1 items-center gap-1 px-1 py-0.5"
          onSubmit={(e) => {
            e.preventDefault();
            commit();
          }}
        >
          <Input
            value={draft()}
            onValueChange={setDraft}
            class="h-7 min-h-0 flex-1 text-xs"
            aria-label={t("workspace.ideAgentRenameSession")}
            ref={(el) =>
              queueMicrotask(() => {
                el.focus();
                el.select();
              })
            }
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setRenaming(false);
              }
            }}
          />
        </form>
      }
    >
      <div
        class={[
          "group/trow flex items-center gap-0.5 rounded-menu-item transition-colors hover:bg-accent",
          p.item.active ? "bg-[color-mix(in_srgb,var(--material-accent)_72%,transparent)]" : "",
        ]}
      >
        <Button
          variant="ghost"
          size="sm"
          class={p.item.rowClass ? `${ROW_CLASS} ${p.item.rowClass}` : ROW_CLASS}
          data-active={p.item.active ? "true" : "false"}
          onClick={p.item.onSelect}
        >
          {p.item.icon ? (
            <IconBox
              name={p.item.icon}
              class="chat-thread-icon size-4 text-ink-muted [&_svg]:size-[14px]"
            />
          ) : (
            <span class="inline-grid size-4 flex-none place-items-center" aria-hidden="true">
              <span class={["chat-thread-dot size-[7px] rounded-full", p.item.dotClass ?? ""]} />
            </span>
          )}
          <span class={META_CLASS}>
            <strong>
              <span class="min-w-0 flex-1 truncate">{p.item.title}</span>
              {p.item.statusDotClass && (
                <span
                  class={["size-1.5 flex-none rounded-full", p.item.statusDotClass].join(" ")}
                  aria-hidden="true"
                />
              )}
            </strong>
            {p.item.subtitle && (
              <small class={p.item.shimmer ? "text-shimmer" : undefined}>{p.item.subtitle}</small>
            )}
          </span>
          {(p.item.time || p.item.active) && (
            <span
              class={[
                "ms-auto flex flex-none items-center gap-1.5 pl-1",
                actions().length > 0
                  ? "group-hover/trow:hidden group-focus-within/trow:hidden pointer-coarse:hidden"
                  : "",
              ].join(" ")}
            >
              {p.item.time && (
                <time class="font-sans text-2xs leading-none tabular-nums text-ink-faint select-none">
                  {p.item.time}
                </time>
              )}
              {p.item.active && (
                <IconBox
                  name="check"
                  class="chat-thread-check size-3.5 flex-none text-river-deep [&_svg]:size-[13px]"
                />
              )}
            </span>
          )}
        </Button>
        <Show when={actions().length > 0}>
          <div class="flex w-0 flex-none items-center gap-0.5 overflow-hidden opacity-0 transition-opacity group-hover/trow:w-auto group-hover/trow:pr-1 group-hover/trow:opacity-100 group-focus-within/trow:w-auto group-focus-within/trow:pr-1 group-focus-within/trow:opacity-100 pointer-coarse:w-auto pointer-coarse:pr-1 pointer-coarse:opacity-100">
            <For each={actions()}>
              {(act) => (
                <Button
                  variant="icon"
                  size="xs"
                  class={`${ROW_ACTION_CLASS} ${act[2]}`}
                  aria-label={act[1]}
                  data-tip={act[4]}
                  data-tip-speed={act[4] ? "quick" : undefined}
                  onClick={(e) => {
                    e.stopPropagation();
                    act[3]();
                  }}
                >
                  <Icon name={act[0]} />
                </Button>
              )}
            </For>
          </div>
        </Show>
      </div>
    </Show>
  );
}

export function ThreadSwitcher(p: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side?: Opt<"top" | "bottom">;
  align?: Opt<"start" | "end" | "center">;
  trigger: JSX.Element;
  triggerClass?: Opt<string>;
  triggerAriaLabel?: Opt<string>;
  triggerTip?: Opt<string>;
  triggerTipKbd?: Opt<string>;
  projectID: Opt<string>;
  projectName?: Opt<string>;
  activeKind: "orchestrator" | "ticket" | "coding";
  activeTicketID?: Opt<string>;
  activeOrchestratorSessionID?: Opt<string>;
  activeCodingSessionID?: Opt<string | null>;
  needsYou: readonly InboxItem[];
  runningBuilds?: Opt<readonly SwitcherBuildSummary[]>;
  orchestratorSessions: readonly SessionSummary[];
  hasMoreOrchestratorSessions?: Opt<boolean>;
  onLoadOlderOrchestrator?: Opt<() => Promise<void>>;
  hasMoreCodingSessions?: Opt<boolean>;
  onLoadOlderCoding?: Opt<() => Promise<unknown>>;
  codingSessions?: Opt<readonly PersonalCodingSessionSummary[]>;
  codingAvailable?: Opt<boolean>;
  tickets?: Opt<readonly TicketSummary[]>;
  onSelectOrchestrator: (sessionID?: string) => void;
  onNewOrchestrator: () => void;
  onSettleOrchestrator?: Opt<(sessionID: string) => void>;
  onSelectTicket: (ticketID: string) => void;
  onSelectInboxItem: (item: InboxItem, crossProject: boolean) => void;
  onArchiveInboxItem?: Opt<(item: InboxItem) => void>;
  onSelectCoding?: Opt<(sessionID?: string) => void>;
  onNewCoding?: Opt<() => void>;
  onRenameCoding?: Opt<(sessionID: string, title: string) => void>;
  onDeleteCoding?: Opt<(sessionID: string) => void>;
  onDockSidebar?: Opt<() => void>;
}) {
  let filterRef: HTMLInputElement | undefined;
  const [query, setQuery] = createSignal("");
  const [settledOpen, setSettledOpen] = createSignal(false);
  const q = () => query().trim().toLowerCase();
  const setOpen = (next: boolean) => {
    if (!next) setQuery("");
    p.onOpenChange(next);
  };
  const pick = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };

  const inboxRow = (item: InboxItem, cross: boolean): ThreadRow => {
    const [isReview, preview] = [item.target === "review", item.preview.trim()];
    return {
      id: `${cross ? "other" : isReview ? "ready" : "needs"}:${item.id}`,
      rowClass: isReview ? "is-ready" : "is-attention",
      dotClass: isReview ? "is-ready bg-success" : "is-amber bg-warning",
      active:
        !cross &&
        p.activeKind === "ticket" &&
        Boolean(item.ticketId && p.activeTicketID === item.ticketId),
      title: item.ticketTitle || item.title,
      subtitle: cross
        ? `${item.projectName} · ${preview || t("common.actionNeeded")}`
        : preview || t(isReview ? "desktop.readyToReview" : "common.actionNeeded"),
      time: formatRelativeTime(item.createdAt) || undefined,
      onSelect: pick(() => p.onSelectInboxItem(item, cross)),
      onArchive:
        !cross && !item.needsAction && p.onArchiveInboxItem
          ? () => p.onArchiveInboxItem?.(item)
          : undefined,
    };
  };

  const groups = createMemo(() => {
    const pid = p.projectID;
    const localNeeds = p.needsYou.filter((i) => !pid || i.projectId === pid);
    const otherNeeds = pid ? p.needsYou.filter((i) => i.projectId !== pid) : [];
    const needsIDs = new Set(localNeeds.flatMap((i) => (i.ticketId ? [i.ticketId] : [])));
    const builds = p.runningBuilds ?? [];
    const buildIDs = new Set(builds.map((b) => b.id));
    const attentionRows: ThreadRow[] = [
      ...localNeeds
        .filter((i) =>
          matchesQuery(
            q(),
            i.ticketTitle || i.title,
            i.ticketId ? ticketReference(i.ticketId) : undefined,
            i.preview,
          ),
        )
        .slice(0, 10)
        .map((i) => inboxRow(i, false)),
      ...builds
        .filter((b) => !needsIDs.has(b.id) && matchesQuery(q(), b.title, ticketReference(b.id)))
        .map(
          (b): ThreadRow => ({
            id: `run:${b.id}`,
            dotClass: RUN_DOT,
            active: p.activeKind === "ticket" && p.activeTicketID === b.id,
            title: b.title || t("desktop.activeBuild"),
            subtitle: changeStatusLabel({
              state: b.state as never,
              deliveryState: (b.deliveryState ?? null) as never,
              buildTurnState: (b.buildTurnState ?? null) as never,
            }),
            shimmer: true,
            onSelect: pick(() => p.onSelectTicket(b.id)),
          }),
        ),
    ];
    const codingRows: ThreadRow[] = p.onSelectCoding
      ? (p.codingSessions ?? [])
          .filter((s) => matchesQuery(q(), s.title || t("desktop.workspaceNewSession")))
          .map(
            (s): ThreadRow => ({
              id: `coding:${s.id}`,
              icon: "ide",
              statusDotClass: codingStatusDot(s.state),
              active: p.activeKind === "coding" && p.activeCodingSessionID === s.id,
              title: s.title || t("desktop.workspaceNewSession"),
              subtitle: codingSubtitle(s.state),
              time: formatRelativeTime(s.updatedAt) || undefined,
              shimmer: s.state === "working",
              onSelect: pick(() => p.onSelectCoding?.(s.id)),
              onRename: p.onRenameCoding ? (title) => p.onRenameCoding?.(s.id, title) : undefined,
              onDelete: p.onDeleteCoding ? () => p.onDeleteCoding?.(s.id) : undefined,
            }),
          )
      : [];
    const orchRows: ThreadRow[] = p.orchestratorSessions
      .filter(
        (s) =>
          !s.settledAt &&
          matchesQuery(q(), s.title || t("desktop.islandUntitledSession"), s.preview),
      )
      .map(
        (s): ThreadRow => ({
          id: `orch:${s.id}`,
          dotClass: s.running ? RUN_DOT : s.needsReply ? "is-amber bg-warning" : "bg-line-strong",
          active: p.activeKind === "orchestrator" && p.activeOrchestratorSessionID === s.id,
          title: s.title || t("desktop.islandUntitledSession"),
          subtitle: s.preview || undefined,
          time: s.updatedAt ? formatRelativeTime(s.updatedAt) || undefined : undefined,
          shimmer: s.running,
          onSelect: pick(() => p.onSelectOrchestrator(s.id)),
          onArchive: p.onSettleOrchestrator ? () => p.onSettleOrchestrator?.(s.id) : undefined,
        }),
      );
    const ticketRows: ThreadRow[] = (p.tickets ?? [])
      .filter(
        (tk) =>
          !tk.trashedAt &&
          tk.state !== "done" &&
          tk.state !== "cancelled" &&
          !buildIDs.has(tk.id) &&
          !needsIDs.has(tk.id) &&
          matchesQuery(q(), tk.title, ticketReference(tk.id)),
      )
      .slice(0, q() ? 10 : 4)
      .map(
        (tk): ThreadRow => ({
          id: `tk:${tk.id}`,
          icon: "ticket",
          statusDotClass: TICKET_STATE_DOT[tk.state],
          active: p.activeKind === "ticket" && p.activeTicketID === tk.id,
          title: tk.title,
          time: tk.updatedAt ? formatRelativeTime(tk.updatedAt) || undefined : undefined,
          onSelect: pick(() => p.onSelectTicket(tk.id)),
        }),
      );
    const otherRows = otherNeeds
      .filter((i) =>
        matchesQuery(
          q(),
          i.ticketTitle || i.title,
          i.ticketId ? ticketReference(i.ticketId) : undefined,
          i.projectName,
        ),
      )
      .slice(0, 6)
      .map((i) => inboxRow(i, true));
    return [
      {
        id: "attention",
        label: t("desktop.groupActiveAndAttention", { count: attentionRows.length }),
        items: attentionRows,
      },
      { id: "coding", label: t("desktop.groupIdeSessions"), items: codingRows },
      { id: "orchestrator", label: t("desktop.islandGroupActive"), items: orchRows },
      { id: "tickets", label: t("common.tickets"), items: ticketRows },
      {
        id: "other",
        label: t("desktop.groupOtherProjects", { count: otherRows.length }),
        items: otherRows,
      },
    ].filter((g) => g.items.length > 0);
  });

  const settledRows = createMemo(() =>
    p.orchestratorSessions.filter(
      (s) =>
        Boolean(s.settledAt) && matchesQuery(q(), s.title || t("desktop.islandUntitledSession")),
    ),
  );
  const showMain = () =>
    matchesQuery(
      q(),
      t("desktop.kabiroAssistant"),
      p.projectName,
      t("desktop.projectAssistant"),
      t("desktop.orchestrator"),
    );

  return (
    <Popover open={p.open} onOpenChange={setOpen}>
      <PopoverTrigger
        class={
          p.triggerClass ??
          `chat-header-switcher-trigger ${HEADER_SWITCHER_TRIGGER_CLASS} font-semibold`
        }
        aria-label={p.triggerAriaLabel}
        data-tip={p.triggerTip}
        data-tip-kbd={p.triggerTipKbd}
      >
        {p.trigger}
      </PopoverTrigger>
      <PopoverContent
        side={p.side ?? "bottom"}
        align={p.align ?? "start"}
        sideOffset={8}
        initialFocus="input"
        class="chat-thread-switcher glass-menu flex w-[min(384px,calc(100vw-24px))] flex-col overflow-hidden p-0 shadow-float normal-case tracking-normal [&_.chat-thread-meta>small:empty]:hidden"
        aria-label={t("desktop.threadsAndNotificationsAria")}
        onKeyDown={(e) =>
          navigatePopoverList(e.currentTarget as HTMLElement, ".chat-thread-row", e, {
            allowFromInput: true,
            searchInput: filterRef,
            selectFirstOnEnter: true,
          })
        }
      >
        <div class="chat-thread-filter flex flex-none items-center gap-2 border-b border-line-subtle/80 px-3 py-2">
          <IconBox name="search" class="size-3.5 text-ink-faint [&_svg]:size-3.5" />
          <Input
            ref={(el) => {
              filterRef = el;
            }}
            type="search"
            class="h-6 min-h-6 min-w-0 flex-1 border-0 bg-transparent px-0 py-0 text-sm text-ink shadow-none outline-none placeholder:text-ink-faint focus-visible:outline-none"
            aria-label={t("desktop.filterThreadsAria")}
            placeholder={t("desktop.filterThreadsPlaceholder")}
            value={query()}
            onValueChange={setQuery}
          />
          <kbd class={KBD_CLASS}>{formatShortcut("mod+j")}</kbd>
        </div>
        <div class="chat-thread-list flex min-h-0 max-h-[min(52vh,380px)] flex-1 flex-col gap-0.5 overflow-y-auto p-1.5">
          {showMain() && (
            <SwitcherRow
              item={{
                id: "main:orchestrator",
                icon: "comment",
                rowClass: "is-main",
                active: p.activeKind === "orchestrator" && !p.activeOrchestratorSessionID,
                title: t("desktop.kabiroAssistant"),
                subtitle: p.projectName || t("desktop.projectAssistantRole"),
                onSelect: pick(() => p.onSelectOrchestrator()),
              }}
            />
          )}
          <For each={groups()} keyed={(g) => g.id}>
            {(group) => (
              <div class="chat-thread-group mt-1.5 flex flex-col gap-0.5 border-t border-line-subtle/65 pt-1.5 first:mt-0 first:border-t-0 first:pt-0">
                <div class="chat-thread-group-label flex items-center justify-between gap-2 px-2.5 py-0.5 font-sans text-2xs font-medium leading-[1.2] text-ink-faint">
                  <span>{group().label}</span>
                </div>
                <For each={group().items} keyed={(i) => i.id}>
                  {(item) => <SwitcherRow item={item()} />}
                </For>
              </div>
            )}
          </For>
          <Show when={settledRows().length > 0}>
            <div class="chat-thread-group mt-1.5 flex flex-col gap-0.5 border-t border-line-subtle/65 pt-1.5">
              <button
                type="button"
                class="flex min-h-0 w-full cursor-pointer items-center gap-1.5 border-0 bg-transparent px-2.5 py-1 text-left font-sans text-2xs font-medium text-ink-faint hover:text-ink-muted [&_svg]:size-3"
                aria-expanded={settledOpen() ? "true" : "false"}
                onClick={() => setSettledOpen((v) => !v)}
              >
                <Icon name={settledOpen() ? "chevron" : "chevron-right"} />
                <span>{t("desktop.islandGroupSettled", { count: settledRows().length })}</span>
              </button>
              <Show when={settledOpen()}>
                <For each={settledRows()} keyed={(s) => s.id}>
                  {(s) => (
                    <SwitcherRow
                      item={{
                        id: `settled:${s().id}`,
                        active:
                          p.activeKind === "orchestrator" &&
                          p.activeOrchestratorSessionID === s().id,
                        title: s().title || t("desktop.islandUntitledSession"),
                        time: s().updatedAt
                          ? formatRelativeTime(s().updatedAt ?? "") || undefined
                          : undefined,
                        onSelect: pick(() => p.onSelectOrchestrator(s().id)),
                      }}
                    />
                  )}
                </For>
              </Show>
            </div>
          </Show>
          {!showMain() && !groups().length && !settledRows().length && q() && (
            <p class="m-0 px-3 py-4 text-center text-xs text-ink-muted">
              {t("desktop.noThreadsMatching", { query: q() })}
            </p>
          )}
          <Show when={p.hasMoreOrchestratorSessions && p.onLoadOlderOrchestrator}>
            <OlderThreadsButton
              onLoad={() => p.onLoadOlderOrchestrator?.()}
              label={t("desktop.loadOlderThreads")}
            />
          </Show>
          <Show when={p.hasMoreCodingSessions && p.onLoadOlderCoding}>
            <OlderThreadsButton
              onLoad={() => p.onLoadOlderCoding?.()}
              label={t("desktop.loadOlderSessions")}
            />
          </Show>
        </div>
        <Show when={shouldOfferPushSoftPrompt()}>
          <div class="flex flex-none items-start gap-2.5 border-t border-line-subtle/80 bg-accent/45 px-3 py-2.5">
            <IconBox name="inbox" class="mt-0.5 size-4 text-river-deep [&_svg]:size-4" />
            <div class="grid min-w-0 flex-1 gap-1.5">
              <div class="grid gap-0.5">
                <strong class="text-xs font-semibold text-ink">
                  {t("desktop.pushSoftPromptTitle")}
                </strong>
                <p class="m-0 text-2xs leading-snug text-ink-muted">
                  {t("desktop.pushSoftPromptBody")}
                </p>
              </div>
              <div class="flex items-center gap-1.5">
                <Button
                  variant="primary"
                  size="xs"
                  disabled={pushBusy()}
                  onClick={() => {
                    void enablePushNotifications().then((result) => {
                      if (result === "enabled") {
                        notify.success(t("settingsCore.preferencesPushEnabled"));
                      } else if (result === "denied") {
                        notify.info(t("settingsCore.preferencesPushBlocked"));
                      } else if (result === "error") {
                        notify.error(t("settingsCore.preferencesPushError"));
                      }
                    });
                  }}
                >
                  {t("desktop.pushSoftPromptEnable")}
                </Button>
                <Button variant="ghost" size="xs" onClick={dismissPushPrompt}>
                  {t("desktop.pushSoftPromptDismiss")}
                </Button>
              </div>
            </div>
          </div>
        </Show>
        <div class="chat-thread-footer flex flex-none items-center justify-between gap-1.5 border-t border-line-subtle/80 bg-subpane/65 px-2 py-1.5">
          <div class="flex min-w-0 items-center gap-1">
            <Button
              variant="ghost"
              size="xs"
              class="h-7 min-h-7 rounded-menu-item px-2 text-xs font-medium text-river-deep hover:bg-accent"
              onClick={pick(() => p.onNewOrchestrator())}
            >
              <Icon name="plus" />
              <span>{t("desktop.islandNewSession")}</span>
            </Button>
            {(p.onNewCoding || p.onSelectCoding) && (
              <Button
                variant="ghost"
                size="xs"
                class="h-7 min-h-7 rounded-menu-item px-2 text-xs font-medium text-ink-muted hover:bg-row-hover hover:text-ink"
                data-tip={t("desktop.workspaceNewSession")}
                onClick={pick(() => (p.onNewCoding ? p.onNewCoding() : p.onSelectCoding?.()))}
              >
                <Icon name="ide" />
                <span>{t("desktop.adeCodingThread")}</span>
              </Button>
            )}
          </div>
          {p.onDockSidebar && (
            <Button
              variant="icon"
              size="xs"
              class="size-7 min-h-0 min-w-0 rounded-menu-item text-ink-muted hover:bg-row-hover hover:text-ink"
              aria-label={t("desktop.islandDockLeft")}
              data-tip={t("desktop.islandDockLeft")}
              data-tip-kbd={formatShortcut("mod+j")}
              onClick={pick(() => p.onDockSidebar?.())}
            >
              <Icon name="agent-panel" />
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function OlderThreadsButton(p: { onLoad: () => Promise<unknown> | undefined; label: string }) {
  const [busy, setBusy] = createSignal(false);
  return (
    <Button
      variant="ghost"
      size="xs"
      class="min-h-0 text-ink-muted"
      disabled={busy()}
      onClick={async () => {
        setBusy(true);
        try {
          await p.onLoad();
        } catch (cause) {
          notify.error(
            cause instanceof Error ? cause.message : t("desktop.errConversationUpdatesUnavailable"),
          );
        } finally {
          setBusy(false);
        }
      }}
    >
      {p.label}
    </Button>
  );
}

export const CompanionCollapsedPill = (p: {
  working: boolean;
  dirtyCount: number;
  needsYouCount: number;
  onOpen: () => void;
}) => (
  <button
    type="button"
    class="inline-flex h-7 min-h-0 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-pill border border-line-subtle bg-subpane px-2.5 text-xs font-medium text-ink transition-colors hover:border-line-accent hover:bg-accent hover:text-river-deep @max-[860px]/chrome:px-2 [&_svg]:size-3.5"
    aria-label={t("desktop.kabiroAssistant")}
    data-tip={t("desktop.shortcutToggleOrchestrator")}
    data-tip-kbd={formatShortcut("mod+j")}
    onClick={() => p.onOpen()}
  >
    <Icon name="agent" />
    <span class={`@max-[860px]/chrome:hidden ${p.working ? "text-shimmer" : ""}`.trim()}>
      {p.working
        ? t("desktop.workspaceWorking")
        : p.dirtyCount > 0
          ? formatPlural(p.dirtyCount, {
              one: "common.attachmentFileOne",
              other: "common.attachmentFileOther",
            })
          : t("desktop.kabiroAssistant")}
    </span>
    {p.needsYouCount > 0 && (
      <span class="inline-flex min-w-4 items-center justify-center rounded-pill bg-warning px-1 font-mono text-3xs font-semibold text-ink-inverse tabular-nums">
        {p.needsYouCount}
      </span>
    )}
  </button>
);
