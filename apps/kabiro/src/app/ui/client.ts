import { createContext, createSignal, onCleanup, untrack } from "solid-js";
import { emptyResponseSchema, protocolRequest } from "../../shared/api-client";
import { clearAllDrafts } from "../../shared/browser-storage";
import { type TranslationKey, t } from "../i18n/client";
import { cleanupPushOnSignOut } from "./pwa";

export type MentionBinder = (
  element: HTMLTextAreaElement,
  options?: { sharedTicketOnly?: boolean },
) => () => void;
export const MentionContext = createContext<MentionBinder | null>(null);

export const FLOATING_SURFACE_CLASS =
  "m-0 overflow-y-auto overscroll-contain outline-none origin-[var(--transform-origin)] transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 motion-reduce:transition-none";
export const FLOATING_MENU_ITEM_CLASS =
  "group flex min-h-[var(--control-height)] w-full cursor-pointer items-center gap-2 rounded-menu-item border-0 bg-transparent py-1.5 text-left font-sans text-sm leading-[1.25] text-ink shadow-none outline-none transition-[background-color,color] duration-[var(--duration-fast)] ease-standard data-[highlighted]:bg-accent data-[highlighted]:text-river-deep data-[disabled]:cursor-default data-[disabled]:opacity-45";
export const KBD_CLASS =
  "inline-flex flex-none items-center justify-center rounded-xs border border-line-subtle bg-subpane px-1.5 py-0.5 font-mono text-3xs font-medium leading-none text-ink-muted";
export const KBD_INLINE_CLASS =
  "inline-flex flex-none items-center justify-center rounded-xs border border-current/30 px-1 py-px font-mono text-3xs leading-none opacity-75";

export type FeedbackState = "idle" | "pending" | "success" | "error";
export type SaveFeedbackState = "idle" | "dirty" | "saving" | "saved" | "error";
export const feedbackAcknowledgementMs = 2_400;

export const hasOpenDialog = () =>
  typeof document !== "undefined" &&
  Boolean(
    document.querySelector(
      'dialog[open]:not([data-exiting="true"]):not([data-ending-style]), [role="dialog"]:not([hidden]):not([data-exiting="true"]):not([data-ending-style])',
    ),
  );
export const joinClass = (base: string, extra: unknown) => {
  const resolved = Array.isArray(extra)
    ? extra
        .filter((part): part is string => typeof part === "string" && Boolean(part.trim()))
        .join(" ")
    : typeof extra === "string"
      ? extra.trim()
      : "";
  return resolved ? `${base} ${resolved}` : base;
};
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
  let [request, busy, disposed, busyScope, timer] = [
    0,
    false,
    false,
    untrack(scope) as unknown,
    undefined as ReturnType<typeof setTimeout> | undefined,
  ];
  const [state, setState] = createSignal<FeedbackState>(() => {
    scope();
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
      if (!Object.is(identity, busyScope)) {
        [busyScope, busy] = [identity, false];
        clearTimeout(timer);
      }
      if (busy || disposed) return;
      const current = ++request;
      const active = () => !disposed && request === current && Object.is(untrack(scope), identity);
      busy = true;
      clearTimeout(timer);
      publish("pending");
      try {
        await navigator.clipboard.writeText(text);
        if (!active()) return;
        publish("success");
        timer = setTimeout(() => {
          if (active()) publish("idle");
          else if (!disposed && request === current) onState?.("idle");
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

export interface InboxToastCandidate {
  readonly id: string;
  readonly eventId: string;
  readonly projectId?: string | undefined;
  readonly ticketId: string | null;
  readonly ticketTitle: string;
  readonly title: string;
  readonly preview: string;
  readonly target: "ticket" | "conversation" | "coding" | "review";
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
  const orch = !focus.chatTargetKind || focus.chatTargetKind === "orchestrator";
  return items.filter((item) => {
    if (seenKeys.has(`${item.id}:${item.eventId}`)) return false;
    const sameProject =
      !focus.selectedProjectID || !item.projectId || item.projectId === focus.selectedProjectID;
    return !(
      focus.chatOpen &&
      sameProject &&
      ((item.ticketId !== null && item.ticketId === focus.assistantTicketID) ||
        (item.ticketId === null &&
          orch &&
          !focus.assistantTicketID &&
          item.target === "conversation"))
    );
  });
}

export const COMPOSER_TEXTAREA_CLASS =
  "block w-full min-h-6 max-h-[var(--agent-composer-max-height)] py-0 px-0 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden resize-none border-0 rounded-none outline-0 text-sm text-ink bg-transparent shadow-none font-sans leading-6 caret-focus placeholder:text-ink-faint placeholder:opacity-100 [&:placeholder-shown]:truncate [&:placeholder-shown]:whitespace-nowrap max-[760px]:min-h-11 max-[760px]:text-lg pointer-coarse:min-h-11 pointer-coarse:text-lg";
export const COMPOSER_PRIMARY_BUTTON_CLASS =
  "agent-control primary primary-button glass-lift inline-flex items-center justify-center gap-1.5 min-w-[var(--control-height)] h-[var(--control-height)] px-2 rounded-pill text-ink-inverse text-xs disabled:opacity-40 [&>svg]:size-[var(--control-icon-size)] max-[760px]:min-w-11 max-[760px]:h-11 pointer-coarse:min-w-11 pointer-coarse:h-11";
export const BUBBLE_CARD_SURFACE =
  "rounded-md border border-line-subtle/75 bg-[var(--material-message-assistant)] text-ink transition-[background-color,border-color] duration-[var(--duration-fast)] ease-standard";

export function resizeComposer(element: HTMLTextAreaElement) {
  if (!element.value) {
    element.style.height = "";
    return;
  }
  element.style.height = "auto";
  element.style.height = `${element.scrollHeight}px`;
}

export function composerKeyDown(event: KeyboardEvent) {
  if (
    event.defaultPrevented ||
    event.key !== "Enter" ||
    event.shiftKey ||
    event.isComposing ||
    event.keyCode === 229
  )
    return;
  event.preventDefault();
  const el = event.currentTarget as HTMLTextAreaElement;
  const submitter = el.form?.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!el.disabled && el.value.trim() && submitter && !submitter.disabled)
    el.form?.requestSubmit(submitter);
}

export async function signOutSession(options?: { reloadOnError?: boolean }): Promise<void> {
  if (typeof window === "undefined") return;
  try {
    await cleanupPushOnSignOut();
    await protocolRequest(emptyResponseSchema, "/api/auth/sign-out", { method: "POST" });
    clearAllDrafts();
    window.location.reload();
  } catch (cause) {
    if (options?.reloadOnError) window.location.reload();
    else throw cause;
  }
}
