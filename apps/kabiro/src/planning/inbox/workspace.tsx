import { createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import { formatDateTime, formatNumber, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { ChoiceSelect } from "../../app/ui/select";
import { plainErrorMessage } from "../../shared/command-error";
import {
  type InboxItem,
  type InboxPosition,
  type InboxSection,
  type InboxView,
  inboxSectionItems,
} from "./contracts";

type ReceiptAction = "read" | "unread" | "archive";

const INBOX_SECTION_BUTTON_BASE =
  "inline-flex gap-2 items-center px-3 py-2 border-0 flex-none min-h-[var(--control-height)] rounded-control shadow-none font-sans text-sm leading-[var(--leading-label)] whitespace-nowrap transition-[background-color] duration-[var(--duration-fast)] ease-standard pointer-coarse:min-h-11 max-[600px]:px-2 max-[600px]:gap-1 [&>span]:tabular-nums [&>span]:text-ink-muted [&>span]:text-xs";

const INBOX_ITEM_ACTION_CLASS =
  "workspace-action inbox-item-action relative size-8 p-0 pointer-coarse:size-11 data-[tooltip]:after:top-auto data-[tooltip]:after:bottom-[calc(100%+var(--space-1))] data-[tooltip]:after:left-auto data-[tooltip]:after:right-0 data-[tooltip]:after:translate-y-1 data-[tooltip]:hover:after:translate-y-0 data-[tooltip]:focus-visible:after:translate-y-0";

function shouldIgnoreInboxKeydown(event: KeyboardEvent): boolean {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    !(event.target instanceof HTMLElement)
  )
    return true;
  return Boolean(
    event.target.closest(
      "input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox']",
    ),
  );
}

function resolveInboxMarkNotice(
  item: InboxItem,
  current: InboxItem | undefined,
  action: ReceiptAction,
): string | undefined {
  if (current?.eventId !== item.eventId) return undefined;
  if (action === "archive" && current.archived) return t("knowledge.inboxNoticeArchived");
  if (action === "unread" && current.unread) return t("knowledge.inboxNoticeUnread");
  if (action === "read" && !current.unread && !current.archived) {
    return item.archived
      ? t("knowledge.inboxNoticeMovedToActivity")
      : t("knowledge.inboxNoticeRead");
  }
  return undefined;
}

function inboxItemIconName(target: InboxItem["target"]) {
  if (target === "conversation") return "agent" as const;
  if (target === "review") return "comment" as const;
  if (target === "coding") return "ide" as const;
  if (target === "inputs") return "inbox" as const;
  return "ticket" as const;
}

function removeFromIdSet(
  setter: (fn: (current: ReadonlySet<string>) => ReadonlySet<string>) => void,
  id: string,
) {
  setter((current) => {
    if (!current.has(id)) return current;
    const next = new Set(current);
    next.delete(id);
    return next;
  });
}

function emptyInboxTitle(
  error: string | undefined,
  project: string,
  section: InboxSection,
): string {
  if (error) return t("knowledge.inboxUnavailable");
  if (project) return t("knowledge.inboxEmptyProject");
  if (section === "action") return t("knowledge.inboxEmptyAction");
  if (section === "archive") return t("knowledge.inboxEmptyArchive");
  return t("knowledge.inboxEmptyActivity");
}

function emptyInboxHint(project: string, section: InboxSection): string {
  if (project) return t("knowledge.inboxEmptyProjectHint");
  if (section === "action") return t("knowledge.inboxEmptyActionHint");
  if (section === "archive") return t("knowledge.inboxEmptyArchiveHint");
  return t("knowledge.inboxEmptyActivityHint");
}

function InboxItemActions(props: {
  item: InboxItem;
  pending: boolean;
  canMark: boolean;
  onMark(item: InboxItem, action: ReceiptAction, opener: HTMLButtonElement): void;
}) {
  return (
    <Show when={!props.item.needsAction}>
      <fieldset
        class="inbox-item-actions absolute end-3 top-1/2 -translate-y-1/2 flex min-w-0 m-0 p-0 border-0 items-center gap-1 [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:pointer-events-none [@media(hover:hover)_and_(pointer:fine)]:group-hover/item:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-hover/item:pointer-events-auto [@media(hover:hover)_and_(pointer:fine)]:group-focus-within/item:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-focus-within/item:pointer-events-auto [@media(hover:hover)_and_(pointer:fine)]:group-data-[pending=true]/item:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-data-[pending=true]/item:pointer-events-auto max-[600px]:top-auto max-[600px]:bottom-3 max-[600px]:end-2 max-[600px]:translate-y-0"
        aria-label={t("knowledge.inboxActionsFor", { title: props.item.title })}
      >
        <Show when={!props.item.archived}>
          <button
            type="button"
            class={`${INBOX_ITEM_ACTION_CLASS} inbox-read`}
            disabled={props.pending || !props.canMark}
            data-tip={
              props.item.unread ? t("knowledge.inboxMarkAsRead") : t("knowledge.inboxMarkAsUnread")
            }
            aria-label={
              props.item.unread
                ? t("knowledge.inboxMarkReadAria", { title: props.item.title })
                : t("knowledge.inboxMarkUnreadAria", { title: props.item.title })
            }
            aria-describedby={`inbox-ticket-${props.item.id}`}
            aria-keyshortcuts="u"
            onClick={(event) =>
              props.onMark(props.item, props.item.unread ? "read" : "unread", event.currentTarget)
            }
          >
            <Icon name={props.item.unread ? "mail-open" : "mail"} />
          </button>
        </Show>
        <button
          type="button"
          class={`${INBOX_ITEM_ACTION_CLASS} inbox-archive`}
          disabled={props.pending || !props.canMark}
          data-tip={
            props.item.archived ? t("knowledge.inboxMoveToActivity") : t("knowledge.inboxArchive")
          }
          aria-label={
            props.item.archived
              ? t("knowledge.inboxMoveToActivityAria", { title: props.item.title })
              : t("knowledge.inboxArchiveAria", { title: props.item.title })
          }
          aria-describedby={`inbox-ticket-${props.item.id}`}
          aria-keyshortcuts={props.item.archived ? undefined : "e"}
          onClick={(event) =>
            props.onMark(props.item, props.item.archived ? "read" : "archive", event.currentTarget)
          }
        >
          <Icon name={props.item.archived ? "unarchive" : "archive"} />
        </button>
      </fieldset>
    </Show>
  );
}

function InboxListRow(props: {
  item: InboxItem;
  pending: boolean;
  exiting: boolean;
  canMark: boolean;
  onFocus(item: InboxItem): void;
  onOpen(item: InboxItem): void;
  onMark(item: InboxItem, action: ReceiptAction, opener: HTMLButtonElement): void;
}) {
  return (
    <li
      class="inbox-item group/item relative border-b border-line-subtle"
      data-inbox-id={props.item.id}
      data-unread={props.item.unread ? "true" : "false"}
      data-needs-action={props.item.needsAction ? "true" : "false"}
      data-pending={props.pending ? "true" : "false"}
      data-exiting={props.exiting ? "true" : undefined}
      aria-busy={props.pending ? "true" : "false"}
    >
      <button
        type="button"
        class="inbox-open min-w-0 w-full grid grid-cols-[var(--space-5)_minmax(0,1fr)] items-start gap-3 border-0 shadow-none bg-transparent text-inherit [font:inherit] text-start cursor-pointer rounded-xs p-3 group-hover/item:bg-chrome-hover group-focus-within/item:bg-chrome-hover group-data-[needs-action=false]/item:pe-[calc(var(--space-8)*2+var(--space-6))] pointer-coarse:group-data-[needs-action=false]/item:pe-[calc(2*var(--touch-target)+var(--space-6))] max-[600px]:px-2 max-[600px]:gap-2 max-[600px]:group-data-[needs-action=false]/item:pe-2"
        onFocus={() => props.onFocus(props.item)}
        onClick={() => props.onOpen(props.item)}
      >
        <span
          class="inbox-item-mark relative grid place-items-center mt-0.5 size-5 text-ink-muted group-data-[unread=true]/item:text-river-deep group-data-[needs-action=true]/item:text-river-deep group-data-[unread=true]/item:after:content-[''] group-data-[unread=true]/item:after:absolute group-data-[unread=true]/item:after:top-0 group-data-[unread=true]/item:after:right-0 group-data-[unread=true]/item:after:size-1 group-data-[unread=true]/item:after:rounded-pill group-data-[unread=true]/item:after:bg-river-deep"
          aria-hidden="true"
        >
          <Icon name={inboxItemIconName(props.item.target)} />
        </span>
        <span class="inbox-item-content min-w-0 grid gap-0.5">
          <span class="inbox-item-topline flex min-w-0 items-baseline gap-3">
            <strong
              class="flex-1 min-w-0 line-clamp-2 [overflow-wrap:anywhere] text-md leading-[var(--leading-body)] font-medium group-data-[unread=true]/item:font-semibold group-data-[needs-action=true]/item:font-semibold"
              id={`inbox-ticket-${props.item.id}`}
              title={props.item.ticketTitle}
            >
              {props.item.ticketTitle}
            </strong>
            <time
              class="flex-none text-xs tabular-nums text-ink-muted whitespace-nowrap"
              datetime={props.item.createdAt}
              title={formatDateTime(props.item.createdAt)}
            >
              {formatDateTime(props.item.createdAt, {
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              })}
            </time>
          </span>
          <span class="inbox-preview line-clamp-2 [overflow-wrap:anywhere] max-w-[72ch] text-sm leading-[var(--leading-body)] text-ink-muted">
            {props.item.preview.replace(/\[@([^\]]+)\]\(kabiro-person:[^)]+\)/g, "@$1")}
          </span>
          <span class="inbox-item-meta flex items-center gap-x-3 gap-y-1 min-w-0 text-xs leading-[var(--leading-body)] text-ink-muted tabular-nums max-[600px]:group-data-[needs-action=false]/item:min-h-11 max-[600px]:group-data-[needs-action=false]/item:pe-[calc(2*var(--touch-target)+var(--space-3))]">
            <span
              class="inbox-item-context flex-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-xs leading-[var(--leading-body)] text-ink-muted"
              title={`${props.item.projectName} · ${props.item.title}`}
            >
              {props.item.projectName} · {props.item.title}
            </span>
            <Show when={props.item.updates > 1}>
              <span class="flex-none whitespace-nowrap">
                {t("knowledge.inboxUpdatesCount", {
                  count: formatNumber(props.item.updates),
                })}
              </span>
            </Show>
            <Show when={props.pending}>
              <span class="flex-none whitespace-nowrap" role="status">
                {t("common.saving")}
              </span>
            </Show>
            <Show when={props.item.unread}>
              <span class="sr-only">{t("knowledge.inboxUnread")}</span>
            </Show>
            <Show when={props.item.needsAction}>
              <span class="inbox-request-hint inline-flex flex-none whitespace-nowrap items-center gap-1 ms-auto text-river-deep [&>svg]:-rotate-90">
                <span class="sr-only">{t("knowledge.inboxOpenRequest")}</span>
                <Icon name="chevron" />
              </span>
            </Show>
          </span>
        </span>
      </button>
      <InboxItemActions
        item={props.item}
        pending={props.pending}
        canMark={props.canMark}
        onMark={props.onMark}
      />
    </li>
  );
}

