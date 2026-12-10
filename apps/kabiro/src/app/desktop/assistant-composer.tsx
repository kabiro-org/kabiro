import { createMemo, createSignal, Match, Show, Switch } from "solid-js";
import { AgentBlockers } from "../../agents/agent/configuration";
import { conversationQuestion } from "../../agents/conversations/conversation-components";
import { ChatSkillPicker } from "../../agents/skills/chat-picker";
import { VoiceInputButton } from "../../integrations/voice/client";
import { TextareaAttachments } from "../../planning/attachments/ui";
import { ticketReference } from "../../planning/projects/contracts";
import { t } from "../i18n/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { CopyButton } from "../ui/feedback";
import { Icon } from "../ui/icon";
import { Textarea } from "../ui/input";
import {
  AttachedIDEFileChip,
  BuildComposerActions,
  BuildStatusNotices,
  bindComposerRequestSync,
  buildTextareaPlaceholder,
  COMPOSER_FORM_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  ComposerDropHint,
  conversationTextareaPlaceholder,
  createComposerTicketDrop,
  createConversationOutbox,
  createStopGuard,
  dictateIntoTextarea,
  enqueueSubmittedMessage,
  findReviewTicketID,
  handleComposerFormReset,
  prependActiveIDEFile,
  QueuedMessagesStrip,
  resizeIfMounted,
  submitInterviewReply,
} from "./assistant-composer-shared";
import { composerKeyDown } from "./assistant-interaction";
import { activeIDEFile } from "./desktop-space-state";
import { buildAgentStatus } from "./kabiro-agent-state";
import type { AssistantPanelModel, InterviewReplyTarget } from "./kabiro-view-models";
import { RunningTasksFooter } from "./orchestrator-chrome";
import { ChatObjectPicker } from "./orchestrator-objects";
import { StudioFocusChip } from "./studio-focus-chip";

