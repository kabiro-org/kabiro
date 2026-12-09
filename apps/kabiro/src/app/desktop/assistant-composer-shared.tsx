import { createEffect, createSignal, Show } from "solid-js";
import { insertDictatedText } from "../../integrations/voice/client";
import { t } from "../i18n/client";
import { resizeComposer } from "./assistant-interaction";
import type { AssistantPanelModel, ComposerRequest } from "./kabiro-view-models";
import { insertTicketIntoComposer } from "./orchestrator-objects";
import { DOCK_DRAG_MIME, readDockDragPayload } from "./top-dock";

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
