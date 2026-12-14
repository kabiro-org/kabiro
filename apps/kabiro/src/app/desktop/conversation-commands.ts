import { flush } from "solid-js";
import {
  type InterviewQuestion,
  type NonTicketConversationSpace,
  normalizeInterviewAnswer,
  type PlanningIntent,
  type StudioFocus,
} from "#domain/conversation";
import { streamConversation } from "../../agents/conversations/client";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { Ticket } from "../../coding/change/contracts";
import { readAttachmentContent } from "../../planning/attachments/composer";
import {
  answerConversationQuestion,
  sendConversationMessage as commissionConversationMessage,
  getConversation,
  stopConversationTurn,
} from "../../platform/server-functions/agents";
import { plainErrorMessage } from "../../shared/command-error";
import { resolvedLocale, type TranslationKey, t } from "../i18n/client";
import type { createAssistantPresentation } from "./assistant-presentation";
import {
  clearProvisionalUserMessage,
  markProvisionalUserMessageFailed,
  publishProvisionalUserMessage,
} from "./conversation-state";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { DesktopControllers, DesktopCore } from "./kabiro-workspace-state";

const TURN_NOTICE_KEYS: Record<string, TranslationKey> = {
  failed: "desktop.errSavedAgentFailed",
  stopped: "desktop.errSavedAgentStopped",
  uncertain: "desktop.errSavedAgentUncertain",
  pending: "desktop.errSavedAgentWorking",
  dispatching: "desktop.errSavedAgentWorking",
  running: "desktop.errSavedAgentWorking",
};

function savedResponseNotice(turn: ConversationView["turn"], commandID: string) {
  if (turn?.commandId !== commandID) return t("desktop.errSavedAgentUnconfirmed");
  if (turn.state === "completed") return "";
  return t(TURN_NOTICE_KEYS[turn.state] ?? "desktop.errSavedAgentUnconfirmed");
}

const OPEN_VIEW_TARGETS = new Set([
  "board",
  "ticket",
  "epic",
  "wiki",
  "ide",
  "preview",
  "settings",
]);

export interface OrchestratorOpenViewHint {
  readonly target: "board" | "ticket" | "epic" | "wiki" | "ide" | "preview" | "settings";
  readonly id?: string | undefined;
  readonly split?: boolean | undefined;
}

function latestOpenViewHint(
  conversation: ConversationView,
  turnId: string | undefined,
  handledEntryIds: Set<string>,
): OrchestratorOpenViewHint | undefined {
  if (!turnId) return undefined;
  for (let i = conversation.entries.length - 1; i >= 0; i--) {
    const entry = conversation.entries[i];
    if (!entry || handledEntryIds.has(entry.id)) continue;
    const action = entry.payload["kabiroAction"] as
      | {
          kind?: unknown;
          turnId?: unknown;
          result?: { target?: unknown; id?: unknown; split?: unknown };
        }
      | undefined;
    const target = action?.result?.target;
    if (
      action?.kind !== "open-view" ||
      action.turnId !== turnId ||
      typeof target !== "string" ||
      !OPEN_VIEW_TARGETS.has(target)
    )
      continue;
    handledEntryIds.add(entry.id);
    return {
      target: target as OrchestratorOpenViewHint["target"],
      ...(typeof action.result?.id === "string" ? { id: action.result.id } : {}),
      ...(typeof action.result?.split === "boolean" ? { split: action.result.split } : {}),
    };
  }
  return undefined;
}

export function conversationScopePayload(
  ticketID: string | undefined,
  space: NonTicketConversationSpace,
  contextID: string | undefined,
) {
  return {
    ...(ticketID ? { ticketId: ticketID } : space !== "project" ? { space } : {}),
    ...(contextID ? { contextId: contextID } : {}),
  };
}

