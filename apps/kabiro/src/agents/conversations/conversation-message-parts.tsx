import type { JSX } from "@solidjs/web";
import { createMemo, For, Show } from "solid-js";
import { type ContextItem, type ConversationEntry, contextItemInput } from "#domain/conversation";
import { ContextChip, contextItemKey } from "../../app/desktop/context-chip";
import { formatTime, t } from "../../app/i18n/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { CopyButton } from "../../app/ui/feedback";
import { markdownHTML, streamingMarkdownHTML } from "../../planning/editor/markdown";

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
  "markdown-body min-w-0 max-w-full text-md leading-[1.6] text-ink [overflow-wrap:anywhere] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_:is(h1,h2,h3,h4,h5,h6)]:mt-3 [&_:is(h1,h2,h3,h4,h5,h6)]:mb-1 [&_:is(h1,h2,h3,h4,h5,h6)]:font-sans [&_:is(h1,h2,h3,h4,h5,h6)]:text-md [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold [&_:is(h1,h2,h3,h4,h5,h6)]:leading-[var(--leading-body)] [&_:is(h1,h2,h3,h4,h5,h6)]:tracking-normal [&_:is(p,ul,ol,blockquote)]:my-2 [&_:is(ul,ol)]:ps-5 [&_li+li]:mt-1 [&_a]:text-river-deep [&_a]:underline-offset-[0.16em] [&_blockquote]:mx-0 [&_blockquote]:ps-3 [&_blockquote]:border-s [&_blockquote]:border-line-default [&_blockquote]:text-ink-muted [&_code]:text-sm [&_:not(pre)>code]:py-0.5 [&_:not(pre)>code]:px-1.5 [&_:not(pre)>code]:rounded-[4px] [&_:not(pre)>code]:bg-code [&_:not(pre)>code]:font-mono [&_:not(pre)>code]:text-[0.875em] [&_pre]:max-w-full [&_pre]:my-2.5 [&_pre]:py-2.5 [&_pre]:px-3 [&_pre]:border [&_pre]:border-line-subtle [&_pre]:rounded-sm [&_pre]:bg-code [&_pre]:overflow-x-auto [&_pre]:whitespace-pre [&_pre]:[overflow-wrap:normal] [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_table]:whitespace-nowrap [&_table]:[overflow-wrap:normal] [&_.inline-citation]:inline-flex [&_.inline-citation]:items-center [&_.inline-citation]:align-super [&_.inline-citation]:whitespace-nowrap [&_.inline-citation]:ms-0.5 [&_.inline-citation]:min-w-0 [&_.inline-citation]:min-h-0 [&_.inline-citation]:py-0 [&_.inline-citation]:px-1 [&_.inline-citation]:border-0 [&_.inline-citation]:rounded-[4px] [&_.inline-citation]:text-ink-muted [&_.inline-citation]:bg-code/80 [&_.inline-citation]:font-mono [&_.inline-citation]:text-[10px] [&_.inline-citation]:leading-[1.4]";

const USER_BUBBLE_SURFACE =
  "user-bubble-surface py-2 px-3.5 border border-[color-mix(in_srgb,var(--color-river-deep)_24%,var(--glass-border-strong))] rounded-[20px_20px_6px_20px] bg-[var(--material-message-user)] [background-image:var(--glass-sheen)] shadow-control text-ink transition-[box-shadow,border-color,transform] duration-[var(--duration-fast)] ease-standard";
export const ASSISTANT_BUBBLE_BASE =
  "agent-message assistant group/msg relative min-w-0 shrink-0 block box-border w-full max-w-full self-start first:mt-0 py-1.5 px-1 border-0 rounded-none bg-transparent text-ink animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";
const USER_BUBBLE_BASE =
  "agent-message user group/msg relative min-w-0 shrink-0 block box-border w-fit max-w-[88%] self-end p-0 border-0 animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";
export const BUBBLE_TIME_CLASS =
  "chat-bubble-time inline-block font-sans text-xs leading-none tabular-nums text-ink-faint/80 select-none";
const TOOL_BUBBLE_BASE =
  "agent-message tool group/msg relative min-w-0 shrink-0 max-w-full py-0.5 px-0 border-0 text-ink-muted bg-transparent animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";
const TRUNCATION_NOTE_CLASS =
  "activity-truncation mt-2 mb-0 mx-0 text-ink-muted text-xs leading-[var(--leading-body)]";
const MESSAGE_ACTIONS_CLASS =
  "agent-message-actions select-none inline-flex flex-wrap items-center gap-x-1.5 text-ink-muted [&_.copy-feedback-error]:basis-full";
const MESSAGE_COPY_BUTTON_CLASS =
  "quiet-button min-w-0 min-h-6 max-md:min-h-9 pointer-coarse:min-h-9 py-0.5 px-1.5 rounded-pill text-xs text-ink-faint bg-transparent border-transparent shadow-none translate-none hover:not-disabled:bg-row-hover hover:not-disabled:text-ink [&>.feedback-mark]:hidden [&_.copy-feedback-label::after]:hidden data-[feedback=idle]:opacity-0 data-[feedback=idle]:pointer-events-none data-[feedback=idle]:transition-opacity data-[feedback=idle]:duration-[var(--duration-fast)] data-[feedback=idle]:ease-standard group-hover/msg:data-[feedback=idle]:opacity-100 group-hover/msg:data-[feedback=idle]:pointer-events-auto group-focus-within/msg:data-[feedback=idle]:opacity-100 group-focus-within/msg:data-[feedback=idle]:pointer-events-auto pointer-coarse:data-[feedback=idle]:opacity-[0.72] pointer-coarse:data-[feedback=idle]:pointer-events-auto";

