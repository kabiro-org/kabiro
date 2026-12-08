import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import { buildAgentHint } from "./agent-view-state";
import { composerKeyDown, resizeComposer } from "./assistant-interaction";
import { readAttachmentContent } from "../../planning/attachments/composer";
import { TextareaAttachments } from "../../planning/attachments/ui";
import { type TranslationKey, t } from "../i18n/client";
import { Icon } from "../ui/icon";
import { ChatSkillPicker } from "../../agents/skills/chat-picker";
import { Textarea } from "../ui/input";
import { insertDictatedText, VoiceInputButton } from "../../integrations/voice/client";
import { activeIDEFile } from "./ide-coding-bridge";
import type {
  AssistantPanelModel,
  ComposerRequest,
  InterviewReplyTarget,
} from "./kabiro-view-models";
import { ChatObjectPicker, insertTicketIntoComposer } from "./orchestrator-objects";
import { StudioFocusChip } from "./studio-focus-chip";
import { DOCK_DRAG_MIME, readDockDragPayload } from "./top-dock";

const OUTBOX_STORAGE_KEY = "kabiro:chat-outbox:v1";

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

const COMPOSER_FORM_CLASS = [
  COMPOSER_LAYOUT_CLASSES,
  COMPOSER_AREA_CLASSES,
  COMPOSER_ATTACHMENT_CLASSES,
].join(" ");

const COMPOSER_TEXTAREA_CLASS = [
  "w-full min-h-[1.5rem] max-h-[var(--agent-composer-max-height)] py-0.5 px-0 overflow-y-auto resize-none",
  "border-0 rounded-none outline-0 text-ink bg-transparent shadow-none font-[inherit] leading-[var(--leading-body)]",
  "caret-focus placeholder:text-ink-muted placeholder:opacity-100",
  "max-[760px]:min-h-11 max-[760px]:text-lg pointer-coarse:min-h-11 pointer-coarse:text-lg",
].join(" ");

const COMPOSER_PRIMARY_BUTTON_CLASS = [
  "agent-control primary inline-flex items-center justify-center gap-1.5 min-w-[var(--control-height)] h-[var(--control-height)] px-2",
  "border border-[color-mix(in_srgb,var(--color-river-deep)_64%,white_36%)] rounded-pill text-ink-inverse bg-river-deep",
  "[background-image:var(--material-primary-sheen)] shadow-primary text-xs",
  "transition-[background,transform,opacity] duration-[var(--duration-fast)] ease-standard",
  "hover:not-disabled:bg-river-deep hover:not-disabled:[background-image:var(--material-primary-sheen-hover)]",
  "active:not-disabled:scale-[0.96] motion-reduce:active:not-disabled:transform-none disabled:opacity-45",
  "[&>svg]:size-[var(--control-icon-size)] max-[760px]:min-w-11 max-[760px]:h-11 pointer-coarse:min-w-11 pointer-coarse:h-11",
].join(" ");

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

