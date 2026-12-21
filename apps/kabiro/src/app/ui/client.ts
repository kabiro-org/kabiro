import { createContext, createSignal, onCleanup, type Setter, untrack } from "solid-js";
import { emptyResponseSchema, protocolRequest } from "../../shared/api-client";
import { plainErrorMessage } from "../../shared/command-error";
import { type TranslationKey, t } from "../i18n/client";

export type MentionBinder = (
  element: HTMLTextAreaElement,
  options?: { sharedTicketOnly?: boolean },
) => () => void;
export const MentionContext = createContext<MentionBinder | null>(null);

export const FLOATING_SURFACE_CLASS =
  "m-0 overflow-y-auto overscroll-contain outline-none origin-[var(--transform-origin)] transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 motion-reduce:transition-none";
export const FLOATING_MENU_ITEM_CLASS =
  "group flex min-h-[30px] w-full cursor-pointer items-center gap-2 rounded-menu-item border-0 bg-transparent py-1.5 text-left font-sans text-sm leading-[1.25] text-ink shadow-none outline-none transition-[background-color,color] duration-150 ease-standard data-[highlighted]:bg-accent data-[highlighted]:text-river-deep data-[disabled]:cursor-default data-[disabled]:opacity-45";

export type FeedbackState = "idle" | "pending" | "success" | "error";
export type SaveFeedbackState = "idle" | "dirty" | "saving" | "saved" | "error";
export const feedbackAcknowledgementMs = 2_400;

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

type ScopedMutation = <T>(
  operation: () => Promise<T>,
  contextIsCurrent?: () => boolean,
  key?: string,
) => Promise<{ ok: true; value: Awaited<T> } | { ok: false; value?: never }>;

export function createScopedCommand(options?: {
  contextKey?: () => string;
  fallbackError?: string | (() => string);
  onErrorChange?: (cleanedError: string, dismiss: () => void) => void;
}) {
  const [error, setErrorSignal] = createSignal("");
  const [pendingContexts, setPendingContexts] = createSignal<Record<string, number>>({});
  const keyOf = () => options?.contextKey?.() ?? "default";
  const clear = () => setErrorSignal("");
  const setError: Setter<string> = ((value: string | ((prev: string) => string)) => {
    const resolved = setErrorSignal(value as never);
    options?.onErrorChange?.(resolved ? plainErrorMessage(resolved) : "", clear);
    return resolved;
  }) as Setter<string>;
  onCleanup(() => options?.onErrorChange?.("", clear));

  const mutate: ScopedMutation = async (operation, contextIsCurrent, key = keyOf()) => {
    const isCurrent = contextIsCurrent ?? (() => keyOf() === key);
    setPendingContexts((c) => ({ ...c, [key]: (c[key] ?? 0) + 1 }));
    setError("");
    try {
      return { ok: true, value: await operation() };
    } catch (cause) {
      if (isCurrent()) {
        const fb = options?.fallbackError;
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : typeof fb === "function"
              ? fb()
              : (fb ?? t("desktop.errKabiroCommandFailed")),
        );
      }
      return { ok: false };
    } finally {
      setPendingContexts((c) => {
        const remaining = (c[key] ?? 1) - 1;
        if (remaining > 0) return { ...c, [key]: remaining };
        const { [key]: _, ...rest } = c;
        return rest;
      });
    }
  };
  return {
    error,
    setError,
    pendingContexts,
    pending: (key = keyOf()) => (pendingContexts()[key] ?? 0) > 0,
    mutate,
  };
}

export function createClipboardFeedback(
  scope: () => unknown,
  onState?: (next: FeedbackState) => void,
) {
  let [request, busy, disposed] = [0, false, false];
  let busyScope: unknown = untrack(scope);
  let timer: ReturnType<typeof setTimeout> | undefined;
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
        busyScope = identity;
        busy = false;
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
    await protocolRequest(emptyResponseSchema, "/api/auth/sign-out", { method: "POST" });
    window.location.reload();
  } catch (cause) {
    if (options?.reloadOnError) window.location.reload();
    else throw cause;
  }
}
