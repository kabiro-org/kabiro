import type { JSX } from "@solidjs/web";
import { createStickToBottom } from "@ui-sdk/core";
import { type Accessor, createSignal, onCleanup, Show, untrack, useContext } from "solid-js";
import type { TicketDeliverySummary } from "../../coding/delivery/contracts";
import { insertDictatedText } from "../../integrations/voice/voice-input";
import { attachmentText, replaceAttachmentText } from "../../planning/attachments/composer";
import { TextareaAttachments } from "../../planning/attachments/ui";
import { readSessionText, removeSessionText, writeSessionText } from "../../planning/local-draft";
import { createChangeEffect } from "../../shared/change-effect";
import { t } from "../i18n/client";
import {
  COMPOSER_INPUT_SHELL_BASE_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  composerKeyDown,
  joinClass,
  MentionContext,
  resizeComposer,
} from "../ui/client";
import { IconBox, type IconName } from "../ui/icon";
import { Textarea } from "../ui/input";

export const STOP_PILL_CLASS =
  "agent-control inline-flex items-center justify-center gap-1 h-7 min-h-7 flex-none rounded-pill border border-line-subtle bg-subpane px-2 text-xs text-ink-muted cursor-pointer transition-colors hover:border-line-danger hover:bg-danger-surface hover:text-danger [&>svg]:size-3 max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11";

const draftListeners = new Set<() => void>();
export function clearDraftText(scopeKey: string) {
  removeSessionText(`chat-draft:${scopeKey}`);
  for (const notify of draftListeners) notify();
}
export function useDraftText(scopeKey: Accessor<string>) {
  const [rev, setRev] = createSignal(0);
  const [fallback, setFallback] = createSignal<Record<string, string>>({});
  const bump = () => setRev((n) => n + 1);
  draftListeners.add(bump);
  onCleanup(() => draftListeners.delete(bump));
  const text = () => {
    rev();
    const k = scopeKey();
    return readSessionText(`chat-draft:${k}`) ?? fallback()[k] ?? "";
  };
  const setText = (next: string) => {
    const k = untrack(scopeKey);
    if (next) writeSessionText(`chat-draft:${k}`, next);
    else removeSessionText(`chat-draft:${k}`);
    setFallback((prev) => {
      if (next) return { ...prev, [k]: next };
      if (!(k in prev)) return prev;
      const { [k]: _, ...rest } = prev;
      return rest;
    });
    bump();
  };
  return [text, setText] as const;
}

export const changeStatusLabel = (
  c: Pick<TicketDeliverySummary, "state" | "deliveryState" | "buildTurnState">,
) =>
  t(
    c.deliveryState === "verifying"
      ? "desktop.verifyingBranch"
      : c.state === "delivering"
        ? "desktop.deliveringChanges"
        : "desktop.codingAgentWorking",
  );

export const ComposerShell = (props: { class?: string | undefined; children: JSX.Element }) => (
  <div class={[COMPOSER_INPUT_SHELL_BASE_CLASS, "overflow-hidden mt-0 mx-2.5 mb-2.5", props.class]}>
    {props.children}
  </div>
);

export const ChatWorkingBubble = (props: { label: string; ariaLabel?: string | undefined }) => (
  <div
    class="agent-message assistant is-working-bubble inline-flex items-center gap-2 self-start mt-2 first:mt-0 px-1 py-0.5 text-xs"
    role="status"
    aria-label={props.ariaLabel}
    aria-busy="true"
  >
    <span class="chat-working-label text-shimmer font-medium">{props.label}</span>
  </div>
);

export const ChatEmptyState = (props: {
  icon?: IconName | undefined;
  title?: string | undefined;
  body: string;
}) => (
  <div class="agent-empty compact my-auto flex-1 flex! flex-col! items-center! justify-center! gap-2 py-6 px-4 text-center">
    <Show when={props.icon}>
      {(icon) => (
        <IconBox
          name={icon()}
          class="size-9 rounded-pill bg-accent text-river-deep [&_svg]:size-4"
        />
      )}
    </Show>
    <Show when={props.title}>
      {(title) => <h3 class="m-0 text-sm font-semibold text-ink">{title()}</h3>}
    </Show>
    <p class="m-0 max-w-[34ch] text-xs leading-relaxed text-ink-muted">{props.body}</p>
  </div>
);

