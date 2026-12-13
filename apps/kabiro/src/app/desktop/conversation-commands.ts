import { onSettled } from "solid-js";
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
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage } from "../../shared/command-error";
import { resolvedLocale, t } from "../i18n/client";
import type { createAssistantPresentation } from "./assistant-presentation";
import {
  clearProvisionalUserMessage,
  markProvisionalUserMessageFailed,
  publishProvisionalUserMessage,
} from "./conversation-state";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { DesktopControllers, DesktopCore } from "./kabiro-workspace-state";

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

function forwardFlat<T extends object>(
  raw: Record<string, unknown>,
  aliases: Readonly<Record<string, string>> = {},
): T {
  return new Proxy({} as T, {
    get(_target, key) {
      if (typeof key !== "string") return undefined;
      const sourceKey = aliases[key] ?? key;
      return sourceKey in raw ? raw[sourceKey] : undefined;
    },
  });
}

function normalizeConversationDeps(
  rawDeps: ConversationCommandsDependencies,
): ConversationCommandsDependencies {
  if ("core" in rawDeps) return rawDeps;
  const raw = rawDeps as unknown as Record<string, unknown>;
  return {
    core: {
      signals: forwardFlat(raw),
      studio: forwardFlat(raw),
      windowState: forwardFlat(raw),
      conversationSelection: forwardFlat(raw, { key: "assistantKey" }),
      conversationState: forwardFlat(raw, {
        current: "conversation",
        publish: "publishConversation",
        publishProvisional: "publishProvisionalAnswer",
        publishProgress: "publishProvisionalProgress",
        clearProvisional: "clearProvisionalAnswer",
        trackStream: "trackConversationStream",
      }),
      lifecycle: forwardFlat(raw, { disposed: "workspaceDisposed" }),
      mutate: (...args) => (raw["mutate"] as DesktopCore["mutate"])(...args),
      setError: (...args) => (raw["setError"] as DesktopCore["setError"])(...args),
      assistantContextLoading: () =>
        (raw["assistantContextLoading"] as DesktopCore["assistantContextLoading"])(),
      assistantPending: () => (raw["assistantPending"] as DesktopCore["assistantPending"])(),
    },
    agentState: forwardFlat(raw),
    presentation: forwardFlat(raw, { threadChange: "selectedChange" }),
    reads: forwardFlat(raw),
    promptAgent: (...args) =>
      (raw["promptAgent"] as ConversationCommandsDependencies["promptAgent"])(...args),
    moveTicket: (...args) =>
      (raw["moveTicket"] as ConversationCommandsDependencies["moveTicket"])(...args),
    onOpenView:
      "onOpenView" in raw
        ? (raw["onOpenView"] as ConversationCommandsDependencies["onOpenView"])
        : undefined,
  };
}

