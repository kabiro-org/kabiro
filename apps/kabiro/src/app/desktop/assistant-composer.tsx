import { createMemo, createSignal, Show } from "solid-js";
import { AgentBlockers } from "../../agents/agent/configuration";
import { conversationQuestion } from "../../agents/conversations/conversation-components";
import { ChatSkillPicker } from "../../agents/skills/chat-picker";
import type { PersonalCodingSessionSummary } from "../../coding/workspace/contracts";
import { readAttachmentContent } from "../../planning/attachments/composer";
import { ticketReference } from "../../planning/projects/contracts";
import { type TranslationKey, t } from "../i18n/client";
import { browserOnline } from "../realtime/reads";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { CopyButton } from "../ui/feedback";
import { Icon } from "../ui/icon";
import {
  bindComposerRequestSync,
  ChatObjectPicker,
  ComposerFocusStrip,
  ComposerShell,
  type ComposerStopConfig,
  type ComposerSubmitConfig,
  createKeyedPromptQueue,
  createPersistedQueueStorage,
  dictateIntoTextarea,
  QueuedMessagesStrip,
  resizeComposer,
  type StoredQueuedItem,
  UnifiedChatComposer,
} from "./chat-primitives";
import {
  activeIDEFile,
  type DesktopContext,
  type InterviewReplyTarget,
  useDesktopWorkspace,
} from "./desktop-space-state";
import { buildAgentHint, buildAgentStatus } from "./kabiro-agent-state";
import { RunningTasksFooter } from "./orchestrator-chrome";
import { PersonalCodingComposerBody, type PersonalCodingController } from "./personal-coding-panel";

const AGENT_INPUT_SHELL_EXTRA_CLASS =
  "gap-0 has-[.agent-composer[data-drop-target=true]]:border-river-deep has-[.agent-composer[data-drop-target=true]]:bg-[color-mix(in_srgb,var(--material-accent)_46%,var(--material-popover))] has-[.agent-composer[data-drop-target=true]]:[box-shadow:var(--shadow-focus),0_6px_24px_color-mix(in_srgb,var(--color-river-deep)_14%,transparent)] [&:not(:has(>.assistant-context-row>*,>:not(.assistant-context-row)))]:hidden";
const CONTEXT_STRIP_CLASS =
  "chat-composer-context-strip flex items-center justify-between gap-2 py-1.5 px-3 border-b border-line-subtle text-xs";
const CONTEXT_SWITCH_CLASS =
  "chat-composer-context-switch flex-none border-0 p-0 min-h-0 bg-transparent text-river-deep text-xs font-semibold cursor-pointer hover:underline";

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

const outboxStorage = createPersistedQueueStorage<StoredQueuedItem>(
  "local",
  "kabiro:chat-outbox:v1",
);
const buildQueueStorage = createPersistedQueueStorage<StoredQueuedItem>(
  "session",
  "kabiro:build-queue:v1",
);

function resolveStageContext(desktop: DesktopContext) {
  const { signals, permissions, board, windowState } = desktop.core;
  const { spaceActions, composerRequests } = desktop.commands;
  const target = signals.chatTarget();
  const view = windowState.workspaceView();
  if (view === "ticket") {
    const id = signals.selectedTicketID();
    if (!id || (target.kind === "ticket" && target.ticketID === id)) return undefined;
    return {
      key: `ticket:${id}`,
      emphasis: ticketReference(id),
      subtitle: board.ticketList().find((c) => c.id === id)?.title,
      actionLabel: t("desktop.switchToThread"),
      onAction: () => void spaceActions.openTicketThread(id),
    };
  }
  if (view === "ticket-draft") {
    const title = windowState.activeWorkspaceTab()?.label || t("common.newTicket");
    const inMain = target.kind === "orchestrator";
    return {
      key: `draft:${title}`,
      emphasis: t("common.draft"),
      subtitle: title || undefined,
      actionLabel: t(inMain ? "desktop.askAboutDraft" : "desktop.switchToOrchestrator"),
      onAction: () =>
        inMain
          ? composerRequests.requestComposer({
              text: t("desktop.refineDraftPrefill", { title }),
              focus: true,
            })
          : void spaceActions.selectChatTarget({ kind: "orchestrator" }),
    };
  }
  const studioSpace =
    view === "agents" || view === "system" || (view === "ide" && permissions.canDevelopProject())
      ? view
      : undefined;
  if (!studioSpace || (target.kind === "coding" && target.space === studioSpace)) return undefined;
  const label = t(
    studioSpace === "agents"
      ? "desktop.agents"
      : studioSpace === "system"
        ? "common.system"
        : "desktop.ide",
  );
  return {
    key: `studio:${studioSpace}`,
    emphasis: label,
    subtitle: undefined,
    actionLabel: t("desktop.openSpaceThread", { space: label }),
    onAction: () => void spaceActions.selectChatTarget({ kind: "coding", space: studioSpace }),
  };
}