export function InboxWorkspace(props: {
  position: InboxPosition;
  onPosition(patch: Partial<InboxPosition>): void;
  restoreKey: number;
  view?: InboxView | undefined;
  loading?: boolean;
  error?: string;
  busy?: boolean;
  pendingActions?: Readonly<Record<string, unknown>> | undefined;
  onRefresh?(): void;
  onOpen?(item: InboxItem, queue: readonly string[]): void;
  onMark?(item: InboxItem, action: ReceiptAction): void | Promise<void>;
}) {
  const section = () => props.position.section;
  const project = () => props.position.project;
  const [optionsOpen, setOptionsOpen] = createSignal(false);
  const [localPending, setLocalPending] = createSignal<ReadonlySet<string>>(new Set());
  const [exitingIDs, setExitingIDs] = createSignal<ReadonlySet<string>>(new Set());
  const [writeError, setWriteError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  let root: HTMLElement | undefined;
  let list: HTMLUListElement | undefined;
  const items = () => props.view?.items ?? [];
  const scoped = createMemo(() =>
    items().filter((item) => !project() || item.projectId === project()),
  );
  const projectOptions = createMemo(() => {
    const projects = new Map(items().map((item) => [item.projectId, item.projectName]));
    // Keep a selected Project named even when its last request has been resolved.
    if (project() && !projects.has(project())) projects.set(project(), props.position.projectName);
    return [...projects.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  });
  const visible = createMemo(() => inboxSectionItems(items(), props.position));
  const count = (name: "action" | "activity") =>
    scoped().filter((item) =>
      name === "action" ? item.needsAction : !item.needsAction && !item.archived && item.unread,
    ).length;
  const isItemPending = (id: string) =>
    localPending().has(id) || Boolean(props.pendingActions?.[id]);
  const working = () =>
    props.busy ||
    localPending().size > 0 ||
    Boolean(props.pendingActions && Object.keys(props.pendingActions).length > 0);
  const error = () => writeError() || props.error;
  const description = () =>
    section() === "action"
      ? t("knowledge.inboxDescAction")
      : section() === "activity"
        ? t("knowledge.inboxDescActivity")
        : t("knowledge.inboxDescArchive");
  function closeOptions() {
    setOptionsOpen(false);
  }
  let restored: number | undefined;
  createChangeEffect(
    () => ({ loaded: !!props.view, key: props.restoreKey }),
    ({ loaded, key }) => {
      if (!loaded || restored === key) return;
      restored = key;
      const remembered = untrack(() => props.position);
      onSettled(() => {
        if (!root?.isConnected || root.contains(document.activeElement)) return;
        if (!list) {
          if (remembered.selectedId)
            root
              .querySelector<HTMLElement>(".inbox-sections .is-current")
              ?.focus({ preventScroll: true });
          return;
        }
        list.scrollTop = remembered.scrollTop;
        if (!remembered.selectedId) return;
        const item =
          visible().find((item) => item.id === remembered.selectedId) ??
          visible()[Math.min(remembered.index, visible().length - 1)];
        if (item) focusItem(item.id, true);
      });
    },
  );
  function focusItem(id: string, preserveScroll = false) {
    const button = list?.querySelector<HTMLButtonElement>(
      `[data-inbox-id="${CSS.escape(id)}"] .inbox-open`,
    );
    if (!button) return;
    button.focus({ preventScroll: true });
    const bounds = button.getBoundingClientRect();
    const viewport = list?.getBoundingClientRect();
    if (
      !preserveScroll ||
      (viewport && (bounds.top < viewport.top || bounds.bottom > viewport.bottom))
    )
      button.scrollIntoView({ block: "nearest", behavior: "instant" });
  }
  function setSection(section: InboxSection) {
    props.onPosition({ section, selectedId: undefined, index: 0, scrollTop: 0 });
    if (list) list.scrollTop = 0;
  }
  function setProject(project: string) {
    props.onPosition({
      project,
      projectName: projectOptions().find((item) => item.id === project)?.name ?? "",
      selectedId: undefined,
      index: 0,
      scrollTop: 0,
    });
    if (list) list.scrollTop = 0;
  }
  function open(item: InboxItem) {
    props.onPosition({
      selectedId: item.id,
      index: visible().findIndex((value) => value.id === item.id),
      scrollTop: list?.scrollTop ?? 0,
    });
    props.onOpen?.(
      item,
      visible().map((item) => item.id),
    );
  }
  function handleRowActionShortcut(
    event: KeyboardEvent,
    row: HTMLElement | null,
    item: InboxItem,
    key: string,
  ) {
    if (event.repeat || isItemPending(item.id) || item.needsAction || item.archived) return;
    if (key !== "e" && key !== "u") return;
    const button = row?.querySelector<HTMLButtonElement>(
      key === "e" ? ".inbox-archive" : ".inbox-read",
    );
    if (!button || button.disabled) return;
    event.preventDefault();
    void mark(item, key === "e" ? "archive" : item.unread ? "read" : "unread", button);
  }
  function keydown(event: KeyboardEvent) {
    if (shouldIgnoreInboxKeydown(event)) return;
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-inbox-id]");
    const index = visible().findIndex((item) => item.id === row?.dataset["inboxId"]);
    const item = visible()[index];
    if (!item) return;
    const key = event.key.toLowerCase();
    if (key === "j" || key === "k" || key === "arrowdown" || key === "arrowup") {
      event.preventDefault();
      const delta = key === "j" || key === "arrowdown" ? 1 : -1;
      const next = visible()[Math.max(0, Math.min(visible().length - 1, index + delta))];
      if (next) focusItem(next.id);
      return;
    }
    handleRowActionShortcut(event, row, item, key);
  }
  function refresh() {
    setWriteError("");
    closeOptions();
    props.onRefresh?.();
  }
  function restoreFocusAfterMark(scope: string, index: number, opener: HTMLButtonElement) {
    requestAnimationFrame(() => {
      if (
        !root?.isConnected ||
        !root.getClientRects().length ||
        scope !== `${section()}:${project()}` ||
        (document.activeElement !== document.body && document.activeElement?.isConnected)
      )
        return;
      const next = visible()[Math.min(index, visible().length - 1)];
      const target = opener.isConnected
        ? opener
        : next
          ? root.querySelector<HTMLElement>(`[data-inbox-id="${CSS.escape(next.id)}"] .inbox-open`)
          : root.querySelector<HTMLElement>(".inbox-sections .is-current");
      target?.focus({ preventScroll: true });
    });
  }
  async function mark(item: InboxItem, action: ReceiptAction, opener: HTMLButtonElement) {
    if (isItemPending(item.id) || !props.onMark) return;
    const scope = `${section()}:${project()}`;
    const index = visible().findIndex((value) => value.id === item.id);
    setLocalPending((current) => new Set([...current, item.id]));
    setNotice("");
    setWriteError("");
    const willExit = action === "archive" && !item.archived;
    if (willExit) setExitingIDs((current) => new Set([...current, item.id]));
    try {
      if (willExit) {
        const reducedMotion =
          typeof window !== "undefined" &&
          window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        await new Promise<void>((resolve) => setTimeout(resolve, reducedMotion ? 1 : 110));
      }
      await props.onMark(item, action);
      const current = items().find((value) => value.id === item.id);
      // Only acknowledge an outcome reflected in the caller's retained view.
      const resolvedNotice = resolveInboxMarkNotice(item, current, action);
      if (resolvedNotice) setNotice(resolvedNotice);
    } catch (cause) {
      setWriteError(
        cause instanceof Error ? plainErrorMessage(cause.message) : t("knowledge.inboxWriteFailed"),
      );
    } finally {
      if (willExit) removeFromIdSet(setExitingIDs, item.id);
      removeFromIdSet(setLocalPending, item.id);
      restoreFocusAfterMark(scope, index, opener);
    }
  }
  return (
    <section
      class="inbox-workspace flex flex-col min-h-0 h-full text-ink min-w-0 [-webkit-tap-highlight-color:var(--material-accent)] [&_svg]:size-4 [&_svg]:flex-none [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:1.6] [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-linejoin:round] [&_:is(button,select,summary):focus-visible]:outline-2 [&_:is(button,select,summary):focus-visible]:outline-focus [&_:is(button,select,summary):focus-visible]:outline-offset-2"
      ref={root}
      aria-label={t("knowledge.inboxPersonal")}
      aria-busy={props.loading || working() ? "true" : "false"}
    >
      <header class="inbox-heading flex items-center justify-between gap-2 flex-none px-6 pt-4 pb-2 max-[600px]:px-4 max-[600px]:pt-3 max-[600px]:pb-1">
        <h2 class="m-0 font-sans text-xl font-medium leading-[var(--leading-label)]">
          {t("knowledge.inboxTitle")}
        </h2>
        <div class="inbox-project-filter min-w-0 max-w-[min(18rem,55%)] ms-auto">
          <ChoiceSelect
            class="w-full max-w-full min-h-[var(--control-height)] bg-transparent! shadow-none! text-ink-muted border-0! rounded-xs px-2 py-1 font-sans text-sm font-normal leading-[var(--leading-label)] hover:bg-chrome-hover! pointer-coarse:min-h-11 pointer-coarse:text-lg"
            aria-label={t("knowledge.inboxFilterByProject")}
            value={project()}
            options={[
              { value: "", label: t("knowledge.inboxAllProjects") },
              ...projectOptions().map((item) => ({ value: item.id, label: item.name })),
            ]}
            onChange={setProject}
          />
        </div>
        <div class="inbox-options relative flex-none">
          <Popover open={optionsOpen()} onOpenChange={setOptionsOpen}>
            <PopoverTrigger
              class="workspace-action workspace-menu-trigger"
              aria-label={t("knowledge.inboxOptionsAria")}
            >
              <Icon name="more" />
            </PopoverTrigger>
            <PopoverContent
              class="inbox-options-panel w-[min(19rem,calc(100vw-var(--space-8)))] max-h-[min(28rem,70vh)] text-ink-muted text-sm leading-[var(--leading-body)] [&>p]:m-0 [&>p]:mt-3"
              align="end"
              aria-label={t("knowledge.inboxOptionsAria")}
            >
              <button
                type="button"
                class="workspace-action justify-start gap-2 w-full rounded-popover-item"
                aria-label={t("knowledge.inboxRefresh")}
                onClick={refresh}
                disabled={props.loading || working() || !props.onRefresh}
              >
                <Icon name="refresh" />
                {t("knowledge.inboxRefresh")}
              </button>
              <p>{description()}</p>
              <dl class="inbox-shortcuts grid gap-2 m-0 mt-4 [&>div]:grid [&>div]:grid-cols-[4rem_minmax(0,1fr)] [&>div]:gap-2 [&_dt]:m-0 [&_dd]:m-0 [&_kbd]:[font:inherit] [&_kbd]:font-medium [&_kbd]:text-ink">
                <div>
                  <dt>
                    <kbd>J</kbd> / <kbd>K</kbd>
                  </dt>
                  <dd>{t("knowledge.inboxShortcutNextPrev")}</dd>
                </div>
                <div>
                  <dt>
                    <kbd>Enter</kbd>
                  </dt>
                  <dd>{t("knowledge.inboxShortcutOpen")}</dd>
                </div>
                <div>
                  <dt>
                    <kbd>E</kbd>
                  </dt>
                  <dd>{t("knowledge.inboxShortcutArchive")}</dd>
                </div>
                <div>
                  <dt>
                    <kbd>U</kbd>
                  </dt>
                  <dd>{t("knowledge.inboxShortcutToggleRead")}</dd>
                </div>
              </dl>
              <p>{t("knowledge.inboxShortcutHint")}</p>
            </PopoverContent>
          </Popover>
        </div>
      </header>
      <nav
        class="inbox-sections flex flex-none gap-1 overflow-x-auto px-4 pt-0 pb-2 border-b border-line-subtle max-[600px]:px-2"
        aria-label={t("knowledge.inboxSections")}
      >
        <button
          type="button"
          class={`${INBOX_SECTION_BUTTON_BASE} ${section() === "action" ? "is-current bg-accent text-ink font-semibold" : "bg-transparent text-ink-muted font-normal hover:bg-chrome-hover"}`}
          aria-current={section() === "action" ? "page" : "false"}
          onClick={() => setSection("action")}
        >
          {t("knowledge.inboxSectionNeedsYou")}{" "}
          <span>{props.view ? formatNumber(count("action")) : "…"}</span>
        </button>
        <button
          type="button"
          class={`${INBOX_SECTION_BUTTON_BASE} ${section() === "activity" ? "is-current bg-accent text-ink font-semibold" : "bg-transparent text-ink-muted font-normal hover:bg-chrome-hover"}`}
          aria-current={section() === "activity" ? "page" : "false"}
          onClick={() => setSection("activity")}
        >
          {t("knowledge.inboxSectionActivity")}{" "}
          <span>
            {t("knowledge.inboxUnreadCount", {
              count: props.view ? formatNumber(count("activity")) : "…",
            })}
          </span>
        </button>
        <button
          type="button"
          class={`${INBOX_SECTION_BUTTON_BASE} ${section() === "archive" ? "is-current bg-accent text-ink font-semibold" : "bg-transparent text-ink-muted font-normal hover:bg-chrome-hover"}`}
          aria-current={section() === "archive" ? "page" : "false"}
          onClick={() => setSection("archive")}
        >
          {t("knowledge.inboxSectionArchived")}
        </button>
      </nav>
      <Show when={error()}>
        <div
          class="inbox-error form-error flex flex-none items-center flex-wrap gap-2 mx-6 my-3 p-3 border border-line-danger rounded-xs text-sm max-[600px]:mx-4"
          role="alert"
        >
          <Icon name="info" />
          <p class="flex-1 min-w-[min(100%,12rem)] m-0 [overflow-wrap:anywhere]">{error()}</p>
          <button
            type="button"
            class="workspace-action"
            onClick={refresh}
            disabled={props.loading || working()}
          >
            {t("knowledge.inboxRefresh")}
          </button>
        </div>
      </Show>
      <Show when={notice()}>
        <p class="sr-only" role="status">
          {notice()}
        </p>
      </Show>
      <Show
        when={!props.loading || props.view}
        fallback={
          <div class="inbox-loading overflow-hidden p-6 text-ink-muted text-sm" role="status">
            <span>{t("knowledge.inboxLoading")}</span>
            <For each={[0, 1, 2]}>
              {() => (
                <div class="grid gap-2 mt-6 py-3" aria-hidden="true">
                  <i class="block w-[35%] h-2 bg-metadata rounded-xs" />
                  <i class="block w-[min(72ch,100%)] h-2 bg-metadata rounded-xs" />
                  <i class="block w-[55%] h-2 bg-metadata rounded-xs" />
                </div>
              )}
            </For>
          </div>
        }
      >
        <Show
          when={visible().length}
          fallback={
            <div class="inbox-empty empty-workspace flex-1 h-auto min-h-[12rem] p-6">
              <Icon name="inbox" />
              <h3 class="max-w-[30ch] m-0 text-ink text-lg font-medium">
                {emptyInboxTitle(error(), project(), section())}
              </h3>
              <Show when={!error()}>
                <p>{emptyInboxHint(project(), section())}</p>
                <Show when={project()}>
                  <button type="button" class="workspace-action" onClick={() => setProject("")}>
                    {t("knowledge.inboxShowAllProjects")}
                  </button>
                </Show>
              </Show>
            </div>
          }
        >
          <ul
            class="inbox-items flex-1 overflow-y-auto overscroll-contain min-h-0 m-0 px-3 pt-0 pb-4 list-none max-[600px]:px-2 max-[600px]:pb-3"
            ref={list}
            onScroll={(event) => props.onPosition({ scrollTop: event.currentTarget.scrollTop })}
            onKeyDown={keydown}
            aria-keyshortcuts="j k ArrowDown ArrowUp"
            aria-label={
              section() === "action"
                ? t("knowledge.inboxListRequests")
                : t("knowledge.inboxListActivity")
            }
          >
            <For each={visible()} keyed={(item) => item.id}>
              {(item) => (
                <InboxListRow
                  item={item()}
                  pending={isItemPending(item().id)}
                  exiting={exitingIDs().has(item().id)}
                  canMark={Boolean(props.onMark)}
                  onFocus={(focused) =>
                    props.onPosition({
                      selectedId: focused.id,
                      index: visible().findIndex((value) => value.id === focused.id),
                    })
                  }
                  onOpen={open}
                  onMark={(target, action, opener) => void mark(target, action, opener)}
                />
              )}
            </For>
          </ul>
        </Show>
      </Show>
    </section>
  );
}
