import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import { type ContextItem, type ConversationEntry, contextItemInput } from "#domain/conversation";
import { ContextChip, contextItemKey } from "../../app/desktop/context-chip";
import { formatTime, t } from "../../app/i18n/client";
import {
  BUBBLE_CARD_SURFACE,
  createClipboardFeedback,
  hasOpenDialog,
  setCopyButtonState,
} from "../../app/ui/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { CopyButton } from "../../app/ui/feedback";
import {
  createStreamingMarkdownBlocks,
  markdownHTML,
  streamingMarkdownHTML,
} from "../../planning/editor/markdown";
import { createChangeEffect } from "../../shared/change-effect";

function splitInlineCode(text: string): Array<{ code: boolean; text: string }> {
  const parts: Array<{ code: boolean; text: string }> = [];
  let last = 0;
  for (const match of text.matchAll(/`((?:\\`|[^`\n])+)`/g)) {
    const start = match.index ?? 0;
    if (start > last) parts.push({ code: false, text: text.slice(last, start) });
    parts.push({ code: true, text: (match[1] ?? "").replaceAll("\\`", "`") });
    last = start + match[0].length;
  }
  if (last < text.length) parts.push({ code: false, text: text.slice(last) });
  return parts;
}

export const MARKDOWN_BODY_CLASS =
  "markdown-body min-w-0 max-w-full text-sm leading-[1.55] text-ink [overflow-wrap:anywhere] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_:is(h1,h2,h3,h4,h5,h6)]:mt-3 [&_:is(h1,h2,h3,h4,h5,h6)]:mb-1 [&_:is(h1,h2,h3,h4,h5,h6)]:font-sans [&_:is(h1,h2,h3,h4,h5,h6)]:text-sm [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold [&_:is(h1,h2,h3,h4,h5,h6)]:leading-[var(--leading-body)] [&_:is(h1,h2,h3,h4,h5,h6)]:tracking-normal [&_:is(p,ul,ol,blockquote)]:my-1.5 [&_:is(ul,ol)]:ps-5 [&_li+li]:mt-1 [&_a]:text-river-deep [&_a]:underline-offset-[0.16em] [&_blockquote]:mx-0 [&_blockquote]:ps-3 [&_blockquote]:border-s [&_blockquote]:border-line-default [&_blockquote]:text-ink-muted [&_code]:text-xs [&_:not(pre)>code]:py-[1px] [&_:not(pre)>code]:px-1.5 [&_:not(pre)>code]:border-0 [&_:not(pre)>code]:rounded-[5px] [&_:not(pre)>code]:bg-code/85 [&_:not(pre)>code]:font-mono [&_:not(pre)>code]:text-[0.875em] [&_pre]:relative [&_pre]:max-w-full [&_pre]:my-2 [&_pre]:py-2 [&_pre]:px-3 [&_pre]:border [&_pre]:border-line-subtle [&_pre]:rounded-md [&_pre]:bg-code [&_pre]:overflow-x-auto [&_pre]:whitespace-pre [&_pre]:[overflow-wrap:normal] [&_pre:has(.reader-code-controls)]:pt-8 [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_table]:whitespace-nowrap [&_table]:[overflow-wrap:normal] [&_.inline-citation]:inline-flex [&_.inline-citation]:items-center [&_.inline-citation]:align-super [&_.inline-citation]:whitespace-nowrap [&_.inline-citation]:ms-0.5 [&_.inline-citation]:min-w-0 [&_.inline-citation]:min-h-0 [&_.inline-citation]:py-0 [&_.inline-citation]:px-1 [&_.inline-citation]:border-0 [&_.inline-citation]:rounded-[4px] [&_.inline-citation]:text-ink-muted [&_.inline-citation]:bg-code/80 [&_.inline-citation]:font-mono [&_.inline-citation]:text-3xs [&_.inline-citation]:leading-[1.4]";

const USER_BUBBLE_SURFACE =
  "user-bubble-surface relative py-2 px-3.5 rounded-md rounded-br-xs bg-[var(--material-message-user)] text-ink transition-[background-color] duration-[var(--duration-fast)] ease-standard";
export const ASSISTANT_BUBBLE_SURFACE = `assistant-bubble-surface relative py-2.5 px-3.5 ${BUBBLE_CARD_SURFACE}`;
export const ASSISTANT_BUBBLE_BASE =
  "agent-message assistant group/msg relative min-w-0 shrink-0 block box-border w-fit max-w-[92%] self-start first:mt-0 p-0 border-0 bg-transparent text-ink animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";
const USER_BUBBLE_BASE =
  "agent-message user group/msg relative min-w-0 shrink-0 block box-border w-fit max-w-[85%] self-end p-0 border-0 animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";
const BUBBLE_TIME_CLASS =
  "chat-bubble-time inline-block font-sans text-2xs leading-none tabular-nums text-ink-faint select-none";
const BUBBLE_FLOATING_COPY_CLASS =
  "pointer-events-none absolute -top-2.5 z-10 opacity-0 transition-opacity duration-[var(--duration-fast)] ease-standard group-hover/msg:pointer-events-auto group-hover/msg:opacity-100 group-focus-within/msg:pointer-events-auto group-focus-within/msg:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100";
export const BUBBLE_CHOICE_CARD_CLASS =
  "flex items-center gap-2.5 w-full py-2 px-2.5 max-[760px]:min-h-11 pointer-coarse:min-h-11 border border-line-subtle/70 rounded-sm bg-subpane text-ink text-left cursor-pointer transition-[background-color,border-color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-line-accent hover:not-disabled:bg-river-soft/45 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus";
const TOOL_BUBBLE_BASE =
  "agent-message tool group/msg relative min-w-0 shrink-0 max-w-full py-0.5 px-0 border-0 text-ink-muted bg-transparent animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";
const TRUNCATION_NOTE_CLASS =
  "activity-truncation mt-2 mb-0 mx-0 text-ink-muted text-xs leading-[var(--leading-body)]";
const MESSAGE_ACTIONS_CLASS =
  "agent-message-actions select-none inline-flex flex-wrap items-center gap-x-1.5 text-ink-muted [&_.copy-feedback-error]:basis-full";
const MESSAGE_COPY_BUTTON_CLASS =
  "quiet-button min-w-0 min-h-5 pointer-coarse:min-h-9 pointer-coarse:px-2.5 py-0.5 px-2 rounded-pill border border-glass-border-strong bg-popover/95 shadow-control text-2xs font-medium text-ink-muted translate-none hover:not-disabled:bg-chrome-hover hover:not-disabled:text-ink [&>.feedback-mark]:hidden [&_.copy-feedback-label::after]:hidden";

export const InlineCodeText = (props: { text: string }) => (
  <For
    each={splitInlineCode(props.text).map((part, key) => ({ ...part, key }))}
    keyed={(part) => part.key}
  >
    {(part) => (part().code ? <code>{part().text}</code> : part().text)}
  </For>
);

export const BubbleTimestamp = (props: {
  time: string | undefined;
  class?: string | undefined;
}) => (
  <Show when={props.time}>
    {(time) => (
      <div class={["mt-1 flex justify-end select-none", props.class].filter(Boolean).join(" ")}>
        <time class={BUBBLE_TIME_CLASS}>{time()}</time>
      </div>
    )}
  </Show>
);

export type BubbleChoiceOption = {
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
};

function isChoiceListVisible(el: HTMLElement | undefined): boolean {
  if (!el?.isConnected || el.offsetParent === null) return false;
  const rect = el.getBoundingClientRect();
  if (
    rect.width <= 0 ||
    rect.height <= 0 ||
    rect.right <= 0 ||
    rect.left >= window.innerWidth ||
    rect.bottom <= 0 ||
    rect.top >= window.innerHeight
  )
    return false;
  const host = el.closest<HTMLElement>(".agent-messages");
  if (!host) return true;
  const h = host.getBoundingClientRect();
  return rect.right > h.left && rect.left < h.right && rect.bottom > h.top && rect.top < h.bottom;
}

function isShortcutBlocked(e: KeyboardEvent): boolean {
  if (e.defaultPrevented || e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey)
    return true;
  if (hasOpenDialog()) return true;
  if (document.querySelector(":popover-open, [role='menu'][data-open], [role='listbox']"))
    return true;
  const target = e.target as HTMLElement | null;
  return Boolean(
    target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable),
  );
}

