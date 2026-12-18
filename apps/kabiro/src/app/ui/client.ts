import { createContext, createSignal, onCleanup, untrack } from "solid-js";
import { createChangeEffect } from "../../shared/change-effect";
import { type TranslationKey, t } from "../i18n/client";

export type MentionBinder = (
  element: HTMLTextAreaElement,
  options?: { sharedTicketOnly?: boolean },
) => () => void;

export const MentionContext = createContext<MentionBinder | undefined>(undefined);

export const FLOATING_SURFACE_CLASS =
  "m-0 max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain outline-none origin-[var(--transform-origin)] transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 motion-reduce:transition-none";
export const FLOATING_MENU_ITEM_CLASS =
  "group flex min-h-[30px] w-full cursor-pointer items-center gap-2 rounded-menu-item border-0 bg-transparent py-1.5 text-left font-sans text-sm font-medium leading-[1.25] text-ink shadow-none outline-none transition-[background-color,color] duration-150 ease-standard data-[highlighted]:bg-accent data-[highlighted]:text-river-deep data-[disabled]:cursor-default data-[disabled]:opacity-45";

export type FeedbackState = "idle" | "pending" | "success" | "error";
export type SaveFeedbackState = "idle" | "dirty" | "saving" | "saved" | "error";
type TooltipSpeed = "normal" | "quick";
export type TooltipAnchorMode = "edge" | "pointer";

export const feedbackAcknowledgementMs = 2_400;

export function createSettledMount(active: () => boolean, exitMs = 140) {
  const [mounted, setMounted] = createSignal(untrack(active));
  createChangeEffect(active, (isActive) => {
    if (isActive) return void setMounted(true);
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timer = setTimeout(() => setMounted(false), reduced ? 1 : exitMs);
    return () => clearTimeout(timer);
  });
  return mounted;
}

export const hasOpenDialog = () =>
  typeof document !== "undefined" &&
  Boolean(document.querySelector('dialog[open], [role="dialog"]'));

export const joinClass = (base: string, extra: unknown) =>
  typeof extra === "string" && extra.trim() ? `${base} ${extra}` : base;

export const mergePartClass = <State>(
  base: string,
  extra: unknown,
): string | ((state: State) => string) =>
  typeof extra === "function"
    ? (state) => joinClass(base, (extra as (s: State) => unknown)(state))
    : joinClass(base, extra);

export function createClipboardFeedback(
  scope: () => unknown,
  onState?: (next: FeedbackState) => void,
) {
  let request = 0;
  let busy = false;
  let disposed = false;
  let lastScope = untrack(scope);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const [state, setState] = createSignal<FeedbackState>(() => {
    const nextScope = scope();
    if (nextScope !== lastScope) {
      lastScope = nextScope;
      busy = false;
      clearTimeout(timer);
      onState?.("idle");
    }
    return "idle" as const;
  });
  const publish = (next: FeedbackState) => {
    setState(next);
    onState?.(next);
  };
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
      publish("pending");
      try {
        await navigator.clipboard.writeText(text);
        if (!active()) return;
        publish("success");
        timer = setTimeout(() => {
          if (active()) publish("idle");
        }, feedbackAcknowledgementMs);
      } catch {
        if (active()) publish("error");
      } finally {
        if (request === current) busy = false;
      }
    },
  };
}

const COPY_STATE_KEYS: Record<FeedbackState, TranslationKey> = {
  idle: "common.copy",
  pending: "common.copying",
  success: "common.copied",
  error: "common.copyFailed",
};

export function setCopyButtonState(button: HTMLButtonElement, state: FeedbackState) {
  button.dataset["feedback"] = state;
  button.setAttribute("aria-busy", String(state === "pending"));
  const label = button.querySelector("[data-copy-label]");
  if (label) label.textContent = t(COPY_STATE_KEYS[state]);
}

