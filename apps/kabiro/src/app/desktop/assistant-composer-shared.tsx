import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import { insertDictatedText, VoiceInputButton } from "../../integrations/voice/client";
import { readAttachmentContent } from "../../planning/attachments/composer";
import { type TranslationKey, t } from "../i18n/client";
import { createChangeEffect } from "../realtime/reads";
import {
  COMPOSER_FORM_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  resizeComposer,
} from "../ui/client";
import { Icon } from "../ui/icon";
import { buildAgentHint } from "./kabiro-agent-state";
import type { ComposerRequest, DesktopContext, InterviewReplyTarget } from "./kabiro-view-models";
import { insertTicketIntoComposer } from "./orchestrator-objects";
import { StudioFocusChip } from "./studio-focus-chip";
import { DOCK_DRAG_MIME, readDockDragPayload } from "./top-dock";

export { COMPOSER_PRIMARY_BUTTON_CLASS, COMPOSER_TEXTAREA_CLASS };

const COMPOSER_INPUT_SHELL_BASE_CLASS = [
  "agent-input-shell pointer-events-auto flex flex-col shrink-0",
  "border border-glass-border-strong rounded-md bg-chrome [background-image:var(--glass-sheen)] shadow-float [backdrop-filter:var(--backdrop-popover)]",
  "transition-[border-color,background-color,box-shadow] duration-[var(--duration-fast)] ease-standard",
  "has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-focus has-[textarea:focus-visible]:outline-offset-0",
  "has-[textarea:focus-visible]:border-line-accent has-[textarea:focus-visible]:bg-chrome-hover has-[textarea:focus-visible]:[box-shadow:var(--shadow-float),var(--shadow-selection-ring)]",
].join(" ");

export function ComposerShell(props: { class?: string | undefined; children: JSX.Element }) {
  return (
    <div
      class={`${COMPOSER_INPUT_SHELL_BASE_CLASS} overflow-hidden mt-0 mx-2.5 mb-2.5${props.class ? ` ${props.class}` : ""}`}
    >
      {props.children}
    </div>
  );
}

export function ComposerFocusStrip(props: {
  focus: StudioFocus | undefined;
  onClear?: (() => void) | undefined;
}) {
  return (
    <Show when={props.focus}>
      {(focus) => (
        <div class="flex items-center gap-1.5 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-window)_42%,transparent)] px-3 py-1.5">
          <StudioFocusChip focus={focus()} onClear={props.onClear} />
        </div>
      )}
    </Show>
  );
}

export function ComposerDropForm(props: {
  desktop: DesktopContext;
  class: string;
  showDropHint?: boolean | undefined;
  onSubmit: (event: SubmitEvent) => void;
  children: JSX.Element;
}) {
  const drop = createComposerTicketDrop(() => props.desktop);
  return (
    <form
      class={`agent-composer ${props.class} ${COMPOSER_FORM_CLASS}`}
      data-drop-target={drop.dropTarget() ? "true" : undefined}
      onDragEnter={drop.onDragEnter}
      onDragOver={drop.onDragOver}
      onDragLeave={drop.onDragLeave}
      onDrop={drop.onDrop}
      onSubmit={props.onSubmit}
      onReset={handleComposerFormReset}
    >
      <ComposerDropHint visible={drop.dropTarget() && (props.showDropHint ?? true)} />
      {props.children}
    </form>
  );
}

export function resizeIfMounted(element: HTMLTextAreaElement | undefined): void {
  if (element) resizeComposer(element);
}

function applyComposerRequestToTextarea(
  request: ComposerRequest,
  textarea: HTMLTextAreaElement,
  disabled: boolean,
  onApplyText?: (text: string, request: ComposerRequest, textarea: HTMLTextAreaElement) => void,
): void {
  if (request.text) {
    if (onApplyText) {
      onApplyText(request.text, request, textarea);
    } else if ((request.replace || !textarea.value.trim()) && (!disabled || !request.replace)) {
      textarea.value = request.text;
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      if (request.replace) textarea.setSelectionRange(request.text.length, request.text.length);
    }
  }
  if (request.focus && !disabled && !textarea.disabled) {
    textarea.focus({ preventScroll: true });
  }
}

