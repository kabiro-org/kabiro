import { createSignal, onCleanup, untrack } from "solid-js";
import { createChangeEffect } from "../../shared/change-effect";

export type FeedbackState = "idle" | "pending" | "success" | "error";
export type SaveFeedbackState = "idle" | "dirty" | "saving" | "saved" | "error";

export const feedbackAcknowledgementMs = 2_400;

/** Keeps an overlay mounted briefly while its settle/fade transition finishes. */
export function createSettledMount(active: () => boolean, exitMs = 140) {
  const [mounted, setMounted] = createSignal(untrack(active));
  createChangeEffect(active, (isActive) => {
    if (isActive) {
      setMounted(true);
      return;
    }
    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timer = setTimeout(() => setMounted(false), reducedMotion ? 1 : exitMs);
    return () => clearTimeout(timer);
  });
  return mounted;
}

export function joinClass(base: string, extra: unknown) {
  return typeof extra === "string" && extra.trim() ? `${base} ${extra}` : base;
}

export function mergePartClass<State>(
  base: string,
  extra: unknown,
): string | ((state: State) => string) {
  return typeof extra === "function"
    ? (state) => joinClass(base, (extra as (s: State) => unknown)(state))
    : joinClass(base, extra);
}

// Clipboard requests cannot be cancelled. Scope and request identity fence their UI results.
export function createClipboardFeedback(scope: () => unknown) {
  let request = 0;
  let busy = false;
  let disposed = false;
  let lastScope = untrack(scope);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const [state, setState] = createSignal<FeedbackState>(() => {
    scope();
    return "idle" as const;
  });
  onCleanup(() => {
    disposed = true;
    request += 1;
    clearTimeout(timer);
  });
  return {
    state,
    async copy(text: string) {
      const identity = untrack(scope);
      if (identity !== lastScope) {
        lastScope = identity;
        busy = false;
        clearTimeout(timer);
      }
      if (busy || disposed) return;
      const current = ++request;
      const active = () => !disposed && request === current && untrack(scope) === identity;
      busy = true;
      clearTimeout(timer);
      setState("pending");
      try {
        await navigator.clipboard.writeText(text);
        if (!active()) return;
        setState("success");
        timer = setTimeout(() => {
          if (active()) setState("idle");
        }, feedbackAcknowledgementMs);
      } catch {
        if (active()) setState("error");
      } finally {
        if (request === current) busy = false;
      }
    },
  };
}

// Markdown code controls are generated HTML, so they use the same feedback through this adapter.
export function setCopyButtonState(button: HTMLButtonElement, state: FeedbackState) {
  button.dataset["feedback"] = state;
  button.setAttribute("aria-busy", String(state === "pending"));
  const label = button.querySelector("[data-copy-label]");
  if (label) {
    label.textContent = {
      idle: "Copy",
      pending: "Copying…",
      success: "Copied",
      error: "Copy failed",
    }[state];
  }
}

export type TooltipSpeed = "normal" | "quick";

interface TooltipTimingConfig {
  readonly normalDelayMs: number;
  readonly quickDelayMs: number;
  readonly warmupWindowMs: number;
  readonly exitGraceMs: number;
}

export const defaultTooltipTiming: TooltipTimingConfig = {
  normalDelayMs: 520,
  quickDelayMs: 160,
  warmupWindowMs: 450,
  exitGraceMs: 85,
};

export interface TooltipWarmupState {
  readonly active: boolean;
  readonly lastHiddenAt: number;
}

/**
 * Linear-style intent-aware tooltip delay:
 * - First hover on everyday chrome waits calmly (`normalDelayMs`) so fast clicks aren't distracted.
 * - Status / unfamiliar icons use `quickDelayMs` to answer "what is this?" immediately.
 * - Once one tooltip is visible (or within `warmupWindowMs` of leaving one), moving to another
 *   control displays its tooltip instantaneously (0ms) because the user's intent is inspecting options.
 */
export function resolveTooltipDelay(
  state: TooltipWarmupState,
  speed: TooltipSpeed,
  now: number,
  config: TooltipTimingConfig = defaultTooltipTiming,
): number {
  if (state.active) return 0;
  if (state.lastHiddenAt > 0 && now - state.lastHiddenAt <= config.warmupWindowMs) return 0;
  return speed === "quick" ? config.quickDelayMs : config.normalDelayMs;
}

interface TooltipRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

interface TooltipPlacement {
  readonly left: number;
  readonly top: number;
  readonly side: "bottom" | "top";
}

export type TooltipAnchorMode = "edge" | "pointer";

