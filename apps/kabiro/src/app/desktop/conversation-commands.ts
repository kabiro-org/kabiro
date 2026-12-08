import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { onSettled } from "solid-js";
import type {
  InterviewQuestion,
  NonTicketConversationSpace,
  PlanningIntent,
  StudioFocus,
} from "#domain/conversation/conversation";
import { normalizeInterviewAnswer } from "#domain/conversation/conversation";
import type { ProjectAgentProgress } from "#domain/conversation/turn-observation";
import type { createAgentCommandIds } from "./agent-command-ids";
import { readAttachmentContent } from "../../planning/attachments/composer";
import type { Change, Ticket } from "../../coding/change/contracts";
import { plainErrorMessage } from "../../shared/command-error";
import { streamConversation } from "../../agents/conversations/client";
import { t } from "../i18n/client";
import type { ConversationView } from "../../agents/project-agent/contracts";
import {
  answerConversationQuestion,
  sendConversationMessage as commissionConversationMessage,
  getConversation,
  stopConversationTurn,
} from "../../platform/server-functions/conversations";
import { serverCall } from "../../platform/server-functions/result";
import type { DesktopMutation, ReadTicketDetail, TicketDetail } from "./contracts";
import {
  clearProvisionalUserMessage as clearActiveProvisionalUserMessage,
  markProvisionalUserMessageFailed as markActiveProvisionalUserMessageFailed,
  type ProvisionalUserMessage,
  publishProvisionalUserMessage as publishActiveProvisionalUserMessage,
} from "./conversation-state";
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
  for (let index = conversation.entries.length - 1; index >= 0; index--) {
    const entry = conversation.entries[index];
    if (!entry || handledEntryIds.has(entry.id)) continue;
    const action = entry.payload["kabiroAction"];
    if (!action || typeof action !== "object") continue;
    const record = action as {
      kind?: unknown;
      turnId?: unknown;
      result?: { target?: unknown; id?: unknown; split?: unknown };
    };
    if (record.kind !== "open-view" || record.turnId !== turnId) continue;
    const target = record.result?.target;
    if (
      target !== "board" &&
      target !== "ticket" &&
      target !== "epic" &&
      target !== "wiki" &&
      target !== "ide" &&
      target !== "preview" &&
      target !== "settings"
    )
      continue;
    handledEntryIds.add(entry.id);
    return {
      target,
      ...(typeof record.result?.id === "string" ? { id: record.result.id } : {}),
      ...(typeof record.result?.split === "boolean" ? { split: record.result.split } : {}),
    };
  }
  return undefined;
}

interface ConversationCommandsDependencies {
  assistantContextLoading: () => boolean;
  assistantPending: () => boolean;
  canPromptBuild: () => boolean;
  promptAgent: (event: SubmitEvent) => Promise<void>;
  selectedProjectID: SourceAccessor<string | undefined>;
  assistantTicketID: () => string | undefined;
  assistantSpace?: () => NonTicketConversationSpace;
  activeStudioFocus?: () => StudioFocus | undefined;
  setChatThreadTicketID?: Setter<string | undefined>;
  setSecondaryPane?: Setter<SplitPaneSlot | null>;
  detail: Accessor<TicketDetail | undefined>;
  setAgentOpen: (value: boolean | ((previous: boolean) => boolean)) => boolean;
  pendingInterview: () => boolean;
  clarificationOrigins: Set<string>;
  assistantKey: () => string;
  selectedChange: Accessor<Change | undefined>;
  moveTicket: (ticket: Ticket, state: "inbox" | "ready") => Promise<boolean>;
  conversation: Accessor<ConversationView | undefined>;
  agentCommandScope: (
    kind: string,
    identity?: string | null | undefined,
    projectID?: string | undefined,
  ) => string;
  publishProvisionalAnswer(scope: string, turnId: string, text: string): void;
  publishProvisionalProgress?(scope: string, turnId: string, progress: ProjectAgentProgress): void;
  clearProvisionalAnswer(scope: string, turnId: string | undefined): void;
  activeStreamTurnId?: () => string | undefined;
  publishProvisionalUserMessage?: (scope: string, message: ProvisionalUserMessage) => void;
  markProvisionalUserMessageFailed?: (scope: string, commandId: string) => void;
  clearProvisionalUserMessage?: (scope: string, commandId: string) => void;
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
  onOpenView?: ((hint: OrchestratorOpenViewHint) => void) | undefined;
}