export function bindComposerRequestSync(options: {
  request: () => ComposerRequest | undefined;
  consume: (nonce: number) => void;
  textarea: () => HTMLTextAreaElement | undefined;
  disabled?: () => boolean;
  blocked?: () => boolean;
  onApplyText?: (text: string, request: ComposerRequest, textarea: HTMLTextAreaElement) => void;
}) {
  createChangeEffect(
    () => [options.request(), options.textarea(), options.disabled?.() ?? false] as const,
    ([request, textarea, disabled]) => {
      if (!request || !textarea) return;
      if (options.blocked?.()) return;
      applyComposerRequestToTextarea(request, textarea, disabled, options.onApplyText);
      options.consume(request.nonce);
    },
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
    options?.onValue?.(next);
    return next;
  }
  if (options?.onValue) {
    const existing = options.fallback ?? "";
    const next = `${existing}${existing.length > 0 && !/[\s\n]$/.test(existing) ? " " : ""}${clean}`;
    options.onValue(next);
    return next;
  }
  return undefined;
}

function handleComposerFormReset(event: Event & { currentTarget: HTMLFormElement }): void {
  const input = event.currentTarget.querySelector("textarea");
  queueMicrotask(() => {
    if (input) resizeComposer(input);
  });
}

const hasDockDragType = (event: DragEvent): boolean =>
  Boolean(
    event.dataTransfer?.types && Array.from(event.dataTransfer.types).includes(DOCK_DRAG_MIME),
  );

