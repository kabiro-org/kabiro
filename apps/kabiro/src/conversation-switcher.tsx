import { createEffect, createSignal, For, Show } from "solid-js";
import { formatPlural, t } from "./i18n/client";
import { Icon } from "./icon";
import { bindPopoverKeyboard } from "./popover-keyboard";
import type { ConversationView } from "./project-agent/contracts";

const CONVERSATION_ACTION_CLASS =
  "conversation-action inline-flex flex-none items-center min-w-0 min-h-[var(--control-height)] px-1.5 py-1 border-0 rounded-xs shadow-none bg-transparent text-ink-muted font-sans text-sm leading-[var(--leading-label)] whitespace-nowrap data-[primary=true]:text-river-deep data-[primary=true]:font-medium hover:not-disabled:bg-accent focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[1px] pointer-coarse:min-h-11";

const CONVERSATION_MENU_ITEM_CLASS =
  "flex items-center justify-between gap-3 w-full min-h-11 p-2 border-0 rounded-menu-item shadow-none bg-transparent text-inherit [font:inherit] text-left aria-[checked=true]:bg-accent hover:not-disabled:bg-accent focus-visible:outline-2 focus-visible:outline-focus focus-visible:-outline-offset-2";

export function ConversationSwitcher(props: {
  conversation: ConversationView | undefined;
  title?: string;
  scopeKey?: string;
  ticket: boolean;
  coding: boolean;
  canRestart: boolean;
  restartReason?: string | undefined;
  busy: boolean;
  onSelect(id: string): void;
  onResearch(): void;
  onCoding(): void;
  onMinimize?: (() => void) | undefined;
}) {
  const [confirm, setConfirm] = createSignal(false);
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const id = `conversation-history-${crypto.randomUUID()}`;
  let trigger: HTMLButtonElement | undefined;
  let menu: HTMLDivElement | undefined;
  const selected = () => props.conversation?.contextId ?? "original";
  const options = () => [
    {
      id: "original",
      title: props.title ?? t("common.chatOriginalConversation"),
      kind: t("common.chatKindOriginal"),
      active: false,
    },
    ...(props.conversation?.contexts
      .filter((context) => !context.original)
      .map((context) => ({
        id: context.id,
        title: ["New conversation", "New Coding conversation"].includes(context.title)
          ? context.kind === "coding"
            ? t("common.chatCodingOrdinal", { ordinal: context.ordinal })
            : t("common.chatOrdinal", { ordinal: context.ordinal })
          : context.title,
        kind: context.kind === "coding" ? t("common.chatKindCoding") : t("common.chatKindResearch"),
        active: context.id === props.conversation?.activeCodingContextId,
      })) ?? []),
  ];
  const current = () => options().find((option) => option.id === selected());
  const searchable = () => options().length > 8;
  const filteredOptions = () => {
    const terms = query().trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return options().filter((option) => {
      const text =
        `${option.title} ${option.kind} ${option.active ? t("common.chatActiveCoding") : ""}`.toLocaleLowerCase();
      return terms.every((term) => text.includes(term));
    });
  };
  const dismiss = () => menu?.hidePopover();
  const position = () => {
    if (!menu || !trigger) return;
    const bounds = trigger.getBoundingClientRect();
    const width = Math.min(352, innerWidth - 24);
    const top = bounds.bottom + 8;
    Object.assign(menu.style, {
      width: `${width}px`,
      top: `${top}px`,
      left: `${Math.max(12, Math.min(bounds.left, innerWidth - width - 12))}px`,
      maxHeight: `${Math.max(44, innerHeight - top - 12)}px`,
    });
  };
  const showHistory = () => {
    setQuery("");
    position();
    menu?.showPopover();
  };
  createEffect(
    () => props.conversation?.contextId,
    () => {
      setConfirm(false);
    },
  );
  createEffect(
    () => props.scopeKey ?? props.title,
    () => {
      setConfirm(false);
      dismiss();
    },
  );
  createEffect(open, (shown) => {
    if (!shown || !menu || !trigger) return;
    const panel = menu;
    const anchor = trigger;
    const revealFocus = () => {
      if (panel.contains(document.activeElement))
        document.activeElement?.scrollIntoView({ block: "nearest" });
    };
    position();
    const dispose = bindPopoverKeyboard(panel, anchor, dismiss);
    panel.addEventListener("focusin", revealFocus);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      dispose();
      panel.removeEventListener("focusin", revealFocus);
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  });
  return (
    <section
      class="conversation-switcher flex-none min-w-0 p-0 pb-3 [.agent-panel>&]:-mx-3 [.agent-panel>&]:-mt-3 [.agent-panel>&]:mb-0 [.agent-panel>&]:px-[var(--window-control-inset)] [.agent-panel>&]:py-0 [.agent-panel>&]:border-b [.agent-panel>&]:border-line-subtle [.agent-panel>&]:rounded-t-[calc(var(--radius-window)-1px)] [.agent-panel>&]:rounded-b-none [.agent-panel>&]:bg-panel"
      aria-label={
        props.ticket
          ? t("common.chatTicketConversationsAria")
          : t("common.chatPersonalProjectConversationsAria")
      }
    >
      <div class="conversation-switcher-row flex items-center gap-2 min-w-0 min-h-[var(--control-height)] [.agent-panel>.conversation-switcher>&]:min-h-[calc(var(--workspace-tab-height)-1px)]">
        <button
          ref={trigger}
          type="button"
          class="conversation-title inline-flex flex-1 items-center gap-1 min-w-0 min-h-[var(--control-height)] px-1.5 py-1 border-0 rounded-xs shadow-none bg-transparent text-ink font-sans text-sm font-medium leading-[var(--leading-label)] text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[1px] pointer-coarse:min-h-11 [&>svg]:size-4 [&>svg]:flex-none [&>svg]:fill-none [&>svg]:stroke-current [&>svg]:[stroke-width:1.6]"
          aria-label={t("common.chatConversation")}
          aria-haspopup="menu"
          aria-expanded={open() ? "true" : "false"}
          aria-controls={id}
          data-context-id={selected()}
          title={current()?.title}
          onClick={() => (menu?.matches(":popover-open") ? dismiss() : showHistory())}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" && !open()) {
              event.preventDefault();
              showHistory();
            }
          }}
        >
          <span class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
            {current()?.title ?? t("common.chatConversation")}
          </span>
          <Icon name="chevron" />
        </button>
        <Show when={props.onMinimize}>
          <button
            type="button"
            class="bare-icon window-minimize-control conversation-minimize static flex-none pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            aria-label={t("common.chatMinimizeAgentPanel")}
            title={t("common.chatMinimizeAgentPanel")}
            onClick={() => {
              dismiss();
              props.onMinimize?.();
            }}
          >
            <Icon name="minimize" />
          </button>
        </Show>
      </div>
      <div
        ref={menu}
        id={id}
        class="conversation-menu glass-menu fixed inset-auto box-border m-0 overflow-auto overscroll-contain font-sans text-sm leading-[var(--leading-body)]"
        popover="auto"
        role="dialog"
        aria-label={t("common.chatConversationHistoryAria")}
        onToggle={(event) => setOpen(event.newState === "open")}
      >
        <Show when={searchable()}>
          <label class="conversation-history-search flex items-center gap-2 p-2 font-sans text-sm leading-[var(--leading-body)] tracking-normal normal-case [&>svg]:size-4 [&>svg]:flex-none [&>svg]:fill-none [&>svg]:stroke-current [&>svg]:[stroke-width:1.6]">
            <Icon name="search" />
            <input
              type="search"
              class="w-full min-w-0 min-h-[var(--control-height)] px-2 py-1 border border-line-subtle rounded-xs bg-input text-ink caret-focus [font:inherit] focus-visible:outline-2 focus-visible:outline-focus focus-visible:-outline-offset-2 max-[900px]:min-h-11 max-[900px]:text-lg"
              data-popover-search
              aria-label={t("common.chatFindConversationAria")}
              placeholder={t("common.chatFindConversationPlaceholder")}
              value={query()}
              onInput={(event) => setQuery(event.currentTarget.value)}
            />
          </label>
          <Show when={query().trim()}>
            <p
              class="conversation-visibility mx-2 mt-2 mb-1 text-ink-muted text-xs leading-[var(--leading-body)]"
              role="status"
            >
              {filteredOptions().length
                ? formatPlural(filteredOptions().length, {
                    one: "common.chatMatchingOne",
                    other: "common.chatMatchingOther",
                  })
                : t("common.chatNoMatching")}
            </p>
          </Show>
        </Show>
        <div role="menu" aria-label={t("common.chatConversationHistoryAria")}>
          <button
            type="button"
            role="menuitem"
            class={`conversation-new ${CONVERSATION_MENU_ITEM_CLASS} mb-2 text-river-deep font-medium`}
            disabled={props.busy}
            onClick={() => {
              dismiss();
              trigger?.focus({ preventScroll: true });
              if (props.coding) setConfirm(true);
              else props.onResearch();
            }}
          >
            {t("common.chatNewChat")}
          </button>
          <p class="conversation-menu-label mx-2 mt-1 mb-2 font-medium">
            {props.ticket ? t("common.chatTicketChats") : t("common.chatYourProjectChats")}
          </p>
          <Show when={!props.conversation && props.busy}>
            <p
              class="conversation-visibility mx-2 mt-2 mb-1 text-ink-muted text-xs leading-[var(--leading-body)]"
              aria-live="polite"
            >
              {t("common.chatLoadingChats")}
            </p>
          </Show>
          <For each={filteredOptions()} keyed={(option) => option.id}>
            {(option) => (
              <button
                type="button"
                role="menuitemradio"
                class={CONVERSATION_MENU_ITEM_CLASS}
                aria-checked={option().id === selected() ? "true" : "false"}
                aria-current={option().id === selected() ? "true" : undefined}
                data-conversation-id={option().id}
                data-popover-option
                onClick={() => {
                  props.onSelect(option().id);
                  dismiss();
                  trigger?.focus({ preventScroll: true });
                }}
              >
                <span class="min-w-0 [overflow-wrap:anywhere]">{option().title}</span>
                <small class="flex-none text-ink-muted text-xs">
                  {option().active ? t("common.chatActiveCoding") : option().kind}
                </small>
              </button>
            )}
          </For>
          <Show when={props.coding}>
            <button
              type="button"
              role="menuitem"
              class={`conversation-research ${CONVERSATION_MENU_ITEM_CLASS} mt-2 border-t border-line-subtle rounded-none`}
              disabled={props.busy}
              onClick={() => {
                dismiss();
                props.onResearch();
              }}
            >
              {t("common.chatAskAboutProject")}
            </button>
          </Show>
          <p class="conversation-visibility mx-2 mt-2 mb-1 text-ink-muted text-xs leading-[var(--leading-body)]">
            {props.ticket ? t("common.chatSharedWithTicket") : t("common.chatPrivateProject")}
          </p>
        </div>
      </div>
      <Show when={confirm()}>
        <fieldset
          class="conversation-restart-confirmation min-w-0 max-h-[40dvh] m-0 mt-2 p-3 overflow-auto border-0 rounded-sm bg-card text-sm leading-[var(--leading-body)] [&>p]:m-0 [&>p]:mb-2"
          aria-label={t("common.chatFreshCodingAria")}
        >
          <p>{t("common.chatFreshCodingDescription")}</p>
          <Show when={!props.canRestart}>
            <p role="status">{props.restartReason ?? t("common.chatFreshCodingBlocked")}</p>
          </Show>
          <div class="conversation-confirm-actions flex justify-end flex-wrap gap-2">
            <button
              type="button"
              class={CONVERSATION_ACTION_CLASS}
              onClick={() => {
                setConfirm(false);
                trigger?.focus({ preventScroll: true });
              }}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              class={CONVERSATION_ACTION_CLASS}
              data-primary="true"
              disabled={props.busy || !props.canRestart}
              onClick={() => {
                setConfirm(false);
                trigger?.focus({ preventScroll: true });
                props.onCoding();
              }}
            >
              {t("common.chatStartFresh")}
            </button>
          </div>
        </fieldset>
      </Show>
    </section>
  );
}
