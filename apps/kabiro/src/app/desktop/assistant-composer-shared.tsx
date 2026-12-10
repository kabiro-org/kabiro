import { createEffect, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type { PersonalCodingDirtyFile } from "../../coding/workspace/contracts";
import { insertDictatedText, VoiceInputButton } from "../../integrations/voice/client";
import { readAttachmentContent } from "../../planning/attachments/composer";
import { type TranslationKey, t } from "../i18n/client";
import { createChangeEffect } from "../realtime/reads";
import { Icon } from "../ui/icon";
import {
  COMPOSER_FORM_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  resizeComposer,
} from "../ui/client";
import { buildAgentHint } from "./kabiro-agent-state";
import type {
  AssistantPanelModel,
  ComposerRequest,
  InterviewReplyTarget,
} from "./kabiro-view-models";
import { insertTicketIntoComposer } from "./orchestrator-objects";
import { DOCK_DRAG_MIME, readDockDragPayload } from "./top-dock";

export { COMPOSER_FORM_CLASS, COMPOSER_PRIMARY_BUTTON_CLASS, COMPOSER_TEXTAREA_CLASS };

export function resizeIfMounted(element: HTMLTextAreaElement | undefined): void {
  if (element) resizeComposer(element);
}

function applyComposerRequestToTextarea(
  request: ComposerRequest,
  textarea: HTMLTextAreaElement,
  disabled: boolean,
): void {
  if (
    request.text &&
    (request.replace || !textarea.value.trim()) &&
    (!disabled || !request.replace)
  ) {
    textarea.value = request.text;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    if (request.replace) {
      textarea.setSelectionRange(request.text.length, request.text.length);
    }
  }
  if (request.focus && !disabled) {
    textarea.focus({ preventScroll: true });
  }
}

export function handleComposerFormReset(event: Event & { currentTarget: HTMLFormElement }): void {
  const input = event.currentTarget.querySelector("textarea");
  queueMicrotask(() => {
    if (input) resizeComposer(input);
  });
}

const hasDockDragType = (event: DragEvent): boolean =>
  Boolean(
    event.dataTransfer?.types && Array.from(event.dataTransfer.types).includes(DOCK_DRAG_MIME),
  );

export function createComposerTicketDrop(getModel: () => AssistantPanelModel) {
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
    const ticket = getModel()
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

export function findReviewTicketID(model: AssistantPanelModel): string | undefined {
  const next = model.nextInboxItem?.();
  return next && next.target === "review" && next.ticketId ? next.ticketId : undefined;
}

export function bindComposerRequestSync(
  getModel: () => AssistantPanelModel,
  textareaElement: () => HTMLTextAreaElement | undefined,
  isDisabled: () => boolean,
) {
  createChangeEffect(
    () => [getModel().composerRequest(), textareaElement(), isDisabled()] as const,
    ([request, textarea, disabled]) => {
      if (!request || !textarea) return;
      if (getModel().assistantContextLoading()) return;
      applyComposerRequestToTextarea(request, textarea, disabled);
      getModel().consumeComposerRequest(request.nonce);
    },
  );
}

export function dictateIntoTextarea(textarea: HTMLTextAreaElement | undefined, transcript: string) {
  if (!textarea) return;
  insertDictatedText(textarea, transcript);
  resizeComposer(textarea);
}

export function ComposerDropHint(props: { visible: boolean }) {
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
  starting: "desktop.changeStateStarting",
  active: "desktop.changeStateActive",
  cancelling: "desktop.changeStateCancelling",
  cancelled: "desktop.changeStateCancelled",
  failed: "desktop.changeStateFailed",
  delivering: "desktop.changeStateDelivering",
  delivered: "desktop.changeStateDelivered",
  working: "desktop.changeStateWorking",
  verifying: "desktop.changeStateVerifying",
};

function localizeChangeState(state: string | undefined): string {
  const key = state ? CHANGE_STATE_KEYS[state] : undefined;
  return t(key ?? "desktop.stateUnavailable");
}

function isBuildErrorVisible(model: AssistantPanelModel): boolean {
  const agent = model.agent();
  if (!agent.lastError) return false;
  return !(agent.stopPending && agent.lastError.startsWith("Stop remains unconfirmed."));
}

export function buildTextareaPlaceholder(model: AssistantPanelModel): string {
  if (model.codingWriterBlocked()) return t("desktop.placeholderWriterBlocked");
  const state = model.agent().state;
  if (state === "failed") return t("desktop.placeholderBuildFailed");
  if (state === "stopped") return t("desktop.placeholderBuildDefault");
  if (model.agentTurnBusy()) return t("desktop.placeholderBuildBusy");
  return t("desktop.placeholderBuildDefault");
}

function buildSubmitAriaLabel(model: AssistantPanelModel): string {
  if (model.canPromptBuild()) return t("desktop.sendMessage");
  return model.agent().state === "failed"
    ? t("desktop.retryImplementation")
    : t("desktop.startImplementation");
}

function isBuildSubmitDisabled(model: AssistantPanelModel): boolean {
  const agent = model.agent();
  if (model.pending() || model.assistantContextLoading() || model.codingWriterBlocked()) {
    return true;
  }
  if (!model.agentViewLoaded() || model.agentNeedsResolution()) return true;
  if (agent.commitOperation || agent.stopPending) return true;
  if (!model.canPromptBuild() && !model.modelRelayConfigured()) return true;
  return model.blockersFor(model.assistantTicketID() ?? "").length > 0;
}

function buildSubmitTitle(model: AssistantPanelModel): string | undefined {
  if (!model.modelRelayConfigured()) return t("desktop.connectModelBeforeImplement");
  return buildAgentHint(model.agent());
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

export function BuildStatusNotices(props: { model: AssistantPanelModel }) {
  return (
    <>
      <Show when={isBuildErrorVisible(props.model)}>
        <p class="inline-error" role="alert">
          {props.model.agent().lastError}
        </p>
      </Show>
      <Show when={props.model.agentViewLoaded() && !props.model.agentCanRun()}>
        <p class="agent-unavailable m-1 py-2 px-3 border-0 rounded-xs text-ink-muted bg-metadata text-sm">
          {props.model.threadChange()?.state === "branch-pending"
            ? t("desktop.branchPendingNotice")
            : t("desktop.ticketReadOnlyNotice", {
                state: localizeChangeState(props.model.threadChange()?.state),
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
  model: AssistantPanelModel;
  showingStop: boolean;
  stopGuardActive: boolean;
  onTranscript: (transcript: string) => void;
}) {
  return (
    <div class="composer-actions [grid-area:send] m-0 justify-self-end self-center flex flex-none items-center gap-1.5">
      <Show when={props.model.canPromptBuild()}>
        <VoiceInputButton
          compact
          disabled={props.model.pending() || props.model.assistantContextLoading()}
          onTranscript={props.onTranscript}
        />
      </Show>
      <Show
        when={props.showingStop}
        fallback={
          <button
            type="submit"
            class={COMPOSER_PRIMARY_BUTTON_CLASS}
            aria-label={buildSubmitAriaLabel(props.model)}
            disabled={isBuildSubmitDisabled(props.model)}
            title={buildSubmitTitle(props.model)}
          >
            <Icon name={props.model.canPromptBuild() ? "send" : "play"} />
            <Show
              when={!props.model.canPromptBuild()}
              fallback={
                <span class="sr-only">
                  {props.model.agent().state === "stopped" ? t("common.resume") : t("common.send")}
                </span>
              }
            >
              {props.model.agent().state === "failed" ? t("common.retry") : t("common.start")}
            </Show>
          </button>
        }
      >
        <button
          type="button"
          class="agent-control inline-flex items-center justify-center gap-1.5 h-8 px-2 border border-line-subtle rounded-xs text-ink-muted bg-card-hover text-xs [&>svg]:size-3 max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11"
          aria-label={
            props.model.agentNeedsResolution()
              ? t("desktop.stopUnresolvedTurn")
              : t("desktop.stopCoding")
          }
          disabled={props.model.pending() || props.model.agent().stopPending}
          data-stop-guard={props.stopGuardActive ? "true" : undefined}
          onClick={() => {
            if (props.stopGuardActive) return;
            void props.model.stopAgent();
          }}
        >
          <Icon name="stop" />
          <span class="sr-only">
            {props.model.agentNeedsResolution()
              ? t("desktop.stopUnresolvedTurn")
              : t("common.stop")}
          </span>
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

const OUTBOX_STORAGE_KEY = "kabiro:chat-outbox:v1";

type QueuedItem = { id: string; text: string; studioFocus?: StudioFocus | undefined };
type QueuedMap = Record<string, ReadonlyArray<QueuedItem>>;

function isQueuedItem(item: unknown): item is QueuedItem {
  return (
    Boolean(item) &&
    typeof item === "object" &&
    typeof (item as { id?: unknown }).id === "string" &&
    typeof (item as { text?: unknown }).text === "string"
  );
}

function readPersistedOutbox(): QueuedMap {
  try {
    const raw = localStorage.getItem(OUTBOX_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: QueuedMap = {};
    for (const [key, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const valid = list.filter(isQueuedItem);
      if (valid.length > 0) out[key] = valid;
    }
    return out;
  } catch {
    return {};
  }
}

function persistOutbox(map: QueuedMap): void {
  try {
    const cleaned: QueuedMap = {};
    for (const [key, list] of Object.entries(map)) {
      if (list.length > 0) cleaned[key] = list;
    }
    if (Object.keys(cleaned).length === 0) localStorage.removeItem(OUTBOX_STORAGE_KEY);
    else localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(cleaned));
  } catch {
    /* Outbox remains active in memory. */
  }
}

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
  model: AssistantPanelModel,
  replyTarget: InterviewReplyTarget | undefined,
): string {
  if (replyTarget) {
    if (replyTarget.question.type === "free-text") {
      return replyTarget.question.placeholder || t("desktop.writeYourAnswerPlaceholder");
    }
    return t("desktop.customAnswerPlaceholder");
  }
  if (model.assistantPending()) return t("desktop.queueNextMessagePlaceholder");
  return model.conversationPlaceholder();
}

export function createConversationOutbox(getModel: () => AssistantPanelModel) {
  const [queuedByThread, setQueuedByThread] = createSignal<QueuedMap>(readPersistedOutbox());
  const browserOnline = createBrowserOnlineSignal();
  const [dispatchingQueue, setDispatchingQueue] = createSignal(false);

  createEffect(queuedByThread, persistOutbox);

  const threadKey = () => getModel().assistantKey();
  const queuedMessages = () => queuedByThread()[threadKey()] ?? [];

  function removeQueued(id: string) {
    const key = threadKey();
    setQueuedByThread((previous) => ({
      ...previous,
      [key]: (previous[key] ?? []).filter((item) => item.id !== id),
    }));
  }

  function enqueue(text: string, focus: StudioFocus | undefined) {
    const key = threadKey();
    setQueuedByThread((previous) => ({
      ...previous,
      [key]: [
        ...(previous[key] ?? []),
        { id: crypto.randomUUID(), text, ...(focus ? { studioFocus: focus } : {}) },
      ],
    }));
  }

  function restoreBatch(key: string, batch: ReadonlyArray<QueuedItem>) {
    setQueuedByThread((previous) => ({
      ...previous,
      [key]: [...batch, ...(previous[key] ?? [])],
    }));
  }

  function flushBatch(key: string, send: NonNullable<AssistantPanelModel["sendProjectMessage"]>) {
    const batch = queuedByThread()[key] ?? [];
    if (batch.length === 0) return;
    const combinedText = batch.map((item) => item.text).join("\n\n");
    const queuedFocus = batch[batch.length - 1]?.studioFocus;
    setDispatchingQueue(true);
    setQueuedByThread((previous) => ({
      ...previous,
      [key]: (previous[key] ?? []).slice(batch.length),
    }));
    void send(combinedText, queuedFocus)
      .then((sent) => {
        if (sent === false) restoreBatch(key, batch);
      })
      .catch(() => {
        // Restore at front of outbox if dispatch failed before admission.
        restoreBatch(key, batch);
      })
      .finally(() => {
        setDispatchingQueue(false);
      });
  }

  // Offline-first outbox & Linear immediacy: flush the next queued message as soon as online and idle.
  createChangeEffect(
    () =>
      [
        browserOnline(),
        getModel().assistantPending(),
        getModel().assistantContextLoading(),
        dispatchingQueue(),
        threadKey(),
        queuedMessages().length,
      ] as const,
    ([online, pending, loading, dispatching, key, count]) => {
      const send = getModel().sendProjectMessage;
      if (!online || pending || loading || count === 0 || dispatching || !send) return;
      flushBatch(key, send);
    },
  );

  return { browserOnline, queuedMessages, removeQueued, enqueue };
}

export function QueuedMessagesStrip(props: {
  messages: readonly QueuedItem[];
  online: boolean;
  onRemove: (id: string) => void;
}) {
  return (
    <Show when={props.messages.length > 0}>
      <div
        class="chat-queued-strip grid gap-1 mb-1.5 py-1.5 px-2.5 border border-line-accent rounded-sm bg-[color-mix(in_srgb,var(--material-accent)_65%,var(--material-card))]"
        role="status"
        aria-label={t("desktop.queuedMessagesAria")}
      >
        <span class="chat-queued-badge text-river-deep font-mono text-[10.5px] font-semibold leading-[1.2] tracking-[0.04em] uppercase">
          {props.online ? t("desktop.queuedSendsNext") : t("desktop.offlineSendsOnline")}
        </span>
        <ul class="chat-queued-list grid gap-1 m-0 p-0 list-none">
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
  model: AssistantPanelModel,
  enqueue: (text: string, focus: StudioFocus | undefined) => void,
): void {
  const { input, text } = readMessageFromForm(form);
  if (!text) return;
  enqueue(text, model.activeStudioFocus?.());
  form.reset();
  if (input) {
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

export async function submitInterviewReply(
  form: HTMLFormElement,
  model: AssistantPanelModel,
  target: InterviewReplyTarget,
  onClearReplyTarget?: () => void,
): Promise<void> {
  const { text: customText } = readMessageFromForm(form);
  if (!customText && target.selectedOptionIds.length === 0) return;
  onClearReplyTarget?.();
  form.reset();
  const selectedOptionIds =
    target.question.type === "single-select" && customText ? [] : target.selectedOptionIds;
  await model.submitInterviewAnswer(target.entryID, target.question, {
    selectedOptionIds,
    customText,
  });
}

function dirtyFileMarker(status: PersonalCodingDirtyFile["status"]): string {
  if (status === "untracked" || status === "added") return "+";
  if (status === "deleted") return "-";
  return "~";
}

export function PersonalCodingDirtyBar(props: {
  dirtyFiles: readonly PersonalCodingDirtyFile[];
  canUndoLast: boolean;
  diffOpen: boolean;
  activeDiff: { path: string; diff: string } | null;
  diffLoading: boolean;
  actionBusy: boolean;
  shipping: boolean;
  isWorking: boolean;
  onToggleDiff: () => void;
  onUndoLast: () => void;
  onDiscard: (path?: string) => void;
  onOpenFileDiff: (path: string) => void;
  onShipToReview: () => void;
}) {
  return (
    <div class="overflow-hidden rounded-[8px] border border-line-subtle bg-card/90 text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
        <div class="flex items-center gap-2 font-mono text-[11px] text-ink-soft">
          <span class="size-1.5 rounded-full bg-river-deep" />
          <span>
            {t("desktop.workspaceFilesChanged", { count: String(props.dirtyFiles.length) })}
          </span>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent p-0 font-sans text-[11px] font-medium text-river-deep hover:underline"
            onClick={() => props.onToggleDiff()}
          >
            {t("desktop.workspaceDiff")}
          </button>
        </div>
        <div class="flex items-center gap-2">
          <Show when={props.canUndoLast}>
            <button
              type="button"
              disabled={props.actionBusy || props.isWorking}
              class="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-ink-muted hover:text-ink disabled:opacity-45"
              onClick={() => props.onUndoLast()}
            >
              {t("desktop.workspaceUndoLast")}
            </button>
          </Show>
          <button
            type="button"
            disabled={props.actionBusy || props.isWorking}
            class="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-ink-faint hover:text-danger disabled:opacity-45"
            onClick={() => props.onDiscard()}
          >
            {t("desktop.workspaceDiscardAll")}
          </button>
          <button
            type="button"
            disabled={props.shipping || props.isWorking}
            class="inline-flex h-6 cursor-pointer items-center rounded-[5px] border-0 bg-river-deep px-2 text-[11px] font-medium text-white shadow-none hover:opacity-90 disabled:opacity-45"
            onClick={() => props.onShipToReview()}
          >
            {props.shipping ? t("desktop.workspaceShipping") : t("desktop.workspaceShipToReview")}
          </button>
        </div>
      </div>

      <Show when={props.diffOpen}>
        <div class="grid max-h-56 gap-1 overflow-y-auto border-t border-line-subtle bg-window/65 p-2">
          <For each={props.dirtyFiles}>
            {(file) => (
              <div class="grid gap-1">
                <div class="flex items-center justify-between gap-2 rounded-[5px] px-2 py-1 font-mono text-[11px] hover:bg-code/70">
                  <button
                    type="button"
                    class="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-ink"
                    onClick={() => props.onOpenFileDiff(file.path)}
                  >
                    <span class="mr-1.5 text-ink-faint">{dirtyFileMarker(file.status)}</span>
                    {file.path}
                  </button>
                  <button
                    type="button"
                    disabled={props.actionBusy}
                    class="flex-none cursor-pointer border-0 bg-transparent p-0 font-sans text-[10.5px] text-ink-faint hover:text-danger"
                    onClick={() => props.onDiscard(file.path)}
                  >
                    {t("desktop.workspaceDiscardFile")}
                  </button>
                </div>
                <Show when={props.activeDiff?.path === file.path}>
                  <pre class="m-0 max-h-40 overflow-auto rounded-[6px] bg-code p-2 font-mono text-[10.5px] leading-snug text-ink-soft">
                    {props.diffLoading
                      ? t("desktop.workspaceLoadingDiff")
                      : props.activeDiff?.diff || t("desktop.workspaceNoDiff")}
                  </pre>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
