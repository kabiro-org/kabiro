import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import { insertDictatedText, VoiceInputButton } from "../../integrations/voice/client";
import { readAttachmentContent } from "../../planning/attachments/composer";
import { TextareaAttachments } from "../../planning/attachments/ui";
import { type TranslationKey, t } from "../i18n/client";
import { browserOnline, createChangeEffect } from "../realtime/reads";
import {
  COMPOSER_FORM_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  resizeComposer,
} from "../ui/client";
import { NotificationBadge } from "../ui/feedback";
import { Icon, type IconName } from "../ui/icon";
import { Textarea } from "../ui/input";
import { composerKeyDown, followConversation } from "./assistant-interaction";
import { buildAgentHint } from "./kabiro-agent-state";
import type { ComposerRequest, DesktopContext, InterviewReplyTarget } from "./kabiro-view-models";
import { insertTicketIntoComposer } from "./orchestrator-objects";
import { StudioFocusChip } from "./studio-focus-chip";
import { DOCK_DRAG_MIME, readDockDragPayload } from "./top-dock";

const COMPOSER_INPUT_SHELL_BASE_CLASS = [
  "agent-input-shell pointer-events-auto flex flex-col shrink-0",
  "border border-glass-border-strong rounded-md bg-chrome [background-image:var(--glass-sheen)] shadow-float [backdrop-filter:var(--backdrop-popover)]",
  "transition-[border-color,background-color,box-shadow] duration-[var(--duration-fast)] ease-standard",
  "has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-focus has-[textarea:focus-visible]:outline-offset-0",
  "has-[textarea:focus-visible]:border-line-accent has-[textarea:focus-visible]:bg-chrome-hover has-[textarea:focus-visible]:[box-shadow:var(--shadow-float),var(--shadow-selection-ring)]",
].join(" ");

const STOP_BUTTON_BASE_CLASS =
  "agent-control inline-flex items-center justify-center gap-1 border border-line-subtle text-ink-muted text-xs cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:border-line-danger hover:text-danger [&>svg]:size-3 max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11";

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

export function ChatScrollViewport(props: {
  resetKey: string;
  itemCount: number;
  ariaLive?: "polite" | "off" | undefined;
  class?: string | undefined;
  ref?: ((el: HTMLDivElement) => void) | undefined;
  onScroller?: ((scroller: ReturnType<typeof followConversation> | undefined) => void) | undefined;
  children: JSX.Element;
}) {
  const [atBottom, setAtBottom] = createSignal(true);
  const [unreadWhileScrolled, setUnreadWhileScrolled] = createSignal(0);
  let scroller: ReturnType<typeof followConversation> | undefined;
  let lastCount = 0;

  onSettled(() => () => {
    scroller?.dispose();
    scroller = undefined;
    props.onScroller?.(undefined);
  });

  createChangeEffect(
    () => props.resetKey,
    () => {
      lastCount = props.itemCount;
      setUnreadWhileScrolled(0);
      setAtBottom(true);
      scroller?.reset();
    },
  );

  createChangeEffect(
    () => props.itemCount,
    (count) => {
      if (atBottom()) {
        setUnreadWhileScrolled(0);
      } else if (count > lastCount) {
        setUnreadWhileScrolled((prev) => prev + (count - lastCount));
      }
      lastCount = count;
    },
  );

  return (
    <div class="relative flex min-h-0 flex-1 flex-col">
      <div
        class={`agent-messages conversation-history flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto overflow-x-hidden overscroll-y-contain pt-2.5 px-2.5 pb-3.5 [scrollbar-gutter:stable] [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent]${props.class ? ` ${props.class}` : ""}`}
        aria-live={props.ariaLive}
        ref={(element) => {
          props.ref?.(element);
          scroller?.dispose();
          scroller = followConversation(element, {
            onAtBottomChange: (next) => {
              setAtBottom(next);
              if (next) setUnreadWhileScrolled(0);
            },
          });
          props.onScroller?.(scroller);
        }}
      >
        {props.children}
      </div>
      <Show when={!atBottom()}>
        <button
          type="button"
          class="chat-scroll-bottom-fab absolute right-3 bottom-2.5 z-[3] inline-flex items-center justify-center gap-1 min-w-8 h-8 max-[760px]:min-w-11 max-[760px]:h-11 pointer-coarse:min-w-11 pointer-coarse:h-11 px-2 rounded-pill border border-glass-border-strong bg-popover [backdrop-filter:var(--backdrop-chrome)] text-ink shadow-control cursor-pointer transition-[background-color,border-color,transform] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-chrome-hover active:scale-95"
          aria-label={t("desktop.scrollToBottomAria")}
          onClick={() => scroller?.scrollToBottom("smooth")}
        >
          <NotificationBadge count={unreadWhileScrolled()} tone="accent" />
          <span
            class="inline-grid place-items-center text-ink-muted [&_svg]:size-3.5 [&_svg]:-rotate-90"
            aria-hidden="true"
          >
            <Icon name="arrow-left" />
          </span>
        </button>
      </Show>
    </div>
  );
}

