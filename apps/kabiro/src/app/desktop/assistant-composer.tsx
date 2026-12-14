import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { AgentBlockers } from "../../agents/agent/configuration";
import { conversationQuestion } from "../../agents/conversations/conversation-components";
import { ChatSkillPicker } from "../../agents/skills/chat-picker";
import type { Ticket } from "../../coding/change/contracts";
import type { PersonalCodingSessionSummary } from "../../coding/workspace/contracts";
import { readAttachmentContent } from "../../planning/attachments/composer";
import { ticketReference } from "../../planning/projects/contracts";
import { t } from "../i18n/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { CopyButton } from "../ui/feedback";
import { Icon } from "../ui/icon";
import {
  TriggerMenu,
  TriggerMenuContent,
  TriggerMenuEmpty,
  TriggerMenuItem,
  TriggerMenuList,
  textFieldAdapter,
} from "../ui/trigger-menu";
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
import {
  type OrchestratorTicketStage,
  RunningTasksFooter,
  resolveOrchestratorTicketStage,
  STAGE_DOT_CLASS,
  TICKET_REF_CLASS,
} from "./orchestrator-chrome";

const STAGE_RANK: Record<OrchestratorTicketStage, number> = {
  review: 0,
  building: 1,
  spec: 2,
  ideas: 3,
  done: 4,
  cancelled: 5,
};

export function ChatObjectPicker(props: {
  tickets: readonly Ticket[];
  reviewTicketID?: string | undefined;
  disabled?: boolean | undefined;
}) {
  const [adapter, setAdapter] = createSignal<ReturnType<typeof textFieldAdapter>>();
  const [query, setQuery] = createSignal("");
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });

  const matches = createMemo(() => {
    const q = query().trim().toLocaleLowerCase();
    const scored: Array<{ ticket: Ticket; score: number }> = [];
    for (const ticket of props.tickets) {
      if (ticket.trashedAt) continue;
      const refCode = ticketReference(ticket.id).toLocaleLowerCase();
      const title = ticket.title.toLocaleLowerCase();
      const stage = resolveOrchestratorTicketStage(ticket, props.reviewTicketID);
      const base = STAGE_RANK[stage.stage];
      if (!q) scored.push({ ticket, score: base });
      else if (refCode.startsWith(q) || refCode.slice(4).startsWith(q))
        scored.push({ ticket, score: base - 20 });
      else if (title.startsWith(q)) scored.push({ ticket, score: base - 10 });
      else if (
        refCode.includes(q) ||
        title.includes(q) ||
        stage.label.toLocaleLowerCase().includes(q)
      )
        scored.push({ ticket, score: base });
    }
    return scored
      .sort((a, b) => a.score - b.score)
      .slice(0, 12)
      .map((e) => e.ticket);
  });

  return (
    <span
      class="chat-object-invoker contents"
      ref={(el) =>
        queueMicrotask(() => {
          if (disposed) return;
          const field = el.closest("form")?.querySelector("textarea");
          if (field) setAdapter(textFieldAdapter(field));
        })
      }
    >
      <Show when={adapter()}>
        {(editor) => (
          <TriggerMenu
            editor={editor()}
            triggers={
              props.disabled
                ? []
                : [{ char: "#", type: "ticket", insert: (item) => `${item.value} ` }]
            }
            onQueryChange={setQuery}
          >
            <TriggerMenuContent
              class="chat-object-picker w-[min(23.75rem,calc(100vw-16px))] font-sans text-sm leading-[var(--leading-label)]"
              side="top"
              align="start"
              aria-label={t("desktop.mentionTicketAria")}
            >
              <div class="chat-object-picker-head flex items-center justify-between pt-1 px-2 pb-1.5 border-b border-line-subtle text-ink-faint font-sans text-[11px] font-medium leading-[1.2]">
                <span>{t("common.tickets")}</span>
                <span class="chat-object-picker-hint font-mono text-[10px]">↑↓ · ↵</span>
              </div>
              <TriggerMenuEmpty class="chat-object-picker-empty m-0 py-2.5 px-2 text-ink-muted text-xs">
                {props.tickets.length
                  ? t("desktop.noTicketsMatching", { query: query() })
                  : t("desktop.noTicketsInProject")}
              </TriggerMenuEmpty>
              <TriggerMenuList class="chat-object-picker-list grid gap-0.5 mt-1">
                <For each={matches()} keyed={(ticket) => ticket.id}>
                  {(ticket) => {
                    const stage = () =>
                      resolveOrchestratorTicketStage(ticket(), props.reviewTicketID);
                    const refCode = () => ticketReference(ticket().id);
                    return (
                      <TriggerMenuItem
                        value={refCode()}
                        label={`${refCode()} ${ticket().title}`}
                        class="chat-object-option grid! grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center gap-1.5 min-h-9 max-[760px]:min-h-11 pointer-coarse:min-h-11 py-1.5 px-2"
                      >
                        <span
                          class={STAGE_DOT_CLASS}
                          data-stage={stage().stage}
                          aria-hidden="true"
                        />
                        <span class={TICKET_REF_CLASS}>{refCode()}</span>
                        <span class="chat-object-option-title min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-sm font-medium">
                          {ticket().title}
                        </span>
                        <span class="chat-object-option-stage text-ink-faint text-[11px] whitespace-nowrap">
                          {stage().label}
                        </span>
                      </TriggerMenuItem>
                    );
                  }}
                </For>
              </TriggerMenuList>
            </TriggerMenuContent>
          </TriggerMenu>
        )}
      </Show>
    </span>
  );
}