function HistoricalCodingNotice(props: { desktop: DesktopContext }) {
  const { conversationSelection, conversationState } = props.desktop.core;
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
      <Show when={props.desktop.presentation.retainedCodingDraft()}>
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
          conversationSelection.setSelections((prev) => ({
            ...prev,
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

function buildBuildSubmitConfig(
  desktop: DesktopContext,
  canQueueBuild: boolean,
): ComposerSubmitConfig {
  const { signals, board, pending, assistantContextLoading } = desktop.core;
  const { agentState, presentation } = desktop;
  const agent = agentState.agent();
  const canPrompt = presentation.canPromptBuild();
  const failed = agent.state === "failed";
  return {
    show: !presentation.agentTurnBusy() || canQueueBuild,
    disabled:
      pending() ||
      assistantContextLoading() ||
      !presentation.agentViewLoaded() ||
      agent.stopPending ||
      (!canPrompt && !desktop.modelRelayConfigured()) ||
      board.blockersFor(signals.assistantTicketID() ?? "").length > 0,
    icon: canPrompt ? "send" : "play",
    label: canPrompt ? undefined : t(failed ? "common.retry" : "common.start"),
    srLabel: t(
      canQueueBuild
        ? "desktop.queueShort"
        : agent.state === "stopped"
          ? "common.resume"
          : "common.send",
    ),
    ariaLabel: canQueueBuild
      ? t("desktop.queueMessageAria")
      : canPrompt
        ? t("desktop.sendMessage")
        : t(failed ? "desktop.retryImplementation" : "desktop.startImplementation"),
    tip: canQueueBuild ? t("desktop.queueNextMessageTip") : undefined,
    tipKbd: canQueueBuild ? "Enter" : undefined,
    title: canQueueBuild
      ? undefined
      : desktop.modelRelayConfigured()
        ? buildAgentHint(agent)
        : t("desktop.connectModelBeforeImplement"),
  };
}

function resolveComposerPlaceholder(
  desktop: DesktopContext,
  isBuild: boolean,
  reply: InterviewReplyTarget | undefined,
): string {
  const { assistantPending } = desktop.core;
  const { agentState, presentation } = desktop;
  if (isBuild) {
    const agent = agentState.agent();
    if (agent.state === "failed") return t("desktop.placeholderBuildFailed");
    return agent.state !== "stopped" && presentation.agentTurnBusy()
      ? t("desktop.queueNextMessagePlaceholder")
      : t("desktop.placeholderBuildDefault");
  }
  if (reply)
    return reply.question.type === "free-text"
      ? reply.question.placeholder || t("desktop.writeYourAnswerPlaceholder")
      : t("desktop.customAnswerPlaceholder");
  return assistantPending()
    ? t("desktop.queueNextMessagePlaceholder")
    : presentation.conversationPlaceholder();
}

function resolveBuildStatusLine(desktop: DesktopContext, isBuild: boolean): string | undefined {
  const { agentState, presentation } = desktop;
  if (!isBuild || !presentation.threadChange()) return undefined;
  const agent = agentState.agent();
  if (agent.stopPending) return t("desktop.stopSavedWaiting");
  if (!presentation.agentViewLoaded()) return t("desktop.loadingImplementation");
  if (agent.state === "idle" && !presentation.agentCanRun()) return t("desktop.buildUnavailable");
  return buildAgentStatus(agent);
}

function dispatchBuildForm(input: {
  event: SubmitEvent;
  form: HTMLFormElement;
  desktop: DesktopContext;
  textarea: HTMLTextAreaElement | undefined;
  attachedFile: { path: string } | undefined;
  enqueue: (item: StoredQueuedItem) => void;
}) {
  const { event, form, desktop, textarea, attachedFile, enqueue } = input;
  const { agentState, presentation } = desktop;
  const { codingCommands } = desktop.commands;
  if (!presentation.canPromptBuild()) {
    event.preventDefault();
    return void codingCommands.startAgent();
  }
  if (agentState.agent().turn?.purpose === "review") return event.preventDefault();
  if (attachedFile && textarea?.value.trim()) {
    const prefix = `[Active file: ${attachedFile.path}]\n`;
    if (!textarea.value.startsWith(prefix)) textarea.value = `${prefix}${textarea.value}`;
  }
  if (!presentation.agentTurnBusy()) return void codingCommands.promptAgent(event);
  event.preventDefault();
  const text = textarea ? readAttachmentContent(textarea).trim() : "";
  if (!textarea || !text) return;
  enqueue({ id: crypto.randomUUID(), text });
  textarea.value = "";
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  form.reset();
  resizeComposer(textarea);
}

async function dispatchConversationForm(input: {
  event: SubmitEvent;
  form: HTMLFormElement;
  desktop: DesktopContext;
  reply: InterviewReplyTarget | undefined;
  onClearReply?: (() => void) | undefined;
  enqueue: (item: StoredQueuedItem) => void;
}) {
  const { event, form, desktop, reply, onClearReply, enqueue } = input;
  const { studio, assistantPending } = desktop.core;
  const { conversationCommands } = desktop.commands;
  const field = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
  const text = field ? readAttachmentContent(field).trim() : "";
  if (reply) {
    event.preventDefault();
    if (!text && !reply.selectedOptionIds.length) return;
    onClearReply?.();
    form.reset();
    await conversationCommands.submitInterviewAnswer(reply.entryID, reply.question, {
      selectedOptionIds:
        reply.question.type === "single-select" && text ? [] : reply.selectedOptionIds,
      customText: text,
    });
    return;
  }
  if (!browserOnline() || assistantPending()) {
    event.preventDefault();
    if (!text) return;
    const focus = studio.activeStudioFocus();
    enqueue({ id: crypto.randomUUID(), text, ...(focus ? { studioFocus: focus } : {}) });
    form.reset();
    if (field) {
      field.value = "";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return;
  }
  await conversationCommands.sendConversationMessage(event);
}

function AttachedFileChip(props: { path: string; onDismiss: (path: string) => void }) {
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

function OrchestratorNotices(props: { desktop: DesktopContext; isBuild: boolean }) {
  const { signals, windowState, conversationState } = props.desktop.core;
  const { agentState, presentation } = props.desktop;
  const { workspaceActions } = props.desktop.controllers;
  const agent = () => agentState.agent();
  const activeTurn = () =>
    presentation.preparingImplementation()
      ? undefined
      : props.isBuild && presentation.threadChange()
        ? agent().turn
        : conversationState.current()?.turn;
  const restored = () =>
    agentState.restoredMessageScope() ===
    agentState.agentCommandScope(
      props.isBuild ? "change-prompt" : "project-message",
      props.isBuild ? presentation.threadChange()?.id : signals.assistantTicketID(),
    );
  const showBuildErr = () =>
    props.isBuild &&
    Boolean(
      agent().lastError &&
        !(agent().stopPending && agent().lastError?.startsWith("Stop remains unconfirmed.")),
    );
  const changeState = () => presentation.threadChange()?.state;
  return (
    <>
      <div class="assistant-context-row flex w-full flex-col gap-1.5 px-3 pt-2 [&:not(:has(>*))]:hidden">
        <AgentBlockers
          projectID={signals.selectedProjectID()}
          mode={presentation.conversationMode()}
          settingsOpen={windowState.workspaceView() === "settings"}
          onSettings={() => workspaceActions.openSettings()}
          turn={activeTurn()}
        />
      </div>
      <Show when={restored()}>
        <p
          class="agent-activity-notice m-0 py-1.5 px-3 border-b border-line-subtle text-ink-muted text-xs"
          role="status"
          aria-label={t("desktop.messageRecoveryAria")}
        >
          {t("desktop.previousSendUnconfirmed")}
        </p>
      </Show>
      <Show when={showBuildErr()}>
        <p class="inline-error" role="alert">
          {agent().lastError}
        </p>
      </Show>
      <Show when={props.isBuild && presentation.agentViewLoaded() && !presentation.agentCanRun()}>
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

function OrchestratorComposerBody(props: {
  desktop: DesktopContext;
  replyTarget?: InterviewReplyTarget | undefined;
  onClearReplyTarget?: (() => void) | undefined;
}) {
  const {
    signals,
    board,
    studio,
    windowState,
    conversationSelection,
    pending,
    assistantContextLoading,
    assistantPending,
  } = props.desktop.core;
  const { agentState, presentation } = props.desktop;
  const { inboxState } = props.desktop.controllers;
  const { composerRequests, codingCommands, conversationCommands } = props.desktop.commands;

  const [dismissedContextKey, setDismissedContextKey] = createSignal("");
  const [textareaElement, setTextareaElement] = createSignal<HTMLTextAreaElement | undefined>();
  const [dismissedFile, setDismissedFile] = createSignal<string | undefined>();

  const isBuild = () => presentation.conversationMode() === "build";
  const agent = () => agentState.agent();
  const isReviewTurn = () => agent().turn?.purpose === "review";
  const showingBuildStop = () => isBuild() && presentation.agentTurnBusy();
  const canQueueBuild = () =>
    showingBuildStop() && presentation.canPromptBuild() && !isReviewTurn();
  const stopShownAt = createMemo<number>((prev = 0) =>
    showingBuildStop() ? prev || Date.now() : 0,
  );

  const activeReplyTarget = createMemo<InterviewReplyTarget | undefined>(() => {
    if (props.replyTarget) return props.replyTarget;
    const entry = presentation.pendingInterview()
      ? presentation.currentInterviewQuestion()
      : undefined;
    const question = entry ? conversationQuestion(entry) : undefined;
    if (!entry || !question) return undefined;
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

  const visibleStageContext = createMemo(() => {
    if (activeReplyTarget() || windowState.chatExpanded()) return undefined;
    const ctx = resolveStageContext(props.desktop);
    return ctx && ctx.key !== dismissedContextKey() ? ctx : undefined;
  });

  const attachedIDEFile = createMemo(() => {
    const file = activeIDEFile();
    return isBuild() && presentation.canPromptBuild() && file?.path && dismissedFile() !== file.path
      ? file
      : undefined;
  });

  const scope = () =>
    agentState.agentCommandScope(
      isBuild() ? "change-prompt" : "project-message",
      isBuild() ? presentation.threadChange()?.id : undefined,
    );
  const inputDisabled = () =>
    isBuild()
      ? pending() || assistantContextLoading() || isReviewTurn()
      : assistantContextLoading() || !board.selectedProject();

  const buildQueue = createKeyedPromptQueue<StoredQueuedItem>({
    key: () => presentation.threadChange()?.id ?? "none",
    storage: buildQueueStorage,
    canDrain: () =>
      isBuild() &&
      Boolean(presentation.threadChange()) &&
      presentation.canPromptBuild() &&
      !presentation.agentTurnBusy() &&
      !isReviewTurn() &&
      !pending() &&
      !assistantContextLoading(),
    send: (taken) => codingCommands.sendBuildText(taken.map((i) => i.text).join("\n\n")),
  });
  const outbox = createKeyedPromptQueue<StoredQueuedItem>({
    key: () => conversationSelection.key(),
    storage: outboxStorage,
    canDrain: () =>
      !isBuild() && browserOnline() && !assistantPending() && !assistantContextLoading(),
    send: (taken) =>
      conversationCommands.sendProjectMessage(
        taken.map((i) => i.text).join("\n\n"),
        undefined,
        undefined,
        taken[taken.length - 1]?.studioFocus,
      ),
  });

  bindComposerRequestSync({
    request: composerRequests.composerRequest,
    consume: composerRequests.consumeComposerRequest,
    textarea: textareaElement,
    disabled: inputDisabled,
    blocked: assistantContextLoading,
  });

  const reviewTicketID = () => {
    const next = inboxState.nextInboxItem();
    return next?.target === "review" && next.ticketId ? next.ticketId : undefined;
  };

  const buildStatusLine = createMemo(() => resolveBuildStatusLine(props.desktop, isBuild()));
  const stopConfig = (): ComposerStopConfig =>
    isBuild()
      ? {
          show: showingBuildStop(),
          disabled: pending() || agent().stopPending,
          ariaLabel: t("desktop.stopCoding"),
          srLabel: t("common.stop"),
          onStop: () => {
            if (Date.now() - stopShownAt() >= 350) void codingCommands.stopAgent();
          },
        }
      : {
          show: assistantPending(),
          class: "gap-1.5 h-8 px-2 rounded-xs bg-card-hover",
          ariaLabel: t("desktop.stopResponse"),
          onStop: () => void conversationCommands.stopProjectTurn(),
        };
  const submitConfig = (): ComposerSubmitConfig =>
    isBuild()
      ? buildBuildSubmitConfig(props.desktop, canQueueBuild())
      : {
          disabled: inputDisabled(),
          srLabel: t(assistantPending() ? "desktop.queueShort" : "common.send"),
          ariaLabel: t(assistantPending() ? "desktop.queueMessageAria" : "desktop.sendMessage"),
          tip: t(assistantPending() ? "desktop.queueNextMessageTip" : "desktop.sendMessage"),
          tipKbd: "Enter",
        };
  const placeholder = () =>
    resolveComposerPlaceholder(props.desktop, isBuild(), activeReplyTarget());

  return (
    <Show
      when={!presentation.historicalCoding()}
      fallback={
        <div class="px-3 py-2">
          <HistoricalCodingNotice desktop={props.desktop} />
        </div>
      }
    >
      <Show when={props.replyTarget}>
        {(target) => (
          <div
            class={`${CONTEXT_STRIP_CLASS} is-reply rounded-xs border border-line-accent/55 bg-river-soft/45 text-river-deep`}
            role="status"
          >
            <span class="chat-composer-context-label min-w-0 truncate">{target().label}</span>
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
      <Show when={!props.replyTarget ? visibleStageContext() : undefined}>
        {(row) => (
          <div
            class={`${CONTEXT_STRIP_CLASS} is-viewing bg-[color-mix(in_srgb,var(--material-window)_48%,transparent)] text-ink-muted`}
            role="status"
          >
            <span class="chat-composer-context-label min-w-0 truncate">
              {t("desktop.viewingPrefix")}{" "}
              <strong class="font-medium text-ink">{row().emphasis}</strong>
              <Show when={row().subtitle}>
                {(sub) => (
                  <span class="chat-composer-context-title text-ink-faint"> · {sub()}</span>
                )}
              </Show>
            </span>
            <span class="inline-flex flex-none items-center gap-1.5">
              <button type="button" class={CONTEXT_SWITCH_CLASS} onClick={() => row().onAction()}>
                {row().actionLabel}
              </button>
              <button
                type="button"
                class="inline-grid size-4 place-items-center border-0 rounded-pill bg-transparent p-0 text-ink-faint cursor-pointer hover:text-ink [&_svg]:size-2.5"
                aria-label={t("desktop.dismissContextAria")}
                onClick={() => setDismissedContextKey(row().key)}
              >
                <Icon name="close" />
              </button>
            </span>
          </div>
        )}
      </Show>
      <Show when={!activeReplyTarget() && !visibleStageContext() && buildStatusLine()}>
        {(status) => (
          <div
            class={`${CONTEXT_STRIP_CLASS} is-build bg-[color-mix(in_srgb,var(--material-window)_48%,transparent)] text-ink-muted`}
            role="status"
          >
            <span class="chat-composer-context-label min-w-0 truncate">{status()}</span>
            <Show when={agent().stopPending}>
              <button
                type="button"
                class={CONTEXT_SWITCH_CLASS}
                disabled={pending()}
                onClick={() => void codingCommands.checkStopStatus()}
              >
                {t("desktop.checkStatus")}
              </button>
            </Show>
          </div>
        )}
      </Show>
      <OrchestratorNotices desktop={props.desktop} isBuild={isBuild()} />
      <Show when={!isBuild()}>
        <ComposerFocusStrip
          focus={!signals.assistantTicketID() ? studio.activeStudioFocus() : undefined}
          onClear={() => studio.setActiveStudioFocus(undefined)}
        />
      </Show>
      <QueuedMessagesStrip
        messages={isBuild() ? buildQueue.items() : outbox.items()}
        online={isBuild() ? true : browserOnline()}
        onRemove={isBuild() ? buildQueue.remove : outbox.remove}
      />
      <Show when={!isBuild() || presentation.agentCanRun()}>
        <UnifiedChatComposer
          desktop={props.desktop}
          formClass={
            isBuild()
              ? "build-composer"
              : "conversation-composer relative z-[4] flex-none [&[hidden]]:hidden"
          }
          showDropHint={!isBuild() || presentation.canPromptBuild()}
          onSubmit={(e) => {
            const form = e.currentTarget as HTMLFormElement;
            if (isBuild())
              dispatchBuildForm({
                event: e,
                form,
                desktop: props.desktop,
                textarea: textareaElement(),
                attachedFile: attachedIDEFile(),
                enqueue: buildQueue.enqueue,
              });
            else
              void dispatchConversationForm({
                event: e,
                form,
                desktop: props.desktop,
                reply: activeReplyTarget(),
                onClearReply: props.onClearReplyTarget,
                enqueue: outbox.enqueue,
              });
          }}
          beforeTextarea={
            <Show when={attachedIDEFile()}>
              {(file) => <AttachedFileChip path={file().path} onDismiss={setDismissedFile} />}
            </Show>
          }
          showTextarea={!isBuild() || presentation.canPromptBuild()}
          attachments={{
            scopeKey: scope(),
            privacy: isBuild() || signals.assistantTicketID() ? "send" : "personal",
          }}
          textareaRef={(el) => {
            setTextareaElement(el);
            agentState.restoreMessageDraft(el, scope);
          }}
          ariaLabel={t(
            !isBuild() && activeReplyTarget()
              ? "common.chatCustomAnswerAria"
              : "desktop.messageConversationAria",
          )}
          placeholder={placeholder()}
          disabled={inputDisabled()}
          toolbarStart={
            <Show when={!isBuild() || presentation.canPromptBuild()}>
              <ChatSkillPicker
                projectID={signals.selectedProjectID()}
                workType={isBuild() ? "build" : "planning"}
                changeID={isBuild() ? presentation.threadChange()?.id : undefined}
                scope={scope()}
                disabled={isBuild() ? inputDisabled() : assistantPending()}
              />
              <ChatObjectPicker
                tickets={board.ticketList()}
                reviewTicketID={reviewTicketID()}
                disabled={inputDisabled()}
              />
            </Show>
          }
          showVoice={!isBuild() || (presentation.canPromptBuild() && !isReviewTurn())}
          voiceDisabled={isBuild() ? pending() || assistantContextLoading() : inputDisabled()}
          onTranscript={(tr) => dictateIntoTextarea(textareaElement(), tr)}
          stop={stopConfig()}
          submit={submitConfig()}
        />
        <Show when={isBuild() && !props.desktop.modelRelayConfigured()}>
          <p class="agent-configuration-note mt-1.5 mb-0 mx-0 py-2 px-3 border border-line-danger rounded-xs text-danger bg-danger-surface text-xs leading-[var(--leading-body)]">
            {t("desktop.modelConnectionRequired")}
          </p>
        </Show>
      </Show>
    </Show>
  );
}

export function AssistantComposer(props: {
  codingController?: PersonalCodingController | undefined;
  showExpandedSidebar?: boolean | undefined;
  runningCodingSessions?: readonly PersonalCodingSessionSummary[] | undefined;
  onOpenCodingSession?:
    | ((space: PersonalCodingSessionSummary["space"], sessionId: string) => void)
    | undefined;
  replyTarget?: InterviewReplyTarget | undefined;
  onClearReplyTarget?: () => void;
}) {
  const desktop = useDesktopWorkspace();
  const { signals, board } = desktop.core;
  const { spaceActions } = desktop.commands;
  const hasInterview = () =>
    !props.codingController &&
    (Boolean(props.replyTarget) || desktop.presentation.pendingInterview());

  return (
    <ComposerShell
      class={
        props.codingController
          ? undefined
          : `${AGENT_INPUT_SHELL_EXTRA_CLASS} ${hasInterview() ? "interview-active min-h-0 p-0" : "p-0"}`
      }
    >
      <Show
        when={props.codingController}
        fallback={
          <OrchestratorComposerBody
            desktop={desktop}
            replyTarget={props.replyTarget}
            onClearReplyTarget={props.onClearReplyTarget}
          />
        }
      >
        {(c) => <PersonalCodingComposerBody desktop={desktop} c={c()} />}
      </Show>
      <RunningTasksFooter
        projectID={signals.selectedProjectID()}
        changes={signals.changes()}
        tickets={board.ticketList()}
        codingSessions={props.runningCodingSessions}
        excludeTicketID={props.codingController ? undefined : signals.assistantTicketID()}
        excludeCodingSessionId={props.codingController?.view()?.sessionId ?? undefined}
        variant="chat"
        onOpenThread={(ticketID) =>
          void (props.codingController
            ? spaceActions.selectChatTarget(
                { kind: "ticket", ticketID },
                { openDock: !props.showExpandedSidebar },
              )
            : spaceActions.openTicketThread(ticketID))
        }
        onOpenCodingSession={props.onOpenCodingSession}
      />
    </ComposerShell>
  );
}