const AGENT_INPUT_SHELL_CLASS = [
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

function HistoricalCodingNotice(props: { model: AssistantPanelModel }) {
  return (
    <div
      class="agent-activity-notice m-0 grid gap-1.5 py-1.5 px-0 text-ink-muted text-xs [&_p]:m-0"
      role="status"
    >
      <p>{t("desktop.historicalCodingNotice")}</p>
      <Show
        when={
          props.model.conversation()?.codingHistory &&
          !props.model.conversation()?.codingHistory?.messagesAvailable
        }
      >
        <p>{t("desktop.historicalCodingUnavailable")}</p>
      </Show>
      <Show when={props.model.retainedCodingDraft()}>
        {(draft) => (
          <Collapsible class="conversation-retained-draft [&_p]:max-h-32 [&_p]:overflow-auto [&_p]:whitespace-pre-wrap [&_p]:[overflow-wrap:anywhere]">
            <CollapsibleTrigger class="text-sm text-ink-muted">
              {t("desktop.unsentDraft")}
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <p>{draft()}</p>
              <CopyButton
                class="quiet-button"
                value={draft()}
                scope={props.model.assistantKey()}
                accessibleLabel={t("desktop.copyRetainedDraft")}
              />
            </CollapsiblePanel>
          </Collapsible>
        )}
      </Show>
      <button
        type="button"
        class="quiet-button"
        onClick={() =>
          props.model.setConversationSelections((previous) => ({
            ...previous,
            [props.model.conversationScope()]:
              props.model.conversation()?.activeCodingContextId ?? "original",
          }))
        }
      >
        {t("desktop.returnToActiveCoding")}
      </button>
    </div>
  );
}

type StageContextBridge =
  | {
      readonly kind: "ticket";
      readonly id: string;
      readonly ref: string;
      readonly title: string | undefined;
    }
  | {
      readonly kind: "draft";
      readonly title: string;
      readonly inMainOrchestrator: boolean;
    }
  | {
      readonly kind: "studio";
      readonly space: "agents" | "system" | "ide";
      readonly label: string;
    };

function ComposerContextStrips(props: {
  model: AssistantPanelModel;
  explicitReplyTarget: InterviewReplyTarget | undefined;
  activeReplyTarget: InterviewReplyTarget | undefined;
  stageContext: StageContextBridge | undefined;
  buildStatusLine: string | undefined;
  onClearReplyTarget?: (() => void) | undefined;
}) {
  return (
    <>
      {/* Only show explicit reply banner if user explicitly triggered custom reply with selections */}
      <Show when={props.explicitReplyTarget}>
        {(target) => (
          <div
            class="chat-composer-context-strip is-reply flex items-center justify-between gap-2 py-1 px-2.5 mb-1.5 border border-line-accent rounded-sm bg-river-soft text-xs text-river-deep"
            role="status"
          >
            <span class="chat-composer-context-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
              {target().label}
            </span>
            <Show when={props.onClearReplyTarget}>
              <button
                type="button"
                class="chat-composer-context-action inline-grid place-items-center size-5 min-w-5 min-h-5 p-0 border-0 rounded-full bg-transparent text-inherit cursor-pointer [&_svg]:size-3"
                aria-label={t("desktop.cancelCustomAnswerAria")}
                onClick={() => props.onClearReplyTarget?.()}
              >
                <Icon name="close" />
              </button>
            </Show>
          </div>
        )}
      </Show>

      <Show when={!props.explicitReplyTarget && props.stageContext}>
        {(ctx) => (
          <div
            class="chat-composer-context-strip is-viewing flex items-center justify-between gap-2 py-1 px-2.5 mb-1.5 border border-line-subtle rounded-sm bg-glass-subtle text-xs text-ink-muted"
            role="status"
          >
            <Switch>
              <Match when={ctx().kind === "ticket" ? ctx() : undefined}>
                {(ticket) => {
                  const item = () => ticket() as Extract<StageContextBridge, { kind: "ticket" }>;
                  return (
                    <>
                      <span class="chat-composer-context-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                        {t("desktop.viewingPrefix")} <strong>{item().ref}</strong>
                        <Show when={item().title}>
                          {(title) => (
                            <span class="chat-composer-context-title text-ink-faint">
                              {" "}
                              · {title()}
                            </span>
                          )}
                        </Show>
                      </span>
                      <button
                        type="button"
                        class="chat-composer-context-switch flex-none border-0 p-0 min-h-0 bg-transparent text-river-deep text-xs font-semibold cursor-pointer hover:underline"
                        onClick={() => props.model.openTicketThread(item().id)}
                      >
                        {t("desktop.switchToThread")}
                      </button>
                    </>
                  );
                }}
              </Match>
              <Match when={ctx().kind === "draft" ? ctx() : undefined}>
                {(draft) => {
                  const item = () => draft() as Extract<StageContextBridge, { kind: "draft" }>;
                  return (
                    <>
                      <span class="chat-composer-context-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                        {t("desktop.viewingPrefix")} <strong>{t("desktop.draftPillBadge")}</strong>
                        <Show when={item().title}>
                          <span class="chat-composer-context-title text-ink-faint">
                            {" "}
                            · {item().title}
                          </span>
                        </Show>
                      </span>
                      <button
                        type="button"
                        class="chat-composer-context-switch flex-none border-0 p-0 min-h-0 bg-transparent text-river-deep text-xs font-semibold cursor-pointer hover:underline"
                        onClick={() => {
                          if (item().inMainOrchestrator) {
                            props.model.requestComposer({
                              text: t("desktop.refineDraftPrefill", { title: item().title }),
                              focus: true,
                            });
                          } else {
                            props.model.selectChatTarget({ kind: "orchestrator" });
                          }
                        }}
                      >
                        {item().inMainOrchestrator
                          ? t("desktop.askAboutDraft")
                          : t("desktop.switchToOrchestrator")}
                      </button>
                    </>
                  );
                }}
              </Match>
              <Match when={ctx().kind === "studio" ? ctx() : undefined}>
                {(studio) => {
                  const item = () => studio() as Extract<StageContextBridge, { kind: "studio" }>;
                  return (
                    <>
                      <span class="chat-composer-context-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                        {t("desktop.viewingPrefix")} <strong>{item().label}</strong>
                      </span>
                      <button
                        type="button"
                        class="chat-composer-context-switch flex-none border-0 p-0 min-h-0 bg-transparent text-river-deep text-xs font-semibold cursor-pointer hover:underline"
                        onClick={() =>
                          props.model.selectChatTarget({ kind: "coding", space: item().space })
                        }
                      >
                        {t("desktop.openSpaceThread", { space: item().label })}
                      </button>
                    </>
                  );
                }}
              </Match>
            </Switch>
          </div>
        )}
      </Show>

      <Show when={!props.activeReplyTarget && !props.stageContext && props.buildStatusLine}>
        {(status) => (
          <div
            class="chat-composer-context-strip is-build flex items-center justify-between gap-2 py-1 px-2.5 mb-1.5 border border-line-subtle rounded-sm bg-glass-subtle text-xs text-ink-muted"
            role="status"
          >
            <span class="chat-composer-context-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
              {status()}
            </span>
            <Show when={props.model.agent().stopPending}>
              <button
                type="button"
                class="chat-composer-context-switch flex-none border-0 p-0 min-h-0 bg-transparent text-river-deep text-xs font-semibold cursor-pointer hover:underline"
                disabled={props.model.pending()}
                onClick={() => void props.model.checkStopStatus()}
              >
                {t("desktop.checkStatus")}
              </button>
            </Show>
          </div>
        )}
      </Show>
    </>
  );
}

export function AssistantComposer(props: {
  model: AssistantPanelModel;
  ticketImplementationSelected: boolean;
  replyTarget?: InterviewReplyTarget | undefined;
  onClearReplyTarget?: () => void;
}) {
  // Seamlessly bind ANY open interview question to the ONE bottom composer (zero Pause/mode switch).
  const activeReplyTarget = createMemo<InterviewReplyTarget | undefined>(() => {
    if (props.replyTarget) return props.replyTarget;
    if (!props.model.pendingInterview()) return undefined;
    const entry = props.model.currentInterviewQuestion();
    if (!entry) return undefined;
    const question = conversationQuestion(entry);
    if (!question) return undefined;
    const ticketID = props.model.assistantTicketID();
    return {
      entryID: entry.id,
      question,
      selectedOptionIds: [],
      label: ticketID
        ? t("desktop.replyingToTicketQuestion", { ref: ticketReference(ticketID) })
        : t("desktop.replyingToQuestion"),
    };
  });

  // Decoupled Stage-to-Thread context bridge: Ticket, Ticket Draft, Agents Studio, System Studio, or IDE.
  const stageContext = createMemo<StageContextBridge | undefined>(() => {
    if (activeReplyTarget() || props.model.chatDock() === "expanded") return undefined;
    const target = props.model.chatTarget();
    const view = props.model.workspaceView();
    if (view === "ticket") {
      const selectedID = props.model.selectedTicketID();
      if (!selectedID || (target.kind === "ticket" && target.ticketID === selectedID))
        return undefined;
      const ticket = props.model.ticketList().find((candidate) => candidate.id === selectedID);
      return {
        kind: "ticket",
        id: selectedID,
        ref: ticketReference(selectedID),
        title: ticket?.title,
      };
    }
    if (view === "ticket-draft") {
      const title = props.model.activeWorkspaceTab()?.label || t("desktop.newTicket");
      return {
        kind: "draft",
        title,
        inMainOrchestrator: target.kind === "orchestrator",
      };
    }
    if (view === "agents" && (target.kind !== "coding" || target.space !== "agents")) {
      return { kind: "studio", space: "agents", label: t("desktop.agents") };
    }
    if (view === "system" && (target.kind !== "coding" || target.space !== "system")) {
      return { kind: "studio", space: "system", label: t("desktop.system") };
    }
    if (
      view === "ide" &&
      props.model.canDevelopProject() &&
      (target.kind !== "coding" || target.space !== "ide")
    ) {
      return { kind: "studio", space: "ide", label: t("desktop.ide") };
    }
    return undefined;
  });

  const buildStatusLine = createMemo(() => {
    if (props.model.conversationMode() !== "build" || !props.model.threadChange()) return undefined;
    if (props.model.agent().stopPending) return t("desktop.stopSavedWaiting");
    if (!props.model.agentViewLoaded()) return t("desktop.loadingImplementation");
    if (props.model.agent().state === "idle" && !props.model.agentCanRun())
      return t("desktop.buildUnavailable");
    return buildAgentStatus(props.model.agent());
  });

  const activeTurn = () => {
    if (props.model.preparingImplementation()) return undefined;
    return props.model.conversationMode() === "build" && props.model.threadChange()
      ? props.model.agent().turn
      : props.model.conversation()?.turn;
  };

  const isRestoredScope = () =>
    props.model.restoredMessageScope() ===
    props.model.agentCommandScope(
      props.model.conversationMode() === "build" ? "change-prompt" : "project-message",
      props.model.conversationMode() === "build"
        ? props.model.threadChange()?.id
        : props.model.assistantTicketID(),
    );

  return (
    <div
      class={`${AGENT_INPUT_SHELL_CLASS} ${
        activeReplyTarget() ? "interview-active min-h-0 p-1" : "p-0"
      }`}
    >
      <Show when={props.model.historicalCoding()}>
        <HistoricalCodingNotice model={props.model} />
      </Show>
      <Show when={!props.model.historicalCoding()}>
        <ComposerContextStrips
          model={props.model}
          explicitReplyTarget={props.replyTarget}
          activeReplyTarget={activeReplyTarget()}
          stageContext={stageContext()}
          buildStatusLine={buildStatusLine()}
          onClearReplyTarget={props.onClearReplyTarget}
        />

        <div class="assistant-context-row mb-2 flex w-full flex-col gap-1.5 [&:not(:has(>*))]:hidden">
          <AgentBlockers
            projectID={props.model.selectedProjectID()}
            mode={props.model.conversationMode()}
            settingsOpen={props.model.workspaceView() === "settings"}
            onSettings={() => props.model.openSettings()}
            turn={activeTurn()}
          />
        </div>

        <Show when={isRestoredScope()}>
          <p
            class="agent-activity-notice m-0 py-1.5 px-0 text-ink-muted text-xs"
            role="status"
            aria-label={t("desktop.messageRecoveryAria")}
          >
            {t("desktop.previousSendUnconfirmed")}
          </p>
        </Show>

        <Show when={props.model.conversationMode() === "build"}>
          <BuildComposerSection model={props.model} />
        </Show>
        <Show when={props.model.conversationMode() !== "build"}>
          <ConversationComposerForm
            model={props.model}
            replyTarget={activeReplyTarget()}
            onClearReplyTarget={props.onClearReplyTarget}
          />
        </Show>
      </Show>
      <RunningTasksFooter
        projectID={props.model.selectedProjectID()}
        changes={props.model.changes()}
        tickets={props.model.ticketList()}
        excludeTicketID={props.model.assistantTicketID()}
        variant="chat"
        onOpenThread={(ticketID) => props.model.openTicketThread(ticketID)}
      />
    </div>
  );
}

function BuildComposerSection(props: { model: AssistantPanelModel }) {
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

function ConversationComposerForm(props: {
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
