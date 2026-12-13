import { createMemo, createSignal, Match, Show, Switch } from "solid-js";
import { AgentBlockers } from "../../agents/agent/configuration";
import { conversationQuestion } from "../../agents/conversations/conversation-components";
import { ChatSkillPicker } from "../../agents/skills/chat-picker";
import type { PersonalCodingSessionSummary } from "../../coding/workspace/contracts";
import { VoiceInputButton } from "../../integrations/voice/client";
import { readAttachmentContent } from "../../planning/attachments/composer";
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
  COMPOSER_INPUT_SHELL_BASE_CLASS,
  COMPOSER_PRIMARY_BUTTON_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  ComposerDropHint,
  conversationTextareaPlaceholder,
  createComposerTicketDrop,
  createConversationOutbox,
  createKeyedPromptQueue,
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
import type { DesktopContext, InterviewReplyTarget } from "./kabiro-view-models";
import { RunningTasksFooter } from "./orchestrator-chrome";
import { ChatObjectPicker } from "./orchestrator-objects";
import { StudioFocusChip } from "./studio-focus-chip";

const AGENT_INPUT_SHELL_CLASS = [
  COMPOSER_INPUT_SHELL_BASE_CLASS,
  "overflow-hidden gap-0 mt-0 mx-2.5 mb-2.5",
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
  return (
    <>
      <Show when={props.explicitReplyTarget}>
        {(target) => (
          <div
            class="chat-composer-context-strip is-reply flex items-center justify-between gap-2 py-1.5 px-3 border-b border-line-subtle border-l-2 border-l-river-deep bg-river-soft/45 text-xs text-river-deep"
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
            class="chat-composer-context-strip is-viewing flex items-center justify-between gap-2 py-1.5 px-3 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-window)_48%,transparent)] text-xs text-ink-muted"
            role="status"
          >
            <Switch>
              <Match when={ctx().kind === "ticket" ? ctx() : undefined}>
                {(ticket) => {
                  const item = () => ticket() as Extract<StageContextBridge, { kind: "ticket" }>;
                  return (
                    <>
                      <span class="chat-composer-context-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                        {t("desktop.viewingPrefix")}{" "}
                        <strong class="font-medium text-ink">{item().ref}</strong>
                        <Show when={item().title}>
                          {(title) => (
                            <span class="chat-composer-context-title text-ink-faint">
                              {" "}
                              · {title()}
                            </span>
                          )}
                        </Show>
                      </span>
                      <span class="inline-flex flex-none items-center gap-1.5">
                        <button
                          type="button"
                          class="chat-composer-context-switch flex-none border-0 p-0 min-h-0 bg-transparent text-river-deep text-xs font-semibold cursor-pointer hover:underline"
                          onClick={() => void spaceActions.openTicketThread(item().id)}
                        >
                          {t("desktop.switchToThread")}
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
                        {t("desktop.viewingPrefix")}{" "}
                        <strong class="font-medium text-ink">{t("common.draft")}</strong>
                        <Show when={item().title}>
                          <span class="chat-composer-context-title text-ink-faint">
                            {" "}
                            · {item().title}
                          </span>
                        </Show>
                      </span>
                      <span class="inline-flex flex-none items-center gap-1.5">
                        <button
                          type="button"
                          class="chat-composer-context-switch flex-none border-0 p-0 min-h-0 bg-transparent text-river-deep text-xs font-semibold cursor-pointer hover:underline"
                          onClick={() => {
                            if (item().inMainOrchestrator) {
                              composerRequests.requestComposer({
                                text: t("desktop.refineDraftPrefill", { title: item().title }),
                                focus: true,
                              });
                            } else {
                              void spaceActions.selectChatTarget({ kind: "orchestrator" });
                            }
                          }}
                        >
                          {item().inMainOrchestrator
                            ? t("desktop.askAboutDraft")
                            : t("desktop.switchToOrchestrator")}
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
                        {t("desktop.viewingPrefix")}{" "}
                        <strong class="font-medium text-ink">{item().label}</strong>
                      </span>
                      <span class="inline-flex flex-none items-center gap-1.5">
                        <button
                          type="button"
                          class="chat-composer-context-switch flex-none border-0 p-0 min-h-0 bg-transparent text-river-deep text-xs font-semibold cursor-pointer hover:underline"
                          onClick={() =>
                            void spaceActions.selectChatTarget({
                              kind: "coding",
                              space: item().space,
                            })
                          }
                        >
                          {t("desktop.openSpaceThread", { space: item().label })}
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
            class="chat-composer-context-strip is-build flex items-center justify-between gap-2 py-1.5 px-3 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-window)_48%,transparent)] text-xs text-ink-muted"
            role="status"
          >
            <span class="chat-composer-context-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
              {status()}
            </span>
            <Show when={props.desktop.agentState.agent().stopPending}>
              <button
                type="button"
                class="chat-composer-context-switch flex-none border-0 p-0 min-h-0 bg-transparent text-river-deep text-xs font-semibold cursor-pointer hover:underline"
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
  desktop: DesktopContext;
  runningCodingSessions?: readonly PersonalCodingSessionSummary[] | undefined;
  onOpenCodingSession?:
    | ((space: PersonalCodingSessionSummary["space"], sessionId: string) => void)
    | undefined;
  replyTarget?: InterviewReplyTarget | undefined;
  onClearReplyTarget?: () => void;
}) {
  const { signals, permissions, board, windowState, conversationState } = props.desktop.core;
  const { agentState, presentation } = props.desktop;
  const { workspaceActions } = props.desktop.controllers;
  const { spaceActions } = props.desktop.commands;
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
    <div
      class={`${AGENT_INPUT_SHELL_CLASS} ${
        activeReplyTarget() ? "interview-active min-h-0 p-0" : "p-0"
      }`}
    >
      <Show when={presentation.historicalCoding()}>
        <div class="px-3 py-2">
          <HistoricalCodingNotice desktop={props.desktop} />
        </div>
      </Show>
      <Show when={!presentation.historicalCoding()}>
        <ComposerContextStrips
          desktop={props.desktop}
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

        <Show when={presentation.conversationMode() === "build"}>
          <BuildComposerSection desktop={props.desktop} />
        </Show>
        <Show when={presentation.conversationMode() !== "build"}>
          <ConversationComposerForm
            desktop={props.desktop}
            replyTarget={activeReplyTarget()}
            onClearReplyTarget={props.onClearReplyTarget}
          />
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
    </div>
  );
}

const BUILD_QUEUE_STORAGE_KEY = "kabiro:build-queue:v1";

type BuildQueuedItem = { readonly id: string; readonly text: string };
type BuildQueueMap = Record<string, ReadonlyArray<BuildQueuedItem>>;

function readBuildQueue(): BuildQueueMap {
  try {
    const raw = sessionStorage.getItem(BUILD_QUEUE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: BuildQueueMap = {};
    for (const [key, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const valid = list.filter(
        (item): item is BuildQueuedItem =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as { id?: unknown }).id === "string" &&
          typeof (item as { text?: unknown }).text === "string",
      );
      if (valid.length > 0) out[key] = valid;
    }
    return out;
  } catch {
    return {};
  }
}

function persistBuildQueue(map: BuildQueueMap): void {
  try {
    const cleaned: BuildQueueMap = {};
    for (const [key, list] of Object.entries(map)) {
      if (list.length > 0) cleaned[key] = list;
    }
    if (Object.keys(cleaned).length === 0) sessionStorage.removeItem(BUILD_QUEUE_STORAGE_KEY);
    else sessionStorage.setItem(BUILD_QUEUE_STORAGE_KEY, JSON.stringify(cleaned));
  } catch {
    /* Keep queue active in memory. */
  }
}

function BuildComposerSection(props: { desktop: DesktopContext }) {
  const { signals, board, pending, assistantContextLoading } = props.desktop.core;
  const { agentState, presentation } = props.desktop;
  const { composerRequests, codingCommands } = props.desktop.commands;
  const drop = createComposerTicketDrop(() => props.desktop);
  const [textareaElement, setTextareaElement] = createSignal<HTMLTextAreaElement | undefined>();
  let buildTextarea: HTMLTextAreaElement | undefined;
  const [dismissedFile, setDismissedFile] = createSignal<string | undefined>(undefined);
  const [drainingQueue, setDrainingQueue] = createSignal(false);
  const attachedIDEFile = createMemo(() => {
    const file = activeIDEFile();
    if (!file?.path || dismissedFile() === file.path) return undefined;
    return file;
  });
  const isReviewTurn = () => agentState.agent().turn?.purpose === "review";
  const showingStop = () => presentation.agentNeedsResolution() || presentation.agentTurnBusy();
  const stopGuardActive = createStopGuard(showingStop);
  const buildInputDisabled = () => pending() || assistantContextLoading() || isReviewTurn();

  const buildQueue = createKeyedPromptQueue<BuildQueuedItem>({
    key: () => presentation.threadChange()?.id ?? "none",
    initial: readBuildQueue(),
    onPersist: persistBuildQueue,
    canDrain: () =>
      Boolean(presentation.threadChange()) &&
      presentation.canPromptBuild() &&
      !presentation.agentTurnBusy() &&
      !presentation.agentNeedsResolution() &&
      !isReviewTurn() &&
      !pending() &&
      !assistantContextLoading() &&
      !drainingQueue(),
    onDrain: (key, batch, restore) => {
      const taken = buildQueue.take(batch.length, key);
      if (taken.length === 0) return;
      const combined = taken.map((item) => item.text).join("\n\n");
      setDrainingQueue(true);
      void codingCommands
        .sendBuildText(combined)
        .then((sent) => {
          if (!sent) restore(taken);
        })
        .catch(() => restore(taken))
        .finally(() => setDrainingQueue(false));
    },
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
          <ComposerDropHint visible={drop.dropTarget() && presentation.canPromptBuild()} />
          <Show when={presentation.canPromptBuild() ? attachedIDEFile() : undefined}>
            {(file) => <AttachedIDEFileChip path={file().path} onDismiss={setDismissedFile} />}
          </Show>
          <Show when={presentation.canPromptBuild()}>
            <TextareaAttachments
              disabled={buildInputDisabled()}
              scopeKey={agentState.agentCommandScope(
                "change-prompt",
                presentation.threadChange()?.id,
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
                  agentState.restoreMessageDraft(element, () =>
                    agentState.agentCommandScope("change-prompt", presentation.threadChange()?.id),
                  );
                }}
                name="message"
                aria-label={t("desktop.messageConversationAria")}
                placeholder={buildTextareaPlaceholder(props.desktop)}
                disabled={buildInputDisabled()}
              />
            </TextareaAttachments>
          </Show>
          <div class="agent-compose-toolbar contents">
            <Show when={presentation.canPromptBuild()}>
              <ChatSkillPicker
                projectID={signals.selectedProjectID()}
                workType="build"
                changeID={presentation.threadChange()?.id}
                scope={agentState.agentCommandScope(
                  "change-prompt",
                  presentation.threadChange()?.id,
                )}
                disabled={buildInputDisabled()}
              />
              <ChatObjectPicker
                tickets={board.ticketList()}
                reviewTicketID={findReviewTicketID(props.desktop)}
                disabled={buildInputDisabled()}
              />
            </Show>
            <BuildComposerActions
              desktop={props.desktop}
              showingStop={showingStop()}
              stopGuardActive={stopGuardActive()}
              onTranscript={(transcript) => dictateIntoTextarea(buildTextarea, transcript)}
            />
          </div>
        </form>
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
  const drop = createComposerTicketDrop(() => props.desktop);
  const outbox = createConversationOutbox(() => props.desktop);
  const [textareaElement, setTextareaElement] = createSignal<HTMLTextAreaElement | undefined>();
  let chatTextarea: HTMLTextAreaElement | undefined;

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
      <Show when={!signals.assistantTicketID() && studio.activeStudioFocus()}>
        {(focus) => (
          <div class="flex items-center gap-1.5 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-window)_42%,transparent)] px-3 py-1.5">
            <StudioFocusChip
              focus={focus()}
              onClear={() => studio.setActiveStudioFocus(undefined)}
            />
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
          scopeKey={agentState.agentCommandScope("project-message")}
          privacy={signals.assistantTicketID() ? "send" : "personal"}
        >
          <Textarea
            rows={1}
            class={COMPOSER_TEXTAREA_CLASS}
            onKeyDown={composerKeyDown}
            onValueChange={() => resizeIfMounted(chatTextarea)}
            ref={(element) => {
              chatTextarea = element;
              setTextareaElement(element);
              agentState.restoreMessageDraft(element, () =>
                agentState.agentCommandScope("project-message"),
              );
            }}
            name="message"
            aria-label={
              props.replyTarget
                ? t("common.chatCustomAnswerAria")
                : t("desktop.messageConversationAria")
            }
            placeholder={conversationTextareaPlaceholder(props.desktop, props.replyTarget)}
            disabled={inputDisabled()}
          />
        </TextareaAttachments>
        <div class="agent-compose-toolbar contents">
          <ChatSkillPicker
            projectID={signals.selectedProjectID()}
            workType="planning"
            scope={agentState.agentCommandScope("project-message")}
            disabled={assistantPending()}
          />
          <ChatObjectPicker
            tickets={board.ticketList()}
            reviewTicketID={findReviewTicketID(props.desktop)}
            disabled={inputDisabled()}
          />
          <div class="composer-actions [grid-area:send] m-0 justify-self-end self-center flex flex-none items-center gap-1.5">
            <VoiceInputButton
              compact
              disabled={inputDisabled()}
              onTranscript={(transcript) => dictateIntoTextarea(chatTextarea, transcript)}
            />
            <Show when={assistantPending()}>
              <button
                type="button"
                class="agent-control inline-flex items-center justify-center gap-1.5 h-8 px-2 border border-line-subtle rounded-xs text-ink-muted bg-card-hover text-xs cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:border-line-danger hover:text-danger [&>svg]:size-3 max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11"
                aria-label={t("desktop.stopResponse")}
                data-tip={t("desktop.stopResponse")}
                onClick={() => void conversationCommands.stopProjectTurn()}
              >
                <Icon name="stop" />
                <span class="sr-only">{t("desktop.stopResponse")}</span>
              </button>
            </Show>
            <button
              type="submit"
              class={COMPOSER_PRIMARY_BUTTON_CLASS}
              aria-label={
                assistantPending() ? t("desktop.queueMessageAria") : t("desktop.sendMessage")
              }
              data-tip={
                assistantPending() ? t("desktop.queueNextMessageTip") : t("desktop.sendMessage")
              }
              data-tip-kbd="Enter"
              disabled={inputDisabled()}
            >
              <Icon name="send" />
              <span class="sr-only">
                {assistantPending() ? t("desktop.queueShort") : t("common.send")}
              </span>
            </button>
          </div>
        </div>
      </form>
    </>
  );
}
