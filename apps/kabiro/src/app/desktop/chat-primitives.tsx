import type { JSX } from "@solidjs/web";
import { type Accessor, createSignal, For, onCleanup, Show, untrack, useContext } from "solid-js";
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
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Icon, IconBox, type IconName } from "../ui/icon";
import { Textarea } from "../ui/input";

export const STOP_PILL_CLASS =
  "agent-control glass-lift inline-flex items-center justify-center gap-1 min-w-[var(--control-height)] h-[var(--control-height)] flex-none rounded-pill border border-line-default bg-chrome [background-image:var(--glass-sheen)] shadow-control px-2 text-xs text-ink cursor-pointer transition-colors hover:border-line-danger hover:bg-danger-surface hover:text-danger [&>svg]:size-3.5 max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11";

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

export const ChatWorkingBubble = (props: {
  label: string;
  ariaLabel?: string | undefined;
  steps?: readonly string[] | undefined;
}) => {
  const hasSteps = () => (props.steps?.length ?? 0) > 0;
  return (
    <div
      class="agent-message assistant is-working-bubble mt-2 first:mt-0 flex min-h-7 w-full flex-col self-start px-1 py-0.5 text-sm select-none"
      role="status"
      aria-label={props.ariaLabel}
      aria-busy="true"
    >
      <Show
        when={hasSteps()}
        fallback={
          <span class="chat-working-label text-shimmer inline-flex items-center gap-1.5 font-medium">
            {props.label}
          </span>
        }
      >
        <Collapsible class="group/thinking min-w-0">
          <CollapsibleTrigger class="inline-flex min-h-6 cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-1 py-0.5 text-left text-xs font-medium text-ink-muted hover:bg-row-hover hover:text-ink [&_svg]:size-3 [&_svg]:flex-none [&_svg]:-rotate-90 [&_svg]:transition-transform group-data-[open]/thinking:[&_svg]:rotate-0">
            <Icon name="chevron" />
            <span class="chat-working-label text-shimmer font-medium">{props.label}</span>
          </CollapsibleTrigger>
          <CollapsiblePanel class="mt-1 ml-3.5 border-l border-line-subtle pl-2.5">
            <ul class="m-0 grid list-none gap-1 p-0">
              <For
                each={(props.steps ?? []).map((text, idx) => ({ key: `${idx}:${text}`, text }))}
                keyed={(item) => item.key}
              >
                {(step, i) => (
                  <li class="flex items-center gap-1.5 font-mono text-xs text-ink-muted">
                    <span
                      class={[
                        "size-1.5 flex-none rounded-full",
                        i() === (props.steps?.length ?? 1) - 1
                          ? "bg-river-deep animate-pulse motion-reduce:animate-none"
                          : "bg-success",
                      ]}
                      aria-hidden="true"
                    />
                    <span class="min-w-0 truncate">{step().text}</span>
                  </li>
                )}
              </For>
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      </Show>
    </div>
  );
};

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
  scrollSignal?: Accessor<number> | undefined;
  ariaLive?: "polite" | "off" | undefined;
  class?: string | undefined;
  children: JSX.Element;
}) {
  const [atBottom, setAtBottom] = createSignal(() => {
    void props.resetKey;
    return true;
  });
  const [unseen, setUnseen] = createSignal(() => {
    void props.resetKey;
    return false;
  });
  let scroller:
    | { scrollToBottom: (behavior?: ScrollBehavior) => void; dispose: () => void }
    | undefined;
  onCleanup(() => {
    scroller?.dispose();
    scroller = undefined;
  });
  createChangeEffect(
    () => props.scrollSignal?.() ?? 0,
    (sig) => {
      if (sig > 0) scroller?.scrollToBottom("smooth");
    },
    { defer: true },
  );
  return (
    <div class="relative flex min-h-0 flex-1 flex-col">
      <Show when={props.resetKey || "default"} keyed>
        {(_k) => (
          <div
            class={[
              "agent-messages conversation-history flex min-h-0 flex-1 flex-col gap-1 overflow-auto overflow-x-hidden overscroll-y-contain pt-3 px-3.5 pb-4 [scrollbar-gutter:stable] [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent]",
              props.class,
            ]}
            aria-live={props.ariaLive}
            ref={(el) => {
              scroller?.dispose();
              el.style.setProperty("overflow-anchor", "none");
              const THRESHOLD = 36;
              let following = true;
              let touchStartY = 0;
              let lastTop = 0;
              let lastHeight = 0;
              let programmatic = false;
              let rafID: number | undefined;
              const distance = () => el.scrollHeight - el.clientHeight - el.scrollTop;
              const syncState = () => {
                const nearBottom = distance() <= THRESHOLD;
                if (nearBottom) {
                  following = true;
                  setUnseen(false);
                }
                setAtBottom(following || nearBottom);
              };
              const stickToEnd = (behavior: ScrollBehavior = "instant") => {
                const top = Math.max(0, el.scrollHeight - el.clientHeight);
                programmatic = true;
                if (behavior === "smooth") el.scrollTo({ top, behavior });
                else el.scrollTop = top;
                lastTop = el.scrollTop;
                lastHeight = el.scrollHeight;
                setAtBottom(true);
                setUnseen(false);
                queueMicrotask(() => {
                  programmatic = false;
                });
              };
              const scheduleFollow = () => {
                if (rafID !== undefined) return;
                rafID = requestAnimationFrame(() => {
                  rafID = undefined;
                  if (following) stickToEnd("instant");
                  else if (distance() > THRESHOLD) {
                    setAtBottom(false);
                    setUnseen(true);
                  }
                  lastHeight = el.scrollHeight;
                });
              };
              const onWheel = (e: WheelEvent) => {
                if (e.deltaY < 0 && el.scrollHeight > el.clientHeight) {
                  following = false;
                  syncState();
                }
              };
              const onTouchStart = (e: TouchEvent) => {
                touchStartY = e.touches[0]?.clientY ?? 0;
              };
              const onTouchMove = (e: TouchEvent) => {
                const y = e.touches[0]?.clientY ?? touchStartY;
                if (y > touchStartY + 6 && el.scrollHeight > el.clientHeight) {
                  following = false;
                  syncState();
                }
              };
              const onKeyDown = (e: KeyboardEvent) => {
                if (
                  ["ArrowUp", "PageUp", "Home"].includes(e.key) &&
                  el.scrollHeight > el.clientHeight
                ) {
                  following = false;
                  syncState();
                }
              };
              const onScroll = () => {
                const curTop = el.scrollTop;
                const shrank = el.scrollHeight < lastHeight;
                if (!programmatic && !shrank && curTop < lastTop - 2 && distance() > THRESHOLD)
                  following = false;
                lastTop = curTop;
                lastHeight = el.scrollHeight;
                syncState();
              };
              const ro = new ResizeObserver(scheduleFollow);
              ro.observe(el);
              const inner = el.firstElementChild;
              if (inner) ro.observe(inner);
              el.addEventListener("wheel", onWheel, { passive: true });
              el.addEventListener("touchstart", onTouchStart, { passive: true });
              el.addEventListener("touchmove", onTouchMove, { passive: true });
              el.addEventListener("keydown", onKeyDown);
              el.addEventListener("scroll", onScroll, { passive: true });
              stickToEnd("instant");
              scroller = {
                scrollToBottom(behavior: ScrollBehavior = "smooth") {
                  following = true;
                  stickToEnd(behavior);
                },
                dispose() {
                  if (rafID !== undefined) cancelAnimationFrame(rafID);
                  ro.disconnect();
                  el.removeEventListener("wheel", onWheel);
                  el.removeEventListener("touchstart", onTouchStart);
                  el.removeEventListener("touchmove", onTouchMove);
                  el.removeEventListener("keydown", onKeyDown);
                  el.removeEventListener("scroll", onScroll);
                },
              };
            }}
          >
            <div class="flex min-w-0 flex-1 flex-col gap-1">{props.children}</div>
          </div>
        )}
      </Show>
      <Show when={!atBottom()}>
        <button
          type="button"
          class="chat-scroll-bottom-fab glass-lift absolute right-3 bottom-3 z-[3] inline-flex items-center justify-center gap-1.5 min-w-8 h-8 max-[760px]:min-w-11 max-[760px]:h-11 pointer-coarse:min-w-11 pointer-coarse:h-11 px-2.5 rounded-pill border border-glass-border-strong bg-popover [backdrop-filter:var(--backdrop-chrome)] text-xs font-medium text-ink shadow-control cursor-pointer hover:border-line-accent hover:bg-chrome-hover"
          aria-label={t("desktop.scrollToBottomAria")}
          onClick={() => scroller?.scrollToBottom("smooth")}
        >
          <Show when={unseen()}>
            <span class="size-1.5 rounded-full bg-river-deep" aria-hidden="true" />
          </Show>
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
