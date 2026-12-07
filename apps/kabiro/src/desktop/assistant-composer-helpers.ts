import { createSignal, onCleanup } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import { buildAgentHint } from "../agent-view-state";
import { resizeComposer } from "../assistant-interaction";
import { type TranslationKey, t } from "../i18n/client";
import { DOCK_DRAG_MIME, readDockDragPayload } from "./dock-drag";
import type {
  AssistantPanelModel,
  ComposerRequest,
  InterviewReplyTarget,
} from "./kabiro-view-models";
import { insertTicketIntoComposer } from "./orchestrator-objects";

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

export const AGENT_INPUT_SHELL_CLASS = [
  "agent-input-shell pointer-events-auto flex flex-col shrink-0 gap-1 mt-0 mx-3.5 mb-3.5",
  "border border-glass-border-strong rounded-md bg-chrome [background-image:var(--glass-sheen)] shadow-float [backdrop-filter:var(--backdrop-popover)]",
  "transition-[border-color,background-color,box-shadow] duration-[var(--duration-fast)] ease-standard",
  "has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-focus has-[textarea:focus-visible]:outline-offset-0",
  "has-[textarea:focus-visible]:border-line-accent has-[textarea:focus-visible]:bg-chrome-hover has-[textarea:focus-visible]:[box-shadow:var(--shadow-float),var(--shadow-selection-ring)]",
  "has-[.agent-composer[data-drop-target=true]]:border-river-deep",
  "has-[.agent-composer[data-drop-target=true]]:bg-[color-mix(in_srgb,var(--material-accent)_46%,var(--material-popover))]",
  "has-[.agent-composer[data-drop-target=true]]:[box-shadow:var(--shadow-focus),0_6px_24px_color-mix(in_srgb,var(--color-river-deep)_14%,transparent)]",
  "[&:not(:has(>.assistant-context-row>*,>:not(.assistant-context-row)))]:hidden",
].join(" ");

export type QueuedItem = { id: string; text: string; studioFocus?: StudioFocus | undefined };
export type QueuedMap = Record<string, ReadonlyArray<QueuedItem>>;

function isQueuedItem(item: unknown): item is QueuedItem {
  return (
    Boolean(item) &&
    typeof item === "object" &&
    typeof (item as { id?: unknown }).id === "string" &&
    typeof (item as { text?: unknown }).text === "string"
  );
}

export function readPersistedOutbox(): QueuedMap {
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

export function persistOutbox(map: QueuedMap): void {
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

export function createBrowserOnlineSignal() {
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

export function resizeIfMounted(element: HTMLTextAreaElement | undefined): void {
  if (element) resizeComposer(element);
}

export function applyComposerRequestToTextarea(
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

export function localizeChangeState(state: string | undefined): string {
  const key = state ? CHANGE_STATE_KEYS[state] : undefined;
  return t(key ?? "desktop.stateUnavailable");
}

export function findReviewTicketID(model: AssistantPanelModel): string | undefined {
  const next = model.nextInboxItem?.();
  return next && next.target === "review" && next.ticketId ? next.ticketId : undefined;
}

export function isBuildErrorVisible(model: AssistantPanelModel): boolean {
  const agent = model.agent();
  if (!agent.lastError || agent.codingPause) return false;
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

export function buildSubmitAriaLabel(model: AssistantPanelModel): string {
  if (model.canPromptBuild()) return t("desktop.sendMessage");
  return model.agent().state === "failed"
    ? t("desktop.retryImplementation")
    : t("desktop.startImplementation");
}

export function isBuildSubmitDisabled(model: AssistantPanelModel): boolean {
  const agent = model.agent();
  if (model.pending() || model.assistantContextLoading() || model.codingWriterBlocked()) {
    return true;
  }
  if (!model.agentViewLoaded() || model.agentNeedsResolution()) return true;
  if (agent.commitOperation || agent.stopPending) return true;
  if (!model.canPromptBuild() && !model.modelRelayConfigured()) return true;
  return model.blockersFor(model.assistantTicketID() ?? "").length > 0;
}

export function buildSubmitTitle(model: AssistantPanelModel): string | undefined {
  if (!model.modelRelayConfigured()) return t("desktop.connectModelBeforeImplement");
  return buildAgentHint(model.agent());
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