interface TooltipTimingConfig {
  readonly normalDelayMs: number;
  readonly quickDelayMs: number;
  readonly warmupWindowMs: number;
  readonly exitGraceMs: number;
}
export interface TooltipWarmupState {
  readonly active: boolean;
  readonly lastHiddenAt: number;
}
export const defaultTooltipTiming: TooltipTimingConfig = {
  normalDelayMs: 520,
  quickDelayMs: 160,
  warmupWindowMs: 450,
  exitGraceMs: 85,
};

export const resolveTooltipDelay = (
  state: TooltipWarmupState,
  speed: TooltipSpeed,
  now: number,
  config: TooltipTimingConfig = defaultTooltipTiming,
): number =>
  state.active || (state.lastHiddenAt > 0 && now - state.lastHiddenAt <= config.warmupWindowMs)
    ? 0
    : speed === "quick"
      ? config.quickDelayMs
      : config.normalDelayMs;

export function computeTooltipPlacement(
  anchor: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly width: number;
    readonly height: number;
  },
  tooltip: { width: number; height: number },
  viewport: { width: number; height: number },
  gap = 8,
  edgePad = 8,
  options?: { anchorMode?: TooltipAnchorMode | undefined; pointerY?: number | undefined },
): { readonly left: number; readonly top: number; readonly side: "bottom" | "top" } {
  const left = Math.round(
    Math.max(
      edgePad,
      Math.min(
        anchor.left + anchor.width / 2 - tooltip.width / 2,
        viewport.width - tooltip.width - edgePad,
      ),
    ),
  );
  if (options?.anchorMode === "pointer") {
    const minTop = Math.max(edgePad, anchor.top + edgePad);
    const maxTop = Math.max(
      minTop,
      Math.min(
        viewport.height - tooltip.height - edgePad,
        anchor.bottom - tooltip.height - edgePad,
      ),
    );
    const refY = options.pointerY ?? anchor.top + anchor.height / 2;
    const aboveTop = refY - 14 - tooltip.height;
    const side = aboveTop < minTop ? "bottom" : "top";
    const top = Math.round(
      Math.max(edgePad, Math.min(side === "bottom" ? refY + 18 : aboveTop, maxTop)),
    );
    return { left, top, side };
  }
  const side =
    anchor.bottom + gap + tooltip.height + edgePad > viewport.height &&
    anchor.top - gap - tooltip.height >= edgePad
      ? "top"
      : "bottom";
  const rawTop = side === "top" ? anchor.top - gap - tooltip.height : anchor.bottom + gap;
  return {
    left,
    top: Math.round(
      Math.max(edgePad, Math.min(rawTop, viewport.height - tooltip.height - edgePad)),
    ),
    side,
  };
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

export function selectNewInboxNotifications<T extends InboxToastCandidate>(
  items: readonly T[],
  seenKeys: ReadonlySet<string>,
  focus: {
    readonly chatOpen: boolean;
    readonly assistantTicketID: string | undefined;
    readonly selectedProjectID?: string | undefined;
    readonly chatTargetKind?: "orchestrator" | "ticket" | "coding" | undefined;
  },
): T[] {
  const viewingOrchestrator =
    focus.chatTargetKind === undefined || focus.chatTargetKind === "orchestrator";
  return items.filter((item) => {
    if (seenKeys.has(`${item.id}:${item.eventId}`)) return false;
    const sameProject =
      !focus.selectedProjectID || !item.projectId || item.projectId === focus.selectedProjectID;
    return !(
      focus.chatOpen &&
      sameProject &&
      ((item.ticketId !== null && item.ticketId === focus.assistantTicketID) ||
        (item.ticketId === null &&
          viewingOrchestrator &&
          focus.assistantTicketID === undefined &&
          item.target === "conversation"))
    );
  });
}

export const COMPOSER_FORM_CLASS = [
  "grid min-w-0 min-h-0 grid-cols-[minmax(0,1fr)_auto] [grid-template-areas:'files_files'_'message_message'_'options_options'_'attachments_send'] [&:not(:has(textarea))]:[grid-template-areas:'options_send'] gap-y-0 gap-x-2 mt-0 py-2 px-3 border-0 rounded-xs text-ink-muted bg-transparent text-sm",
  "[&>.attachment-composer]:contents [&_.attachment-insert]:contents [&>.agent-compose-toolbar]:contents [&_.attachment-files]:[grid-area:files] [&_.attachment-files]:mb-1.5 [&_.attachment-text-entry]:[grid-area:message] [&_.attachment-text-entry]:mb-1 [&>textarea]:[grid-area:message] [&>textarea]:mb-1 [&_.attachment-toolbar]:[grid-area:attachments] [&_.attachment-toolbar]:flex-nowrap [&_.attachment-count]:flex-1 [&_.attachment-count]:min-w-0",
  "[&_.attachment-file]:rounded-xs [&_.attachment-add_svg]:size-[14px] [&_.attachment-add:hover:not(:disabled)]:bg-accent [&_.attachment-insert>button]:col-span-full [&_.attachment-insert>button]:mt-2 [&_.attachment-insert>.inline-error]:col-span-full [&_.attachment-insert>.inline-error]:mt-2 [&_.attachment-insert>.attachment-transfer-list]:col-span-full [&_.attachment-insert>.attachment-transfer-list]:mt-2 [&_.attachment-strip_.attachment-pending-list]:p-0.5 [&_.attachment-insert-strip_.attachment-add]:size-8 [&_.attachment-insert-strip_.attachment-add]:min-w-8 [&_.attachment-insert-strip_.attachment-add]:min-h-8 [&_.attachment-insert-strip_.attachment-add]:p-0 [&_.attachment-insert-strip_.attachment-add]:rounded-xs [&_.attachment-insert-strip_.attachment-add]:border-transparent [&_.attachment-insert-strip_.attachment-add]:bg-transparent max-[760px]:[&_.attachment-insert-strip_.attachment-add]:min-w-11 max-[760px]:[&_.attachment-insert-strip_.attachment-add]:min-h-11 pointer-coarse:[&_.attachment-insert-strip_.attachment-add]:min-w-11 pointer-coarse:[&_.attachment-insert-strip_.attachment-add]:min-h-11",
].join(" ");

export const COMPOSER_TEXTAREA_CLASS =
  "w-full min-h-[1.5rem] max-h-[var(--agent-composer-max-height)] py-0.5 px-0 overflow-y-auto resize-none border-0 rounded-none outline-0 text-ink bg-transparent shadow-none font-[inherit] leading-[var(--leading-body)] caret-focus placeholder:text-ink-muted placeholder:opacity-100 max-[760px]:min-h-11 max-[760px]:text-lg pointer-coarse:min-h-11 pointer-coarse:text-lg";

export const COMPOSER_PRIMARY_BUTTON_CLASS =
  "agent-control primary inline-flex items-center justify-center gap-1.5 min-w-[var(--control-height)] h-[var(--control-height)] px-2 border border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] rounded-pill text-ink-inverse bg-river-deep [background-image:var(--material-primary-sheen)] shadow-primary text-xs transition-[background,transform,opacity] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-river-deep hover:not-disabled:[background-image:var(--material-primary-sheen-hover)] active:not-disabled:scale-[0.96] motion-reduce:active:not-disabled:transform-none disabled:opacity-45 [&>svg]:size-[var(--control-icon-size)] max-[760px]:min-w-11 max-[760px]:h-11 pointer-coarse:min-w-11 pointer-coarse:h-11";

export const COMPOSER_INPUT_SHELL_BASE_CLASS =
  "agent-input-shell pointer-events-auto flex flex-col shrink-0 border border-glass-border-strong rounded-md bg-chrome [background-image:var(--glass-sheen)] shadow-float [backdrop-filter:var(--backdrop-popover)] transition-[border-color,background-color,box-shadow] duration-[var(--duration-fast)] ease-standard has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-focus has-[textarea:focus-visible]:outline-offset-0 has-[textarea:focus-visible]:border-line-accent has-[textarea:focus-visible]:bg-chrome-hover has-[textarea:focus-visible]:[box-shadow:var(--shadow-float),var(--shadow-selection-ring)]";

export function resizeComposer(element: HTMLTextAreaElement) {
  element.style.height = "auto";
  element.style.height = `${element.scrollHeight}px`;
}
