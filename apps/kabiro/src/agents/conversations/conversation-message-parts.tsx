import { createMemo, For, Show } from "solid-js";
import { studioFocusInput } from "#domain/conversation/conversation";
import type { ConversationEntry } from "#domain/conversation/conversation-view";
import { StudioFocusChip } from "../../app/desktop/studio-focus-chip";
import { markdownHTML } from "../../planning/editor/client";
import { formatTime, t } from "../../app/i18n/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { CopyButton } from "../../app/ui/feedback";
import { splitInlineCode } from "./interview-options";

export const MARKDOWN_BODY_CLASS =
  "markdown-body min-w-0 max-w-full text-sm leading-[1.54] text-ink [overflow-wrap:anywhere] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_:is(h1,h2,h3,h4,h5,h6)]:mt-3 [&_:is(h1,h2,h3,h4,h5,h6)]:mb-1 [&_:is(h1,h2,h3,h4,h5,h6)]:font-sans [&_:is(h1,h2,h3,h4,h5,h6)]:text-md [&_:is(h1,h2,h3,h4,h5,h6)]:font-medium [&_:is(h1,h2,h3,h4,h5,h6)]:leading-[var(--leading-body)] [&_:is(h1,h2,h3,h4,h5,h6)]:tracking-normal [&_:is(p,ul,ol,blockquote)]:my-2 [&_:is(ul,ol)]:ps-5 [&_li+li]:mt-1 [&_a]:text-river-deep [&_a]:underline-offset-[0.16em] [&_blockquote]:mx-0 [&_blockquote]:ps-3 [&_blockquote]:border-s [&_blockquote]:border-line-default [&_blockquote]:text-ink-muted [&_code]:text-sm [&_:not(pre)>code]:py-0.5 [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:rounded-[4px] [&_:not(pre)>code]:bg-code [&_:not(pre)>code]:font-mono [&_:not(pre)>code]:text-[0.875em] [&_pre]:max-w-full [&_pre]:my-2 [&_pre]:py-2.5 [&_pre]:px-3 [&_pre]:border [&_pre]:border-line-subtle [&_pre]:rounded-sm [&_pre]:bg-code [&_pre]:overflow-x-auto [&_pre]:whitespace-pre [&_pre]:[overflow-wrap:normal] [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_table]:whitespace-nowrap [&_table]:[overflow-wrap:normal] [&_.inline-citation]:inline [&_.inline-citation]:min-w-0 [&_.inline-citation]:min-h-0 [&_.inline-citation]:py-0 [&_.inline-citation]:px-1 [&_.inline-citation]:border-0 [&_.inline-citation]:text-ink-muted [&_.inline-citation]:bg-transparent [&_.inline-citation]:text-xs";

export const USER_MARKDOWN_BODY_CLASS = `${MARKDOWN_BODY_CLASS} py-2 px-3.5 border border-line-accent rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-xs)_var(--radius-lg)] bg-[var(--material-message-user)] [background-image:var(--glass-sheen)] shadow-control`;

export const ASSISTANT_BUBBLE_BASE =
  "agent-message assistant group/msg relative min-w-0 shrink-0 block box-border w-fit max-w-[84%] self-start first:mt-0 py-2.5 px-3.5 border border-glass-border rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-lg)_var(--radius-xs)] bg-card [background-image:var(--glass-sheen)] text-ink shadow-control animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";

export const USER_BUBBLE_BASE =
  "agent-message user group/msg relative min-w-0 shrink-0 block box-border w-fit max-w-[80%] self-end p-0 border-0 animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";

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

export function formatChatClock(iso: string | undefined): string {
  if (!iso) return "";
  return formatTime(iso);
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

export function ConversationMessageBubble(props: {
  entry: ConversationEntry;
  grouped?: boolean | undefined;
  onCitation(citation: ConversationEntry["citations"][number]): void;
}) {
  const entry = props.entry;
  const rendered = createMemo(() =>
    markdownHTML(entry.body, false, conversationCitationRefs(entry.citations)),
  );
  if (entry.actor === "user") {
    const parsedFocus = studioFocusInput.safeParse(entry.payload?.["studioFocus"]);
    return (
      <article
        class={`${USER_BUBBLE_BASE}${props.grouped ? " is-grouped mt-1" : " mt-2"}`}
        id={`conversation-entry-${entry.id}`}
        tabindex="-1"
        title={formatChatClock(entry.createdAt) || undefined}
      >
        <small class="sr-only">
          {entry.kind === "answer" ? t("common.chatYourAnswer") : t("common.chatActorYou")}
        </small>
        <Show when={parsedFocus.success ? parsedFocus.data : undefined}>
          {(focus) => <StudioFocusChip focus={focus()} inline />}
        </Show>
        <div class={USER_MARKDOWN_BODY_CLASS} innerHTML={rendered()} />
        <MessageCopy text={entry.body} scope={entry.id} user />
      </article>
    );
  }
  return (
    <article
      class={`${ASSISTANT_BUBBLE_BASE}${props.grouped ? " is-grouped mt-0.5" : " mt-2"}`}
      id={`conversation-entry-${entry.id}`}
      tabindex="-1"
      title={formatChatClock(entry.createdAt) || undefined}
    >
      <small class="sr-only">{t("common.chatActorAssistant")}</small>
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: The parsed native citation buttons provide keyboard activation; this container only delegates their click events. */}
      <div
        class={MARKDOWN_BODY_CLASS}
        innerHTML={rendered()}
        onClick={(event) => delegateCitationClick(event, entry.citations, props.onCitation)}
      />
      <Show when={entry.actor !== "system"}>
        <MessageCopy text={entry.body} scope={entry.id} user={false} />
      </Show>
      <Show when={entry.citations.length && !rendered().includes('class="inline-citation"')}>
        <Collapsible class="conversation-sources text-ink-muted text-xs">
          <CollapsibleTrigger class="text-xs text-ink-muted">
            {t("common.chatSources")}
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <For each={entry.citations}>
              {(citation) => (
                <button
                  type="button"
                  class="block mt-1 py-1 px-0 min-h-0 border-0 text-inherit bg-transparent text-left"
                  title={citation.label}
                  onClick={() => props.onCitation(citation)}
                >
                  {citation.label}
                </button>
              )}
            </For>
          </CollapsiblePanel>
        </Collapsible>
      </Show>
    </article>
  );
}
