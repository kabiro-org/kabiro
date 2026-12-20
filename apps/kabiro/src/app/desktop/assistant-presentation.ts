import { createMemo } from "solid-js";
import {
  type ConversationMode,
  clarificationAction,
  unansweredClarification,
} from "#domain/conversation";
import { assistantContext } from "#domain/interface";
import type { AgentMessage } from "../../agents/agent/contracts";
import {
  conversationTimeline,
  groupConversationActivities,
} from "../../agents/conversations/client";
import type { PersonalCodingMessage } from "../../coding/workspace/contracts";
import { requirementContent, ticketReference } from "../../planning/projects/contracts";
import { isActiveTurnState } from "../../planning/tickets/client";
import { t } from "../i18n/client";
import type { IconName } from "../ui/icon";
import type { ChatTarget } from "./desktop-space-state";
import { buildAgentNeedsStart, type createKabiroAgentState } from "./kabiro-agent-state";
import type { DesktopCore } from "./kabiro-workspace-state";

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
    assistantTicketID,
    detail,
    board,
    windowState,
    conversationSelection,
    conversationState,
    assistantPending,
  } = deps.core;
  const { agentState } = deps;
  const conversation = conversationState.current;
  const assistantKey = conversationSelection.key;

  const selectedChange = () =>
    store.selectedTicketID ? board.changeFor(store.selectedTicketID) : undefined;
  const threadChange = () => {
    const id = assistantTicketID();
    return id ? board.changeFor(id) : undefined;
  };
  const conversationMode = (): ConversationMode => {
    if (!assistantTicketID()) return "plan";
    const conv = conversation();
    return conv?.mode === "build"
      ? "build"
      : assistantContext({ ticketChangeId: threadChange()?.id });
  };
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
    return p?.key === assistantKey() && p.questionID === qid ? p : undefined;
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
        ["failed", "stopped"].includes(change.runtimeState ?? "") &&
        ["failed", "stopped"].includes(agentState.agent().state))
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
      store.pendingInterviewAnswer?.key !== assistantKey() &&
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
            (e.kind === "user-message" &&
              (e.payload?.["intent"] === "requirements-interview" ||
                e.payload?.["intent"] === "full-planning")),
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
    answeredQuestionIDs: () => interviewAnswers(),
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

const VALID_TOOL_STATUSES = new Set(["pending", "streaming", "running", "completed", "error"]);
type PersonalThreadItem =
  | { kind: "message"; id: string; message: PersonalCodingMessage; grouped: boolean }
  | { kind: "activity-group"; id: string; messages: AgentMessage[] };

export function buildPersonalThreadItems(
  messages: readonly PersonalCodingMessage[],
): PersonalThreadItem[] {
  const items: PersonalThreadItem[] = [];
  let pendingTools: AgentMessage[] = [];
  let lastRole: PersonalCodingMessage["role"] | undefined;
  const flush = () => {
    if (!pendingTools[0]) return;
    items.push({
      kind: "activity-group",
      id: `activity-group:${pendingTools[0].id}`,
      messages: pendingTools,
    });
    pendingTools = [];
  };
  for (const msg of messages) {
    if (msg.role === "user") {
      flush();
      items.push({ kind: "message", id: msg.id, message: msg, grouped: lastRole === "user" });
      lastRole = "user";
      continue;
    }
    pendingTools.push(
      ...msg.tools.map((tool, i): AgentMessage => {
        const detail =
          tool.title && tool.filePath && tool.filePath !== tool.title
            ? `${tool.title} · ${tool.filePath}`
            : (tool.title ?? tool.filePath);
        return {
          id: `${msg.id}:tool:${i}`,
          role: "tool",
          text: "",
          at: msg.createdAt ?? 0,
          activity: {
            name: tool.name,
            status: VALID_TOOL_STATUSES.has(tool.status)
              ? (tool.status as NonNullable<AgentMessage["activity"]>["status"])
              : "completed",
            ...(detail ? { detail } : {}),
            ...(tool.filePath ? { navigation: { path: tool.filePath } } : {}),
          },
        };
      }),
    );
    if (msg.text.trim()) {
      const hadTools = pendingTools.length > 0;
      flush();
      items.push({
        kind: "message",
        id: msg.id,
        message: msg,
        grouped: lastRole === "assistant" || hadTools,
      });
      lastRole = "assistant";
    }
  }
  flush();
  return items;
}

function codingHeaderIdentity(
  companionVisible: boolean,
  sessionTitle?: string | null,
  rawBranch?: string | null,
) {
  const space = t("desktop.ide");
  const raw = sessionTitle?.trim();
  const title = raw && raw.toLowerCase() !== space.toLowerCase() ? raw : undefined;
  const branch = rawBranch?.trim() || undefined;
  if (title)
    return {
      icon: "ide" as const,
      title,
      subtitle: companionVisible ? branch : branch ? `${space} · ${branch}` : space,
      subtitleMono: companionVisible ? Boolean(branch) : false,
    };
  return {
    icon: "ide" as const,
    title: companionVisible
      ? t("desktop.workspaceNewSession")
      : t("desktop.spaceChatTitle", { space }),
    subtitle: companionVisible ? branch : (branch ?? t("desktop.liveWorkspace")),
    subtitleMono: Boolean(branch),
  };
}

export function resolveChatHeaderIdentity(input: {
  readonly target: ChatTarget;
  readonly companionVisible: boolean;
  readonly projectName?: string | undefined;
  readonly sessionTitle?: string | null | undefined;
  readonly branch?: string | null | undefined;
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
    return { icon: "agent", title: input.projectName?.trim() || t("desktop.projectAssistant") };
  if (input.target.kind === "coding")
    return codingHeaderIdentity(input.companionVisible, input.sessionTitle, input.branch);
  const roleTitle = t(
    input.ticketImplementationSelected ? "desktop.codingAgent" : "desktop.ticketChat",
  );
  return input.companionVisible
    ? { icon: "ticket", title: roleTitle }
    : { icon: "ticket", ref: input.ticketRef, title: input.ticketTitle?.trim() || roleTitle };
}