export function ChatScrollViewport(props: {
  resetKey: string;
  ariaLive?: "polite" | "off" | undefined;
  class?: string | undefined;
  children: JSX.Element;
}) {
  const [atBottom, setAtBottom] = createSignal(() => {
    void props.resetKey;
    return true;
  });
  let scroller:
    | { scrollToBottom: (behavior?: ScrollBehavior) => void; dispose: () => void }
    | undefined;
  onCleanup(() => {
    scroller?.dispose();
    scroller = undefined;
  });
  return (
    <div class="relative flex min-h-0 flex-1 flex-col">
      <Show when={props.resetKey || "default"} keyed>
        {(_k) => (
          <div
            class={[
              "agent-messages conversation-history flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto overflow-x-hidden overscroll-y-contain pt-2.5 px-2.5 pb-3.5 [scrollbar-gutter:stable] [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent]",
              props.class,
            ]}
            aria-live={props.ariaLive}
            ref={(el) => {
              scroller?.dispose();
              const stick = createStickToBottom({
                threshold: 24,
                initial: true,
                onChange: (s) => setAtBottom(s.following || s.atBottom),
              });
              const dispose = stick.connect(el);
              stick.scrollToBottom({ behavior: "instant" });
              scroller = {
                scrollToBottom(behavior: ScrollBehavior = "smooth") {
                  setAtBottom(true);
                  stick.scrollToBottom({ behavior });
                },
                dispose,
              };
            }}
          >
            {props.children}
          </div>
        )}
      </Show>
      <Show when={!atBottom()}>
        <button
          type="button"
          class="chat-scroll-bottom-fab absolute right-3 bottom-2.5 z-[3] inline-flex items-center justify-center min-w-8 h-8 max-[760px]:min-w-11 max-[760px]:h-11 pointer-coarse:min-w-11 pointer-coarse:h-11 px-2 rounded-pill border border-glass-border-strong bg-popover [backdrop-filter:var(--backdrop-chrome)] text-ink shadow-control cursor-pointer transition-colors hover:border-line-accent hover:bg-chrome-hover active:scale-95"
          aria-label={t("desktop.scrollToBottomAria")}
          onClick={() => scroller?.scrollToBottom("smooth")}
        >
          <IconBox name="arrow-left" class="text-ink-muted [&_svg]:size-3.5 [&_svg]:-rotate-90" />
        </button>
      </Show>
    </div>
  );
}

export function ChatInput(props: {
  name?: string | undefined;
  class?: string | undefined;
  replaceClass?: boolean | undefined;
  ariaLabel: string;
  placeholder: string;
  disabled?: boolean | undefined;
  value: string;
  autoResize?: boolean | undefined;
  mentions?: boolean | undefined;
  attachments?: { readonly scopeKey: string; readonly privacy?: "send" | "personal" } | undefined;
  onValueChange: (value: string) => void;
  onKeyDown?: ((event: KeyboardEvent) => void) | undefined;
  ref?: ((el: HTMLTextAreaElement) => void) | undefined;
}) {
  let textareaEl: HTMLTextAreaElement | undefined;
  let unbindMentions: (() => void) | undefined;
  const bindMentions = useContext(MentionContext);
  onCleanup(() => unbindMentions?.());

  const withAttachments = () => Boolean(props.attachments);
  const displayValue = () =>
    withAttachments() ? attachmentText(props.value, textareaEl) : props.value;

  createChangeEffect(displayValue, () => {
    if (props.autoResize !== false && textareaEl) resizeComposer(textareaEl);
  });

  const field = (
    <Textarea
      rows={1}
      name={props.name ?? "message"}
      class={
        props.replaceClass ? (props.class ?? "") : joinClass(COMPOSER_TEXTAREA_CLASS, props.class)
      }
      aria-label={props.ariaLabel}
      placeholder={props.placeholder}
      disabled={props.disabled}
      value={displayValue()}
      onKeyDown={(e) => (props.onKeyDown ? props.onKeyDown(e) : composerKeyDown(e))}
      onValueChange={(next) => {
        props.onValueChange(
          withAttachments() && textareaEl ? replaceAttachmentText(props.value, textareaEl) : next,
        );
        if (props.autoResize !== false && textareaEl) resizeComposer(textareaEl);
      }}
      ref={(el) => {
        textareaEl = el;
        if (withAttachments() && props.value) attachmentText(props.value, el);
        unbindMentions?.();
        unbindMentions =
          props.mentions !== false ? bindMentions?.(el, { sharedTicketOnly: true }) : undefined;
        props.ref?.(el);
      }}
    />
  );

  return (
    <Show when={props.attachments} fallback={field}>
      {(att) => (
        <TextareaAttachments
          disabled={Boolean(props.disabled)}
          scopeKey={att().scopeKey}
          privacy={att().privacy ?? "send"}
          content={props.value}
          onContentChange={props.onValueChange}
        >
          {field}
        </TextareaAttachments>
      )}
    </Show>
  );
}

export function dictateIntoTextarea(
  textarea: HTMLTextAreaElement | undefined,
  transcript: string,
  options?: { fallback?: string; onValue?: (next: string) => void },
): string | undefined {
  const clean = transcript.trim();
  if (!clean) return undefined;
  if (textarea) {
    const next = insertDictatedText(textarea, clean);
    resizeComposer(textarea);
    return next;
  }
  if (!options?.onValue) return undefined;
  const existing = options.fallback ?? "";
  const next = `${existing}${existing.length > 0 && !/[\s\n]$/.test(existing) ? " " : ""}${clean}`;
  options.onValue(next);
  return next;
}

export function setTextareaValue(
  textarea: HTMLTextAreaElement | undefined,
  value: string,
  options?: { moveCaretToEnd?: boolean; resize?: boolean },
) {
  if (!textarea) return;
  textarea.value = value;
  if (options?.moveCaretToEnd) textarea.setSelectionRange(value.length, value.length);
  if (options?.resize !== false) resizeComposer(textarea);
}
