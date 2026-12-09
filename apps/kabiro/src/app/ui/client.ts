import { createEffect, createSignal, onCleanup } from "solid-js";

export type FeedbackState = "idle" | "pending" | "success" | "error";
export type SaveFeedbackState = "idle" | "dirty" | "saving" | "saved" | "error";

export const feedbackAcknowledgementMs = 2_400;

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

export function copyFeedbackLabel(state: FeedbackState, label = "Copy") {
  return {
    idle: label,
    pending: "Copying…",
    success: "Copied",
    error: "Copy failed",
  }[state];
}

export function saveFeedback(state: SaveFeedbackState): {
  state: FeedbackState;
  message: string;
} {
  const messages = {
    idle: { state: "idle", message: "" },
    dirty: { state: "idle", message: "Changes will save automatically" },
    saving: { state: "pending", message: "Saving…" },
    saved: { state: "success", message: "Saved" },
    error: { state: "error", message: "Not saved. Your draft is retained." },
  } satisfies Record<SaveFeedbackState, { state: FeedbackState; message: string }>;
  return messages[state];
}

// Clipboard requests cannot be cancelled. Scope and request identity fence their UI results.
export function createClipboardFeedback(scope: () => unknown) {
  const [state, setState] = createSignal<FeedbackState>("idle");
  let request = 0;
  let busy = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function reset() {
    request += 1;
    busy = false;
    clearTimeout(timer);
    setState("idle");
  }
  createEffect(scope, reset);
  onCleanup(() => {
    disposed = true;
    request += 1;
    clearTimeout(timer);
  });
  return {
    state,
    async copy(text: string) {
      if (busy || disposed) return;
      const identity = scope();
      const current = ++request;
      const active = () => !disposed && request === current && scope() === identity;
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
        if (active()) busy = false;
      }
    },
  };
}

// Markdown code controls are generated HTML, so they use the same feedback through this adapter.
export function setCopyButtonState(button: HTMLButtonElement, state: FeedbackState) {
  button.dataset["feedback"] = state;
  button.setAttribute("aria-busy", String(state === "pending"));
  const label = button.querySelector("[data-copy-label]");
  if (label) label.textContent = copyFeedbackLabel(state);
}

export type TooltipSpeed = "normal" | "quick";

export interface TooltipTimingConfig {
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

export interface TooltipRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface TooltipPlacement {
  readonly left: number;
  readonly top: number;
  readonly side: "bottom" | "top";
}

export function computeTooltipPlacement(
  anchor: TooltipRect,
  tooltip: { width: number; height: number },
  viewport: { width: number; height: number },
  gap = 8,
  edgePad = 8,
): TooltipPlacement {
  const preferTop = anchor.bottom + gap + tooltip.height + edgePad > viewport.height;
  const side: "bottom" | "top" =
    preferTop && anchor.top - gap - tooltip.height >= edgePad ? "top" : "bottom";
  const rawTop = side === "top" ? anchor.top - gap - tooltip.height : anchor.bottom + gap;
  const top = Math.max(edgePad, Math.min(rawTop, viewport.height - tooltip.height - edgePad));
  const centeredLeft = anchor.left + anchor.width / 2 - tooltip.width / 2;
  const left = Math.max(edgePad, Math.min(centeredLeft, viewport.width - tooltip.width - edgePad));
  return { left: Math.round(left), top: Math.round(top), side };
}
