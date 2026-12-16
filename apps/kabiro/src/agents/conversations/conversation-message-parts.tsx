import type { JSX } from "@solidjs/web";
import { createMemo, For, Show, untrack } from "solid-js";
import { type ConversationEntry, type StudioFocus, studioFocusInput } from "#domain/conversation";
import { StudioFocusChip } from "../../app/desktop/studio-focus-chip";
import { formatTime, t } from "../../app/i18n/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { CopyButton } from "../../app/ui/feedback";
import { markdownHTML, streamingMarkdownHTML } from "../../planning/editor/client";
import { splitInlineCode } from "./conversation-proposal-diff";

export const MARKDOWN_BODY_CLASS =
  "markdown-body min-w-0 max-w-full text-sm leading-[1.54] text-ink [overflow-wrap:anywhere] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_:is(h1,h2,h3,h4,h5,h6)]:mt-3 [&_:is(h1,h2,h3,h4,h5,h6)]:mb-1 [&_:is(h1,h2,h3,h4,h5,h6)]:font-sans [&_:is(h1,h2,h3,h4,h5,h6)]:text-md [&_:is(h1,h2,h3,h4,h5,h6)]:font-medium [&_:is(h1,h2,h3,h4,h5,h6)]:leading-[var(--leading-body)] [&_:is(h1,h2,h3,h4,h5,h6)]:tracking-normal [&_:is(p,ul,ol,blockquote)]:my-2 [&_:is(ul,ol)]:ps-5 [&_li+li]:mt-1 [&_a]:text-river-deep [&_a]:underline-offset-[0.16em] [&_blockquote]:mx-0 [&_blockquote]:ps-3 [&_blockquote]:border-s [&_blockquote]:border-line-default [&_blockquote]:text-ink-muted [&_code]:text-sm [&_:not(pre)>code]:py-0.5 [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:rounded-[4px] [&_:not(pre)>code]:bg-code [&_:not(pre)>code]:font-mono [&_:not(pre)>code]:text-[0.875em] [&_pre]:max-w-full [&_pre]:my-2 [&_pre]:py-2.5 [&_pre]:px-3 [&_pre]:border [&_pre]:border-line-subtle [&_pre]:rounded-sm [&_pre]:bg-code [&_pre]:overflow-x-auto [&_pre]:whitespace-pre [&_pre]:[overflow-wrap:normal] [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_table]:whitespace-nowrap [&_table]:[overflow-wrap:normal] [&_.inline-citation]:inline [&_.inline-citation]:min-w-0 [&_.inline-citation]:min-h-0 [&_.inline-citation]:py-0 [&_.inline-citation]:px-1 [&_.inline-citation]:border-0 [&_.inline-citation]:text-ink-muted [&_.inline-citation]:bg-transparent [&_.inline-citation]:text-xs";

export const USER_MARKDOWN_BODY_CLASS = `${MARKDOWN_BODY_CLASS}`;

export const USER_BUBBLE_SURFACE =
  "py-1.5 px-3 border border-[color-mix(in_srgb,var(--color-river-deep)_22%,transparent)] rounded-[16px_16px_4px_16px] bg-[var(--material-message-user)] text-ink";

export const ASSISTANT_BUBBLE_BASE =
  "agent-message assistant group/msg relative min-w-0 shrink-0 block box-border w-fit max-w-[90%] self-start first:mt-0 py-2 px-3 border border-[color-mix(in_srgb,var(--line-subtle)_90%,var(--glass-border))] rounded-[16px_16px_16px_4px] bg-[color-mix(in_srgb,var(--material-card)_82%,transparent)] text-ink animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";

export const USER_BUBBLE_BASE =
  "agent-message user group/msg relative min-w-0 shrink-0 block box-border w-fit max-w-[86%] self-end p-0 border-0 animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";

export const BUBBLE_TIME_CLASS =
  "chat-bubble-time block mt-0.5 text-end font-sans text-[10px] leading-none tabular-nums text-ink-faint/80 select-none";

