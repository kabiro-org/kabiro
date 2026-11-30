import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { onSettled } from "solid-js";
import { unansweredClarification } from "#conversation-domain/clarification";
import type { InterviewQuestion, PlanningIntent } from "#conversation-domain/conversation";
import { normalizeInterviewAnswer } from "#conversation-domain/conversation";
import type { createAgentCommandIds } from "../agent-command-ids";
import { readAttachmentContent } from "../attachments/composer";
import type { Change, Ticket } from "../change/contracts";
import { plainErrorMessage } from "../command-error";
import { streamConversation } from "../conversation-stream";
import { t } from "../i18n/client";
import type { ConversationView } from "../project-agent/contracts";
import {
  answerConversationQuestion,
  sendConversationMessage as commissionConversationMessage,
  getConversation,
  setConversationMode,
} from "../server-functions/conversations";
import { serverCall } from "../server-functions/result";
import type { DesktopMutation, ReadTicketDetail, TicketDetail } from "./contracts";
import type { SplitPaneSlot } from "./desktop-space-state";

function savedResponseNotice(turn: ConversationView["turn"], commandID: string) {
  if (turn?.commandId === commandID) {
    switch (turn.state) {
      case "completed":
        return "";
      case "failed":
        return t("desktop.errSavedAgentFailed");
      case "stopped":
        return t("desktop.errSavedAgentStopped");
      case "uncertain":
        return t("desktop.errSavedAgentUncertain");
      case "pending":
      case "dispatching":
      case "running":
        return t("desktop.errSavedAgentWorking");
    }
  }
  return t("desktop.errSavedAgentUnconfirmed");
}

interface ConversationCommandsDependencies {
  assistantContextLoading: () => boolean;
  assistantPending: () => boolean;
  canPromptBuild: () => boolean;
  promptAgent: (event: SubmitEvent) => Promise<void>;
  selectedProjectID: SourceAccessor<string | undefined>;
  assistantTicketID: () => string | undefined;
  setChatThreadTicketID?: Setter<string | undefined>;
  setSecondaryPane?: Setter<SplitPaneSlot | null>;
  detail: Accessor<TicketDetail | undefined>;
  setAgentOpen: (value: boolean | ((previous: boolean) => boolean)) => boolean;
  pauseClarification: (value: boolean) => void;
  pendingInterview: () => boolean;
  clarificationOrigins: Set<string>;
  assistantKey: () => string;
  selectedChange: Accessor<Change | undefined>;
  moveTicket: (ticket: Ticket, state: "inbox" | "ready") => Promise<boolean>;
  conversation: Accessor<ConversationView | undefined>;
  clarificationPaused: () => boolean;
  agentCommandScope: (
    kind: string,
    identity?: string | null | undefined,
    projectID?: string | undefined,
  ) => string;
  publishProvisionalAnswer(scope: string, turnId: string, text: string): void;
  clearProvisionalAnswer(scope: string, turnId: string | undefined): void;
  workspaceDisposed: boolean;
  acknowledgeCommand: (scope: string, ...commandIds: string[]) => void;
  mutate: DesktopMutation;
  publishConversation: (value: ConversationView | undefined) => void;
  agentCommandIds: ReturnType<typeof createAgentCommandIds>;
  trackConversationStream(
    controller: AbortController,
    turnId?: () => string | undefined,
  ): () => void;
  refreshConversation: (
    projectID?: string | undefined,
    ticketID?: string | undefined,
  ) => Promise<void>;
  selectedTicketID: SourceAccessor<string | undefined>;
  setSelectedTicketID: Setter<string | undefined>;
  refreshTicketDetail: ReadTicketDetail;
  setError: Setter<string>;
  setPendingInterviewAnswer: Setter<{ key: string; questionID: string; text: string } | undefined>;
  pendingInterviewAnswer: SourceAccessor<
    { key: string; questionID: string; text: string } | undefined
  >;
}

