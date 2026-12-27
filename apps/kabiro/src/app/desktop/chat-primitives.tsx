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

const draftListeners = new Set<(clearedScope?: string) => void>();
export function clearDraftText(scopeKey: string) {
  removeSessionText(`chat-draft:${scopeKey}`);
  for (const notify of draftListeners) notify(scopeKey);
}
export function useDraftText(scopeKey: Accessor<string>) {
  const [rev, setRev] = createSignal(0);
  const [fallback, setFallback] = createSignal<Record<string, string>>({});
  const dropFallback = (k: string) =>
    setFallback((prev) => {
      if (!(k in prev)) return prev;
      const { [k]: _, ...rest } = prev;
      return rest;
    });
  const bump = (clearedScope?: string) => {
    if (clearedScope) dropFallback(clearedScope);
    setRev((n) => n + 1);
  };
  draftListeners.add(bump);
  onCleanup(() => draftListeners.delete(bump));
  return [
    () => {
      rev();
      const k = scopeKey();
      return readSessionText(`chat-draft:${k}`) ?? fallback()[k] ?? "";
    },
    (next: string) => {
      const k = untrack(scopeKey);
      if (next) {
        writeSessionText(`chat-draft:${k}`, next);
        setFallback((prev) => ({ ...prev, [k]: next }));
      } else {
        removeSessionText(`chat-draft:${k}`);
        dropFallback(k);
      }
      bump();
    },
  ] as const;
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

export const ChatWorkingBubble = (p: {
  label: string;
  ariaLabel?: string | undefined;
  steps?: readonly string[] | undefined;
}) => (
  <div
    class="agent-message assistant is-working-bubble mt-2 first:mt-0 flex min-h-7 w-full flex-col self-start px-1 py-0.5 text-sm select-none"
    role="status"
    aria-label={p.ariaLabel}
    aria-busy="true"
  >
    <Show
      when={(p.steps?.length ?? 0) > 0}
      fallback={
        <span class="chat-working-label text-shimmer inline-flex items-center gap-1.5 font-medium">
          {p.label}
        </span>
      }
    >
      <Collapsible class="group/thinking min-w-0">
        <CollapsibleTrigger class="inline-flex min-h-6 cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-1 py-0.5 text-left text-xs font-medium text-ink-muted hover:bg-row-hover hover:text-ink [&_svg]:size-3 [&_svg]:flex-none [&_svg]:-rotate-90 [&_svg]:transition-transform group-data-[open]/thinking:[&_svg]:rotate-0">
          <Icon name="chevron" />
          <span class="chat-working-label text-shimmer font-medium">{p.label}</span>
        </CollapsibleTrigger>
        <CollapsiblePanel class="mt-1 ml-3.5 border-l border-line-subtle pl-2.5">
          <ul class="m-0 grid list-none gap-1 p-0">
            <For
              each={(p.steps ?? []).map((text, idx) => ({ key: `${idx}:${text}`, text }))}
              keyed={(item) => item.key}
            >
              {(step, i) => (
                <li class="flex items-center gap-1.5 font-mono text-xs text-ink-muted">
                  <span
                    class={[
                      "size-1.5 flex-none rounded-full",
                      i() === (p.steps?.length ?? 1) - 1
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

export const ChatEmptyState = (p: {
  icon?: IconName | undefined;
  title?: string | undefined;
  body: string;
}) => (
  <div class="agent-empty compact my-auto flex-1 flex! flex-col! items-center! justify-center! gap-2 py-6 px-4 text-center">
    {p.icon && (
      <IconBox name={p.icon} class="size-9 rounded-pill bg-accent text-river-deep [&_svg]:size-4" />
    )}
    {p.title && <h3 class="m-0 text-sm font-semibold text-ink">{p.title}</h3>}
    <p class="m-0 max-w-[34ch] text-xs leading-relaxed text-ink-muted">{p.body}</p>
  </div>
);

export function ChatScrollViewport(p: {
  resetKey: string;
  scrollSignal?: Accessor<number> | undefined;
  ariaLive?: "polite" | "off" | undefined;
  class?: string | undefined;
  children: JSX.Element;
}) {
  const [atBottom, setAtBottom] = createSignal(() => {
    void p.resetKey;
    return true;
  });
  const [unseen, setUnseen] = createSignal(() => {
    void p.resetKey;
    return false;
  });
  let scroller: { toBottom: (b?: ScrollBehavior) => void; dispose: () => void } | undefined;
  onCleanup(() => {
    scroller?.dispose();
    scroller = undefined;
  });
  createChangeEffect(
    () => p.scrollSignal?.() ?? 0,
    (sig) => sig > 0 && scroller?.toBottom("smooth"),
    { defer: true },
  );

  const attachScroller = (el: HTMLDivElement) => {
    scroller?.dispose();
    el.style.setProperty("overflow-anchor", "none");
    const [ac, THRESHOLD] = [new AbortController(), 36];
    let [following, touchY, lastTop, lastH, prog, raf] = [
      true,
      0,
      0,
      0,
      false,
      undefined as number | undefined,
    ];
    const dist = () => el.scrollHeight - el.clientHeight - el.scrollTop;
    const sync = () => {
      const near = dist() <= THRESHOLD;
      if (near) {
        following = true;
        setUnseen(false);
      }
      setAtBottom(following || near);
    };
    const stick = (behavior: ScrollBehavior = "instant") => {
      const top = Math.max(0, el.scrollHeight - el.clientHeight);
      prog = true;
      if (behavior === "smooth") el.scrollTo({ top, behavior });
      else el.scrollTop = top;
      [lastTop, lastH] = [el.scrollTop, el.scrollHeight];
      setAtBottom(true);
      setUnseen(false);
      queueMicrotask(() => {
        prog = false;
      });
    };
    const breakFollow = () => {
      if (el.scrollHeight <= el.clientHeight) return;
      following = false;
      sync();
    };
    const ro = new ResizeObserver(() => {
      if (raf !== undefined) return;
      raf = requestAnimationFrame(() => {
        raf = undefined;
        if (following) stick("instant");
        else if (dist() > THRESHOLD) {
          setAtBottom(false);
          setUnseen(true);
        }
        lastH = el.scrollHeight;
      });
    });
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    const passive = { passive: true, signal: ac.signal };
    el.addEventListener("wheel", (e) => e.deltaY < 0 && breakFollow(), passive);
    el.addEventListener(
      "touchstart",
      (e) => {
        touchY = e.touches[0]?.clientY ?? 0;
      },
      passive,
    );
    el.addEventListener(
      "touchmove",
      (e) => (e.touches[0]?.clientY ?? touchY) > touchY + 6 && breakFollow(),
      passive,
    );
    el.addEventListener(
      "keydown",
      (e) => ["ArrowUp", "PageUp", "Home"].includes(e.key) && breakFollow(),
      { signal: ac.signal },
    );
    el.addEventListener(
      "scroll",
      () => {
        const curTop = el.scrollTop;
        if (!prog && el.scrollHeight >= lastH && curTop < lastTop - 2 && dist() > THRESHOLD)
          following = false;
        [lastTop, lastH] = [curTop, el.scrollHeight];
        sync();
      },
      passive,
    );
    stick("instant");
    scroller = {
      toBottom(behavior = "smooth") {
        following = true;
        stick(behavior);
      },
      dispose() {
        if (raf !== undefined) cancelAnimationFrame(raf);
        ro.disconnect();
        ac.abort();
      },
    };
  };

  return (
    <div class="relative flex min-h-0 flex-1 flex-col">
      <Show when={p.resetKey || "default"} keyed>
        {(_k) => (
          <div
            class={[
              "agent-messages conversation-history flex min-h-0 flex-1 flex-col gap-1 overflow-auto overflow-x-hidden overscroll-y-contain pt-3 px-3.5 pb-4 [scrollbar-gutter:stable] [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent]",
              p.class,
            ]}
            aria-live={p.ariaLive}
            ref={attachScroller}
          >
            <div class="flex min-w-0 flex-1 flex-col gap-1">{p.children}</div>
          </div>
        )}
      </Show>
      {!atBottom() && (
        <button
          type="button"
          class="chat-scroll-bottom-fab glass-lift absolute right-3 bottom-3 z-[3] inline-flex items-center justify-center gap-1.5 min-w-8 h-8 max-[760px]:min-w-11 max-[760px]:h-11 pointer-coarse:min-w-11 pointer-coarse:h-11 px-2.5 rounded-pill border border-glass-border-strong bg-popover [backdrop-filter:var(--backdrop-chrome)] text-xs font-medium text-ink shadow-control cursor-pointer hover:border-line-accent hover:bg-chrome-hover"
          aria-label={t("desktop.scrollToBottomAria")}
          onClick={() => scroller?.toBottom("smooth")}
        >
          {unseen() && <span class="size-1.5 rounded-full bg-river-deep" aria-hidden="true" />}
          <IconBox name="arrow-left" class="text-ink-muted [&_svg]:size-3.5 [&_svg]:-rotate-90" />
        </button>
      )}
    </div>
  );
}

export function ChatInput(p: {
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
  const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | undefined>();
  const bindMentions = useContext(MentionContext);
  createChangeEffect(
    () => [textareaEl(), p.mentions !== false] as const,
    ([el, enabled]) =>
      el && enabled && bindMentions ? bindMentions(el, { sharedTicketOnly: true }) : undefined,
  );
  const withAttachments = () => Boolean(p.attachments);
  const displayValue = () => (withAttachments() ? attachmentText(p.value, textareaEl()) : p.value);
  createChangeEffect(displayValue, () => {
    const el = textareaEl();
    if (p.autoResize !== false && el) resizeComposer(el);
  });

  const field = (
    <Textarea
      rows={1}
      name={p.name ?? "message"}
      class={p.replaceClass ? (p.class ?? "") : joinClass(COMPOSER_TEXTAREA_CLASS, p.class)}
      aria-label={p.ariaLabel}
      placeholder={p.placeholder}
      disabled={p.disabled}
      value={displayValue()}
      onKeyDown={(e) => (p.onKeyDown ? p.onKeyDown(e) : composerKeyDown(e))}
      onValueChange={(next) => {
        const el = textareaEl();
        p.onValueChange(withAttachments() && el ? replaceAttachmentText(p.value, el) : next);
        if (p.autoResize !== false && el) resizeComposer(el);
      }}
      ref={(el) => {
        setTextareaEl(el);
        if (withAttachments() && p.value) attachmentText(p.value, el);
        p.ref?.(el);
      }}
    />
  );

  return (
    <Show when={p.attachments} fallback={field}>
      {(att) => (
        <TextareaAttachments
          disabled={Boolean(p.disabled)}
          scopeKey={att().scopeKey}
          privacy={att().privacy ?? "send"}
          content={p.value}
          onContentChange={p.onValueChange}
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

export function applyDraftFocus(
  el: HTMLTextAreaElement | undefined,
  text: string,
  setDraft: (value: string) => void,
) {
  setDraft(text);
  if (!el) return;
  setTextareaValue(el, text, { moveCaretToEnd: true });
  el.focus({ preventScroll: true });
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