function resizeIfMounted(element: HTMLTextAreaElement | undefined): void {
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

function createComposerTicketDrop(getModel: () => AssistantPanelModel) {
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

function findReviewTicketID(model: AssistantPanelModel): string | undefined {
  const next = model.nextInboxItem?.();
  return next && next.target === "review" && next.ticketId ? next.ticketId : undefined;
}

function isBuildErrorVisible(model: AssistantPanelModel): boolean {
  const agent = model.agent();
  if (!agent.lastError) return false;
  return !(agent.stopPending && agent.lastError.startsWith("Stop remains unconfirmed."));
}

function buildTextareaPlaceholder(model: AssistantPanelModel): string {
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

function conversationTextareaPlaceholder(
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

function bindComposerRequestSync(
  getModel: () => AssistantPanelModel,
  textareaElement: () => HTMLTextAreaElement | undefined,
  isDisabled: () => boolean,
) {
  createEffect(
    () => [getModel().composerRequest(), textareaElement(), isDisabled()] as const,
    ([request, textarea, disabled]) => {
      if (!request || !textarea) return;
      if (getModel().assistantContextLoading()) return;
      applyComposerRequestToTextarea(request, textarea, disabled);
      getModel().consumeComposerRequest(request.nonce);
    },
  );
}

function dictateIntoTextarea(textarea: HTMLTextAreaElement | undefined, transcript: string) {
  if (!textarea) return;
  insertDictatedText(textarea, transcript);
  resizeComposer(textarea);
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

function createStopGuard(showingStop: () => boolean) {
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

function BuildStatusNotices(props: { model: AssistantPanelModel }) {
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

function AttachedIDEFileChip(props: { path: string; onDismiss: (path: string) => void }) {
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

function BuildComposerActions(props: {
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

function prependActiveIDEFile(textarea: HTMLTextAreaElement | undefined, filePath: string): void {
  if (!textarea?.value.trim()) return;
  const prefix = `[Active file: ${filePath}]\n`;
  if (!textarea.value.startsWith(prefix)) {
    textarea.value = `${prefix}${textarea.value}`;
  }
}

export function BuildComposerSection(props: { model: AssistantPanelModel }) {
  const drop = createComposerTicketDrop(() => props.model);
  const [textareaElement, setTextareaElement] = createSignal<HTMLTextAreaElement | undefined>();
  let buildTextarea: HTMLTextAreaElement | undefined;
  const [dismissedFile, setDismissedFile] = createSignal<string | undefined>(undefined);
  const attachedIDEFile = createMemo(() => {
    const file = activeIDEFile();
    if (!file?.path || dismissedFile() === file.path) return undefined;
    return file;
  });
  const showingStop = () => props.model.agentNeedsResolution() || props.model.agentTurnBusy();
  const stopGuardActive = createStopGuard(showingStop);
  const buildInputDisabled = () => props.model.pending() || props.model.assistantContextLoading();

  bindComposerRequestSync(() => props.model, textareaElement, buildInputDisabled);

  function handleBuildSubmit(event: SubmitEvent) {
    if (!props.model.canPromptBuild()) {
      event.preventDefault();
      void props.model.startAgent();
      return;
    }
    const file = attachedIDEFile();
    if (file) prependActiveIDEFile(buildTextarea, file.path);
    void props.model.promptAgent(event);
  }

  return (
    <>
      <BuildStatusNotices model={props.model} />
      <Show when={props.model.agentCanRun()}>
        <form
          class={`agent-composer build-composer ${COMPOSER_FORM_CLASS}`}
          data-drop-target={drop.dropTarget() ? "true" : undefined}
          onDragEnter={drop.onDragEnter}
          onDragOver={drop.onDragOver}
          onDragLeave={drop.onDragLeave}
          onDrop={drop.onDrop}
          onSubmit={handleBuildSubmit}
          onReset={handleComposerFormReset}
        >
          <ComposerDropHint visible={drop.dropTarget() && props.model.canPromptBuild()} />
          <Show when={props.model.canPromptBuild() ? attachedIDEFile() : undefined}>
            {(file) => <AttachedIDEFileChip path={file().path} onDismiss={setDismissedFile} />}
          </Show>
          <Show when={props.model.canPromptBuild()}>
            <TextareaAttachments
              disabled={buildInputDisabled()}
              scopeKey={props.model.agentCommandScope(
                "change-prompt",
                props.model.threadChange()?.id,
              )}
            >
              <Textarea
                rows={1}
                class={COMPOSER_TEXTAREA_CLASS}
                onKeyDown={composerKeyDown}
                onValueChange={() => resizeIfMounted(buildTextarea)}
                ref={(element) => {
                  buildTextarea = element;
                  setTextareaElement(element);
                  props.model.restoreMessageDraft(element, () =>
                    props.model.agentCommandScope("change-prompt", props.model.threadChange()?.id),
                  );
                }}
                name="message"
                aria-label={t("desktop.messageConversationAria")}
                placeholder={buildTextareaPlaceholder(props.model)}
                disabled={buildInputDisabled()}
              />
            </TextareaAttachments>
          </Show>
          <div class="agent-compose-toolbar contents">
            <Show when={props.model.canPromptBuild()}>
              <ChatSkillPicker
                projectID={props.model.selectedProjectID()}
                workType="build"
                changeID={props.model.threadChange()?.id}
                scope={props.model.agentCommandScope(
                  "change-prompt",
                  props.model.threadChange()?.id,
                )}
                disabled={buildInputDisabled()}
              />
              <ChatObjectPicker
                tickets={props.model.ticketList()}
                reviewTicketID={findReviewTicketID(props.model)}
                disabled={buildInputDisabled()}
              />
            </Show>
            <BuildComposerActions
              model={props.model}
              showingStop={showingStop()}
              stopGuardActive={stopGuardActive()}
              onTranscript={(transcript) => dictateIntoTextarea(buildTextarea, transcript)}
            />
          </div>
        </form>
        <Show when={!props.model.modelRelayConfigured()}>
          <p class="agent-configuration-note mt-1.5 mb-0 mx-0 py-2 px-3 border border-line-danger rounded-xs text-danger bg-danger-surface text-xs leading-[var(--leading-body)]">
            {t("desktop.modelConnectionRequired")}
          </p>
        </Show>
      </Show>
    </>
  );
}

function createConversationOutbox(getModel: () => AssistantPanelModel) {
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
  createEffect(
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

function QueuedMessagesStrip(props: {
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

function enqueueSubmittedMessage(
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

async function submitInterviewReply(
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

export function ConversationComposerForm(props: {
  model: AssistantPanelModel;
  replyTarget?: InterviewReplyTarget | undefined;
  onClearReplyTarget?: (() => void) | undefined;
}) {
  const drop = createComposerTicketDrop(() => props.model);
  const outbox = createConversationOutbox(() => props.model);
  const [textareaElement, setTextareaElement] = createSignal<HTMLTextAreaElement | undefined>();
  let chatTextarea: HTMLTextAreaElement | undefined;

  async function handleSubmit(event: SubmitEvent) {
    const target = props.replyTarget;
    if (target) {
      event.preventDefault();
      await submitInterviewReply(
        event.currentTarget as HTMLFormElement,
        props.model,
        target,
        props.onClearReplyTarget,
      );
      return;
    }
    if (!outbox.browserOnline() || props.model.assistantPending()) {
      event.preventDefault();
      enqueueSubmittedMessage(event.currentTarget as HTMLFormElement, props.model, outbox.enqueue);
      return;
    }
    await props.model.sendConversationMessage(event);
  }

  const inputDisabled = () =>
    props.model.assistantContextLoading() || !props.model.selectedProject();

  bindComposerRequestSync(() => props.model, textareaElement, inputDisabled);

  return (
    <>
      <Show when={!props.model.assistantTicketID() && props.model.activeStudioFocus?.()}>
        {(focus) => (
          <div class="flex items-center gap-1.5 px-3 pt-2.5 pb-0">
            <StudioFocusChip focus={focus()} onClear={() => props.model.clearStudioFocus?.()} />
          </div>
        )}
      </Show>
      <QueuedMessagesStrip
        messages={outbox.queuedMessages()}
        online={outbox.browserOnline()}
        onRemove={outbox.removeQueued}
      />
      <form
        class={`agent-composer conversation-composer relative z-[4] flex-none [&[hidden]]:hidden ${COMPOSER_FORM_CLASS}`}
        data-drop-target={drop.dropTarget() ? "true" : undefined}
        onDragEnter={drop.onDragEnter}
        onDragOver={drop.onDragOver}
        onDragLeave={drop.onDragLeave}
        onDrop={drop.onDrop}
        onSubmit={(event) => void handleSubmit(event)}
        onReset={handleComposerFormReset}
      >
        <ComposerDropHint visible={drop.dropTarget()} />
        <TextareaAttachments
          disabled={inputDisabled()}
          scopeKey={props.model.agentCommandScope("project-message")}
          privacy={props.model.assistantTicketID() ? "send" : "personal"}
        >
          <Textarea
            rows={1}
            class={COMPOSER_TEXTAREA_CLASS}
            onKeyDown={composerKeyDown}
            onValueChange={() => resizeIfMounted(chatTextarea)}
            ref={(element) => {
              chatTextarea = element;
              setTextareaElement(element);
              props.model.restoreMessageDraft(element, () =>
                props.model.agentCommandScope("project-message"),
              );
            }}
            name="message"
            aria-label={
              props.replyTarget
                ? t("desktop.customInterviewAnswerAria")
                : t("desktop.messageConversationAria")
            }
            placeholder={conversationTextareaPlaceholder(props.model, props.replyTarget)}
            disabled={inputDisabled()}
          />
        </TextareaAttachments>
        <div class="agent-compose-toolbar contents">
          <ChatSkillPicker
            projectID={props.model.selectedProjectID()}
            workType="planning"
            scope={props.model.agentCommandScope("project-message")}
            disabled={props.model.assistantPending()}
          />
          <ChatObjectPicker
            tickets={props.model.ticketList()}
            reviewTicketID={findReviewTicketID(props.model)}
            disabled={inputDisabled()}
          />
          <div class="composer-actions [grid-area:send] m-0 justify-self-end self-center flex flex-none items-center gap-1.5">
            <VoiceInputButton
              compact
              disabled={inputDisabled()}
              onTranscript={(transcript) => dictateIntoTextarea(chatTextarea, transcript)}
            />
            <Show when={props.model.assistantPending() && props.model.stopProjectTurn}>
              <button
                type="button"
                class="agent-control inline-flex items-center justify-center gap-1.5 h-8 px-2 border border-line-subtle rounded-xs text-ink-muted bg-card-hover text-xs cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:border-line-danger hover:text-danger [&>svg]:size-3 max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11"
                aria-label={t("desktop.stopResponse")}
                data-tip={t("desktop.stopResponse")}
                onClick={() => {
                  void props.model.stopProjectTurn?.();
                }}
              >
                <Icon name="stop" />
                <span class="sr-only">{t("desktop.stopResponse")}</span>
              </button>
            </Show>
            <button
              type="submit"
              class={COMPOSER_PRIMARY_BUTTON_CLASS}
              aria-label={
                props.model.assistantPending()
                  ? t("desktop.queueMessageAria")
                  : t("desktop.sendMessage")
              }
              data-tip={
                props.model.assistantPending()
                  ? t("desktop.queueNextMessageTip")
                  : t("desktop.sendMessage")
              }
              data-tip-kbd="Enter"
              disabled={inputDisabled()}
            >
              <Icon name="send" />
              <span class="sr-only">
                {props.model.assistantPending() ? t("desktop.queueShort") : t("common.send")}
              </span>
            </button>
          </div>
        </div>
      </form>
    </>
  );
}