const MESSAGE_ACTIONS_CLASS =
  "agent-message-actions flex flex-wrap items-center gap-y-0 gap-x-2 text-ink-muted [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:absolute [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:z-[2] [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:-top-2 [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:end-2 [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:pointer-events-none [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:group-hover/msg:pointer-events-auto [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:group-focus-within/msg:pointer-events-auto [&_.copy-feedback]:min-w-11 [&_.copy-feedback]:min-h-7 [&_.copy-feedback]:p-1 [&_.copy-feedback]:rounded-xs [&_.copy-feedback]:text-xs [&_.copy-feedback]:bg-transparent [&_.copy-feedback]:border-transparent [&_.copy-feedback]:shadow-none [&_.copy-feedback]:translate-none [&_.copy-feedback:hover:not(:disabled)]:bg-accent [&_.copy-feedback>.feedback-mark]:hidden [&_.copy-feedback-label::after]:hidden [&_.copy-feedback-error]:basis-full max-[760px]:[&_.copy-feedback]:min-h-11 pointer-coarse:[&_.copy-feedback]:min-h-11 [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:min-w-0 [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:min-h-6 [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:py-0.5 [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:px-2 [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:border [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:border-line-subtle [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:rounded-pill [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:bg-[color-mix(in_srgb,var(--material-popover)_94%,transparent)] [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:shadow-control [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:text-ink-muted [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:text-xs [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:leading-[1.2] [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:[backdrop-filter:blur(8px)] [&_.copy-feedback[data-feedback=idle]]:opacity-0 [&_.copy-feedback[data-feedback=idle]]:pointer-events-none [&_.copy-feedback[data-feedback=idle]]:transition-opacity [&_.copy-feedback[data-feedback=idle]]:duration-[var(--duration-fast)] [&_.copy-feedback[data-feedback=idle]]:ease-standard group-hover/msg:[&_.copy-feedback[data-feedback=idle]]:opacity-100 group-hover/msg:[&_.copy-feedback[data-feedback=idle]]:pointer-events-auto group-focus-within/msg:[&_.copy-feedback[data-feedback=idle]]:opacity-100 group-focus-within/msg:[&_.copy-feedback[data-feedback=idle]]:pointer-events-auto pointer-coarse:[&_.copy-feedback[data-feedback=idle]]:opacity-[0.72] pointer-coarse:[&_.copy-feedback[data-feedback=idle]]:pointer-events-auto";

export function InlineCodeText(props: { text: string }) {
  const parts = createMemo(() => splitInlineCode(props.text));
  return <For each={parts()}>{(part) => (part.code ? <code>{part.text}</code> : part.text)}</For>;
}

export function MessageCopy(props: { text: string; scope: string; user?: boolean }) {
  return (
    <div class={`${MESSAGE_ACTIONS_CLASS} ${props.user ? "justify-end" : "justify-start"}`}>
      <CopyButton
        class="quiet-button"
        value={props.text}
        scope={props.scope}
        accessibleLabel={
          props.user ? t("common.chatCopyUserMessage") : t("common.chatCopyAssistantMessage")
        }
      />
    </div>
  );
}

const TOOL_BUBBLE_BASE =
  "agent-message tool group/msg relative min-w-0 shrink-0 max-w-full py-0.5 px-0 border-0 text-ink-muted bg-transparent animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";

const TRUNCATION_NOTE_CLASS =
  "activity-truncation mt-2 mb-0 mx-0 text-ink-muted text-xs leading-[var(--leading-body)]";

export function formatChatClock(value: string | number | undefined): string {
  if (value === undefined || value === "") return "";
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return "";
    const ms = value < 10_000_000_000 ? value * 1_000 : value;
    return formatTime(new Date(ms).toISOString());
  }
  return formatTime(value);
}

export function conversationCitationRefs(citations: ConversationEntry["citations"]) {
  return citations.map((citation, index) => ({
    reference: citation.reference ?? index + 1,
    label: citation.label,
  }));
}