export function createConversationCommands(rawDependencies: ConversationCommandsDependencies) {
  const dependencies = normalizeConversationDeps(rawDependencies);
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
    if (!text) return;
    await sendProjectMessage(text, form);
  }

  async function beginRequirementsInterview(intent: PlanningIntent = "requirements-interview") {
    const projectID = signals.selectedProjectID();
    const ticketID = signals.selectedTicketID() ?? signals.assistantTicketID();
    if (!projectID || !ticketID || signals.detail()?.ticket.id !== ticketID) return;
    if (signals.assistantTicketID() !== ticketID) {
      signals.setChatTarget({ kind: "ticket", ticketID });
      windowState.setAgentOpen(true);
      await new Promise<void>((resolve) => onSettled(resolve));
      await reads.refreshConversation(projectID, ticketID).catch(() => {});
    } else {
      windowState.setAgentOpen(true);
    }
    if (!signals.assistantTicketID() || assistantPending()) return;
    if (presentation.pendingInterview() && intent !== "technical-planning") return;
    signals.clarificationOrigins.add(conversationSelection.key());
    const ticket = signals.detail()?.ticket;
    if (ticket && ticket.state !== "ready" && !presentation.threadChange()) {
      if (!(await dependencies.moveTicket(ticket, "ready"))) return;
    }
    // Moving the Ticket is planning only. Start this explicit request only if
    // the user is still in the same Project/Ticket after that acknowledgement.
    if (signals.selectedProjectID() !== projectID || signals.assistantTicketID() !== ticketID)
      return;
    await sendProjectMessage(
      intent === "full-planning"
        ? "Plan this Ticket: clarify the product requirements first, then prepare the technical design after I confirm them."
        : intent === "technical-planning"
          ? "Prepare the technical design for the saved product specification."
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
    conversationState.publish(value);
    const openViewHint = latestOpenViewHint(value, streamTurnId, handledOpenViews);
    if (openViewHint) dependencies.onOpenView?.(openViewHint);
    if (value.ticketId) {
      if (value.ticketId !== signals.selectedTicketID())
        signals.setSelectedTicketID(value.ticketId);
      await reads.refreshTicketDetail(value.ticketId);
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
    } = input;
    const refreshed = await serverCall(
      getConversation({
        data: [projectID, conversationScopePayload(ticketID, space, contextID)],
      }),
    ).catch(() => null);
    if (!refreshed || !contextIsCurrent()) {
      if (commandId) {
        if (contextIsCurrent()) markProvisionalUserMessageFailed(streamKey, commandId);
        else clearProvisionalUserMessage(streamKey, commandId);
      }
      return false;
    }
    conversationState.publish(refreshed);
    if (!conversationHasAdmittedCommand(refreshed, commandId)) {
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
    const space: NonTicketConversationSpace = ticketID
      ? "project"
      : (signals.assistantSpace?.() ?? "project");
    const studioFocus = ticketID
      ? undefined
      : (studioFocusOverride ?? studio.activeStudioFocus?.());
    const contextID = conversationState.current()?.contextId ?? undefined;
    const initialKey = conversationSelection.key();
    const scope = agentState.agentCommandScope("project-message");
    const streamKey = initialKey;
    let streamTurnId: string | undefined;
    const clearStreamedAnswer = () => conversationState.clearProvisional(streamKey, streamTurnId);
    let commandId: string | undefined;
    const contextIsCurrent = () => {
      const currentContextID = conversationState.current()?.contextId ?? undefined;
      const matchesContext =
        contextID !== undefined
          ? currentContextID === contextID
          : currentContextID === undefined && conversationSelection.key() === initialKey;
      return (
        !lifecycle.disposed &&
        signals.selectedProjectID() === projectID &&
        signals.assistantTicketID() === ticketID &&
        matchesContext
      );
    };
    const clearSubmittedDraft = () => {
      if (commandId) agentState.acknowledgeCommand(scope, commandId);
      if (form && contextIsCurrent() && formHasSubmittedText(form, text)) form.reset();
    };
    const observeStreamEvent = (event: Parameters<Parameters<typeof streamConversation>[2]>[0]) => {
      if (lifecycle.disposed) return;
      if (event.type === "admitted") {
        streamTurnId = event.turnId;
        clearSubmittedDraft();
        if (contextIsCurrent()) void reads.refreshConversation().catch(() => {});
      } else if (event.type === "progress" && event.turnId === streamTurnId) {
        conversationState.publishProgress?.(streamKey, event.turnId, event.progress);
      } else if (event.type === "answer" && event.turnId === streamTurnId) {
        conversationState.publishProvisional(streamKey, event.turnId, event.text);
      } else if (event.type === "complete") {
        clearStreamedAnswer();
      }
    };
    const executeSend = async () => {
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
        (signal) =>
          serverCall(commissionConversationMessage({ ...{ signal }, data: [projectID, message] })),
        { signal: streamController.signal },
        observeStreamEvent,
      ).finally(detachStream);
      clearSubmittedDraft();
      if (commandId) clearProvisionalUserMessage(streamKey, commandId);
      if (!contextIsCurrent()) return;
      await publishCompletedConversation(value, streamTurnId);
    };
    const result = await mutate(executeSend, contextIsCurrent, conversationSelection.key());
    clearStreamedAnswer();
    if (result.ok) {
      if (commandId) clearProvisionalUserMessage(streamKey, commandId);
      return true;
    }
    if (!contextIsCurrent()) {
      if (commandId) clearProvisionalUserMessage(streamKey, commandId);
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
    });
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
    const space: NonTicketConversationSpace = ticketID
      ? "project"
      : (signals.assistantSpace?.() ?? "project");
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
          const value = await serverCall(
            answerConversationQuestion({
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
            }),
          );
          agentState.acknowledgeCommand(scope, commandId);
          if (!contextIsCurrent()) return;
          conversationState.publish(value);
          if (value.ticketId) {
            if (value.ticketId !== signals.selectedTicketID())
              signals.setSelectedTicketID(value.ticketId);
            await reads.refreshTicketDetail(value.ticketId);
          }
        },
        contextIsCurrent,
        contextKey,
      );
    } finally {
      if (signals.pendingInterviewAnswer() === pendingAnswer)
        signals.setPendingInterviewAnswer(undefined);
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
    return conversationState.activeStreamTurnId?.();
  }

  async function stopProjectTurn() {
    const projectID = signals.selectedProjectID();
    if (!projectID) return;
    const conv = conversationState.current();
    const turnID = activeStoppableTurnID(conv);
    if (!turnID) return;
    const ticketID = signals.assistantTicketID();
    const space: NonTicketConversationSpace = ticketID
      ? "project"
      : (signals.assistantSpace?.() ?? "project");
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
