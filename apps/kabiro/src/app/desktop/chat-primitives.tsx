import type { JSX } from "@solidjs/web";
import { type Accessor, createSignal, For, onCleanup, Show, useContext } from "solid-js";
import type { TicketDeliverySummary } from "../../coding/delivery/contracts";
import { insertDictatedText } from "../../integrations/voice/voice-input";
import { attachmentText, replaceAttachmentText } from "../../planning/attachments/composer";
import { TextareaAttachments } from "../../planning/attachments/ui";
import { createChangeEffect } from "../../shared/change-effect";
import { t } from "../i18n/client";
import { Button } from "../ui/button";
import { notify } from "../ui/toast";
import {
  BUBBLE_CARD_SURFACE,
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

export const changeStatusLabel = (
  c: Pick<TicketDeliverySummary, "state" | "deliveryState" | "buildTurnState">,
) =>
  t(
    c.deliveryState === "verifying"
      ? "desktop.verifyingBranch"
      : c.state === "delivering" || c.state === "queued"
        ? "desktop.deliveringChanges"
        : "desktop.codingAgentWorking",
  );

export const ChatWorkingBubble = (p: {
  label: string;
  ariaLabel?: string | undefined;
  steps?: readonly string[] | undefined;
}) => (
  <div
    class={`agent-message assistant is-working-bubble mt-2.5 first:mt-0 flex min-h-8 w-fit max-w-[92%] shrink-0 flex-col self-start border-glass-border-strong px-3.5 py-2 text-sm select-none animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none ${BUBBLE_CARD_SURFACE}`}
    role="status"
    data-ai-working="true"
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
    let programTimer: ReturnType<typeof setTimeout> | undefined;
    let programFrame: number | undefined;
    let programTarget: number | undefined;
    let programMode: ScrollBehavior | undefined;
    const finishProgram = () => {
      prog = false;
      programTarget = undefined;
      programMode = undefined;
      clearTimeout(programTimer);
      if (programFrame !== undefined) cancelAnimationFrame(programFrame);
      programFrame = undefined;
    };
    const sync = (distance: number) => {
      const near = distance <= THRESHOLD;
      if (near) {
        following = true;
        setUnseen(false);
      }
      setAtBottom(following || near);
    };
    const stick = (
      behavior: ScrollBehavior = "instant",
      height = el.scrollHeight,
      client = el.clientHeight,
    ) => {
      const top = Math.max(0, height - client);
      finishProgram();
      prog = true;
      programTarget = top;
      programMode = behavior;
      if (behavior === "smooth") el.scrollTo({ top, behavior });
      else el.scrollTop = top;
      [lastTop, lastH] = [top, height];
      setAtBottom(true);
      setUnseen(false);
      // Instant scroll events land on the next frame; smooth scrolling may span many frames.
      if (behavior === "instant") {
        programFrame = requestAnimationFrame(finishProgram);
      } else {
        programTimer = setTimeout(finishProgram, 2_000);
      }
    };
    const breakFollow = () => {
      const height = el.scrollHeight,
        client = el.clientHeight,
        top = el.scrollTop;
      if (height <= client) return;
      finishProgram();
      following = false;
      sync(height - client - top);
    };
    const ro = new ResizeObserver(() => {
      if (raf !== undefined) return;
      raf = requestAnimationFrame(() => {
        raf = undefined;
        const height = el.scrollHeight,
          client = el.clientHeight,
          top = el.scrollTop;
        if (following) stick("instant", height, client);
        else if (height - client - top > THRESHOLD) {
          setAtBottom(false);
          setUnseen(true);
        }
        lastH = height;
      });
    });
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    const passive = { passive: true, signal: ac.signal };
    el.addEventListener(
      "chat-prepend",
      () => {
        finishProgram();
        following = false;
        setAtBottom(false);
      },
      { signal: ac.signal },
    );
    el.addEventListener("wheel", (e) => e.deltaY < 0 && breakFollow(), passive);
    el.addEventListener(
      "pointerdown",
      (e) => {
        if (e.target === el && (e.offsetX >= el.clientWidth || e.offsetX < 0)) breakFollow();
      },
      passive,
    );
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
        const curTop = el.scrollTop,
          height = el.scrollHeight,
          client = el.clientHeight;
        const distance = height - client - curTop;
        const matchesProgram =
          prog &&
          (programMode === "instant"
            ? programTarget !== undefined && Math.abs(curTop - programTarget) <= 2
            : curTop >= lastTop - 2);
        if (!matchesProgram && height >= lastH && curTop < lastTop - 2 && distance > THRESHOLD) {
          finishProgram();
          following = false;
        }
        [lastTop, lastH] = [curTop, height];
        sync(distance);
        if (prog && Math.abs(distance) <= 1 && programFrame === undefined)
          programFrame = requestAnimationFrame(finishProgram);
      },
      passive,
    );
    el.addEventListener("scrollend", finishProgram, passive);
    stick("instant");
    scroller = {
      toBottom(behavior = "smooth") {
        following = true;
        stick(behavior);
      },
      dispose() {
        finishProgram();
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
              "agent-messages conversation-history flex min-h-0 flex-1 flex-col gap-1 overflow-auto overflow-x-hidden overscroll-y-contain pt-3 px-3.5 pb-4 [scrollbar-gutter:stable]",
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

export function LoadOlderMessages(p: {
  hasMore?: boolean | undefined;
  onLoad: () => Promise<unknown>;
}) {
  const [busy, setBusy] = createSignal(false);
  return (
    <Show when={p.hasMore}>
      <Button
        variant="ghost"
        size="xs"
        class="min-h-0 self-center text-ink-muted"
        disabled={busy()}
        onClick={async (event) => {
          const viewport = event.currentTarget.closest<HTMLElement>(".conversation-history");
          const height = viewport?.scrollHeight ?? 0;
          const top = viewport?.scrollTop ?? 0;
          viewport?.dispatchEvent(new Event("chat-prepend"));
          setBusy(true);
          try {
            await p.onLoad();
            requestAnimationFrame(() => {
              if (viewport?.isConnected) viewport.scrollTop = top + viewport.scrollHeight - height;
            });
          } catch (cause) {
            notify.error(
              cause instanceof Error
                ? cause.message
                : t("desktop.errConversationUpdatesUnavailable"),
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        {t("desktop.loadOlderMessages")}
      </Button>
    </Show>
  );
}

export function ChatInput(p: {
  name?: string | undefined;
  class?: string | undefined;
  replaceClass?: boolean | undefined;
  ariaLabel: string;
  ariaControls?: string | undefined;
  ariaExpanded?: boolean | undefined;
  ariaActiveDescendant?: string | undefined;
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
  let resizeRaf: number | undefined;
  const scheduleResize = () => {
    const el = textareaEl();
    if (p.autoResize === false || !el || resizeRaf !== undefined) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = undefined;
      if (el.isConnected) resizeComposer(el);
    });
  };
  onCleanup(() => {
    if (resizeRaf !== undefined) cancelAnimationFrame(resizeRaf);
  });
  createChangeEffect(displayValue, scheduleResize);

  const field = (
    <Textarea
      rows={1}
      name={p.name ?? "message"}
      class={p.replaceClass ? (p.class ?? "") : joinClass(COMPOSER_TEXTAREA_CLASS, p.class)}
      aria-label={p.ariaLabel}
      aria-controls={p.ariaControls}
      aria-expanded={p.ariaExpanded !== undefined ? (p.ariaExpanded ? "true" : "false") : undefined}
      aria-activedescendant={p.ariaActiveDescendant}
      placeholder={p.placeholder}
      disabled={p.disabled}
      value={displayValue()}
      onKeyDown={(e) => (p.onKeyDown ? p.onKeyDown(e) : composerKeyDown(e))}
      onValueChange={(next) => {
        const el = textareaEl();
        p.onValueChange(withAttachments() && el ? replaceAttachmentText(p.value, el) : next);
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
