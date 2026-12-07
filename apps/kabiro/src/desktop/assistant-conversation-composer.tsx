import { createEffect, createSignal, For, Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import { composerKeyDown, resizeComposer } from "../assistant-interaction";
import { readAttachmentContent } from "../attachments/composer";
import { TextareaAttachments } from "../attachments/ui";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { ChatSkillPicker } from "../skills/chat-picker";
import { Textarea } from "../ui/input";
import { insertDictatedText, VoiceInputButton } from "../voice/client";
import {
  applyComposerRequestToTextarea,
  COMPOSER_FORM_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  conversationTextareaPlaceholder,
  createBrowserOnlineSignal,
  createComposerTicketDrop,
  findReviewTicketID,
  handleComposerFormReset,
  persistOutbox,
  type QueuedItem,
  type QueuedMap,
  readPersistedOutbox,
  resizeIfMounted,
} from "./assistant-composer-helpers";
import type { AssistantPanelModel, InterviewReplyTarget } from "./kabiro-view-models";
import { ChatObjectPicker } from "./orchestrator-objects";
import { StudioFocusChip } from "./studio-focus-chip";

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

  createEffect(
    () => [props.model.composerRequest(), textareaElement(), inputDisabled()] as const,
    ([request, textarea, disabled]) => {
      if (!request || !textarea) return;
      if (props.model.assistantContextLoading()) return;
      applyComposerRequestToTextarea(request, textarea, disabled);
      props.model.consumeComposerRequest(request.nonce);
    },
  );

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
        <Show when={drop.dropTarget()}>
          <span
            class="composer-drop-hint col-span-full inline-flex items-center gap-1.5 justify-self-start mb-1 py-0.5 px-2 border border-line-accent rounded-pill text-river-deep bg-window text-xs font-medium"
            role="status"
          >
            {t("desktop.dropTicketToReference")}
          </span>
        </Show>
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
              onTranscript={(transcript) => {
                if (!chatTextarea) return;
                insertDictatedText(chatTextarea, transcript);
                resizeComposer(chatTextarea);
              }}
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