const AGENT_INPUT_SHELL_EXTRA_CLASS =
  "gap-0 has-[.agent-composer[data-drop-target=true]]:border-river-deep has-[.agent-composer[data-drop-target=true]]:bg-[color-mix(in_srgb,var(--material-accent)_46%,var(--material-popover))] has-[.agent-composer[data-drop-target=true]]:[box-shadow:var(--shadow-focus),0_6px_24px_color-mix(in_srgb,var(--color-river-deep)_14%,transparent)] [&:not(:has(>.assistant-context-row>*,>:not(.assistant-context-row)))]:hidden";

const CONTEXT_STRIP_CLASS =
  "chat-composer-context-strip flex items-center justify-between gap-2 py-1.5 px-3 border-b border-line-subtle text-xs";
const CONTEXT_SWITCH_CLASS =
  "chat-composer-context-switch flex-none border-0 p-0 min-h-0 bg-transparent text-river-deep text-xs font-semibold cursor-pointer hover:underline";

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

type StageContextRow = {
  readonly key: string;
  readonly emphasis: string;
  readonly subtitle?: string | undefined;
  readonly actionLabel: string;
  readonly onAction: () => void;
};

function resolveStageContext(desktop: DesktopContext): StageContextRow | undefined {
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
    actionLabel: t("desktop.openSpaceThread", { space: label }),
    onAction: () => void spaceActions.selectChatTarget({ kind: "coding", space: studioSpace }),
  };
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
  const { signals, board, windowState, conversationState } = desktop.core;
  const { agentState, presentation } = desktop;
  const { workspaceActions } = desktop.controllers;
  const { spaceActions, codingCommands } = desktop.commands;
  const [dismissedContextKey, setDismissedContextKey] = createSignal("");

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

  const stageContext = createMemo(() =>
    activeReplyTarget() || windowState.chatExpanded() ? undefined : resolveStageContext(desktop),
  );
  const visibleStageContext = createMemo(() => {
    const ctx = stageContext();
    return ctx && ctx.key !== dismissedContextKey() ? ctx : undefined;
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

  const activeTurn = () =>
    presentation.preparingImplementation()
      ? undefined
      : presentation.conversationMode() === "build" && presentation.threadChange()
        ? agentState.agent().turn
        : conversationState.current()?.turn;

  const isRestoredScope = () =>
    agentState.restoredMessageScope() ===
    agentState.agentCommandScope(
      presentation.conversationMode() === "build" ? "change-prompt" : "project-message",
      presentation.conversationMode() === "build"
        ? presentation.threadChange()?.id
        : signals.assistantTicketID(),
    );

  return (
    <ComposerShell
      class={`${AGENT_INPUT_SHELL_EXTRA_CLASS} ${activeReplyTarget() ? "interview-active min-h-0 p-0" : "p-0"}`}
    >
      <Show
        when={!presentation.historicalCoding()}
        fallback={
          <div class="px-3 py-2">
            <HistoricalCodingNotice desktop={desktop} />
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
              <Show when={agentState.agent().stopPending}>
                <button
                  type="button"
                  class={CONTEXT_SWITCH_CLASS}
                  disabled={desktop.core.pending()}
                  onClick={() => void codingCommands.checkStopStatus()}
                >
                  {t("desktop.checkStatus")}
                </button>
              </Show>
            </div>
          )}
        </Show>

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
  const [dismissedFile, setDismissedFile] = createSignal<string | undefined>();
  const attachedIDEFile = createMemo(() => {
    const file = activeIDEFile();
    return file?.path && dismissedFile() !== file.path ? file : undefined;
  });
  const isReviewTurn = () => agentState.agent().turn?.purpose === "review";
  const showingStop = () => presentation.agentTurnBusy();
  const stopGuardActive = createStopGuard(showingStop);
  const buildInputDisabled = () => pending() || assistantContextLoading() || isReviewTurn();
  const canQueueWhileBusy = () => showingStop() && presentation.canPromptBuild() && !isReviewTurn();
  const buildScope = () =>
    agentState.agentCommandScope("change-prompt", presentation.threadChange()?.id);

  const buildQueue = createKeyedPromptQueue<StoredQueuedItem>({
    key: () => presentation.threadChange()?.id ?? "none",
    storage: buildQueueStorage,
    canDrain: () =>
      Boolean(presentation.threadChange()) &&
      presentation.canPromptBuild() &&
      !presentation.agentTurnBusy() &&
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

  function handleBuildSubmit(event: SubmitEvent) {
    if (!presentation.canPromptBuild()) {
      event.preventDefault();
      void codingCommands.startAgent();
      return;
    }
    if (isReviewTurn()) return event.preventDefault();
    const el = textareaElement();
    const file = attachedIDEFile();
    if (file) prependActiveIDEFile(el, file.path);
    if (presentation.agentTurnBusy()) {
      event.preventDefault();
      const text = el ? readAttachmentContent(el).trim() : "";
      if (!el || !text) return;
      buildQueue.enqueue({ id: crypto.randomUUID(), text });
      el.value = "";
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.form?.reset();
      resizeIfMounted(el);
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
          textareaRef={(el) => {
            setTextareaElement(el);
            agentState.restoreMessageDraft(el, buildScope);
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
          onTranscript={(transcript) => dictateIntoTextarea(textareaElement(), transcript)}
          showStop={showingStop()}
          stopDisabled={pending() || agentState.agent().stopPending}
          stopGuardActive={stopGuardActive()}
          stopAriaLabel={t("desktop.stopCoding")}
          stopSrLabel={t("common.stop")}
          onStop={() => void codingCommands.stopAgent()}
          showSubmit={!showingStop() || canQueueWhileBusy()}
          submitDisabled={isBuildSubmitDisabled(props.desktop)}
          submitIcon={presentation.canPromptBuild() ? "send" : "play"}
          submitLabel={
            presentation.canPromptBuild()
              ? undefined
              : t(agentState.agent().state === "failed" ? "common.retry" : "common.start")
          }
          submitSrLabel={t(
            canQueueWhileBusy()
              ? "desktop.queueShort"
              : agentState.agent().state === "stopped"
                ? "common.resume"
                : "common.send",
          )}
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
  const scope = () => agentState.agentCommandScope("project-message");
  const inputDisabled = () => assistantContextLoading() || !board.selectedProject();

  bindComposerRequestSync({
    request: composerRequests.composerRequest,
    consume: composerRequests.consumeComposerRequest,
    textarea: textareaElement,
    disabled: inputDisabled,
    blocked: assistantContextLoading,
  });

  async function handleSubmit(event: SubmitEvent) {
    if (props.replyTarget) {
      event.preventDefault();
      await submitInterviewReply(
        event.currentTarget as HTMLFormElement,
        props.desktop,
        props.replyTarget,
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
        textareaRef={(el) => {
          setTextareaElement(el);
          agentState.restoreMessageDraft(el, scope);
        }}
        ariaLabel={t(
          props.replyTarget ? "common.chatCustomAnswerAria" : "desktop.messageConversationAria",
        )}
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
        onTranscript={(transcript) => dictateIntoTextarea(textareaElement(), transcript)}
        showStop={assistantPending()}
        stopClass="gap-1.5 h-8 px-2 rounded-xs bg-card-hover"
        stopAriaLabel={t("desktop.stopResponse")}
        onStop={() => void conversationCommands.stopProjectTurn()}
        submitDisabled={inputDisabled()}
        submitAriaLabel={t(assistantPending() ? "desktop.queueMessageAria" : "desktop.sendMessage")}
        submitTip={t(assistantPending() ? "desktop.queueNextMessageTip" : "desktop.sendMessage")}
        submitTipKbd="Enter"
        submitSrLabel={t(assistantPending() ? "desktop.queueShort" : "common.send")}
      />
    </>
  );
}
