import { createMemo } from "solid-js";
import {
  type ConversationMode,
  clarificationAction,
  unansweredClarification,
} from "#domain/conversation";
import {
  conversationTimeline,
  groupConversationActivities,
} from "../../agents/conversations/client";
import { requirementContent, ticketReference } from "../../planning/projects/contracts";
import { isActiveTurnState } from "../../planning/tickets/client";
import { t } from "../i18n/client";
import type { IconName } from "../ui/icon";
import type { ChatTarget } from "./desktop-space-state";
import type { DesktopCore } from "./kabiro";
import { buildAgentNeedsStart, type createKabiroAgentState } from "./kabiro-agent-state";

export const interviewReplyLabel = (ticketID: string | undefined) =>
  ticketID
    ? t("desktop.replyingToTicketQuestion", { ref: ticketReference(ticketID) })
    : t("desktop.replyingToQuestion");

export function createAssistantPresentation(deps: {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
}) {
  const {
    store,
    selectedTicketID,
    assistantTicketID,
    detail,
    board,
    windowState,
    conversationScopeKey,
    conversationState,
    assistantPending,
  } = deps.core;
  const { agentState } = deps;
  const conversation = conversationState.current;
  const selectedChange = () => {
    const id = selectedTicketID();
    return id ? board.changeFor(id) : undefined;
  };
  const threadChange = () => {
    const id = assistantTicketID();
    return id ? board.changeFor(id) : undefined;
  };
  const conversationMode = (): ConversationMode =>
    !assistantTicketID()
      ? "plan"
      : conversation()?.mode === "build"
        ? "build"
        : threadChange()?.id
          ? "build"
          : "plan";

  const interviewAnswers = createMemo(() => {
    const answers = new Map<string, { summary: string; selectedOptionIds: readonly string[] }>();
    for (const e of conversation()?.entries ?? []) {
      if (e.kind !== "answer" || !e.inReplyToEntryId || answers.has(e.inReplyToEntryId)) continue;
      const rawIds = e.payload["selectedOptionIds"];
      answers.set(e.inReplyToEntryId, {
        summary: e.body,
        selectedOptionIds: Array.isArray(rawIds)
          ? rawIds.filter((v): v is string => typeof v === "string")
          : [],
      });
    }
    return answers;
  });
  const pendingAnswerFor = (qid: string) => {
    const p = store.pendingInterviewAnswer;
    return p?.key === conversationScopeKey() && p.questionID === qid ? p : undefined;
  };
  const currentInterviewQuestion = createMemo(() =>
    unansweredClarification(conversation()?.entries ?? []),
  );
  const agentCanRun = () => {
    const change = threadChange();
    if (!change || (detail()?.ticket.id === assistantTicketID() && detail()?.ticket.trashedAt))
      return false;
    return (
      ["active", "starting"].includes(change.state) ||
      (change.state === "failed" &&
        (!change.runtimeState ||
          ["ready", "paused", "failed", "stopped"].includes(change.runtimeState)) &&
        ["completed", "idle", "failed", "stopped"].includes(agentState.agent().state))
    );
  };
  const latestRevision = () =>
    detail()?.documentRevisions.find(
      (r) => r.kind === "requirement" || r.id === r.requirementRevisionId,
    );

  return {
    selectedChange,
    threadChange,
    latestRevision,
    conversationMode,
    agentCanRun,
    currentInterviewQuestion,
    canPromptBuild: () =>
      conversationMode() === "build" && agentCanRun() && !buildAgentNeedsStart(agentState.agent()),
    pendingInterview: () =>
      store.pendingInterviewAnswer?.key !== conversationScopeKey() &&
      conversationMode() === "plan" &&
      Boolean(currentInterviewQuestion()),
    isInterviewActive(ticketID?: string) {
      const targetID = ticketID ?? assistantTicketID();
      if (!targetID || assistantTicketID() !== targetID || !windowState.hasPane("chat"))
        return false;
      if (currentInterviewQuestion() && !assistantPending()) return true;
      return (
        assistantPending() &&
        (conversation()?.entries ?? []).some(
          (e) =>
            e.kind === "question" ||
            (e.kind === "user-message" && e.payload?.["intent"] === "requirements-interview"),
        )
      );
    },
    ticketClarificationAction: () => ({
      ...clarificationAction({
        question: Boolean(currentInterviewQuestion()),
        working: assistantPending(),
        open: windowState.agentOpen(),
        started: Boolean(
          conversation()?.entries.some((e) => e.kind === "question" || e.kind === "requirement"),
        ),
      }),
      question: Boolean(currentInterviewQuestion()) && !assistantPending(),
      working: assistantPending(),
    }),
    latestRequirement: () => requirementContent(detail()?.documentRevisions[0] ?? latestRevision()),
    agentTurnBusy: () =>
      ["starting", "working"].includes(agentState.agent().state) ||
      isActiveTurnState(agentState.agent().turn?.state),
    agentViewLoaded: () => {
      const id = threadChange()?.id ?? selectedChange()?.id;
      return Boolean(id && agentState.observedAgentChangeID() === id);
    },
    visibleConversation: createMemo(() =>
      groupConversationActivities(
        conversationTimeline(
          conversation()?.entries ?? [],
          assistantTicketID() && threadChange() && conversationMode() === "build"
            ? [...agentState.agent().messages, ...(agentState.agent().admittedMessages ?? [])]
            : [],
        ),
      ),
    ),
    answeredQuestionIDs: interviewAnswers,
    answerSummary: (id: string) =>
      interviewAnswers().get(id)?.summary ?? pendingAnswerFor(id)?.text,
    selectedOptionIds: (id: string) =>
      interviewAnswers().get(id)?.selectedOptionIds ?? pendingAnswerFor(id)?.selectedOptionIds,
    conversationPlaceholder: () =>
      t(
        assistantTicketID() ? "desktop.placeholderClarifyTicket" : "desktop.placeholderPlanProject",
      ),
  };
}

export function resolveChatHeaderIdentity(input: {
  readonly target: ChatTarget;
  readonly companionVisible: boolean;
  readonly ticketRef?: string | undefined;
  readonly ticketTitle?: string | undefined;
  readonly ticketImplementationSelected?: boolean | undefined;
}): {
  readonly icon: IconName;
  readonly ref?: string | undefined;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly subtitleMono?: boolean | undefined;
} {
  if (input.target.kind === "orchestrator")
    return { icon: "agent", title: t("desktop.kabiroAssistant") };
  const roleTitle = t(
    input.ticketImplementationSelected ? "desktop.codingAgent" : "desktop.ticketChat",
  );
  return input.companionVisible
    ? { icon: "ticket", title: roleTitle }
    : { icon: "ticket", ref: input.ticketRef, title: input.ticketTitle?.trim() || roleTitle };
}