export const InlineCodeText = (props: { text: string }) => (
  <For
    each={splitInlineCode(props.text).map((part, key) => ({ ...part, key }))}
    keyed={(part) => part.key}
  >
    {(part) => (part().code ? <code>{part().text}</code> : part().text)}
  </For>
);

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

export function delegateCitationClick(
  event: MouseEvent & { currentTarget: HTMLDivElement },
  citations: ConversationEntry["citations"],
  onCitation: (citation: ConversationEntry["citations"][number]) => void,
) {
  if (!(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>("button[data-citation]");
  if (!button || !event.currentTarget.contains(button)) return;
  const reference = Number(button.dataset["citation"]);
  const citation = citations.find((v, i) => (v.reference ?? i + 1) === reference);
  if (citation) onCitation(citation);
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
  const rendered = createMemo(() => {
    if (props.contentOverride !== undefined) return "";
    if (props.streaming) return streamingMarkdownHTML(props.text);
    const list = citations();
    const refs = list.length ? conversationCitationRefs(list) : [];
    return markdownHTML(props.text, false, refs);
  });
  const clock = () => (props.showTime === false ? "" : formatChatClock(props.timestamp));
  const baseClass = () => {
    const extra = props.articleClass ? ` ${props.articleClass}` : "";
    if (isUser())
      return `${USER_BUBBLE_BASE}${props.grouped ? " is-grouped mt-0.5" : " mt-2.5"}${extra}`;
    if (props.sender === "tool") return `${TOOL_BUBBLE_BASE}${extra}`;
    return `${ASSISTANT_BUBBLE_BASE}${props.grouped ? ` ${props.groupedAssistantMargin ?? "is-grouped mt-0.5"}` : " mt-2.5"}${extra}`;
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
            <Show
              when={props.contentOverride !== undefined}
              fallback={
                <Show when={props.text}>
                  {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: The parsed native citation buttons provide keyboard activation; this container only delegates their click events. */}
                  <div
                    class={MARKDOWN_BODY_CLASS}
                    innerHTML={rendered()}
                    onClick={(event) => {
                      if (props.onCitation && citations().length)
                        delegateCitationClick(event, citations(), props.onCitation);
                    }}
                  />
                </Show>
              }
            >
              {props.contentOverride}
            </Show>
            <Show when={props.truncated}>
              <p class={TRUNCATION_NOTE_CLASS}>{t("common.chatShortenedMessagePreview")}</p>
            </Show>
            <Show when={props.error}>
              {(err) => <p class="m-0 mt-1 text-xs text-[var(--color-danger)]">{err()}</p>}
            </Show>
            <Show
              when={
                citations().length &&
                props.onCitation &&
                !rendered().includes('class="inline-citation"')
              }
            >
              <Collapsible class="conversation-sources mt-1 text-ink-muted text-xs">
                <CollapsibleTrigger class="text-xs text-ink-muted">
                  {t("common.chatSources")}
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <For each={citations().map((c, _key) => ({ ...c, _key }))} keyed={(c) => c._key}>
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
            <Show when={clock() || showCopy()}>
              <div class="mt-1 flex items-center justify-between gap-2 select-none">
                <Show when={showCopy()} fallback={<span />}>
                  <MessageCopy text={props.text} scope={props.copyScope ?? ""} user={false} />
                </Show>
                <Show when={clock()}>
                  {(time) => <time class={BUBBLE_TIME_CLASS}>{time()}</time>}
                </Show>
              </div>
            </Show>
            {props.footer}
          </>
        }
      >
        <div class={[USER_BUBBLE_SURFACE, props.surfaceClass ? ` ${props.surfaceClass}` : ""]}>
          <Show when={(props.contextItems?.length ?? 0) > 0}>
            <div class="mb-1.5 flex flex-wrap items-center gap-1">
              <For each={props.contextItems ?? []} keyed={contextItemKey}>
                {(item) => <ContextChip item={item()} inline />}
              </For>
            </div>
          </Show>
          <div class={MARKDOWN_BODY_CLASS} innerHTML={rendered()} />
          <Show when={props.truncated}>
            <p class={TRUNCATION_NOTE_CLASS}>{t("common.chatShortenedMessagePreview")}</p>
          </Show>
        </div>
        <Show when={clock() || showCopy()}>
          <div class="mt-1 flex items-center justify-end gap-1.5 px-1 select-none">
            <Show when={showCopy()}>
              <MessageCopy text={props.text} scope={props.copyScope ?? ""} user />
            </Show>
            <Show when={clock()}>{(time) => <time class={BUBBLE_TIME_CLASS}>{time()}</time>}</Show>
          </div>
        </Show>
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
