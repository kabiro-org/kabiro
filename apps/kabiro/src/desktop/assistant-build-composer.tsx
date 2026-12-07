import { createEffect, createMemo, createSignal, Show, untrack } from "solid-js";
import { composerKeyDown, resizeComposer } from "../assistant-interaction";
import { TextareaAttachments } from "../attachments/ui";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { ChatSkillPicker } from "../skills/chat-picker";
import { Textarea } from "../ui/input";
import { insertDictatedText, VoiceInputButton } from "../voice/client";
import {
  applyComposerRequestToTextarea,
  buildSubmitAriaLabel,
  buildSubmitTitle,
  buildTextareaPlaceholder,
  COMPOSER_FORM_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  createComposerTicketDrop,
  findReviewTicketID,
  handleComposerFormReset,
  isBuildErrorVisible,
  isBuildSubmitDisabled,
  localizeChangeState,
  resizeIfMounted,
} from "./assistant-composer-helpers";
import { activeIDEFile } from "./ide-coding-bridge";
import type { AssistantPanelModel } from "./kabiro-view-models";
import { ChatObjectPicker } from "./orchestrator-objects";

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
      <Show when={props.model.agent().codingPause}>
        <p class="agent-activity-notice m-0 py-1.5 px-0 text-ink-muted text-xs" role="status">
          {t("desktop.codingPausedNotice")}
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

  createEffect(
    () => [props.model.composerRequest(), textareaElement(), buildInputDisabled()] as const,
    ([request, textarea, disabled]) => {
      if (!request || !textarea) return;
      if (props.model.assistantContextLoading()) return;
      applyComposerRequestToTextarea(request, textarea, disabled);
      props.model.consumeComposerRequest(request.nonce);
    },
  );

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
      <Show when={props.model.agentCanRun() && !props.model.agent().codingPause}>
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
          <Show when={drop.dropTarget() && props.model.canPromptBuild()}>
            <span
              class="composer-drop-hint col-span-full inline-flex items-center gap-1.5 justify-self-start mb-1 py-0.5 px-2 border border-line-accent rounded-pill text-river-deep bg-window text-xs font-medium"
              role="status"
            >
              {t("desktop.dropTicketToReference")}
            </span>
          </Show>
          <Show when={props.model.canPromptBuild() ? attachedIDEFile() : undefined}>
            {(file) => <AttachedIDEFileChip path={file().path} onDismiss={setDismissedFile} />}
          </Show>
          <Show when={props.model.canPromptBuild()}>
            <TextareaAttachments
              disabled={props.model.pending() || props.model.assistantContextLoading()}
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
                disabled={props.model.pending() || props.model.assistantContextLoading()}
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
                disabled={props.model.pending() || props.model.assistantContextLoading()}
              />
              <ChatObjectPicker
                tickets={props.model.ticketList()}
                reviewTicketID={findReviewTicketID(props.model)}
                disabled={props.model.pending() || props.model.assistantContextLoading()}
              />
            </Show>
            <BuildComposerActions
              model={props.model}
              showingStop={showingStop()}
              stopGuardActive={stopGuardActive()}
              onTranscript={(transcript) => {
                if (!buildTextarea) return;
                insertDictatedText(buildTextarea, transcript);
                resizeComposer(buildTextarea);
              }}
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
