import type { JSX } from "@solidjs/web";
import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import { insertDictatedText, VoiceInputButton } from "../../integrations/voice/client";
import { readAttachmentContent } from "../../planning/attachments/composer";
import { TextareaAttachments } from "../../planning/attachments/ui";
import { ticketReference } from "../../planning/projects/contracts";
import { type TranslationKey, t } from "../i18n/client";
import { browserOnline, createChangeEffect } from "../realtime/reads";
import {
  COMPOSER_FORM_CLASS,
  COMPOSER_INPUT_SHELL_BASE_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
} from "../ui/client";
import { NotificationBadge } from "../ui/feedback";
import { Icon, type IconName } from "../ui/icon";
import { Textarea } from "../ui/input";
import {
  buildAgentHint,
  composerKeyDown,
  followConversation,
  resizeComposer,
} from "./kabiro-agent-state";
import type { ComposerRequest, DesktopContext, InterviewReplyTarget } from "./kabiro-view-models";
import { StudioFocusChip } from "./studio-focus-chip";
import { DOCK_DRAG_MIME, readDockDragPayload } from "./top-dock";

export { composerKeyDown, followConversation, resizeComposer };

function insertTicketIntoComposer(
  textarea: HTMLTextAreaElement,
  ticket: { id: string; title: string },
): void {
  if (textarea.disabled) return;
  const focused = document.activeElement === textarea;
  const start = focused ? textarea.selectionStart : textarea.value.length;
  const end = focused ? textarea.selectionEnd : textarea.value.length;
  const before = textarea.value.slice(0, start);
  const after = textarea.value.slice(end);
  const inserted = `${before.length > 0 && !/\s$/.test(before) ? " " : ""}\`${ticketReference(ticket.id)}\` (${ticket.title})${after.length === 0 || !/^\s/.test(after) ? " " : ""}`;
  textarea.value = before + inserted + after;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.focus({ preventScroll: true });
  textarea.setSelectionRange(start + inserted.length, start + inserted.length);
}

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

export function ChatWorkingBubble(props: {
  label: string;
  ariaLabel?: string | undefined;
  class?: string | undefined;
}) {
  return (
    <div
      class={`agent-message assistant is-working-bubble inline-flex items-center gap-2 self-start mt-2 first:mt-0 px-1 py-0.5 text-xs${props.class ? ` ${props.class}` : ""}`}
      role="status"
      aria-label={props.ariaLabel}
      aria-busy="true"
    >
      <span class="chat-working-label text-shimmer font-medium">{props.label}</span>
    </div>
  );
}

