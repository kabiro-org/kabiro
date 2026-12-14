import { createMemo, createSignal, Show } from "solid-js";
import { AgentBlockers } from "../../agents/agent/configuration";
import { conversationQuestion } from "../../agents/conversations/conversation-components";
import { ChatSkillPicker } from "../../agents/skills/chat-picker";
import type { PersonalCodingSessionSummary } from "../../coding/workspace/contracts";
import { readAttachmentContent } from "../../planning/attachments/composer";
import { ticketReference } from "../../planning/projects/contracts";
import { t } from "../i18n/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { CopyButton } from "../ui/feedback";
import { Icon } from "../ui/icon";
import {
  AttachedIDEFileChip,
  BuildStatusNotices,
  bindComposerRequestSync,
  buildSubmitAriaLabel,
  buildSubmitTitle,
  buildTextareaPlaceholder,
  ComposerFocusStrip,
  ComposerShell,
  conversationTextareaPlaceholder,
  createConversationOutbox,
  createKeyedPromptQueue,
  createPersistedQueueStorage,
  createStopGuard,
  dictateIntoTextarea,
  enqueueSubmittedMessage,
  findReviewTicketID,
  isBuildSubmitDisabled,
  prependActiveIDEFile,
  QueuedMessagesStrip,
  resizeIfMounted,
  type StoredQueuedItem,
  submitInterviewReply,
  UnifiedChatComposer,
} from "./assistant-composer-shared";
import { activeIDEFile } from "./desktop-space-state";
import { buildAgentStatus } from "./kabiro-agent-state";
import {
  type DesktopContext,
  type InterviewReplyTarget,
  useDesktopWorkspace,
} from "./kabiro-view-models";
import { RunningTasksFooter } from "./orchestrator-chrome";
import { ChatObjectPicker } from "./orchestrator-objects";

const AGENT_INPUT_SHELL_EXTRA_CLASS = [
  "gap-0",
  "has-[.agent-composer[data-drop-target=true]]:border-river-deep",
  "has-[.agent-composer[data-drop-target=true]]:bg-[color-mix(in_srgb,var(--material-accent)_46%,var(--material-popover))]",
  "has-[.agent-composer[data-drop-target=true]]:[box-shadow:var(--shadow-focus),0_6px_24px_color-mix(in_srgb,var(--color-river-deep)_14%,transparent)]",
  "[&:not(:has(>.assistant-context-row>*,>:not(.assistant-context-row)))]:hidden",
].join(" ");