export function BubbleChoiceList(props: {
  options: readonly BubbleChoiceOption[];
  ariaLabel: string;
  disabled?: boolean | undefined;
  shortcuts?: boolean | undefined;
  onSelect: (option: BubbleChoiceOption) => void;
}) {
  let listEl: HTMLFieldSetElement | undefined;
  onSettled(() => {
    if (props.shortcuts === false) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key < "1" || e.key > "8") return;
      if (props.disabled || isShortcutBlocked(e) || !isChoiceListVisible(listEl)) return;
      const num = Number(e.key);
      const opt =
        Number.isInteger(num) && num >= 1 && num <= 8 ? props.options[num - 1] : undefined;
      if (!opt) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      props.onSelect(opt);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  return (
    <fieldset
      ref={listEl}
      class="interview-choice-chips m-0 flex flex-col gap-1.5 border-0 p-0 [&_strong]:text-sm [&_strong]:font-medium [&_small]:font-sans [&_small]:text-xs [&_small]:font-normal [&_small]:leading-[1.4] [&_small]:tracking-normal [&_small]:normal-case [&_small]:text-ink-muted"
      aria-label={props.ariaLabel}
    >
      <For each={props.options} keyed={(o) => o.id}>
        {(opt, idx) => (
          <button
            type="button"
            class={`interview-choice-chip justify-between ${BUBBLE_CHOICE_CARD_CLASS}`}
            disabled={Boolean(props.disabled)}
            onClick={() => props.onSelect(opt())}
          >
            <span
              class="inline-grid size-5 flex-none place-items-center rounded-pill border border-line-subtle bg-chrome/80 font-mono text-2xs font-medium text-ink-faint select-none"
              aria-hidden="true"
            >
              {idx() + 1}
            </span>
            <span class="grid min-w-0 flex-1 gap-0.5 text-left">
              <strong>
                <InlineCodeText text={opt().label} />
              </strong>
              <Show when={opt().description}>
                {(desc) => (
                  <small>
                    <InlineCodeText text={desc()} />
                  </small>
                )}
              </Show>
            </span>
            <span class="flex-none text-xs text-river-deep/70" aria-hidden="true">
              →
            </span>
          </button>
        )}
      </For>
    </fieldset>
  );
}

export const MessageCopy = (props: { text: string; scope: string; user?: boolean }) => (
  <div class={[MESSAGE_ACTIONS_CLASS, props.user ? "justify-end" : "justify-start"]}>
    <CopyButton
      class={MESSAGE_COPY_BUTTON_CLASS}
      value={props.text}
      scope={props.scope}
      accessibleLabel={t(
        props.user ? "common.chatCopyUserMessage" : "common.chatCopyAssistantMessage",
      )}
    />
  </div>
);

export function formatChatClock(value: string | number | undefined): string {
  if (value === undefined || value === "") return "";
  if (typeof value === "number")
    return Number.isFinite(value) && value > 0
      ? formatTime(new Date(value < 10_000_000_000 ? value * 1_000 : value).toISOString())
      : "";
  return formatTime(value);
}

export const conversationCitationRefs = (citations: ConversationEntry["citations"]) =>
  citations.map((c, i) => ({ reference: c.reference ?? i + 1, label: c.label }));

function delegateCitationClick(
  event: MouseEvent & { currentTarget: HTMLDivElement },
  citations: readonly ConversationEntry["citations"][number][],
  onCitation: (citation: ConversationEntry["citations"][number]) => void,
) {
  if (!(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>("button[data-citation]");
  if (!button || !event.currentTarget.contains(button)) return;
  const reference = Number(button.dataset["citation"]);
  const citation = citations.find((v, i) => (v.reference ?? i + 1) === reference);
  if (citation) onCitation(citation);
}

export function createMarkdownBodyClickHandler(
  scope: () => unknown,
  onCitation?: () => ((citation: ConversationEntry["citations"][number]) => void) | undefined,
  citations?: () => readonly ConversationEntry["citations"][number][],
) {
  let activeCodeBtn: HTMLButtonElement | undefined;
  const codeClipboard = createClipboardFeedback(
    scope,
    (next) => activeCodeBtn && setCopyButtonState(activeCodeBtn, next),
  );
  onCleanup(() => activeCodeBtn && setCopyButtonState(activeCodeBtn, "idle"));
  return (event: MouseEvent & { currentTarget: HTMLDivElement }) => {
    if (event.target instanceof HTMLElement) {
      const btn = event.target.closest<HTMLButtonElement>('button[aria-label="Copy code"]');
      if (btn && codeClipboard.state() !== "pending") {
        if (activeCodeBtn && activeCodeBtn !== btn) setCopyButtonState(activeCodeBtn, "idle");
        activeCodeBtn = btn;
        void codeClipboard.copy(btn.closest("pre")?.querySelector("code")?.textContent ?? "");
        return;
      }
    }
    const cb = onCitation?.();
    const list = citations?.() ?? [];
    if (cb && list.length) delegateCitationClick(event, list, cb);
  };
}

export function ChatMessageBubble(props: {
  sender: "user" | "assistant" | "system" | "tool";
  text: string;
  id?: string | undefined;
  copyScope?: string | undefined;
  showCopy?: boolean | undefined;
  streaming?: boolean | undefined;
  grouped?: boolean | undefined;
  groupedAssistantMargin?: string | undefined;
  timestamp?: string | number | undefined;
  showTime?: boolean | undefined;
  actorLabel?: string | undefined;
  contextItems?: readonly ContextItem[] | undefined;
  truncated?: boolean | undefined;
  citations?: ConversationEntry["citations"] | undefined;
  onCitation?: ((citation: ConversationEntry["citations"][number]) => void) | undefined;
  articleClass?: string | undefined;
  surfaceClass?: string | undefined;
  ariaLabel?: string | undefined;
  ariaBusy?: "true" | undefined;
  provisionalState?: string | undefined;
  contentOverride?: JSX.Element | undefined;
  error?: string | undefined;
  footer?: JSX.Element | undefined;
}) {
  const isUser = () => props.sender === "user";
  const citations = () => props.citations ?? [];
  const [streamText, setStreamText] = createSignal(props.text);
  let streamFrame: number | undefined;
  createChangeEffect(
    () => [props.text, props.streaming] as const,
    ([text, streaming]) => {
      if (!streaming) {
        if (streamFrame !== undefined) cancelAnimationFrame(streamFrame);
        streamFrame = undefined;
        setStreamText(text);
        return;
      }
      streamFrame ??= requestAnimationFrame(() => {
        streamFrame = undefined;
        setStreamText(props.text);
      });
    },
  );
  onCleanup(() => {
    if (streamFrame !== undefined) cancelAnimationFrame(streamFrame);
  });
  const streamSplitter = createStreamingMarkdownBlocks();
  const streamBlocks = createMemo(() => {
    if (!props.streaming) {
      streamSplitter.reset();
      return { settled: [], active: "" };
    }
    return streamSplitter.push(streamText());
  });
  const rendered = createMemo(() => {
    if (props.contentOverride !== undefined) return "";
    if (props.streaming) return "";
    const list = citations();
    const refs = list.length ? conversationCitationRefs(list) : [];
    return markdownHTML(props.text, !isUser(), refs);
  });
  const body = () => (
    <Show when={props.streaming} fallback={<div class="contents" innerHTML={rendered()} />}>
      <For each={streamBlocks().settled} keyed={(block) => block.key}>
        {(block) => <div class="contents" innerHTML={markdownHTML(block().text, !isUser())} />}
      </For>
      <div class="contents" innerHTML={streamingMarkdownHTML(streamBlocks().active, !isUser())} />
    </Show>
  );
  const handleBodyClick = createMarkdownBodyClickHandler(
    () => props.copyScope ?? props.id ?? props.text,
    () => props.onCitation,
    citations,
  );
  const clock = () => (props.showTime === false ? "" : formatChatClock(props.timestamp));
  const baseClass = () => {
    const extra = props.articleClass ? ` ${props.articleClass}` : "";
    if (isUser())
      return `${USER_BUBBLE_BASE}${props.grouped ? " is-grouped mt-1" : " mt-2.5"}${extra}`;
    if (props.sender === "tool") return `${TOOL_BUBBLE_BASE}${extra}`;
    return `${ASSISTANT_BUBBLE_BASE}${props.grouped ? ` ${props.groupedAssistantMargin ?? "is-grouped mt-1"}` : " mt-2.5"}${extra}`;
  };
  const showCopy = () =>
    (props.showCopy ??
      (Boolean(props.copyScope) && props.sender !== "system" && props.sender !== "tool")) &&
    Boolean(props.copyScope && props.text);

  return (
    <article
      class={baseClass()}
      id={props.id}
      tabindex={props.id ? "-1" : undefined}
      title={formatChatClock(props.timestamp) || undefined}
      data-provisional={props.provisionalState ? "true" : undefined}
      data-provisional-state={props.provisionalState}
      aria-label={props.ariaLabel}
      aria-busy={props.ariaBusy}
    >
      <Show when={props.actorLabel}>{(label) => <small class="sr-only">{label()}</small>}</Show>
      <Show
        when={isUser()}
        fallback={
          <>
            <div
              class={[
                props.sender === "tool" ? "" : ASSISTANT_BUBBLE_SURFACE,
                props.grouped && props.sender !== "tool" ? "rounded-tl-[10px]" : "",
                props.surfaceClass ? ` ${props.surfaceClass}` : "",
              ]}
            >
              <Show when={showCopy()}>
                <div class={`${BUBBLE_FLOATING_COPY_CLASS} right-2`}>
                  <MessageCopy text={props.text} scope={props.copyScope ?? ""} user={false} />
                </div>
              </Show>
              <Show
                when={props.contentOverride !== undefined}
                fallback={
                  <Show when={props.text}>
                    {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: The parsed native citation and code-copy buttons provide keyboard activation; this container only delegates their click events. */}
                    <div
                      class={`${MARKDOWN_BODY_CLASS} [&>div:first-child>*:first-child]:mt-0 [&>div:last-child>*:last-child]:mb-0`}
                      onClick={handleBodyClick}
                    >
                      {body()}
                    </div>
                  </Show>
                }
              >
                {props.contentOverride}
              </Show>
              <Show when={props.streaming}>
                <span
                  class="mt-1.5 inline-block size-1.5 rounded-full bg-river-deep animate-pulse motion-reduce:animate-none"
                  aria-hidden="true"
                />
              </Show>
              <Show when={props.truncated}>
                <p class={TRUNCATION_NOTE_CLASS}>{t("common.chatShortenedMessagePreview")}</p>
              </Show>
              <Show when={props.error}>
                {(err) => <p class="m-0 mt-1 text-xs text-danger">{err()}</p>}
              </Show>
              <Show
                when={
                  citations().length &&
                  props.onCitation &&
                  !rendered().includes('class="inline-citation"')
                }
              >
                <Collapsible class="conversation-sources mt-1.5 text-ink-muted text-xs">
                  <CollapsibleTrigger class="text-xs text-ink-muted">
                    {t("common.chatSources")}
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <For
                      each={citations().map((c, _key) => ({ ...c, _key }))}
                      keyed={(c) => c._key}
                    >
                      {(citation) => (
                        <button
                          type="button"
                          class="block mt-1 py-1 px-0 min-h-0 border-0 text-inherit bg-transparent text-left"
                          title={citation().label}
                          onClick={() => props.onCitation?.(citation())}
                        >
                          {citation().label}
                        </button>
                      )}
                    </For>
                  </CollapsiblePanel>
                </Collapsible>
              </Show>
              <BubbleTimestamp time={clock()} />
            </div>
            {props.footer}
          </>
        }
      >
        <div
          class={[
            USER_BUBBLE_SURFACE,
            props.grouped ? "rounded-tr-[10px]" : "",
            props.surfaceClass ? ` ${props.surfaceClass}` : "",
          ]}
        >
          <Show when={showCopy()}>
            <div class={`${BUBBLE_FLOATING_COPY_CLASS} left-2`}>
              <MessageCopy text={props.text} scope={props.copyScope ?? ""} user />
            </div>
          </Show>
          <Show when={(props.contextItems?.length ?? 0) > 0}>
            <div class="mb-1.5 flex flex-wrap items-center gap-1">
              <For each={props.contextItems ?? []} keyed={contextItemKey}>
                {(item) => <ContextChip item={item()} inline />}
              </For>
            </div>
          </Show>
          <div
            class={`${MARKDOWN_BODY_CLASS} [&>div:first-child>*:first-child]:mt-0 [&>div:last-child>*:last-child]:mb-0`}
          >
            {body()}
          </div>
          <Show when={props.truncated}>
            <p class={TRUNCATION_NOTE_CLASS}>{t("common.chatShortenedMessagePreview")}</p>
          </Show>
          <BubbleTimestamp time={clock()} />
        </div>
        {props.footer}
      </Show>
    </article>
  );
}

export function ConversationMessageBubble(props: {
  entry: ConversationEntry;
  grouped?: boolean | undefined;
  showTime?: boolean | undefined;
  footer?: JSX.Element | undefined;
  onCitation(citation: ConversationEntry["citations"][number]): void;
}) {
  const parsedContext = createMemo<readonly ContextItem[]>(() => {
    const raw = props.entry.payload?.["contextItems"];
    if (!Array.isArray(raw)) return [];
    const items: ContextItem[] = [];
    for (const entry of raw) {
      const parsed = contextItemInput.safeParse(entry);
      if (parsed.success) items.push(parsed.data);
    }
    return items;
  });
  return (
    <ChatMessageBubble
      sender={
        props.entry.actor === "user"
          ? "user"
          : props.entry.actor === "system"
            ? "system"
            : "assistant"
      }
      text={props.entry.body}
      id={`conversation-entry-${props.entry.id}`}
      copyScope={props.entry.id}
      grouped={props.grouped}
      timestamp={props.entry.createdAt}
      showTime={props.showTime}
      actorLabel={t(
        props.entry.actor === "user"
          ? props.entry.kind === "answer"
            ? "common.chatYourAnswer"
            : "common.chatActorYou"
          : "common.chatActorAssistant",
      )}
      contextItems={parsedContext().length ? parsedContext() : undefined}
      citations={props.entry.citations}
      footer={props.footer}
      onCitation={props.onCitation}
    />
  );
}