export function ChatEmptyState(props: {
  icon: IconName;
  title?: string | undefined;
  body: string;
}) {
  return (
    <div class="agent-empty compact my-auto flex-1 flex! flex-col! items-center! justify-center! gap-2 py-6 px-4 text-center">
      <span class="inline-grid size-9 place-items-center rounded-pill bg-accent text-river-deep [&_svg]:size-4">
        <Icon name={props.icon} />
      </span>
      <Show when={props.title}>
        {(title) => <h3 class="m-0 text-sm font-semibold text-ink">{title()}</h3>}
      </Show>
      <p class="m-0 max-w-[34ch] text-xs leading-relaxed text-ink-muted">{props.body}</p>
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
  const resetKey = createMemo(() => props.resetKey);
  const [atBottom, setAtBottom] = createSignal(() => {
    resetKey();
    return true;
  });
  const [unread, setUnread] = createSignal(() => {
    resetKey();
    return 0;
  });
  let scroller: ReturnType<typeof followConversation> | undefined;
  let lastKey = untrack(resetKey);
  let lastCount = untrack(() => props.itemCount);

  onSettled(() => () => {
    scroller?.dispose();
    scroller = undefined;
    props.onScroller?.(undefined);
  });

  createChangeEffect(
    () => [resetKey(), props.itemCount] as const,
    ([key, count]) => {
      if (key !== lastKey) {
        lastKey = key;
        lastCount = count;
        scroller?.reset();
        return;
      }
      if (untrack(atBottom)) setUnread(0);
      else if (count > lastCount) setUnread((n) => n + (count - lastCount));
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
              if (next) setUnread(0);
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
          <NotificationBadge count={unread()} tone="accent" />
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
    | { readonly scopeKey: string; readonly privacy?: "send" | "personal" | undefined }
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

const hasDockDragType = (event: DragEvent): boolean =>
  Boolean(
    event.dataTransfer?.types && Array.from(event.dataTransfer.types).includes(DOCK_DRAG_MIME),
  );

function createComposerTicketDrop(getDesktop: () => DesktopContext | undefined) {
  const [dropTarget, setDropTarget] = createSignal(false);
  const activate = (event: DragEvent, setEffect = false) => {
    if (!hasDockDragType(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (setEffect && event.dataTransfer) event.dataTransfer.dropEffect = "move";
    setDropTarget(true);
  };
  return {
    dropTarget,
    onDragEnter: (event: DragEvent) => activate(event),
    onDragOver: (event: DragEvent) => activate(event, true),
    onDragLeave: (event: DragEvent) => {
      const related = event.relatedTarget as Node | null;
      if (dropTarget() && (!related || !(event.currentTarget as HTMLElement).contains(related))) {
        setDropTarget(false);
      }
    },
    onDrop: (event: DragEvent) => {
      setDropTarget(false);
      const desktop = hasDockDragType(event) ? getDesktop() : undefined;
      const payload = desktop ? readDockDragPayload(event) : undefined;
      const ticket =
        payload?.kind === "ticket"
          ? desktop?.core.board.ticketList().find((c) => c.id === payload.ticketID)
          : undefined;
      if (!ticket) return;
      event.preventDefault();
      event.stopPropagation();
      const textarea = (event.currentTarget as HTMLFormElement).querySelector<HTMLTextAreaElement>(
        "textarea",
      );
      if (textarea) insertTicketIntoComposer(textarea, ticket);
    },
  };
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
      onKeyDown={(e) => (props.onKeyDown ? props.onKeyDown(e) : composerKeyDown(e))}
      onValueChange={(value) => {
        props.onValueChange?.(value);
        resizeIfMounted(textareaElement);
      }}
      ref={(el) => {
        textareaElement = el;
        props.textareaRef?.(el);
      }}
    />
  );

  const renderTextareaSlot = () => (
    <Show when={props.showTextarea ?? true}>
      <Show when={props.attachments} fallback={renderTextarea()}>
        {(att) => (
          <TextareaAttachments
            disabled={Boolean(props.disabled)}
            scopeKey={att().scopeKey}
            privacy={att().privacy ?? "send"}
          >
            {renderTextarea()}
          </TextareaAttachments>
        )}
      </Show>
    </Show>
  );

  const renderActions = () => (
    <div
      class={`composer-actions flex flex-none items-center gap-1.5${stacked() ? "" : " [grid-area:send] m-0 justify-self-end self-center"}`}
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
          onClick={() => !props.stopGuardActive && props.onStop?.()}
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
      onReset={(e) => {
        const input = e.currentTarget.querySelector("textarea");
        queueMicrotask(() => input && resizeComposer(input));
      }}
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

export const resizeIfMounted = (element: HTMLTextAreaElement | undefined): void => {
  if (element) resizeComposer(element);
};

export function bindComposerRequestSync(options: {
  request: () => ComposerRequest | undefined;
  consume: (nonce: number) => void;
  textarea: () => HTMLTextAreaElement | undefined;
  disabled?: () => boolean;
  blocked?: () => boolean;
  onApplyText?: (text: string, request: ComposerRequest, textarea: HTMLTextAreaElement) => void;
}) {
  const syncKey = createMemo(() => {
    const req = options.request();
    const textarea = options.textarea();
    if (!req || !textarea || options.blocked?.()) return "";
    return `${req.nonce}:${options.disabled?.() ?? false}`;
  });
  createEffect(syncKey, (key) => {
    if (!key) return;
    const req = untrack(options.request);
    const textarea = untrack(options.textarea);
    const disabled = untrack(() => options.disabled?.() ?? false);
    if (!req || !textarea) return;
    if (req.text) {
      if (options.onApplyText) options.onApplyText(req.text, req, textarea);
      else if ((req.replace || !textarea.value.trim()) && (!disabled || !req.replace)) {
        textarea.value = req.text;
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        if (req.replace) textarea.setSelectionRange(req.text.length, req.text.length);
      }
    }
    if (req.focus && !disabled && !textarea.disabled) textarea.focus({ preventScroll: true });
    options.consume(req.nonce);
  });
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
  if (!options?.onValue) return undefined;
  const existing = options.fallback ?? "";
  const next = `${existing}${existing.length > 0 && !/[\s\n]$/.test(existing) ? " " : ""}${clean}`;
  options.onValue(next);
  return next;
}

export function findReviewTicketID(desktop: DesktopContext): string | undefined {
  const next = desktop.controllers.inboxState.nextInboxItem();
  return next?.target === "review" && next.ticketId ? next.ticketId : undefined;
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

export const buildTextareaPlaceholder = (desktop: DesktopContext): string => {
  const state = desktop.agentState.agent().state;
  if (state === "failed") return t("desktop.placeholderBuildFailed");
  if (state !== "stopped" && desktop.presentation.agentTurnBusy())
    return t("desktop.queueNextMessagePlaceholder");
  return t("desktop.placeholderBuildDefault");
};

export const buildSubmitAriaLabel = (desktop: DesktopContext): string =>
  desktop.presentation.canPromptBuild()
    ? t("desktop.sendMessage")
    : t(
        desktop.agentState.agent().state === "failed"
          ? "desktop.retryImplementation"
          : "desktop.startImplementation",
      );

export const isBuildSubmitDisabled = (desktop: DesktopContext): boolean => {
  const agent = desktop.agentState.agent();
  return (
    desktop.core.pending() ||
    desktop.core.assistantContextLoading() ||
    !desktop.presentation.agentViewLoaded() ||
    agent.stopPending ||
    (!desktop.presentation.canPromptBuild() && !desktop.modelRelayConfigured()) ||
    desktop.core.board.blockersFor(desktop.core.signals.assistantTicketID() ?? "").length > 0
  );
};

export const buildSubmitTitle = (desktop: DesktopContext): string | undefined =>
  desktop.modelRelayConfigured()
    ? buildAgentHint(desktop.agentState.agent())
    : t("desktop.connectModelBeforeImplement");

export function createStopGuard(showingStop: () => boolean) {
  const [stopGuardActive, setStopGuardActive] = createSignal(false);
  let wasActive = untrack(showingStop);
  createEffect(createMemo(showingStop), (active) => {
    const prev = wasActive;
    wasActive = active;
    if (active && !prev) {
      setStopGuardActive(true);
      const timer = setTimeout(() => setStopGuardActive(false), 350);
      return () => clearTimeout(timer);
    }
    if (!active) setStopGuardActive(false);
  });
  return stopGuardActive;
}

export function BuildStatusNotices(props: { desktop: DesktopContext }) {
  const agent = () => props.desktop.agentState.agent();
  const showError = () =>
    Boolean(
      agent().lastError &&
        !(agent().stopPending && agent().lastError?.startsWith("Stop remains unconfirmed.")),
    );
  const changeState = () => props.desktop.presentation.threadChange()?.state;
  return (
    <>
      <Show when={showError()}>
        <p class="inline-error" role="alert">
          {agent().lastError}
        </p>
      </Show>
      <Show
        when={
          props.desktop.presentation.agentViewLoaded() && !props.desktop.presentation.agentCanRun()
        }
      >
        <p class="agent-unavailable m-1 py-2 px-3 border-0 rounded-xs text-ink-muted bg-metadata text-sm">
          {changeState() === "starting"
            ? t("desktop.branchPendingNotice")
            : t("desktop.ticketReadOnlyNotice", {
                state: t(
                  (changeState() ? CHANGE_STATE_KEYS[changeState() ?? ""] : undefined) ??
                    "desktop.stateUnavailable",
                ),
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
  if (!textarea.value.startsWith(prefix)) textarea.value = `${prefix}${textarea.value}`;
}

export type StoredQueuedItem = { readonly id: string; readonly text: string };
type QueuedItem = StoredQueuedItem & { readonly studioFocus?: StudioFocus | undefined };

const isStoredQueuedItem = (item: unknown): item is StoredQueuedItem =>
  Boolean(item) &&
  typeof item === "object" &&
  typeof (item as { id?: unknown }).id === "string" &&
  typeof (item as { text?: unknown }).text === "string";

export function createPersistedQueueStorage<T extends StoredQueuedItem>(
  storageKind: "local" | "session",
  key: string,
  isItem: (item: unknown) => item is T = isStoredQueuedItem as (item: unknown) => item is T,
) {
  const store = () =>
    typeof window === "undefined"
      ? undefined
      : storageKind === "local"
        ? localStorage
        : sessionStorage;
  return {
    read(): Record<string, readonly T[]> {
      try {
        const parsed = JSON.parse(store()?.getItem(key) ?? "null") as unknown;
        if (!parsed || typeof parsed !== "object") return {};
        const out: Record<string, readonly T[]> = {};
        for (const [k, list] of Object.entries(parsed as Record<string, unknown>)) {
          const valid = Array.isArray(list) ? list.filter(isItem) : [];
          if (valid.length > 0) out[k] = valid;
        }
        return out;
      } catch {
        return {};
      }
    },
    write(map: Record<string, readonly T[]>): void {
      try {
        const s = store();
        if (!s) return;
        const cleaned = Object.fromEntries(
          Object.entries(map).filter(([, list]) => list.length > 0),
        );
        if (Object.keys(cleaned).length === 0) s.removeItem(key);
        else s.setItem(key, JSON.stringify(cleaned));
      } catch {
        /* Queue remains active in memory. */
      }
    },
  };
}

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
  if (options.storage) createEffect(byKey, options.storage.write);

  const items = () => byKey()[options.key()] ?? [];
  const enqueue = (item: T, prepend = false, key = options.key()) =>
    setByKey((prev) => {
      const list = prev[key] ?? [];
      return list.some((e) => e.id === item.id)
        ? prev
        : { ...prev, [key]: prepend ? [item, ...list] : [...list, item] };
    });
  const remove = (id: string, key = options.key()) =>
    setByKey((prev) => ({ ...prev, [key]: (prev[key] ?? []).filter((item) => item.id !== id) }));
  const take = (count: number, key = options.key()): readonly T[] => {
    const batch = (untrack(byKey)[key] ?? []).slice(0, count);
    if (batch.length > 0)
      setByKey((prev) => ({ ...prev, [key]: (prev[key] ?? []).slice(batch.length) }));
    return batch;
  };
  const restore = (key: string, batch: readonly T[]) => {
    if (batch.length === 0) return;
    setByKey((prev) => {
      const current = prev[key] ?? [];
      const ids = new Set(current.map((item) => item.id));
      const missing = batch.filter((item) => !ids.has(item.id));
      return missing.length ? { ...prev, [key]: [...missing, ...current] } : prev;
    });
  };

  createChangeEffect(
    () => {
      const count = items().length;
      return options.canDrain() && !draining() && count > 0
        ? ([options.key(), count] as const)
        : undefined;
    },
    (trigger) => {
      if (!trigger) return;
      const [key, count] = trigger;
      const taken = take(options.mode === "one" ? 1 : count, key);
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
    return replyTarget.question.type === "free-text"
      ? replyTarget.question.placeholder || t("desktop.writeYourAnswerPlaceholder")
      : t("desktop.customAnswerPlaceholder");
  }
  return desktop.core.assistantPending()
    ? t("desktop.queueNextMessagePlaceholder")
    : desktop.presentation.conversationPlaceholder();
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
          {t(props.online ? "desktop.queuedSendsNext" : "desktop.offlineSendsOnline")}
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

const readMessageFromForm = (form: HTMLFormElement) => {
  const input = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
  return { input, text: input ? readAttachmentContent(input).trim() : "" };
};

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
    {
      selectedOptionIds,
      customText,
    },
  );
}