export interface UnifiedChatComposerProps {
  desktop?: DesktopContext | undefined;
  layout?: "grid" | "stacked" | undefined;
  formClass?: string | undefined;
  showDropHint?: boolean | undefined;
  onSubmit: (event: SubmitEvent) => void;
  beforeTextarea?: JSX.Element | undefined;
  afterTextarea?: JSX.Element | undefined;
  showTextarea?: boolean | undefined;
  textareaClass?: string | undefined;
  textareaRef?: ((element: HTMLTextAreaElement) => void) | undefined;
  value?: string | undefined;
  onValueChange?: ((value: string) => void) | undefined;
  onKeyDown?: ((event: KeyboardEvent) => void) | undefined;
  placeholder: string;
  ariaLabel: string;
  disabled?: boolean | undefined;
  attachments?:
    | {
        readonly scopeKey: string;
        readonly privacy?: "send" | "personal" | undefined;
      }
    | undefined;
  toolbarStart?: JSX.Element | undefined;
  showVoice?: boolean | undefined;
  voiceDisabled?: boolean | undefined;
  onTranscript?: ((transcript: string) => void) | undefined;
  showStop?: boolean | undefined;
  stopDisabled?: boolean | undefined;
  stopAriaLabel?: string | undefined;
  stopTip?: string | undefined;
  stopSrLabel?: string | undefined;
  stopGuardActive?: boolean | undefined;
  stopClass?: string | undefined;
  onStop?: (() => void) | undefined;
  extraActions?: JSX.Element | undefined;
  showSubmit?: boolean | undefined;
  submitDisabled?: boolean | undefined;
  submitIcon?: IconName | undefined;
  submitLabel?: string | undefined;
  submitSrLabel?: string | undefined;
  submitAriaLabel: string;
  submitTip?: string | undefined;
  submitTipKbd?: string | undefined;
  submitTitle?: string | undefined;
}