export function createConversationCommands(dependencies: ConversationCommandsDependencies) {
  async function sendConversationMessage(event: SubmitEvent) {
    event.preventDefault();
    if (dependencies.assistantContextLoading()) return;
    if (dependencies.assistantPending()) return;
    if (dependencies.canPromptBuild()) {
      await dependencies.promptAgent(event);
      return;
    }
    const form = event.currentTarget as HTMLFormElement;
    const input = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
    const text = input ? readAttachmentContent(input).trim() : "";
    if (!text) return;
    await sendProjectMessage(text, form);
  }

  async function beginRequirementsInterview(intent: PlanningIntent = "requirements-interview") {
    const projectID = dependencies.selectedProjectID();
    const ticketID = dependencies.selectedTicketID() ?? dependencies.assistantTicketID();
    if (!projectID || !ticketID || dependencies.detail()?.ticket.id !== ticketID) return;
    if (dependencies.assistantTicketID() !== ticketID && dependencies.setChatThreadTicketID) {
      dependencies.setChatThreadTicketID(ticketID);
      dependencies.setSecondaryPane?.("chat");
      dependencies.setAgentOpen(true);
      await new Promise<void>((resolve) => onSettled(resolve));
      await dependencies.refreshConversation(projectID, ticketID).catch(() => {});
    } else {
      dependencies.setSecondaryPane?.("chat");
      dependencies.setAgentOpen(true);
    }
    if (dependencies.assistantPending()) return;
    dependencies.pauseClarification(false);
    if (!dependencies.assistantTicketID() || dependencies.assistantPending()) return;
    if (dependencies.pendingInterview() && intent !== "technical-planning") return;
    dependencies.clarificationOrigins.add(dependencies.assistantKey());
    const ticket = dependencies.detail()?.ticket;
    if (ticket && ticket.state !== "ready" && !dependencies.selectedChange()) {
      if (!(await dependencies.moveTicket(ticket, "ready"))) return;
    }
    // Moving the Ticket is planning only. Start this explicit request only if
    // the user is still in the same Project/Ticket after that acknowledgement.
    if (
      dependencies.selectedProjectID() !== projectID ||
      dependencies.assistantTicketID() !== ticketID
    )
      return;
    await sendProjectMessage(
      intent === "full-planning"
        ? "Plan this Ticket: clarify the product requirements first, then prepare the technical design after I confirm them."
        : intent === "technical-planning"
          ? "Prepare the technical design for the saved product specification. Research the existing code and include focused PlantUML diagrams when they help."
          : "Start a requirements interview for this Ticket.",
      undefined,
      intent,
    );
  }

  async function sendProjectMessage(
    text: string,
    form?: HTMLFormElement,
    intent?: PlanningIntent,
  ): Promise<boolean> {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return false;
    const ticketID = dependencies.assistantTicketID();
    const initialContextID = dependencies.conversation()?.contextId ?? undefined;
    const initialKey = dependencies.assistantKey();
    let contextID = initialContextID;
    if (
      !intent &&
      dependencies.clarificationPaused() &&
      unansweredClarification(dependencies.conversation()?.entries ?? [])
    )
      intent = "project-research";
    const scope = dependencies.agentCommandScope("project-message");
    const streamKey = dependencies.assistantKey();
    let streamTurnId: string | undefined;
    const clearStreamedAnswer = () => dependencies.clearProvisionalAnswer(streamKey, streamTurnId);
    let commandId: string | undefined;
    const contextIsCurrent = () => {
      const currentContextID = dependencies.conversation()?.contextId ?? undefined;
      return (
        !dependencies.workspaceDisposed &&
        dependencies.selectedProjectID() === projectID &&
        dependencies.assistantTicketID() === ticketID &&
        ((contextID !== undefined && currentContextID === contextID) ||
          (initialContextID === undefined &&
            currentContextID === undefined &&
            dependencies.assistantKey() === initialKey))
      );
    };
    const clearSubmittedDraft = () => {
      if (commandId) dependencies.acknowledgeCommand(scope, commandId);
      if (
        form &&
        contextIsCurrent() &&
        (() => {
          const input = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
          return input && readAttachmentContent(input).trim() === text;
        })()
      )
        form.reset();
    };
    const result = await dependencies.mutate(
      async () => {
        if (!contextIsCurrent()) return;
        const mode = ticketID && dependencies.selectedChange() ? "investigate" : "plan";
        if (!contextID && dependencies.conversation()?.mode !== mode) {
          const contextualConversation = await serverCall(
            setConversationMode({
              data: [projectID, { ...(ticketID ? { ticketId: ticketID } : {}), mode }],
            }),
          );
          if (!contextIsCurrent()) return;
          contextID = contextualConversation.contextId ?? undefined;
          // Preparing the first context is not human navigation. Keep the
          // current pending/stream identity until admission or completion
          // publishes retained work, rather than switching to an empty view.
        }
        commandId = dependencies.agentCommandIds.forInput(
          scope,
          JSON.stringify({ projectID, ticketID, text, intent }),
          text,
        );
        const streamController = new AbortController();
        const detachStream = dependencies.trackConversationStream(
          streamController,
          () => streamTurnId,
        );
        const message = {
          ...(ticketID ? { ticketId: ticketID } : {}),
          text,
          commandId,
          ...(intent ? { intent } : {}),
          ...(contextID ? { contextId: contextID } : {}),
        };
        const value = await streamConversation(
          (signal) =>
            serverCall(
              commissionConversationMessage({ ...{ signal }, data: [projectID, message] }),
            ),
          { signal: streamController.signal },
          (event) => {
            if (dependencies.workspaceDisposed) return;
            if (event.type === "admitted") {
              streamTurnId = event.turnId;
              clearSubmittedDraft();
              if (contextIsCurrent()) void dependencies.refreshConversation().catch(() => {});
            } else if (event.type === "answer" && event.turnId === streamTurnId) {
              dependencies.publishProvisionalAnswer(streamKey, event.turnId, event.text);
            } else if (event.type === "complete") {
              clearStreamedAnswer();
            }
          },
        ).finally(detachStream);
        clearSubmittedDraft();
        if (!contextIsCurrent()) return;
        dependencies.publishConversation(value);
        if (value.ticketId) {
          if (value.ticketId !== dependencies.selectedTicketID())
            dependencies.setSelectedTicketID(value.ticketId);
          await dependencies.refreshTicketDetail(value.ticketId);
        }
      },
      contextIsCurrent,
      dependencies.assistantKey(),
    );
    clearStreamedAnswer();
    if (result.ok) return true;
    if (!contextIsCurrent()) return false;

    const refreshed = await serverCall(
      getConversation({
        data: [
          projectID,
          {
            ...(ticketID ? { ticketId: ticketID } : {}),
            ...(contextID ? { contextId: contextID } : {}),
          },
        ],
      }),
    ).catch(() => null);
    if (!refreshed || !contextIsCurrent()) return false;
    dependencies.publishConversation(refreshed);
    const admitted =
      commandId &&
      refreshed.entries.some(
        (entry) => entry.kind === "user-message" && entry.payload["commandId"] === commandId,
      );
    if (!admitted || !commandId) return false;
    try {
      clearSubmittedDraft();
      dependencies.setError(savedResponseNotice(refreshed.turn, commandId));
    } catch (cause) {
      dependencies.setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errBrowserRecoveryUnavailable"),
      );
    }
    return true;
  }

  async function submitInterviewAnswer(
    questionEntryID: string,
    question: InterviewQuestion,
    answer: { selectedOptionIds: string[]; customText: string },
  ) {
    dependencies.clarificationOrigins.add(dependencies.assistantKey());
    if (dependencies.assistantPending()) return;
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return;
    const ticketID = dependencies.assistantTicketID();
    const contextKey = dependencies.assistantKey();
    const contextID = dependencies.conversation()?.contextId ?? undefined;
    const contextIsCurrent = () =>
      dependencies.selectedProjectID() === projectID &&
      dependencies.assistantTicketID() === ticketID &&
      dependencies.assistantKey() === contextKey;
    const scope = dependencies.agentCommandScope("project-answer", questionEntryID);
    const pendingAnswer = {
      key: dependencies.assistantKey(),
      questionID: questionEntryID,
      text: normalizeInterviewAnswer(question, answer).labels.join(", "),
    };
    dependencies.setPendingInterviewAnswer(pendingAnswer);
    try {
      await dependencies.mutate(
        async () => {
          const commandId = dependencies.agentCommandIds.forInput(
            scope,
            JSON.stringify({ projectID, ticketID, questionEntryID, answer }),
          );
          const value = await serverCall(
            answerConversationQuestion({
              data: [
                projectID,
                {
                  ...(ticketID ? { ticketId: ticketID } : {}),
                  questionEntryId: questionEntryID,
                  commandId,
                  answer,
                  ...(contextID ? { contextId: contextID } : {}),
                },
              ],
            }),
          );
          dependencies.acknowledgeCommand(scope, commandId);
          if (!contextIsCurrent()) return;
          dependencies.publishConversation(value);
          if (value.ticketId) {
            if (value.ticketId !== dependencies.selectedTicketID())
              dependencies.setSelectedTicketID(value.ticketId);
            await dependencies.refreshTicketDetail(value.ticketId);
          }
        },
        contextIsCurrent,
        dependencies.assistantKey(),
      );
    } finally {
      if (dependencies.pendingInterviewAnswer() === pendingAnswer)
        dependencies.setPendingInterviewAnswer(undefined);
    }
  }

  async function answerInterview(
    event: SubmitEvent,
    questionEntryID: string,
    question: InterviewQuestion,
  ) {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const data = new FormData(form);
    const customInput = form.querySelector<HTMLTextAreaElement>('textarea[name="custom"]');
    const customText = customInput ? readAttachmentContent(customInput).trim() : "";
    const answer = {
      selectedOptionIds:
        question.type === "single-select" && customText ? [] : data.getAll("option").map(String),
      customText,
    };
    await submitInterviewAnswer(questionEntryID, question, answer);
  }

  return {
    sendConversationMessage,
    sendProjectMessage,
    beginRequirementsInterview,
    answerInterview,
    submitInterviewAnswer,
  };
}