export interface ConversationCommandsDependencies {
  core: Pick<
    DesktopCore,
    | "signals"
    | "studio"
    | "windowState"
    | "conversationSelection"
    | "conversationState"
    | "lifecycle"
    | "mutate"
    | "setError"
    | "assistantContextLoading"
    | "assistantPending"
  >;
  agentState: Pick<
    ReturnType<typeof createKabiroAgentState>,
    "agentCommandIds" | "agentCommandScope" | "acknowledgeCommand" | "rememberInterviewAnswer"
  >;
  presentation: Pick<
    ReturnType<typeof createAssistantPresentation>,
    "canPromptBuild" | "pendingInterview" | "threadChange"
  >;
  reads: Pick<DesktopControllers["reads"], "refreshConversation" | "refreshTicketDetail">;
  promptAgent: (event: SubmitEvent) => Promise<void>;
  moveTicket: (ticket: Ticket, state: "inbox" | "ready") => Promise<boolean>;
  onOpenView?: ((hint: OrchestratorOpenViewHint) => void) | undefined;
}

export function createConversationCommands(dependencies: ConversationCommandsDependencies) {
  const {
    signals,
    studio,
    windowState,
    conversationSelection,
    conversationState,
    lifecycle,
    mutate,
    setError,
    assistantContextLoading,
    assistantPending,
  } = dependencies.core;
  const { agentState, presentation, reads } = dependencies;
  const handledOpenViews = new Set<string>();

  const currentSpace = (ticketID: string | undefined): NonTicketConversationSpace =>
    ticketID ? "project" : (signals.assistantSpace?.() ?? "project");

  async function publishConversationAndTicket(value: ConversationView, streamTurnId?: string) {
    conversationState.publish(value);
    const hint = latestOpenViewHint(value, streamTurnId, handledOpenViews);
    if (hint) dependencies.onOpenView?.(hint);
    if (value.ticketId) {
      if (value.ticketId !== signals.selectedTicketID())
        signals.setSelectedTicketID(value.ticketId);
      await reads.refreshTicketDetail(value.ticketId);
    }
  }

  async function sendConversationMessage(event: SubmitEvent) {
    event.preventDefault();
    if (assistantContextLoading() || assistantPending()) return;
    if (presentation.canPromptBuild()) {
      await dependencies.promptAgent(event);
      return;
    }
    const form = event.currentTarget as HTMLFormElement;
    const input = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
    const text = input ? readAttachmentContent(input).trim() : "";
    if (text) await sendProjectMessage(text, form);
  }

  const PLANNING_PROMPTS: Record<PlanningIntent, string> = {
    "full-planning":
      "Plan this Ticket: clarify the product requirements first, then prepare the technical design after I confirm them.",
    "technical-planning": "Prepare the technical design for the saved product specification.",
    "requirements-interview": "Start a requirements interview for this Ticket.",
  };

  async function beginRequirementsInterview(intent: PlanningIntent = "requirements-interview") {
    const projectID = signals.selectedProjectID();
    const ticketID = signals.selectedTicketID() ?? signals.assistantTicketID();
    if (!projectID || !ticketID || signals.detail()?.ticket.id !== ticketID) return;
    windowState.setAgentOpen(true);
    if (signals.assistantTicketID() !== ticketID) {
      signals.setChatTarget({ kind: "ticket", ticketID });
      flush();
      await reads.refreshConversation(projectID, ticketID).catch(() => undefined);
    }
    if (!signals.assistantTicketID() || assistantPending()) return;
    if (presentation.pendingInterview() && intent !== "technical-planning") return;
    signals.clarificationOrigins.add(conversationSelection.key());
    const ticket = signals.detail()?.ticket;
    if (ticket && ticket.state !== "ready" && !presentation.threadChange()) {
      if (!(await dependencies.moveTicket(ticket, "ready"))) return;
    }
    if (signals.selectedProjectID() !== projectID || signals.assistantTicketID() !== ticketID)
      return;
    await sendProjectMessage(PLANNING_PROMPTS[intent], undefined, intent);
  }

  async function recoverFailedMessage(
    projectID: string,
    ticketID: string | undefined,
    space: NonTicketConversationSpace,
    contextID: string | undefined,
    streamKey: string,
    commandId: string | undefined,
    contextIsCurrent: () => boolean,
    clearSubmittedDraft: () => void,
  ): Promise<boolean> {
    if (!contextIsCurrent()) {
      if (commandId) clearProvisionalUserMessage(streamKey, commandId);
      return false;
    }
    const refreshed = await getConversation({
      data: [projectID, conversationScopePayload(ticketID, space, contextID)],
    }).catch(() => null);
    if (!refreshed || !contextIsCurrent()) {
      if (commandId) {
        if (contextIsCurrent()) markProvisionalUserMessageFailed(streamKey, commandId);
        else clearProvisionalUserMessage(streamKey, commandId);
      }
      return false;
    }
    conversationState.publish(refreshed);
    const admitted = Boolean(
      commandId &&
        refreshed.entries.some(
          (entry) => entry.kind === "user-message" && entry.payload["commandId"] === commandId,
        ),
    );
    if (!admitted || !commandId) {
      if (commandId) markProvisionalUserMessageFailed(streamKey, commandId);
      return false;
    }
    clearProvisionalUserMessage(streamKey, commandId);
    try {
      clearSubmittedDraft();
      setError(savedResponseNotice(refreshed.turn, commandId));
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errBrowserRecoveryUnavailable"),
      );
    }
    return true;
  }

  async function sendProjectMessage(
    text: string,
    form?: HTMLFormElement,
    intent?: PlanningIntent,
    studioFocusOverride?: StudioFocus,
  ): Promise<boolean> {
    const projectID = signals.selectedProjectID();
    if (!projectID) return false;
    const ticketID = signals.assistantTicketID();
    const space = currentSpace(ticketID);
    const studioFocus = ticketID
      ? undefined
      : (studioFocusOverride ?? studio.activeStudioFocus?.());
    const contextID = conversationState.current()?.contextId ?? undefined;
    const streamKey = conversationSelection.key();
    const scope = agentState.agentCommandScope("project-message");
    let streamTurnId: string | undefined;
    let commandId: string | undefined;

    const contextIsCurrent = () => {
      const curCtx = conversationState.current()?.contextId ?? undefined;
      const matchesCtx =
        contextID !== undefined
          ? curCtx === contextID
          : curCtx === undefined && conversationSelection.key() === streamKey;
      return (
        !lifecycle.disposed &&
        signals.selectedProjectID() === projectID &&
        signals.assistantTicketID() === ticketID &&
        matchesCtx
      );
    };
    const clearSubmittedDraft = () => {
      if (commandId) agentState.acknowledgeCommand(scope, commandId);
      const input = form?.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
      if (form && input && contextIsCurrent() && readAttachmentContent(input).trim() === text) {
        form.reset();
      }
    };
    const handleStreamEvent = (event: Parameters<Parameters<typeof streamConversation>[2]>[0]) => {
      if (lifecycle.disposed) return;
      if (event.type === "admitted") {
        streamTurnId = event.turnId;
        clearSubmittedDraft();
        if (contextIsCurrent()) void reads.refreshConversation().catch(() => undefined);
      } else if (event.type === "progress" && event.turnId === streamTurnId) {
        conversationState.publishProgress?.(streamKey, event.turnId, event.progress);
      } else if (event.type === "answer" && event.turnId === streamTurnId) {
        conversationState.publishProvisional(streamKey, event.turnId, event.text);
      } else if (event.type === "complete") {
        conversationState.clearProvisional(streamKey, streamTurnId);
      }
    };

    const result = await mutate(
      async () => {
        if (!contextIsCurrent()) return;
        commandId = agentState.agentCommandIds.forInput(
          scope,
          JSON.stringify({ projectID, ticketID, text, intent }),
          text,
        );
        if (!intent) {
          publishProvisionalUserMessage(streamKey, {
            commandId,
            text,
            createdAt: new Date().toISOString(),
            state: "sending",
          });
        }
        const streamController = new AbortController();
        const detachStream = conversationState.trackStream(streamController, () => streamTurnId);
        const message = {
          ...conversationScopePayload(ticketID, space, contextID),
          text,
          commandId,
          locale: resolvedLocale(),
          ...(intent ? { intent } : {}),
          ...(studioFocus ? { studioFocus } : {}),
        };
        const value = await streamConversation(
          (signal) => commissionConversationMessage({ signal, data: [projectID, message] }),
          { signal: streamController.signal },
          handleStreamEvent,
        ).finally(detachStream);
        clearSubmittedDraft();
        if (commandId) clearProvisionalUserMessage(streamKey, commandId);
        if (contextIsCurrent()) await publishConversationAndTicket(value, streamTurnId);
      },
      contextIsCurrent,
      streamKey,
    );

    conversationState.clearProvisional(streamKey, streamTurnId);
    if (result.ok) {
      if (commandId) clearProvisionalUserMessage(streamKey, commandId);
      return true;
    }
    return recoverFailedMessage(
      projectID,
      ticketID,
      space,
      contextID,
      streamKey,
      commandId,
      contextIsCurrent,
      clearSubmittedDraft,
    );
  }

  async function submitInterviewAnswer(
    questionEntryID: string,
    question: InterviewQuestion,
    answer: { selectedOptionIds: string[]; customText: string },
  ) {
    signals.clarificationOrigins.add(conversationSelection.key());
    if (assistantPending()) return;
    const projectID = signals.selectedProjectID();
    if (!projectID) return;
    const ticketID = signals.assistantTicketID();
    const space = currentSpace(ticketID);
    const contextKey = conversationSelection.key();
    const contextID = conversationState.current()?.contextId ?? undefined;
    const contextIsCurrent = () =>
      signals.selectedProjectID() === projectID &&
      signals.assistantTicketID() === ticketID &&
      conversationSelection.key() === contextKey;
    const scope = agentState.agentCommandScope("project-answer", questionEntryID);
    const pendingAnswer = {
      key: contextKey,
      questionID: questionEntryID,
      text: normalizeInterviewAnswer(question, answer).labels.join(", "),
    };
    signals.setPendingInterviewAnswer(pendingAnswer);
    try {
      await mutate(
        async () => {
          const commandId = agentState.agentCommandIds.forInput(
            scope,
            JSON.stringify({ projectID, ticketID, questionEntryID, answer }),
          );
          agentState.rememberInterviewAnswer?.(scope, answer);
          const value = await answerConversationQuestion({
            data: [
              projectID,
              {
                ...conversationScopePayload(ticketID, space, contextID),
                questionEntryId: questionEntryID,
                commandId,
                answer,
                locale: resolvedLocale(),
              },
            ],
          });
          agentState.acknowledgeCommand(scope, commandId);
          if (contextIsCurrent()) await publishConversationAndTicket(value);
        },
        contextIsCurrent,
        contextKey,
      );
    } finally {
      if (signals.pendingInterviewAnswer() === pendingAnswer) {
        signals.setPendingInterviewAnswer(undefined);
      }
    }
  }

  async function answerInterview(
    event: SubmitEvent,
    questionEntryID: string,
    question: InterviewQuestion,
  ) {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const customInput = form.querySelector<HTMLTextAreaElement>('textarea[name="custom"]');
    const customText = customInput ? readAttachmentContent(customInput).trim() : "";
    await submitInterviewAnswer(questionEntryID, question, {
      selectedOptionIds:
        question.type === "single-select" && customText
          ? []
          : new FormData(form).getAll("option").map(String),
      customText,
    });
  }

  async function stopProjectTurn() {
    const projectID = signals.selectedProjectID();
    if (!projectID) return;
    const conv = conversationState.current();
    const turn = conv?.turn;
    const turnID =
      turn && ["pending", "dispatching", "running"].includes(turn.state)
        ? turn.id
        : conversationState.activeStreamTurnId?.();
    if (!turnID) return;
    const ticketID = signals.assistantTicketID();
    try {
      const value = await stopConversationTurn({
        data: [
          projectID,
          {
            turnId: turnID,
            ...conversationScopePayload(
              ticketID,
              currentSpace(ticketID),
              conv?.contextId ?? undefined,
            ),
          },
        ],
      });
      if (
        !lifecycle.disposed &&
        signals.selectedProjectID() === projectID &&
        signals.assistantTicketID() === ticketID
      ) {
        conversationState.clearProvisional(conversationSelection.key(), turnID);
        conversationState.publish(value);
      }
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errSavedAgentStopped"),
      );
    }
  }

  return {
    sendConversationMessage,
    sendProjectMessage,
    stopProjectTurn,
    beginRequirementsInterview,
    answerInterview,
    submitInterviewAnswer,
  };
}