function createComposerTicketDrop(getDesktop: () => DesktopContext) {
  const [dropTarget, setDropTarget] = createSignal(false);

  const onDragEnter = (event: DragEvent) => {
    if (!hasDockDragType(event)) return;
    event.preventDefault();
    event.stopPropagation();
    setDropTarget(true);
  };

  const onDragOver = (event: DragEvent) => {
    if (!hasDockDragType(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    setDropTarget(true);
  };

  const onDragLeave = (event: DragEvent) => {
    if (!dropTarget()) return;
    const related = event.relatedTarget as Node | null;
    if (!related || !(event.currentTarget as HTMLElement).contains(related)) setDropTarget(false);
  };

  const onDrop = (event: DragEvent) => {
    setDropTarget(false);
    if (!hasDockDragType(event)) return;
    const payload = readDockDragPayload(event);
    if (payload?.kind !== "ticket") return;
    const ticket = getDesktop()
      .core.board.ticketList()
      .find((candidate) => candidate.id === payload.ticketID);
    if (!ticket) return;
    event.preventDefault();
    event.stopPropagation();
    const form = event.currentTarget as HTMLFormElement;
    const textarea = form.querySelector<HTMLTextAreaElement>("textarea");
    if (!textarea) return;
    insertTicketIntoComposer(textarea, ticket);
  };

  return { dropTarget, onDragEnter, onDragOver, onDragLeave, onDrop };
}

export function findReviewTicketID(desktop: DesktopContext): string | undefined {
  const next = desktop.controllers.inboxState.nextInboxItem();
  return next && next.target === "review" && next.ticketId ? next.ticketId : undefined;
}

function ComposerDropHint(props: { visible: boolean }) {
  return (
    <Show when={props.visible}>
      <span
        class="composer-drop-hint col-span-full inline-flex items-center gap-1.5 justify-self-start mb-1 py-0.5 px-2 border border-line-accent rounded-pill text-river-deep bg-window text-xs font-medium"
        role="status"
      >
        {t("desktop.dropTicketToReference")}
      </span>
    </Show>
  );
}

const CHANGE_STATE_KEYS: Readonly<Record<string, TranslationKey>> = {
  starting: "common.stateStarting",
  active: "common.stateActive",
  cancelling: "desktop.changeStateCancelling",
  cancelled: "common.stateCancelled",
  failed: "common.stateFailed",
  delivering: "desktop.changeStateDelivering",
  delivered: "desktop.changeStateDelivered",
  working: "desktop.changeStateWorking",
  verifying: "desktop.changeStateVerifying",
};

function localizeChangeState(state: string | undefined): string {
  const key = state ? CHANGE_STATE_KEYS[state] : undefined;
  return t(key ?? "desktop.stateUnavailable");
}

function isBuildErrorVisible(desktop: DesktopContext): boolean {
  const agent = desktop.agentState.agent();
  if (!agent.lastError) return false;
  return !(agent.stopPending && agent.lastError.startsWith("Stop remains unconfirmed."));
}

export function buildTextareaPlaceholder(desktop: DesktopContext): string {
  const agent = desktop.agentState.agent();
  if (agent.state === "failed") return t("desktop.placeholderBuildFailed");
  if (agent.state === "stopped") return t("desktop.placeholderBuildDefault");
  if (desktop.presentation.agentTurnBusy()) return t("desktop.queueNextMessagePlaceholder");
  return t("desktop.placeholderBuildDefault");
}

function buildSubmitAriaLabel(desktop: DesktopContext): string {
  if (desktop.presentation.canPromptBuild()) return t("desktop.sendMessage");
  return desktop.agentState.agent().state === "failed"
    ? t("desktop.retryImplementation")
    : t("desktop.startImplementation");
}

function isBuildSubmitDisabled(desktop: DesktopContext): boolean {
  const agent = desktop.agentState.agent();
  if (desktop.core.pending() || desktop.core.assistantContextLoading()) return true;
  if (!desktop.presentation.agentViewLoaded() || desktop.presentation.agentNeedsResolution())
    return true;
  if (agent.stopPending) return true;
  if (!desktop.presentation.canPromptBuild() && !desktop.modelRelayConfigured()) return true;
  return desktop.core.board.blockersFor(desktop.core.signals.assistantTicketID() ?? "").length > 0;
}

function buildSubmitTitle(desktop: DesktopContext): string | undefined {
  if (!desktop.modelRelayConfigured()) return t("desktop.connectModelBeforeImplement");
  return buildAgentHint(desktop.agentState.agent());
}

export function createStopGuard(showingStop: () => boolean) {
  const [stopGuardActive, setStopGuardActive] = createSignal(false);
  let wasShowingStop = untrack(showingStop);
  createEffect(showingStop, (active) => {
    if (active && !wasShowingStop) {
      wasShowingStop = true;
      setStopGuardActive(true);
      const timer = setTimeout(() => setStopGuardActive(false), 350);
      return () => clearTimeout(timer);
    }
    wasShowingStop = active;
    if (!active) setStopGuardActive(false);
  });
  return stopGuardActive;
}

export function BuildStatusNotices(props: { desktop: DesktopContext }) {
  return (
    <>
      <Show when={isBuildErrorVisible(props.desktop)}>
        <p class="inline-error" role="alert">
          {props.desktop.agentState.agent().lastError}
        </p>
      </Show>
      <Show
        when={
          props.desktop.presentation.agentViewLoaded() && !props.desktop.presentation.agentCanRun()
        }
      >
        <p class="agent-unavailable m-1 py-2 px-3 border-0 rounded-xs text-ink-muted bg-metadata text-sm">
          {props.desktop.presentation.threadChange()?.state === "starting"
            ? t("desktop.branchPendingNotice")
            : t("desktop.ticketReadOnlyNotice", {
                state: localizeChangeState(props.desktop.presentation.threadChange()?.state),
              })}
        </p>
      </Show>
    </>
  );
}

export function AttachedIDEFileChip(props: { path: string; onDismiss: (path: string) => void }) {
  const fileName = () => props.path.split("/").pop() ?? props.path;
  return (
    <div class="col-span-full flex items-center gap-1.5 mb-1">
      <span
        class="inline-flex items-center gap-1 h-6 px-2 border border-line-subtle rounded-pill bg-glass-subtle text-ink-muted text-[11px] font-mono"
        title={props.path}
      >
        <span>@{fileName()}</span>
        <button
          type="button"
          class="inline-grid place-items-center size-4 border-0 bg-transparent text-ink-faint hover:text-ink cursor-pointer"
          aria-label={t("desktop.removeFileContextAria", { file: fileName() })}
          onClick={() => props.onDismiss(props.path)}
        >
          ×
        </button>
      </span>
    </div>
  );
}

export function BuildComposerActions(props: {
  desktop: DesktopContext;
  showingStop: boolean;
  stopGuardActive: boolean;
  onTranscript: (transcript: string) => void;
}) {
  const isReviewTurn = () => props.desktop.agentState.agent().turn?.purpose === "review";
  const canQueueWhileBusy = () =>
    props.showingStop &&
    props.desktop.presentation.canPromptBuild() &&
    !props.desktop.presentation.agentNeedsResolution() &&
    !isReviewTurn();

  return (
    <div class="composer-actions [grid-area:send] m-0 justify-self-end self-center flex flex-none items-center gap-1.5">
      <Show when={props.desktop.presentation.canPromptBuild() && !isReviewTurn()}>
        <VoiceInputButton
          compact
          disabled={props.desktop.core.pending() || props.desktop.core.assistantContextLoading()}
          onTranscript={props.onTranscript}
        />
      </Show>
      <Show when={props.showingStop}>
        <button
          type="button"
          class="agent-control inline-flex items-center justify-center gap-1 h-7 px-2 border border-line-subtle rounded-pill text-ink-muted bg-card-hover/80 text-xs cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:border-line-danger hover:text-danger [&>svg]:size-3 max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11"
          aria-label={
            props.desktop.presentation.agentNeedsResolution()
              ? t("desktop.stopUnresolvedTurn")
              : t("desktop.stopCoding")
          }
          data-tip={
            props.desktop.presentation.agentNeedsResolution()
              ? t("desktop.stopUnresolvedTurn")
              : t("desktop.stopCoding")
          }
          disabled={props.desktop.core.pending() || props.desktop.agentState.agent().stopPending}
          data-stop-guard={props.stopGuardActive ? "true" : undefined}
          onClick={() => {
            if (props.stopGuardActive) return;
            void props.desktop.commands.codingCommands.stopAgent();
          }}
        >
          <Icon name="stop" />
          <span class="sr-only">
            {props.desktop.presentation.agentNeedsResolution()
              ? t("desktop.stopUnresolvedTurn")
              : t("common.stop")}
          </span>
        </button>
      </Show>
      <Show when={!props.showingStop || canQueueWhileBusy()}>
        <button
          type="submit"
          class={COMPOSER_PRIMARY_BUTTON_CLASS}
          aria-label={
            canQueueWhileBusy()
              ? t("desktop.queueMessageAria")
              : buildSubmitAriaLabel(props.desktop)
          }
          data-tip={canQueueWhileBusy() ? t("desktop.queueNextMessageTip") : undefined}
          data-tip-kbd={canQueueWhileBusy() ? "Enter" : undefined}
          disabled={isBuildSubmitDisabled(props.desktop)}
          title={canQueueWhileBusy() ? undefined : buildSubmitTitle(props.desktop)}
        >
          <Icon name={props.desktop.presentation.canPromptBuild() ? "send" : "play"} />
          <Show
            when={!props.desktop.presentation.canPromptBuild()}
            fallback={
              <span class="sr-only">
                {canQueueWhileBusy()
                  ? t("desktop.queueShort")
                  : props.desktop.agentState.agent().state === "stopped"
                    ? t("common.resume")
                    : t("common.send")}
              </span>
            }
          >
            {props.desktop.agentState.agent().state === "failed"
              ? t("common.retry")
              : t("common.start")}
          </Show>
        </button>
      </Show>
    </div>
  );
}

export function prependActiveIDEFile(
  textarea: HTMLTextAreaElement | undefined,
  filePath: string,
): void {
  if (!textarea?.value.trim()) return;
  const prefix = `[Active file: ${filePath}]\n`;
  if (!textarea.value.startsWith(prefix)) {
    textarea.value = `${prefix}${textarea.value}`;
  }
}

export function createKeyedPromptQueue<T extends { readonly id: string }>(options: {
  key: () => string;
  canDrain: () => boolean;
  initial?: Record<string, readonly T[]>;
  onPersist?: (map: Record<string, readonly T[]>) => void;
  onDrain: (key: string, items: readonly T[], restore: (failed: readonly T[]) => void) => void;
}) {
  const [byKey, setByKey] = createSignal<Record<string, readonly T[]>>(options.initial ?? {});
  if (options.onPersist) {
    const persist = options.onPersist;
    createEffect(byKey, persist);
  }

  const items = () => byKey()[options.key()] ?? [];

  function enqueue(item: T, prepend = false, key = options.key()) {
    setByKey((prev) => {
      const list = prev[key] ?? [];
      if (list.some((existing) => existing.id === item.id)) return prev;
      return { ...prev, [key]: prepend ? [item, ...list] : [...list, item] };
    });
  }

  function remove(id: string, key = options.key()) {
    setByKey((prev) => ({
      ...prev,
      [key]: (prev[key] ?? []).filter((item) => item.id !== id),
    }));
  }

  function take(count: number, key = options.key()): readonly T[] {
    const current = untrack(byKey)[key] ?? [];
    const batch = current.slice(0, count);
    if (batch.length === 0) return batch;
    setByKey((prev) => ({ ...prev, [key]: (prev[key] ?? []).slice(batch.length) }));
    return batch;
  }

  function restore(key: string, batch: readonly T[]) {
    if (batch.length === 0) return;
    setByKey((prev) => {
      const current = prev[key] ?? [];
      const existingIDs = new Set(current.map((item) => item.id));
      const missing = batch.filter((item) => !existingIDs.has(item.id));
      return missing.length ? { ...prev, [key]: [...missing, ...current] } : prev;
    });
  }

  createChangeEffect(
    () => [options.key(), options.canDrain(), items().length] as const,
    ([key, ready, count]) => {
      if (!ready || count === 0) return;
      const current = untrack(byKey)[key] ?? [];
      if (current.length === 0) return;
      options.onDrain(key, current, (failed) => restore(key, failed));
    },
  );

  return { items, enqueue, remove, take, restore };
}

const OUTBOX_STORAGE_KEY = "kabiro:chat-outbox:v1";

export type StoredQueuedItem = { readonly id: string; readonly text: string };
type QueuedItem = StoredQueuedItem & { readonly studioFocus?: StudioFocus | undefined };

function isStoredQueuedItem(item: unknown): item is StoredQueuedItem {
  return (
    Boolean(item) &&
    typeof item === "object" &&
    typeof (item as { id?: unknown }).id === "string" &&
    typeof (item as { text?: unknown }).text === "string"
  );
}

export function createPersistedQueueStorage<T extends StoredQueuedItem>(
  storageKind: "local" | "session",
  key: string,
  isItem: (item: unknown) => item is T = isStoredQueuedItem as (item: unknown) => item is T,
) {
  const storage = () =>
    typeof window === "undefined"
      ? undefined
      : storageKind === "local"
        ? localStorage
        : sessionStorage;
  return {
    read(): Record<string, readonly T[]> {
      try {
        const raw = storage()?.getItem(key);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object") return {};
        const out: Record<string, readonly T[]> = {};
        for (const [entryKey, list] of Object.entries(parsed as Record<string, unknown>)) {
          if (!Array.isArray(list)) continue;
          const valid = list.filter(isItem);
          if (valid.length > 0) out[entryKey] = valid;
        }
        return out;
      } catch {
        return {};
      }
    },
    write(map: Record<string, readonly T[]>): void {
      try {
        const store = storage();
        if (!store) return;
        const cleaned: Record<string, readonly T[]> = {};
        for (const [entryKey, list] of Object.entries(map)) {
          if (list.length > 0) cleaned[entryKey] = list;
        }
        if (Object.keys(cleaned).length === 0) store.removeItem(key);
        else store.setItem(key, JSON.stringify(cleaned));
      } catch {
        /* Queue remains active in memory. */
      }
    },
  };
}

const outboxStorage = createPersistedQueueStorage<QueuedItem>("local", OUTBOX_STORAGE_KEY);

function createBrowserOnlineSignal() {
  const [browserOnline, setBrowserOnline] = createSignal(
    typeof navigator === "undefined" ? true : navigator.onLine !== false,
  );
  if (typeof window !== "undefined") {
    const onOnline = () => setBrowserOnline(true);
    const onOffline = () => setBrowserOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    onCleanup(() => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    });
  }
  return browserOnline;
}

export function conversationTextareaPlaceholder(
  desktop: DesktopContext,
  replyTarget: InterviewReplyTarget | undefined,
): string {
  if (replyTarget) {
    if (replyTarget.question.type === "free-text") {
      return replyTarget.question.placeholder || t("desktop.writeYourAnswerPlaceholder");
    }
    return t("desktop.customAnswerPlaceholder");
  }
  if (desktop.core.assistantPending()) return t("desktop.queueNextMessagePlaceholder");
  return desktop.presentation.conversationPlaceholder();
}

export function createConversationOutbox(getDesktop: () => DesktopContext) {
  const browserOnline = createBrowserOnlineSignal();
  const [dispatchingQueue, setDispatchingQueue] = createSignal(false);

  const queue = createKeyedPromptQueue<QueuedItem>({
    key: () => getDesktop().core.conversationSelection.key(),
    canDrain: () =>
      browserOnline() &&
      !getDesktop().core.assistantPending() &&
      !getDesktop().core.assistantContextLoading() &&
      !dispatchingQueue(),
    initial: outboxStorage.read(),
    onPersist: outboxStorage.write,
    onDrain: (key, batch, restore) => {
      const taken = queue.take(batch.length, key);
      if (taken.length === 0) return;
      const combinedText = taken.map((item) => item.text).join("\n\n");
      const queuedFocus = taken[taken.length - 1]?.studioFocus;
      setDispatchingQueue(true);
      void getDesktop()
        .commands.conversationCommands.sendProjectMessage(
          combinedText,
          undefined,
          undefined,
          queuedFocus,
        )
        .then((sent) => {
          if (sent === false) restore(taken);
        })
        .catch(() => restore(taken))
        .finally(() => setDispatchingQueue(false));
    },
  });

  return {
    browserOnline,
    queuedMessages: queue.items,
    removeQueued: (id: string) => queue.remove(id),
    enqueue: (text: string, focus: StudioFocus | undefined) =>
      queue.enqueue({ id: crypto.randomUUID(), text, ...(focus ? { studioFocus: focus } : {}) }),
  };
}

export function QueuedMessagesStrip(props: {
  messages: readonly QueuedItem[];
  online: boolean;
  onRemove: (id: string) => void;
}) {
  return (
    <Show when={props.messages.length > 0}>
      <div
        class="chat-queued-strip grid gap-1 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-accent)_32%,transparent)] py-1.5 px-3"
        role="status"
        aria-label={t("desktop.queuedMessagesAria")}
      >
        <span class="chat-queued-badge text-river-deep font-sans text-[11px] font-medium leading-[1.2]">
          {props.online ? t("desktop.queuedSendsNext") : t("desktop.offlineSendsOnline")}
        </span>
        <ul class="chat-queued-list grid gap-0.5 m-0 p-0 list-none">
          <For each={props.messages} keyed={(item) => item.id}>
            {(item) => (
              <li class="chat-queued-item flex items-center justify-between gap-2 text-xs text-ink">
                <span class="chat-queued-text min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                  {item().text}
                </span>
                <button
                  type="button"
                  class="chat-queued-remove inline-grid place-items-center flex-none size-5 min-h-0 p-0 border-0 rounded-xs bg-transparent text-ink-muted cursor-pointer hover:bg-chrome-hover hover:text-ink [&_svg]:size-3"
                  aria-label={t("desktop.removeQueuedMessageAria")}
                  data-tip={t("desktop.removeFromQueueTip")}
                  data-tip-speed="quick"
                  onClick={() => props.onRemove(item().id)}
                >
                  <Icon name="close" />
                </button>
              </li>
            )}
          </For>
        </ul>
      </div>
    </Show>
  );
}

function readMessageFromForm(form: HTMLFormElement) {
  const input = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
  const text = input ? readAttachmentContent(input).trim() : "";
  return { input, text };
}

export function enqueueSubmittedMessage(
  form: HTMLFormElement,
  desktop: DesktopContext,
  enqueue: (text: string, focus: StudioFocus | undefined) => void,
): void {
  const { input, text } = readMessageFromForm(form);
  if (!text) return;
  enqueue(text, desktop.core.studio.activeStudioFocus());
  form.reset();
  if (input) {
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

export async function submitInterviewReply(
  form: HTMLFormElement,
  desktop: DesktopContext,
  target: InterviewReplyTarget,
  onClearReplyTarget?: () => void,
): Promise<void> {
  const { text: customText } = readMessageFromForm(form);
  if (!customText && target.selectedOptionIds.length === 0) return;
  onClearReplyTarget?.();
  form.reset();
  const selectedOptionIds =
    target.question.type === "single-select" && customText ? [] : target.selectedOptionIds;
  await desktop.commands.conversationCommands.submitInterviewAnswer(
    target.entryID,
    target.question,
    { selectedOptionIds, customText },
  );
}
