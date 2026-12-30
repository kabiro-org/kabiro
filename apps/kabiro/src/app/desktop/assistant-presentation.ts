import { createMemo } from "solid-js";
import type { ConversationEntry } from "#domain/conversation";
import {
  type ConversationMode,
  type ContextItem,
  clarificationAction,
  unansweredClarification,
} from "#domain/conversation";
import type { AgentMessage } from "../../agents/agent/contracts";
import {
  conversationTimeline,
  groupConversationActivities,
} from "../../agents/conversations/client";
import { ticketReference } from "../../planning/projects/contracts";
import { isActiveTurnState } from "../../planning/tickets/client";
import { t } from "../i18n/client";
import type { IconName } from "../ui/icon";
import { indexInterviewAnswers } from "./conversation-state";
import { buildProjectMentionCatalog, selectRunningBuilds } from "./companion-context";
import type { ChatTarget, DesktopShellContextValue } from "./desktop-space-state";
import type { DesktopCore } from "./kabiro";
import { buildAgentNeedsStart, type createKabiroAgentState } from "./kabiro-agent-state";
import type { SwitcherBuildSummary } from "./thread-switcher";

export const interviewReplyLabel = (ticketID: string | undefined) =>
  ticketID
    ? t("desktop.replyingToTicketQuestion", { ref: ticketReference(ticketID) })
    : t("desktop.replyingToQuestion");

export const projectConversationTimeline = (
  entries: ConversationEntry[],
  messages: AgentMessage[] = [],
) => groupConversationActivities(conversationTimeline(entries, messages));

export function createAssistantPresentation(deps: {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
}) {
  const { core: c, agentState } = deps;
  const conversation = c.conversationState.current;
  const selectedChange = () => {
    const id = c.selectedTicketID();
    return id ? c.board.changeFor(id) : undefined;
  };
  const threadChange = () => {
    const id = c.assistantTicketID();
    return id ? c.board.changeFor(id) : undefined;
  };
  const conversationMode = (): ConversationMode =>
    !c.assistantTicketID()
      ? "plan"
      : conversation()?.mode === "build" || threadChange()?.id
        ? "build"
        : "plan";

  const interviewAnswers = createMemo(() => indexInterviewAnswers(conversation()?.entries ?? []));
  const pendingAnswerFor = (qid: string) => {
    const p = c.store.pendingInterviewAnswer;
    return p?.key === c.conversationScopeKey() && p.questionID === qid ? p : undefined;
  };
  const currentInterviewQuestion = createMemo(() =>
    unansweredClarification(conversation()?.entries ?? []),
  );
  const agentCanRun = () => {
    const ch = threadChange();
    if (!ch || (c.detail()?.ticket.id === c.assistantTicketID() && c.detail()?.ticket.trashedAt))
      return false;
    const agentSt = agentState.agent().state;
    return (
      ch.state === "active" ||
      ch.state === "starting" ||
      agentSt === "starting" ||
      agentSt === "working" ||
      (ch.state === "failed" &&
        (!ch.runtimeState || ["ready", "paused", "failed", "stopped"].includes(ch.runtimeState)) &&
        ["completed", "idle", "failed", "stopped"].includes(agentSt))
    );
  };
  return {
    runningBuilds: createMemo((): SwitcherBuildSummary[] =>
      selectRunningBuilds(c as unknown as DesktopShellContextValue),
    ),
    mentionCatalog: createMemo((): ContextItem[] =>
      buildProjectMentionCatalog(c as unknown as DesktopShellContextValue),
    ),
    selectedChange,
    threadChange,
    conversationMode,
    agentCanRun,
    currentInterviewQuestion,
    canPromptBuild: () =>
      conversationMode() === "build" && agentCanRun() && !buildAgentNeedsStart(agentState.agent()),
    pendingInterview: () =>
      c.store.pendingInterviewAnswer?.key !== c.conversationScopeKey() &&
      conversationMode() === "plan" &&
      Boolean(currentInterviewQuestion()),
    isInterviewActive(ticketID?: string) {
      const targetID = ticketID ?? c.assistantTicketID();
      if (!targetID || c.assistantTicketID() !== targetID || !c.windowState.agentOpen())
        return false;
      if (currentInterviewQuestion() && !c.assistantPending()) return true;
      return (
        c.assistantPending() &&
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
        working: c.assistantPending(),
        open: c.windowState.agentOpen(),
        started: Boolean(
          conversation()?.entries.some((e) => e.kind === "question" || e.kind === "requirement"),
        ),
      }),
      question: Boolean(currentInterviewQuestion()) && !c.assistantPending(),
      working: c.assistantPending(),
    }),
    agentTurnBusy: (changeID: string | undefined) =>
      Boolean(
        changeID &&
          (["starting", "working"].includes(agentState.agent(changeID).state) ||
            isActiveTurnState(agentState.agent(changeID).turn?.state)),
      ),
    agentViewLoaded: () => {
      const id = threadChange()?.id ?? selectedChange()?.id;
      return Boolean(id && agentState.agentViewLoaded(id));
    },
    visibleConversation: createMemo(() =>
      projectConversationTimeline(
        conversation()?.entries ?? [],
        conversationMode() === "build"
          ? [...agentState.agent().messages, ...(agentState.agent().admittedMessages ?? [])]
          : [],
      ),
    ),
    answeredQuestionIDs: interviewAnswers,
    answerSummary: (id: string) =>
      interviewAnswers().get(id)?.summary ?? pendingAnswerFor(id)?.text,
    selectedOptionIds: (id: string) =>
      interviewAnswers().get(id)?.selectedOptionIds ?? pendingAnswerFor(id)?.selectedOptionIds,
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
  if (input.target.kind === "coding") return { icon: "ide", title: t("desktop.adeCodingThread") };
  const roleTitle = t(
    input.ticketImplementationSelected ? "desktop.codingAgent" : "desktop.ticketChat",
  );
  return input.companionVisible
    ? { icon: "ticket", title: roleTitle }
    : { icon: "ticket", ref: input.ticketRef, title: input.ticketTitle?.trim() || roleTitle };
}
