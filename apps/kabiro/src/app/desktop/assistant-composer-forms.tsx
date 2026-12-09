import { createMemo, createSignal, Show } from "solid-js";
import { ChatSkillPicker } from "../../agents/skills/chat-picker";
import { VoiceInputButton } from "../../integrations/voice/client";
import { TextareaAttachments } from "../../planning/attachments/ui";
import { t } from "../i18n/client";
import { Icon } from "../ui/icon";
import { Textarea } from "../ui/input";
import {
  AttachedIDEFileChip,
  BuildComposerActions,
  BuildStatusNotices,
  buildTextareaPlaceholder,
  createStopGuard,
  prependActiveIDEFile,
} from "./assistant-composer-build-parts";
import {
  conversationTextareaPlaceholder,
  createConversationOutbox,
  enqueueSubmittedMessage,
  QueuedMessagesStrip,
  submitInterviewReply,
} from "./assistant-composer-outbox";
import {
  bindComposerRequestSync,
  COMPOSER_FORM_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  ComposerDropHint,
  createComposerTicketDrop,
  dictateIntoTextarea,
  findReviewTicketID,
  handleComposerFormReset,
  resizeIfMounted,
} from "./assistant-composer-shared";
import { composerKeyDown } from "./assistant-interaction";
import { activeIDEFile } from "./ide-coding-bridge";
import type { AssistantPanelModel, InterviewReplyTarget } from "./kabiro-view-models";
import { ChatObjectPicker } from "./orchestrator-objects";
import { StudioFocusChip } from "./studio-focus-chip";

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