export function UnifiedChatComposer(props: UnifiedChatComposerProps) {
  let textareaElement: HTMLTextAreaElement | undefined;
  const drop = createComposerTicketDrop(() => props.desktop);
  const stacked = () => props.layout === "stacked";

  const renderTextarea = () => (
    <Textarea
      rows={1}
      name="message"
      class={`${COMPOSER_TEXTAREA_CLASS}${props.textareaClass ? ` ${props.textareaClass}` : ""}`}
      aria-label={props.ariaLabel}
      placeholder={props.placeholder}
      disabled={props.disabled}
      {...(props.value !== undefined ? { value: props.value } : {})}
      onKeyDown={(event) => {
        if (props.onKeyDown) props.onKeyDown(event);
        else composerKeyDown(event);
      }}
      onValueChange={(value) => {
        props.onValueChange?.(value);
        resizeIfMounted(textareaElement);
      }}
      ref={(element) => {
        textareaElement = element;
        props.textareaRef?.(element);
      }}
    />
  );

  const renderTextareaSlot = () => (
    <Show when={props.showTextarea ?? true}>
      <Show when={props.attachments} fallback={renderTextarea()}>
        {(attachments) => (
          <TextareaAttachments
            disabled={Boolean(props.disabled)}
            scopeKey={attachments().scopeKey}
            privacy={attachments().privacy ?? "send"}
          >
            {renderTextarea()}
          </TextareaAttachments>
        )}
      </Show>
    </Show>
  );

  const renderActions = () => (
    <div
      class={`composer-actions flex flex-none items-center gap-1.5${
        stacked() ? "" : " [grid-area:send] m-0 justify-self-end self-center"
      }`}
    >
      <Show when={(props.showVoice ?? true) && props.onTranscript}>
        <VoiceInputButton
          compact
          disabled={props.voiceDisabled ?? props.disabled}
          onTranscript={(transcript) => props.onTranscript?.(transcript)}
        />
      </Show>
      <Show when={props.showStop && props.onStop}>
        <button
          type="button"
          class={`${STOP_BUTTON_BASE_CLASS} ${props.stopClass ?? "h-7 px-2 rounded-pill bg-card-hover/80"}`}
          aria-label={props.stopAriaLabel ?? t("common.stop")}
          data-tip={props.stopTip ?? props.stopAriaLabel ?? t("common.stop")}
          disabled={props.stopDisabled}
          data-stop-guard={props.stopGuardActive ? "true" : undefined}
          onClick={() => {
            if (props.stopGuardActive) return;
            props.onStop?.();
          }}
        >
          <Icon name="stop" />
          <span class="sr-only">
            {props.stopSrLabel ?? props.stopAriaLabel ?? t("common.stop")}
          </span>
        </button>
      </Show>
      {props.extraActions}
      <Show when={props.showSubmit ?? true}>
        <button
          type="submit"
          class={COMPOSER_PRIMARY_BUTTON_CLASS}
          aria-label={props.submitAriaLabel}
          data-tip={props.submitTip}
          data-tip-kbd={props.submitTipKbd}
          disabled={props.submitDisabled}
          title={props.submitTitle}
        >
          <Icon name={props.submitIcon ?? "send"} />
          <Show
            when={props.submitLabel}
            fallback={<span class="sr-only">{props.submitSrLabel ?? props.submitAriaLabel}</span>}
          >
            {(label) => label()}
          </Show>
        </button>
      </Show>
    </div>
  );

  return (
    <form
      class={
        stacked()
          ? `flex flex-col${props.formClass ? ` ${props.formClass}` : ""}`
          : `agent-composer ${props.formClass ?? ""} ${COMPOSER_FORM_CLASS}`
      }
      data-drop-target={props.desktop && drop.dropTarget() ? "true" : undefined}
      onDragEnter={props.desktop ? drop.onDragEnter : undefined}
      onDragOver={props.desktop ? drop.onDragOver : undefined}
      onDragLeave={props.desktop ? drop.onDragLeave : undefined}
      onDrop={props.desktop ? drop.onDrop : undefined}
      onSubmit={props.onSubmit}
      onReset={handleComposerFormReset}
    >
      <Show when={props.desktop && drop.dropTarget() && (props.showDropHint ?? true)}>
        <span
          class="composer-drop-hint col-span-full inline-flex items-center gap-1.5 justify-self-start mb-1 py-0.5 px-2 border border-line-accent rounded-pill text-river-deep bg-window text-xs font-medium"
          role="status"
        >
          {t("desktop.dropTicketToReference")}
        </span>
      </Show>
      <Show
        when={stacked()}
        fallback={
          <>
            {props.beforeTextarea}
            {renderTextareaSlot()}
            {props.afterTextarea}
            <div class="agent-compose-toolbar contents">
              {props.toolbarStart}
              {renderActions()}
            </div>
          </>
        }
      >
        <div class="px-3 pt-2 pb-1">
          {props.beforeTextarea}
          {renderTextareaSlot()}
          {props.afterTextarea}
        </div>
        <div class="flex items-center justify-between gap-2 px-2.5 pb-2 pt-0.5 min-w-0">
          <div class="flex items-center gap-1.5 min-w-0">{props.toolbarStart}</div>
          {renderActions()}
        </div>
      </Show>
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

function createComposerTicketDrop(getDesktop: () => DesktopContext | undefined) {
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
    const desktop = getDesktop();
    if (!desktop) return;
    const payload = readDockDragPayload(event);
    if (payload?.kind !== "ticket") return;
    const ticket = desktop.core.board
      .ticketList()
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

export function buildSubmitAriaLabel(desktop: DesktopContext): string {
  if (desktop.presentation.canPromptBuild()) return t("desktop.sendMessage");
  return desktop.agentState.agent().state === "failed"
    ? t("desktop.retryImplementation")
    : t("desktop.startImplementation");
}

export function isBuildSubmitDisabled(desktop: DesktopContext): boolean {
  const agent = desktop.agentState.agent();
  if (desktop.core.pending() || desktop.core.assistantContextLoading()) return true;
  if (!desktop.presentation.agentViewLoaded() || desktop.presentation.agentNeedsResolution())
    return true;
  if (agent.stopPending) return true;
  if (!desktop.presentation.canPromptBuild() && !desktop.modelRelayConfigured()) return true;
  return desktop.core.board.blockersFor(desktop.core.signals.assistantTicketID() ?? "").length > 0;
}

export function buildSubmitTitle(desktop: DesktopContext): string | undefined {
  if (!desktop.modelRelayConfigured()) return t("desktop.connectModelBeforeImplement");
  return buildAgentHint(desktop.agentState.agent());
}

export function createStopGuard(showingStop: () => boolean) {
  const [stopGuardActive, setStopGuardActive] = createSignal(false);
  createChangeEffect(
    showingStop,
    (active, previous) => {
      if (active && !previous) {
        setStopGuardActive(true);
        const timer = setTimeout(() => setStopGuardActive(false), 350);
        return () => clearTimeout(timer);
      }
      if (!active) setStopGuardActive(false);
    },
    { defer: true },
  );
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

/**
 * Keyed prompt queue with built-in drain coordination, optional persistence,
 * and automatic restore on failed or rejected dispatches.
 */
export function createKeyedPromptQueue<T extends { readonly id: string }>(options: {
  key: () => string;
  canDrain: () => boolean;
  mode?: "all" | "one";
  storage?: {
    read(): Record<string, readonly T[]>;
    write(map: Record<string, readonly T[]>): void;
  };
  send: (batch: readonly T[], key: string) => Promise<boolean>;
  onSendFailure?: () => void;
}) {
  const [byKey, setByKey] = createSignal<Record<string, readonly T[]>>(
    options.storage ? options.storage.read() : {},
  );
  const [draining, setDraining] = createSignal(false);

  if (options.storage) {
    const write = options.storage.write;
    createEffect(byKey, write);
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
    () => [options.key(), options.canDrain() && !draining(), items().length] as const,
    ([key, ready, count]) => {
      if (!ready || count === 0) return;
      const takeCount = options.mode === "one" ? 1 : count;
      const taken = take(takeCount, key);
      if (taken.length === 0) return;
      setDraining(true);
      void options
        .send(taken, key)
        .then((sent) => {
          if (!sent) {
            options.onSendFailure?.();
            restore(key, taken);
          }
        })
        .catch(() => {
          options.onSendFailure?.();
          restore(key, taken);
        })
        .finally(() => setDraining(false));
    },
  );

  return { items, enqueue, remove, take, restore };
}

const outboxStorage = createPersistedQueueStorage<QueuedItem>("local", "kabiro:chat-outbox:v1");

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
  const queue = createKeyedPromptQueue<QueuedItem>({
    key: () => getDesktop().core.conversationSelection.key(),
    storage: outboxStorage,
    canDrain: () =>
      browserOnline() &&
      !getDesktop().core.assistantPending() &&
      !getDesktop().core.assistantContextLoading(),
    send: (taken) =>
      getDesktop().commands.conversationCommands.sendProjectMessage(
        taken.map((item) => item.text).join("\n\n"),
        undefined,
        undefined,
        taken[taken.length - 1]?.studioFocus,
      ),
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