export function computeTooltipPlacement(
  anchor: TooltipRect,
  tooltip: { width: number; height: number },
  viewport: { width: number; height: number },
  gap = 8,
  edgePad = 8,
  options?: {
    anchorMode?: TooltipAnchorMode | undefined;
    pointerY?: number | undefined;
  },
): TooltipPlacement {
  const centeredLeft = anchor.left + anchor.width / 2 - tooltip.width / 2;
  const left = Math.max(edgePad, Math.min(centeredLeft, viewport.width - tooltip.width - edgePad));
  if (options?.anchorMode === "pointer") {
    const pointerGap = 14;
    const minTop = Math.max(edgePad, anchor.top + edgePad);
    const maxTop = Math.max(
      minTop,
      Math.min(
        viewport.height - tooltip.height - edgePad,
        anchor.bottom - tooltip.height - edgePad,
      ),
    );
    const refY = options.pointerY ?? anchor.top + anchor.height / 2;
    const aboveTop = refY - pointerGap - tooltip.height;
    const preferBottom = aboveTop < minTop;
    const side: "bottom" | "top" = preferBottom ? "bottom" : "top";
    const rawTop = preferBottom ? refY + pointerGap + 4 : aboveTop;
    const top = Math.max(edgePad, Math.min(rawTop, maxTop));
    return { left: Math.round(left), top: Math.round(top), side };
  }
  const preferTop = anchor.bottom + gap + tooltip.height + edgePad > viewport.height;
  const side: "bottom" | "top" =
    preferTop && anchor.top - gap - tooltip.height >= edgePad ? "top" : "bottom";
  const rawTop = side === "top" ? anchor.top - gap - tooltip.height : anchor.bottom + gap;
  const top = Math.max(edgePad, Math.min(rawTop, viewport.height - tooltip.height - edgePad));
  return { left: Math.round(left), top: Math.round(top), side };
}

export interface InboxToastCandidate {
  readonly id: string;
  readonly eventId: string;
  readonly projectId?: string | undefined;
  readonly ticketId: string | null;
  readonly ticketTitle: string;
  readonly title: string;
  readonly preview: string;
  readonly target: "ticket" | "conversation" | "coding" | "review" | "inputs";
}

/**
 * Pure selector that returns newly arrived inbox items eligible for toast alerts
 * while skipping items seen at baseline or already focused in an open chat thread.
 */
export function selectNewInboxNotifications<T extends InboxToastCandidate>(
  items: readonly T[],
  seenKeys: ReadonlySet<string>,
  activeFocus: {
    readonly chatOpen: boolean;
    readonly assistantTicketID: string | undefined;
    readonly selectedProjectID?: string | undefined;
    readonly chatTargetKind?: "orchestrator" | "ticket" | "coding" | undefined;
  },
): T[] {
  const fresh: T[] = [];
  for (const item of items) {
    const key = `${item.id}:${item.eventId}`;
    if (seenKeys.has(key)) continue;
    const sameProject =
      !activeFocus.selectedProjectID ||
      !item.projectId ||
      item.projectId === activeFocus.selectedProjectID;
    const viewingOrchestrator =
      activeFocus.chatTargetKind === undefined || activeFocus.chatTargetKind === "orchestrator";
    const viewingExactThread =
      activeFocus.chatOpen &&
      sameProject &&
      ((item.ticketId !== null && item.ticketId === activeFocus.assistantTicketID) ||
        (item.ticketId === null &&
          viewingOrchestrator &&
          activeFocus.assistantTicketID === undefined &&
          item.target === "conversation"));
    if (viewingExactThread) continue;
    fresh.push(item);
  }
  return fresh;
}

const COMPOSER_LAYOUT_CLASSES = [
  "grid min-w-0 min-h-0 grid-cols-[minmax(0,1fr)_auto]",
  "[grid-template-areas:'files_files'_'message_message'_'options_options'_'attachments_send']",
  "[&:not(:has(textarea))]:[grid-template-areas:'options_send']",
  "gap-y-0 gap-x-2 mt-0 py-2 px-3 border-0 rounded-xs text-ink-muted bg-transparent text-sm",
].join(" ");

const COMPOSER_AREA_CLASSES = [
  "[&>.attachment-composer]:contents [&_.attachment-insert]:contents [&>.agent-compose-toolbar]:contents",
  "[&_.attachment-files]:[grid-area:files] [&_.attachment-files]:mb-1.5",
  "[&_.attachment-text-entry]:[grid-area:message] [&_.attachment-text-entry]:mb-1",
  "[&>textarea]:[grid-area:message] [&>textarea]:mb-1",
  "[&_.attachment-toolbar]:[grid-area:attachments] [&_.attachment-toolbar]:flex-nowrap",
  "[&_.attachment-count]:flex-1 [&_.attachment-count]:min-w-0 [&_.attachment-help]:ms-auto",
].join(" ");