function HistoricalCodingNotice(props: { desktop: DesktopContext }) {
  const { conversationSelection, conversationState } = props.desktop.core;
  const { presentation } = props.desktop;
  return (
    <div
      class="agent-activity-notice m-0 grid gap-1.5 py-1.5 px-0 text-ink-muted text-xs [&_p]:m-0"
      role="status"
    >
      <p>{t("desktop.historicalCodingNotice")}</p>
      <Show
        when={
          conversationState.current()?.codingHistory &&
          !conversationState.current()?.codingHistory?.messagesAvailable
        }
      >
        <p>{t("desktop.historicalCodingUnavailable")}</p>
      </Show>
      <Show when={presentation.retainedCodingDraft()}>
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
                scope={conversationSelection.key()}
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
          conversationSelection.setSelections((previous) => ({
            ...previous,
            [conversationSelection.scope()]:
              conversationState.current()?.activeCodingContextId ?? "original",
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

function stageContextKey(ctx: StageContextBridge | undefined): string {
  if (!ctx) return "";
  if (ctx.kind === "ticket") return `ticket:${ctx.id}`;
  if (ctx.kind === "draft") return `draft:${ctx.title}`;
  return `studio:${ctx.space}`;
}

function describeStageContext(
  ctx: StageContextBridge,
  commands: Pick<DesktopContext["commands"], "spaceActions" | "composerRequests">,
): {
  emphasis: string;
  subtitle?: string | undefined;
  actionLabel: string;
  onAction: () => void;
} {
  switch (ctx.kind) {
    case "ticket":
      return {
        emphasis: ctx.ref,
        subtitle: ctx.title,
        actionLabel: t("desktop.switchToThread"),
        onAction: () => void commands.spaceActions.openTicketThread(ctx.id),
      };
    case "draft":
      return {
        emphasis: t("common.draft"),
        subtitle: ctx.title || undefined,
        actionLabel: ctx.inMainOrchestrator
          ? t("desktop.askAboutDraft")
          : t("desktop.switchToOrchestrator"),
        onAction: () => {
          if (ctx.inMainOrchestrator) {
            commands.composerRequests.requestComposer({
              text: t("desktop.refineDraftPrefill", { title: ctx.title }),
              focus: true,
            });
          } else {
            void commands.spaceActions.selectChatTarget({ kind: "orchestrator" });
          }
        },
      };
    case "studio":
      return {
        emphasis: ctx.label,
        actionLabel: t("desktop.openSpaceThread", { space: ctx.label }),
        onAction: () =>
          void commands.spaceActions.selectChatTarget({ kind: "coding", space: ctx.space }),
      };
  }
}

const CONTEXT_STRIP_CLASS =
  "chat-composer-context-strip flex items-center justify-between gap-2 py-1.5 px-3 border-b border-line-subtle text-xs";
const CONTEXT_SWITCH_CLASS =
  "chat-composer-context-switch flex-none border-0 p-0 min-h-0 bg-transparent text-river-deep text-xs font-semibold cursor-pointer hover:underline";

function ComposerContextStrips(props: {
  desktop: DesktopContext;
  explicitReplyTarget: InterviewReplyTarget | undefined;
  activeReplyTarget: InterviewReplyTarget | undefined;
  stageContext: StageContextBridge | undefined;
  buildStatusLine: string | undefined;
  onDismissStageContext?: (() => void) | undefined;
  onClearReplyTarget?: (() => void) | undefined;
}) {
  const { spaceActions, composerRequests, codingCommands } = props.desktop.commands;
  const stageRow = createMemo(() =>
    props.stageContext
      ? describeStageContext(props.stageContext, { spaceActions, composerRequests })
      : undefined,
  );

  return (
    <>
      <Show when={props.explicitReplyTarget}>
        {(target) => (
          <div
            class={`${CONTEXT_STRIP_CLASS} is-reply rounded-xs border border-line-accent/55 bg-river-soft/45 text-river-deep`}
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

      <Show when={!props.explicitReplyTarget ? stageRow() : undefined}>
        {(row) => (
          <div
            class={`${CONTEXT_STRIP_CLASS} is-viewing bg-[color-mix(in_srgb,var(--material-window)_48%,transparent)] text-ink-muted`}
            role="status"
          >
            <span class="chat-composer-context-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
              {t("desktop.viewingPrefix")}{" "}
              <strong class="font-medium text-ink">{row().emphasis}</strong>
              <Show when={row().subtitle}>
                {(subtitle) => (
                  <span class="chat-composer-context-title text-ink-faint"> · {subtitle()}</span>
                )}
              </Show>
            </span>
            <span class="inline-flex flex-none items-center gap-1.5">
              <button type="button" class={CONTEXT_SWITCH_CLASS} onClick={() => row().onAction()}>
                {row().actionLabel}
              </button>
              <Show when={props.onDismissStageContext}>
                <button
                  type="button"
                  class="inline-grid size-4 place-items-center border-0 rounded-pill bg-transparent p-0 text-ink-faint cursor-pointer hover:text-ink [&_svg]:size-2.5"
                  aria-label={t("desktop.dismissContextAria")}
                  onClick={() => props.onDismissStageContext?.()}
                >
                  <Icon name="close" />
                </button>
              </Show>
            </span>
          </div>
        )}
      </Show>

      <Show when={!props.activeReplyTarget && !props.stageContext && props.buildStatusLine}>
        {(status) => (
          <div
            class={`${CONTEXT_STRIP_CLASS} is-build bg-[color-mix(in_srgb,var(--material-window)_48%,transparent)] text-ink-muted`}
            role="status"
          >
            <span class="chat-composer-context-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
              {status()}
            </span>
            <Show when={props.desktop.agentState.agent().stopPending}>
              <button
                type="button"
                class={CONTEXT_SWITCH_CLASS}
                disabled={props.desktop.core.pending()}
                onClick={() => void codingCommands.checkStopStatus()}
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
  runningCodingSessions?: readonly PersonalCodingSessionSummary[] | undefined;
  onOpenCodingSession?:
    | ((space: PersonalCodingSessionSummary["space"], sessionId: string) => void)
    | undefined;
  replyTarget?: InterviewReplyTarget | undefined;
  onClearReplyTarget?: () => void;
}) {
  const desktop = useDesktopWorkspace();
  const { signals, permissions, board, windowState, conversationState } = desktop.core;
  const { agentState, presentation } = desktop;
  const { workspaceActions } = desktop.controllers;
  const { spaceActions } = desktop.commands;
  const [dismissedContextKey, setDismissedContextKey] = createSignal("");

  // Seamlessly bind ANY open interview question to the ONE bottom composer (zero Pause/mode switch).
  const activeReplyTarget = createMemo<InterviewReplyTarget | undefined>(() => {
    if (props.replyTarget) return props.replyTarget;
    if (!presentation.pendingInterview()) return undefined;
    const entry = presentation.currentInterviewQuestion();
    if (!entry) return undefined;
    const question = conversationQuestion(entry);
    if (!question) return undefined;
    const ticketID = signals.assistantTicketID();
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
    if (activeReplyTarget() || windowState.chatExpanded()) return undefined;
    const target = signals.chatTarget();
    const view = windowState.workspaceView();
    if (view === "ticket") {
      const selectedID = signals.selectedTicketID();
      if (!selectedID || (target.kind === "ticket" && target.ticketID === selectedID))
        return undefined;
      const ticket = board.ticketList().find((candidate) => candidate.id === selectedID);
      return {
        kind: "ticket",
        id: selectedID,
        ref: ticketReference(selectedID),
        title: ticket?.title,
      };
    }
    if (view === "ticket-draft") {
      const title = windowState.activeWorkspaceTab()?.label || t("common.newTicket");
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
      return { kind: "studio", space: "system", label: t("common.system") };
    }
    if (
      view === "ide" &&
      permissions.canDevelopProject() &&
      (target.kind !== "coding" || target.space !== "ide")
    ) {
      return { kind: "studio", space: "ide", label: t("desktop.ide") };
    }
    return undefined;
  });

  const buildStatusLine = createMemo(() => {
    if (presentation.conversationMode() !== "build" || !presentation.threadChange())
      return undefined;
    if (agentState.agent().stopPending) return t("desktop.stopSavedWaiting");
    if (!presentation.agentViewLoaded()) return t("desktop.loadingImplementation");
    if (agentState.agent().state === "idle" && !presentation.agentCanRun())
      return t("desktop.buildUnavailable");
    return buildAgentStatus(agentState.agent());
  });

  const activeTurn = () => {
    if (presentation.preparingImplementation()) return undefined;
    return presentation.conversationMode() === "build" && presentation.threadChange()
      ? agentState.agent().turn
      : conversationState.current()?.turn;
  };

  const isRestoredScope = () =>
    agentState.restoredMessageScope() ===
    agentState.agentCommandScope(
      presentation.conversationMode() === "build" ? "change-prompt" : "project-message",
      presentation.conversationMode() === "build"
        ? presentation.threadChange()?.id
        : signals.assistantTicketID(),
    );

  const visibleStageContext = createMemo(() => {
    const ctx = stageContext();
    if (!ctx) return undefined;
    const key = stageContextKey(ctx);
    return key && key === dismissedContextKey() ? undefined : ctx;
  });

  return (
    <ComposerShell
      class={`${AGENT_INPUT_SHELL_EXTRA_CLASS} ${
        activeReplyTarget() ? "interview-active min-h-0 p-0" : "p-0"
      }`}
    >
      <Show when={presentation.historicalCoding()}>
        <div class="px-3 py-2">
          <HistoricalCodingNotice desktop={desktop} />
        </div>
      </Show>
      <Show when={!presentation.historicalCoding()}>
        <ComposerContextStrips
          desktop={desktop}
          explicitReplyTarget={props.replyTarget}
          activeReplyTarget={activeReplyTarget()}
          stageContext={visibleStageContext()}
          buildStatusLine={buildStatusLine()}
          onDismissStageContext={() => setDismissedContextKey(stageContextKey(stageContext()))}
          onClearReplyTarget={props.onClearReplyTarget}
        />

        <div class="assistant-context-row flex w-full flex-col gap-1.5 px-3 pt-2 [&:not(:has(>*))]:hidden">
          <AgentBlockers
            projectID={signals.selectedProjectID()}
            mode={presentation.conversationMode()}
            settingsOpen={windowState.workspaceView() === "settings"}
            onSettings={() => workspaceActions.openSettings()}
            turn={activeTurn()}
          />
        </div>

        <Show when={isRestoredScope()}>
          <p
            class="agent-activity-notice m-0 py-1.5 px-3 border-b border-line-subtle text-ink-muted text-xs"
            role="status"
            aria-label={t("desktop.messageRecoveryAria")}
          >
            {t("desktop.previousSendUnconfirmed")}
          </p>
        </Show>

        <Show
          when={presentation.conversationMode() === "build"}
          fallback={
            <ConversationComposerForm
              desktop={desktop}
              replyTarget={activeReplyTarget()}
              onClearReplyTarget={props.onClearReplyTarget}
            />
          }
        >
          <BuildComposerSection desktop={desktop} />
        </Show>
      </Show>
      <RunningTasksFooter
        projectID={signals.selectedProjectID()}
        changes={signals.changes()}
        tickets={board.ticketList()}
        codingSessions={props.runningCodingSessions}
        excludeTicketID={signals.assistantTicketID()}
        variant="chat"
        onOpenThread={(ticketID) => void spaceActions.openTicketThread(ticketID)}
        onOpenCodingSession={props.onOpenCodingSession}
      />
    </ComposerShell>
  );
}

const buildQueueStorage = createPersistedQueueStorage<StoredQueuedItem>(
  "session",
  "kabiro:build-queue:v1",
);

function BuildComposerSection(props: { desktop: DesktopContext }) {
  const { signals, board, pending, assistantContextLoading } = props.desktop.core;
  const { agentState, presentation } = props.desktop;
  const { composerRequests, codingCommands } = props.desktop.commands;
  const [textareaElement, setTextareaElement] = createSignal<HTMLTextAreaElement | undefined>();
  let buildTextarea: HTMLTextAreaElement | undefined;
  const [dismissedFile, setDismissedFile] = createSignal<string | undefined>(undefined);
  const attachedIDEFile = createMemo(() => {
    const file = activeIDEFile();
    if (!file?.path || dismissedFile() === file.path) return undefined;
    return file;
  });
  const isReviewTurn = () => agentState.agent().turn?.purpose === "review";
  const showingStop = () => presentation.agentNeedsResolution() || presentation.agentTurnBusy();
  const stopGuardActive = createStopGuard(showingStop);
  const buildInputDisabled = () => pending() || assistantContextLoading() || isReviewTurn();
  const canQueueWhileBusy = () =>
    showingStop() &&
    presentation.canPromptBuild() &&
    !presentation.agentNeedsResolution() &&
    !isReviewTurn();
  const buildScope = () =>
    agentState.agentCommandScope("change-prompt", presentation.threadChange()?.id);

  const buildQueue = createKeyedPromptQueue<StoredQueuedItem>({
    key: () => presentation.threadChange()?.id ?? "none",
    storage: buildQueueStorage,
    canDrain: () =>
      Boolean(presentation.threadChange()) &&
      presentation.canPromptBuild() &&
      !presentation.agentTurnBusy() &&
      !presentation.agentNeedsResolution() &&
      !isReviewTurn() &&
      !pending() &&
      !assistantContextLoading(),
    send: (taken) => codingCommands.sendBuildText(taken.map((item) => item.text).join("\n\n")),
  });

  bindComposerRequestSync({
    request: composerRequests.composerRequest,
    consume: composerRequests.consumeComposerRequest,
    textarea: textareaElement,
    disabled: buildInputDisabled,
    blocked: assistantContextLoading,
  });

  function queueCurrentText() {
    if (!buildTextarea) return;
    const file = attachedIDEFile();
    if (file) prependActiveIDEFile(buildTextarea, file.path);
    const text = readAttachmentContent(buildTextarea).trim();
    if (!text) return;
    buildQueue.enqueue({ id: crypto.randomUUID(), text });
    buildTextarea.value = "";
    buildTextarea.dispatchEvent(new Event("input", { bubbles: true }));
    buildTextarea.form?.reset();
    resizeIfMounted(buildTextarea);
  }

  function handleBuildSubmit(event: SubmitEvent) {
    if (!presentation.canPromptBuild()) {
      event.preventDefault();
      void codingCommands.startAgent();
      return;
    }
    if (isReviewTurn()) {
      event.preventDefault();
      return;
    }
    const file = attachedIDEFile();
    if (file) prependActiveIDEFile(buildTextarea, file.path);
    if (presentation.agentTurnBusy()) {
      event.preventDefault();
      queueCurrentText();
      return;
    }
    void codingCommands.promptAgent(event);
  }

  return (
    <>
      <BuildStatusNotices desktop={props.desktop} />
      <QueuedMessagesStrip
        messages={buildQueue.items()}
        online
        onRemove={(id) => buildQueue.remove(id)}
      />
      <Show when={presentation.agentCanRun()}>
        <UnifiedChatComposer
          desktop={props.desktop}
          formClass="build-composer"
          showDropHint={presentation.canPromptBuild()}
          onSubmit={handleBuildSubmit}
          beforeTextarea={
            <Show when={presentation.canPromptBuild() ? attachedIDEFile() : undefined}>
              {(file) => <AttachedIDEFileChip path={file().path} onDismiss={setDismissedFile} />}
            </Show>
          }
          showTextarea={presentation.canPromptBuild()}
          attachments={{ scopeKey: buildScope() }}
          textareaRef={(element) => {
            buildTextarea = element;
            setTextareaElement(element);
            agentState.restoreMessageDraft(element, buildScope);
          }}
          ariaLabel={t("desktop.messageConversationAria")}
          placeholder={buildTextareaPlaceholder(props.desktop)}
          disabled={buildInputDisabled()}
          toolbarStart={
            <Show when={presentation.canPromptBuild()}>
              <ChatSkillPicker
                projectID={signals.selectedProjectID()}
                workType="build"
                changeID={presentation.threadChange()?.id}
                scope={buildScope()}
                disabled={buildInputDisabled()}
              />
              <ChatObjectPicker
                tickets={board.ticketList()}
                reviewTicketID={findReviewTicketID(props.desktop)}
                disabled={buildInputDisabled()}
              />
            </Show>
          }
          showVoice={presentation.canPromptBuild() && !isReviewTurn()}
          voiceDisabled={pending() || assistantContextLoading()}
          onTranscript={(transcript) => dictateIntoTextarea(buildTextarea, transcript)}
          showStop={showingStop()}
          stopDisabled={pending() || agentState.agent().stopPending}
          stopGuardActive={stopGuardActive()}
          stopAriaLabel={
            presentation.agentNeedsResolution()
              ? t("desktop.stopUnresolvedTurn")
              : t("desktop.stopCoding")
          }
          stopSrLabel={
            presentation.agentNeedsResolution() ? t("desktop.stopUnresolvedTurn") : t("common.stop")
          }
          onStop={() => void codingCommands.stopAgent()}
          showSubmit={!showingStop() || canQueueWhileBusy()}
          submitDisabled={isBuildSubmitDisabled(props.desktop)}
          submitIcon={presentation.canPromptBuild() ? "send" : "play"}
          submitLabel={
            presentation.canPromptBuild()
              ? undefined
              : agentState.agent().state === "failed"
                ? t("common.retry")
                : t("common.start")
          }
          submitSrLabel={
            canQueueWhileBusy()
              ? t("desktop.queueShort")
              : agentState.agent().state === "stopped"
                ? t("common.resume")
                : t("common.send")
          }
          submitAriaLabel={
            canQueueWhileBusy()
              ? t("desktop.queueMessageAria")
              : buildSubmitAriaLabel(props.desktop)
          }
          submitTip={canQueueWhileBusy() ? t("desktop.queueNextMessageTip") : undefined}
          submitTipKbd={canQueueWhileBusy() ? "Enter" : undefined}
          submitTitle={canQueueWhileBusy() ? undefined : buildSubmitTitle(props.desktop)}
        />
        <Show when={!props.desktop.modelRelayConfigured()}>
          <p class="agent-configuration-note mt-1.5 mb-0 mx-0 py-2 px-3 border border-line-danger rounded-xs text-danger bg-danger-surface text-xs leading-[var(--leading-body)]">
            {t("desktop.modelConnectionRequired")}
          </p>
        </Show>
      </Show>
    </>
  );
}

function ConversationComposerForm(props: {
  desktop: DesktopContext;
  replyTarget?: InterviewReplyTarget | undefined;
  onClearReplyTarget?: (() => void) | undefined;
}) {
  const { signals, board, studio, assistantContextLoading, assistantPending } = props.desktop.core;
  const { agentState } = props.desktop;
  const { composerRequests, conversationCommands } = props.desktop.commands;
  const outbox = createConversationOutbox(() => props.desktop);
  const [textareaElement, setTextareaElement] = createSignal<HTMLTextAreaElement | undefined>();
  let chatTextarea: HTMLTextAreaElement | undefined;
  const scope = () => agentState.agentCommandScope("project-message");

  async function handleSubmit(event: SubmitEvent) {
    const target = props.replyTarget;
    if (target) {
      event.preventDefault();
      await submitInterviewReply(
        event.currentTarget as HTMLFormElement,
        props.desktop,
        target,
        props.onClearReplyTarget,
      );
      return;
    }
    if (!outbox.browserOnline() || assistantPending()) {
      event.preventDefault();
      enqueueSubmittedMessage(
        event.currentTarget as HTMLFormElement,
        props.desktop,
        outbox.enqueue,
      );
      return;
    }
    await conversationCommands.sendConversationMessage(event);
  }

  const inputDisabled = () => assistantContextLoading() || !board.selectedProject();

  bindComposerRequestSync({
    request: composerRequests.composerRequest,
    consume: composerRequests.consumeComposerRequest,
    textarea: textareaElement,
    disabled: inputDisabled,
    blocked: assistantContextLoading,
  });

  return (
    <>
      <ComposerFocusStrip
        focus={!signals.assistantTicketID() ? studio.activeStudioFocus() : undefined}
        onClear={() => studio.setActiveStudioFocus(undefined)}
      />
      <QueuedMessagesStrip
        messages={outbox.queuedMessages()}
        online={outbox.browserOnline()}
        onRemove={outbox.removeQueued}
      />
      <UnifiedChatComposer
        desktop={props.desktop}
        formClass="conversation-composer relative z-[4] flex-none [&[hidden]]:hidden"
        onSubmit={(event) => void handleSubmit(event)}
        attachments={{
          scopeKey: scope(),
          privacy: signals.assistantTicketID() ? "send" : "personal",
        }}
        textareaRef={(element) => {
          chatTextarea = element;
          setTextareaElement(element);
          agentState.restoreMessageDraft(element, scope);
        }}
        ariaLabel={
          props.replyTarget
            ? t("common.chatCustomAnswerAria")
            : t("desktop.messageConversationAria")
        }
        placeholder={conversationTextareaPlaceholder(props.desktop, props.replyTarget)}
        disabled={inputDisabled()}
        toolbarStart={
          <>
            <ChatSkillPicker
              projectID={signals.selectedProjectID()}
              workType="planning"
              scope={scope()}
              disabled={assistantPending()}
            />
            <ChatObjectPicker
              tickets={board.ticketList()}
              reviewTicketID={findReviewTicketID(props.desktop)}
              disabled={inputDisabled()}
            />
          </>
        }
        voiceDisabled={inputDisabled()}
        onTranscript={(transcript) => dictateIntoTextarea(chatTextarea, transcript)}
        showStop={assistantPending()}
        stopClass="gap-1.5 h-8 px-2 rounded-xs bg-card-hover"
        stopAriaLabel={t("desktop.stopResponse")}
        onStop={() => void conversationCommands.stopProjectTurn()}
        submitDisabled={inputDisabled()}
        submitAriaLabel={
          assistantPending() ? t("desktop.queueMessageAria") : t("desktop.sendMessage")
        }
        submitTip={assistantPending() ? t("desktop.queueNextMessageTip") : t("desktop.sendMessage")}
        submitTipKbd="Enter"
        submitSrLabel={assistantPending() ? t("desktop.queueShort") : t("common.send")}
      />
    </>
  );
}