export function createConversationCommands(dependencies: ConversationCommandsDependencies) {
  const handledOpenViews = new Set<string>();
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

  function formHasSubmittedText(form: HTMLFormElement, text: string): boolean {
    const input = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
    return Boolean(input && readAttachmentContent(input).trim() === text);
  }

  async function publishCompletedConversation(
    value: ConversationView,
    streamTurnId: string | undefined,
  ) {
    dependencies.publishConversation(value);
    const openViewHint = latestOpenViewHint(value, streamTurnId, handledOpenViews);
    if (openViewHint) dependencies.onOpenView?.(openViewHint);
    if (value.ticketId) {
      if (value.ticketId !== dependencies.selectedTicketID())
        dependencies.setSelectedTicketID(value.ticketId);
      await dependencies.refreshTicketDetail(value.ticketId);
    }
  }

  function conversationScopePayload(
    ticketID: string | undefined,
    space: NonTicketConversationSpace,
    contextID: string | undefined,
  ) {
    return {
      ...(ticketID ? { ticketId: ticketID } : space !== "project" ? { space } : {}),
      ...(contextID ? { contextId: contextID } : {}),
    };
  }

  function conversationHasAdmittedCommand(
    conversation: ConversationView,
    commandId: string | undefined,
  ): commandId is string {
    if (!commandId) return false;
    return conversation.entries.some(
      (entry) => entry.kind === "user-message" && entry.payload["commandId"] === commandId,
    );
  }

  async function recoverFailedProjectMessage(input: {
    projectID: string;
    ticketID: string | undefined;
    space: NonTicketConversationSpace;
    contextID: string | undefined;
    streamKey: string;
    commandId: string | undefined;
    contextIsCurrent: () => boolean;
    clearSubmittedDraft: () => void;
    markProvisionalUserFailed: (scope: string, commandId: string) => void;
    clearProvisionalUser: (scope: string, commandId: string) => void;
  }): Promise<boolean> {
    const {
      projectID,
      ticketID,
      space,
      contextID,
      streamKey,
      commandId,
      contextIsCurrent,
      clearSubmittedDraft,
      markProvisionalUserFailed,
      clearProvisionalUser,
    } = input;
    const refreshed = await serverCall(
      getConversation({
        data: [projectID, conversationScopePayload(ticketID, space, contextID)],
      }),
    ).catch(() => null);
    if (!refreshed || !contextIsCurrent()) {
      if (commandId) {
        if (contextIsCurrent()) markProvisionalUserFailed(streamKey, commandId);
        else clearProvisionalUser(streamKey, commandId);
      }
      return false;
    }
    dependencies.publishConversation(refreshed);
    if (!conversationHasAdmittedCommand(refreshed, commandId)) {
      if (commandId) markProvisionalUserFailed(streamKey, commandId);
      return false;
    }
    clearProvisionalUser(streamKey, commandId);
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

  async function sendProjectMessage(
    text: string,
    form?: HTMLFormElement,
    intent?: PlanningIntent,
    studioFocusOverride?: StudioFocus,
  ): Promise<boolean> {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return false;
    const ticketID = dependencies.assistantTicketID();
    const space: NonTicketConversationSpace = ticketID
      ? "project"
      : (dependencies.assistantSpace?.() ?? "project");
    const studioFocus = ticketID
      ? undefined
      : (studioFocusOverride ?? dependencies.activeStudioFocus?.());
    const initialContextID = dependencies.conversation()?.contextId ?? undefined;
    const initialKey = dependencies.assistantKey();
    const contextID = initialContextID;
    const scope = dependencies.agentCommandScope("project-message");
    const streamKey = dependencies.assistantKey();
    const publishProvisionalUser =
      dependencies.publishProvisionalUserMessage ?? publishActiveProvisionalUserMessage;
    const markProvisionalUserFailed =
      dependencies.markProvisionalUserMessageFailed ?? markActiveProvisionalUserMessageFailed;
    const clearProvisionalUser =
      dependencies.clearProvisionalUserMessage ?? clearActiveProvisionalUserMessage;
    let streamTurnId: string | undefined;
    const clearStreamedAnswer = () => dependencies.clearProvisionalAnswer(streamKey, streamTurnId);
    let commandId: string | undefined;
    const contextIsCurrent = () => {
      const currentContextID = dependencies.conversation()?.contextId ?? undefined;
      const matchesContext =
        contextID !== undefined
          ? currentContextID === contextID
          : currentContextID === undefined && dependencies.assistantKey() === initialKey;
      return (
        !dependencies.workspaceDisposed &&
        dependencies.selectedProjectID() === projectID &&
        dependencies.assistantTicketID() === ticketID &&
        matchesContext
      );
    };
    const clearSubmittedDraft = () => {
      if (commandId) dependencies.acknowledgeCommand(scope, commandId);
      if (form && contextIsCurrent() && formHasSubmittedText(form, text)) form.reset();
    };
    const observeStreamEvent = (event: Parameters<Parameters<typeof streamConversation>[2]>[0]) => {
      if (dependencies.workspaceDisposed) return;
      if (event.type === "admitted") {
        streamTurnId = event.turnId;
        clearSubmittedDraft();
        if (contextIsCurrent()) void dependencies.refreshConversation().catch(() => {});
      } else if (event.type === "progress" && event.turnId === streamTurnId) {
        dependencies.publishProvisionalProgress?.(streamKey, event.turnId, event.progress);
      } else if (event.type === "answer" && event.turnId === streamTurnId) {
        dependencies.publishProvisionalAnswer(streamKey, event.turnId, event.text);
      } else if (event.type === "complete") {
        clearStreamedAnswer();
      }
    };
    const executeSend = async () => {
      if (!contextIsCurrent()) return;
      commandId = dependencies.agentCommandIds.forInput(
        scope,
        JSON.stringify({ projectID, ticketID, text, intent }),
        text,
      );
      if (!intent) {
        publishProvisionalUser(streamKey, {
          commandId,
          text,
          createdAt: new Date().toISOString(),
          state: "sending",
        });
      }
      const streamController = new AbortController();
      const detachStream = dependencies.trackConversationStream(
        streamController,
        () => streamTurnId,
      );
      const message = {
        ...conversationScopePayload(ticketID, space, contextID),
        text,
        commandId,
        ...(intent ? { intent } : {}),
        ...(studioFocus ? { studioFocus } : {}),
      };
      const value = await streamConversation(
        (signal) =>
          serverCall(commissionConversationMessage({ ...{ signal }, data: [projectID, message] })),
        { signal: streamController.signal },
        observeStreamEvent,
      ).finally(detachStream);
      clearSubmittedDraft();
      if (commandId) clearProvisionalUser(streamKey, commandId);
      if (!contextIsCurrent()) return;
      await publishCompletedConversation(value, streamTurnId);
    };
    const result = await dependencies.mutate(
      executeSend,
      contextIsCurrent,
      dependencies.assistantKey(),
    );
    clearStreamedAnswer();
    if (result.ok) {
      if (commandId) clearProvisionalUser(streamKey, commandId);
      return true;
    }
    if (!contextIsCurrent()) {
      if (commandId) clearProvisionalUser(streamKey, commandId);
      return false;
    }
    return recoverFailedProjectMessage({
      projectID,
      ticketID,
      space,
      contextID,
      streamKey,
      commandId,
      contextIsCurrent,
      clearSubmittedDraft,
      markProvisionalUserFailed,
      clearProvisionalUser,
    });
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
    const space: NonTicketConversationSpace = ticketID
      ? "project"
      : (dependencies.assistantSpace?.() ?? "project");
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
                  ...(ticketID ? { ticketId: ticketID } : space !== "project" ? { space } : {}),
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

  function activeStoppableTurnID(conv: ConversationView | undefined): string | undefined {
    const turn = conv?.turn;
    if (turn && ["pending", "dispatching", "running"].includes(turn.state)) return turn.id;
    return dependencies.activeStreamTurnId?.();
  }

  async function stopProjectTurn() {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return;
    const conv = dependencies.conversation();
    const turnID = activeStoppableTurnID(conv);
    if (!turnID) return;
    const ticketID = dependencies.assistantTicketID();
    const space: NonTicketConversationSpace = ticketID
      ? "project"
      : (dependencies.assistantSpace?.() ?? "project");
    const contextID = conv?.contextId ?? undefined;
    try {
      const value = await serverCall(
        stopConversationTurn({
          data: [
            projectID,
            {
              turnId: turnID,
              ...conversationScopePayload(ticketID, space, contextID),
            },
          ],
        }),
      );
      if (
        !dependencies.workspaceDisposed &&
        dependencies.selectedProjectID() === projectID &&
        dependencies.assistantTicketID() === ticketID
      ) {
        dependencies.clearProvisionalAnswer(dependencies.assistantKey(), turnID);
        dependencies.publishConversation(value);
      }
    } catch (cause) {
      dependencies.setError(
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