const COMPOSER_ATTACHMENT_CLASSES = [
  "[&_.attachment-file]:rounded-xs [&_.attachment-add_svg]:size-[14px]",
  "[&_.attachment-add:hover:not(:disabled)]:bg-accent",
  "[&_.attachment-help>summary]:rounded-xs max-[760px]:[&_.attachment-help>summary]:size-11 pointer-coarse:[&_.attachment-help>summary]:size-11",
  "[&_.attachment-insert>button]:col-span-full [&_.attachment-insert>button]:mt-2",
  "[&_.attachment-insert>.inline-error]:col-span-full [&_.attachment-insert>.inline-error]:mt-2",
  "[&_.attachment-insert>.attachment-transfer-list]:col-span-full [&_.attachment-insert>.attachment-transfer-list]:mt-2",
  "[&_.attachment-strip_.attachment-pending-list]:p-0.5",
  "[&_.attachment-insert-strip_.attachment-add]:size-8 [&_.attachment-insert-strip_.attachment-add]:min-w-8 [&_.attachment-insert-strip_.attachment-add]:min-h-8 [&_.attachment-insert-strip_.attachment-add]:p-0 [&_.attachment-insert-strip_.attachment-add]:rounded-xs [&_.attachment-insert-strip_.attachment-add]:border-transparent [&_.attachment-insert-strip_.attachment-add]:bg-transparent",
  "max-[760px]:[&_.attachment-insert-strip_.attachment-add]:min-w-11 max-[760px]:[&_.attachment-insert-strip_.attachment-add]:min-h-11",
  "pointer-coarse:[&_.attachment-insert-strip_.attachment-add]:min-w-11 pointer-coarse:[&_.attachment-insert-strip_.attachment-add]:min-h-11",
].join(" ");

export const COMPOSER_FORM_CLASS = [
  COMPOSER_LAYOUT_CLASSES,
  COMPOSER_AREA_CLASSES,
  COMPOSER_ATTACHMENT_CLASSES,
].join(" ");

export const COMPOSER_TEXTAREA_CLASS = [
  "w-full min-h-[1.5rem] max-h-[var(--agent-composer-max-height)] py-0.5 px-0 overflow-y-auto resize-none",
  "border-0 rounded-none outline-0 text-ink bg-transparent shadow-none font-[inherit] leading-[var(--leading-body)]",
  "caret-focus placeholder:text-ink-muted placeholder:opacity-100",
  "max-[760px]:min-h-11 max-[760px]:text-lg pointer-coarse:min-h-11 pointer-coarse:text-lg",
].join(" ");

export const COMPOSER_PRIMARY_BUTTON_CLASS = [
  "agent-control primary inline-flex items-center justify-center gap-1.5 min-w-[var(--control-height)] h-[var(--control-height)] px-2",
  "border border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] rounded-pill text-ink-inverse bg-river-deep",
  "[background-image:var(--material-primary-sheen)] shadow-primary text-xs",
  "transition-[background,transform,opacity] duration-[var(--duration-fast)] ease-standard",
  "hover:not-disabled:bg-river-deep hover:not-disabled:[background-image:var(--material-primary-sheen-hover)]",
  "active:not-disabled:scale-[0.96] motion-reduce:active:not-disabled:transform-none disabled:opacity-45",
  "[&>svg]:size-[var(--control-icon-size)] max-[760px]:min-w-11 max-[760px]:h-11 pointer-coarse:min-w-11 pointer-coarse:h-11",
].join(" ");

export const COMPOSER_INPUT_SHELL_BASE_CLASS = [
  "agent-input-shell pointer-events-auto flex flex-col shrink-0",
  "border border-glass-border-strong rounded-md bg-chrome [background-image:var(--glass-sheen)] shadow-float [backdrop-filter:var(--backdrop-popover)]",
  "transition-[border-color,background-color,box-shadow] duration-[var(--duration-fast)] ease-standard",
  "has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-focus has-[textarea:focus-visible]:outline-offset-0",
  "has-[textarea:focus-visible]:border-line-accent has-[textarea:focus-visible]:bg-chrome-hover has-[textarea:focus-visible]:[box-shadow:var(--shadow-float),var(--shadow-selection-ring)]",
].join(" ");

export function resizeComposer(element: HTMLTextAreaElement) {
  element.style.height = "auto";
  element.style.height = `${element.scrollHeight}px`;
}