export function delegateCitationClick(
  event: MouseEvent & { currentTarget: HTMLDivElement },
  citations: ConversationEntry["citations"],
  onCitation: (citation: ConversationEntry["citations"][number]) => void,
) {
  if (!(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>("button[data-citation]");
  if (!button || !event.currentTarget.contains(button)) return;
  const reference = Number(button.dataset["citation"]);
  const citation = citations.find((value, index) => (value.reference ?? index + 1) === reference);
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
  focus?: StudioFocus | undefined;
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
  const contentOverride = createMemo(() => props.contentOverride);
  const citationKey = createMemo(() =>
    (props.citations ?? [])
      .map((citation, index) => `${citation.reference ?? index + 1}\0${citation.label}`)
      .join("\x1f"),
  );
  const rendered = createMemo(() => {
    if (contentOverride() !== undefined) return "";
    if (props.streaming) return streamingMarkdownHTML(props.text);
    const key = citationKey();
    return markdownHTML(
      props.text,
      false,
      key ? conversationCitationRefs(untrack(() => props.citations ?? [])) : [],
    );
  });
  const clock = () => (props.showTime === false ? "" : formatChatClock(props.timestamp));
  const titleClock = () => formatChatClock(props.timestamp);
  const baseClass = () => {
    if (isUser()) {
      return `${USER_BUBBLE_BASE}${props.grouped ? " is-grouped mt-0.5" : " mt-2.5"}${props.articleClass ? ` ${props.articleClass}` : ""}`;
    }
    if (props.sender === "tool") {
      return `${TOOL_BUBBLE_BASE}${props.articleClass ? ` ${props.articleClass}` : ""}`;
    }
    const groupedMargin = props.groupedAssistantMargin ?? "is-grouped mt-0.5";
    return `${ASSISTANT_BUBBLE_BASE}${props.grouped ? ` ${groupedMargin}` : " mt-2.5"}${props.articleClass ? ` ${props.articleClass}` : ""}`;
  };
  const showCopy = () =>
    props.showCopy ??
    (Boolean(props.copyScope) && props.sender !== "system" && props.sender !== "tool");
  const citations = () => props.citations ?? [];

  return (
    <article
      class={baseClass()}
      id={props.id}
      tabindex={props.id ? "-1" : undefined}
      title={titleClock() || undefined}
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
              when={contentOverride() !== undefined}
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
              {contentOverride()}
            </Show>
            <Show when={props.truncated}>
              <p class={TRUNCATION_NOTE_CLASS}>{t("common.chatShortenedMessagePreview")}</p>
            </Show>
            <Show when={props.error}>
              {(err) => <p class="m-0 mt-1 text-xs text-[var(--color-danger)]">{err()}</p>}
            </Show>
            <Show when={showCopy() && props.copyScope && props.text}>
              <MessageCopy text={props.text} scope={props.copyScope ?? ""} user={false} />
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
                  <For each={citations()}>
                    {(citation) => (
                      <button
                        type="button"
                        class="block mt-1 py-1 px-0 min-h-0 border-0 text-inherit bg-transparent text-left"
                        title={citation.label}
                        onClick={() => props.onCitation?.(citation)}
                      >
                        {citation.label}
                      </button>
                    )}
                  </For>
                </CollapsiblePanel>
              </Collapsible>
            </Show>
            <Show when={clock()}>{(time) => <time class={BUBBLE_TIME_CLASS}>{time()}</time>}</Show>
            {props.footer}
          </>
        }
      >
        <div class={`${USER_BUBBLE_SURFACE}${props.surfaceClass ? ` ${props.surfaceClass}` : ""}`}>
          <Show when={props.focus}>{(focus) => <StudioFocusChip focus={focus()} inline />}</Show>
          <div class={USER_MARKDOWN_BODY_CLASS} innerHTML={rendered()} />
          <Show when={props.truncated}>
            <p class={TRUNCATION_NOTE_CLASS}>{t("common.chatShortenedMessagePreview")}</p>
          </Show>
          <Show when={clock()}>{(time) => <time class={BUBBLE_TIME_CLASS}>{time()}</time>}</Show>
        </div>
        <Show when={showCopy() && props.copyScope && props.text}>
          <MessageCopy text={props.text} scope={props.copyScope ?? ""} user />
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
  onCitation(citation: ConversationEntry["citations"][number]): void;
}) {
  const entry = () => props.entry;
  const parsedFocus = createMemo(() =>
    studioFocusInput.safeParse(entry().payload?.["studioFocus"]),
  );
  return (
    <ChatMessageBubble
      sender={
        entry().actor === "user" ? "user" : entry().actor === "system" ? "system" : "assistant"
      }
      text={entry().body}
      id={`conversation-entry-${entry().id}`}
      copyScope={entry().id}
      grouped={props.grouped}
      timestamp={entry().createdAt}
      showTime={props.showTime}
      actorLabel={
        entry().actor === "user"
          ? entry().kind === "answer"
            ? t("common.chatYourAnswer")
            : t("common.chatActorYou")
          : t("common.chatActorAssistant")
      }
      focus={parsedFocus().success ? parsedFocus().data : undefined}
      citations={entry().citations}
      onCitation={props.onCitation}
    />
  );
}
