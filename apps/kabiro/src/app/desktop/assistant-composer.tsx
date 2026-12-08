import { createMemo, Show } from "solid-js";
import { AgentBlockers } from "../../agents/agent/configuration";
import { buildAgentStatus } from "./agent-view-state";
import { conversationQuestion } from "../../agents/conversations/conversation-components";
import { t } from "../i18n/client";
import { Icon } from "../ui/icon";
import { ticketReference } from "../../planning/projects/ticket-content";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { CopyButton } from "../ui/feedback";
import { BuildComposerSection, ConversationComposerForm } from "./assistant-composer-forms";
import type { AssistantPanelModel, InterviewReplyTarget } from "./kabiro-view-models";
import { RunningTasksFooter } from "./orchestrator-chrome";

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

type ViewingTicketContext = { id: string; ref: string; title: string | undefined };

function ComposerContextStrips(props: {
  model: AssistantPanelModel;
  explicitReplyTarget: InterviewReplyTarget | undefined;
  activeReplyTarget: InterviewReplyTarget | undefined;
  viewingOtherTicket: ViewingTicketContext | undefined;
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

      <Show when={!props.explicitReplyTarget && props.viewingOtherTicket}>
        {(ticket) => (
          <div
            class="chat-composer-context-strip is-viewing flex items-center justify-between gap-2 py-1 px-2.5 mb-1.5 border border-line-subtle rounded-sm bg-glass-subtle text-xs text-ink-muted"
            role="status"
          >
            <span class="chat-composer-context-label min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
              {t("desktop.viewingPrefix")} <strong>{ticket().ref}</strong>
              <Show when={ticket().title}>
                {(title) => (
                  <span class="chat-composer-context-title text-ink-faint"> · {title()}</span>
                )}
              </Show>
            </span>
            <button
              type="button"
              class="chat-composer-context-switch flex-none border-0 p-0 min-h-0 bg-transparent text-river-deep text-xs font-semibold cursor-pointer hover:underline"
              onClick={() => props.model.openTicketThread(ticket().id)}
            >
              {t("desktop.switchToThread")}
            </button>
          </div>
        )}
      </Show>

      <Show when={!props.activeReplyTarget && !props.viewingOtherTicket && props.buildStatusLine}>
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

  // Decoupled Ticket context pill: shown ONLY when viewing a Ticket that differs from the current Chat thread.
  const viewingOtherTicket = createMemo<ViewingTicketContext | undefined>(() => {
    if (activeReplyTarget()) return undefined;
    if (props.model.workspaceView() !== "ticket") return undefined;
    const selectedID = props.model.selectedTicketID();
    if (!selectedID || selectedID === props.model.assistantTicketID()) return undefined;
    const ticket = props.model.ticketList().find((candidate) => candidate.id === selectedID);
    return {
      id: selectedID,
      ref: ticketReference(selectedID),
      title: ticket?.title,
    };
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
          viewingOtherTicket={viewingOtherTicket()}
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
