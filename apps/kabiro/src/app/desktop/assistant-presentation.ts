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
import { requirementContent } from "../../planning/projects/contracts";
import { isActiveTurnState } from "../../planning/tickets/client";
import { t } from "../i18n/client";
import { buildAgentNeedsStart, type createKabiroAgentState } from "./kabiro-agent-state";
import type { DesktopCore } from "./kabiro-workspace-state";

export interface AssistantPresentationDependencies {
  core: {
    userID: string;
    signals: Pick<
      DesktopCore["signals"],
      | "selectedProjectID"
      | "selectedTicketID"
      | "assistantTicketID"
      | "detail"
      | "implementationPreparation"
      | "correctionTarget"
      | "pendingInterviewAnswer"
    >;
    board: Pick<DesktopCore["board"], "changeFor">;
    permissions: Pick<DesktopCore["permissions"], "canDevelopProject">;
    windowState: Pick<DesktopCore["windowState"], "agentOpen">;
    conversationSelection: Pick<DesktopCore["conversationSelection"], "key">;
    conversationState: Pick<DesktopCore["conversationState"], "current">;
    assistantPending: DesktopCore["assistantPending"];
  };
  agentState: Pick<
    ReturnType<typeof createKabiroAgentState>,
    "agent" | "observedAgentChangeID" | "agentCommandScope" | "messageDrafts" | "agentCommandIds"
  >;
}

export function createAssistantPresentation(dependencies: AssistantPresentationDependencies) {
  const {
    userID,
    signals,
    board,
    permissions,
    windowState,
    conversationSelection,
    conversationState,
    assistantPending,
  } = dependencies.core;
  const { agentState } = dependencies;
  const conversation = conversationState.current;
  const assistantKey = conversationSelection.key;

  function selectedChange() {
    const ticketID = signals.selectedTicketID();
    return ticketID ? board.changeFor(ticketID) : undefined;
  }

  const threadChange = () => {
    const ticketID = signals.assistantTicketID();
    return ticketID ? board.changeFor(ticketID) : undefined;
  };

  const agentViewLoaded = () => {
    const changeID = threadChange()?.id ?? selectedChange()?.id;
    return Boolean(changeID && agentState.observedAgentChangeID() === changeID);
  };

  const preparingImplementation = () => {
    const prepared = signals.implementationPreparation();
    return prepared &&
      prepared.projectID === signals.selectedProjectID() &&
      prepared.ticketID === signals.selectedTicketID() &&
      prepared.ticketID === signals.assistantTicketID() &&
      prepared.revisionID === signals.detail()?.revisions[0]?.id &&
      signals.detail()?.ticket.state === "ready" &&
      !signals.detail()?.ticket.trashedAt &&
      !signals.detail()?.ticket.convertedToEpicId &&
      permissions.canDevelopProject() &&
      !selectedChange()
      ? prepared
      : undefined;
  };

  const conversationMode = (): ConversationMode => {
    const ticketID = signals.assistantTicketID();
    if (!ticketID) {
      // Main Orchestrator (Router) stays in conversational planning mode
      // regardless of which Ticket, IDE, or Preview is open on the right.
      return "plan";
    }
    return conversation()?.contexts.find((context) => context.id === conversation()?.contextId)
      ?.kind === "research"
      ? (conversation()?.mode ?? "plan")
      : conversation()?.mode === "build" ||
          (signals.correctionTarget() && signals.correctionTarget() === threadChange()?.id)
        ? "build"
        : assistantContext({
            ticketChangeId: threadChange()?.id,
          });
  };

  const interviewAnswers = createMemo(() => {
    const answers = new Map<string, string>();
    for (const entry of conversation()?.entries ?? [])
      if (entry.kind === "answer" && entry.inReplyToEntryId && !answers.has(entry.inReplyToEntryId))
        answers.set(entry.inReplyToEntryId, entry.body);
    return answers;
  });

  const answeredQuestionIDs = () => interviewAnswers();

  const currentInterviewQuestion = createMemo(() =>
    unansweredClarification(conversation()?.entries ?? []),
  );

  const pendingInterview = () =>
    signals.pendingInterviewAnswer()?.key !== assistantKey() &&
    conversationMode() === "plan" &&
    !!currentInterviewQuestion();

  const ticketClarificationAction = () => ({
    ...clarificationAction({
      question: !!currentInterviewQuestion(),
      working: assistantPending(),
      open: windowState.agentOpen(),
      started: Boolean(
        conversation()?.entries.some(
          (entry) => entry.kind === "question" || entry.kind === "requirement",
        ),
      ),
    }),
    question: !!currentInterviewQuestion() && !assistantPending(),
    working: assistantPending(),
  });

  const conversationPlaceholder = () =>
    signals.assistantTicketID()
      ? t("desktop.placeholderClarifyTicket")
      : t("desktop.placeholderPlanProject");

  const answerSummary = (questionID: string) => {
    const pendingAnswer = signals.pendingInterviewAnswer();
    return (
      interviewAnswers().get(questionID) ??
      (pendingAnswer?.key === assistantKey() && pendingAnswer.questionID === questionID
        ? pendingAnswer.text
        : undefined)
    );
  };

  const agentCanRun = () => {
    const change = threadChange();
    if (!change) return false;
    if (
      signals.detail()?.ticket.id === signals.assistantTicketID() &&
      signals.detail()?.ticket.trashedAt
    )
      return false;
    return (
      ["active", "starting"].includes(change.state) ||
      (change.state === "failed" &&
        ["failed", "stopped"].includes(change.runtimeState ?? "") &&
        ["failed", "stopped"].includes(agentState.agent().state))
    );
  };

  const canPromptBuild = () => {
    const current = conversation();
    const separateCodingContext =
      current?.contexts.some(
        (context) =>
          context.id === current.contextId && context.kind === "coding" && !context.original,
      ) ?? false;
    // The original Build already has an approved initial request. Its context
    // does not replace Start/Retry when native startup failed before a session.
    return (
      conversationMode() === "build" &&
      agentCanRun() &&
      !historicalCoding() &&
      (separateCodingContext ||
        signals.correctionTarget() === threadChange()?.id ||
        !buildAgentNeedsStart(agentState.agent()))
    );
  };

  const historicalCoding = () =>
    conversation()?.mode === "build" && !conversation()?.isActiveCoding;

  const retainedCodingDraft = () => {
    if (!historicalCoding()) return "";
    const scope = agentState.agentCommandScope("change-prompt", threadChange()?.id);
    try {
      return (
        agentState.messageDrafts.get(scope) ??
        sessionStorage.getItem(`chat-draft:${userID}:${scope}`) ??
        agentState.agentCommandIds.latest(scope)?.draft ??
        ""
      );
    } catch {
      return agentState.messageDrafts.get(scope) ?? "";
    }
  };

  const agentTurnBusy = () =>
    ["starting", "working"].includes(agentState.agent().state) ||
    isActiveTurnState(agentState.agent().turn?.state);

  const latestRevision = () => signals.detail()?.revisions[0];

  const latestRequirement = () =>
    requirementContent(signals.detail()?.documentRevisions[0] ?? latestRevision());

  const visibleConversation = createMemo(() =>
    groupConversationActivities(
      conversationTimeline(
        conversation()?.entries ?? [],
        signals.assistantTicketID() && threadChange() && conversationMode() === "build"
          ? historicalCoding()
            ? [
                ...(conversation()?.codingHistory?.messages ?? []),
                ...(conversation()?.codingHistory?.admittedMessages ?? []),
              ]
            : [...agentState.agent().messages, ...(agentState.agent().admittedMessages ?? [])]
          : [],
      ),
    ),
  );

  return {
    selectedChange,
    threadChange,
    latestRevision,
    preparingImplementation,
    conversationMode,
    historicalCoding,
    canPromptBuild,
    pendingInterview,
    ticketClarificationAction,
    latestRequirement,
    agentTurnBusy,
    agentViewLoaded,
    agentCanRun,
    visibleConversation,
    answeredQuestionIDs,
    answerSummary,
    currentInterviewQuestion,
    retainedCodingDraft,
    conversationPlaceholder,
  };
}

export type WorkerBroadcastGate = "needs-reply" | "ready-for-review" | "blocked" | "delivered";

export function resolveWorkerBroadcastState(
  payload: { readonly ticketId: string; readonly gate: WorkerBroadcastGate },
  ticketState: string | undefined,
  needsYouItems: readonly {
    readonly id: string;
    readonly ticketId: string | null;
    readonly target: string;
  }[],
): {
  resolved: boolean;
  showCta: boolean;
  tone: string;
  dot: string;
  tagKey:
    | "common.published"
    | "desktop.statusReadyForReview"
    | "desktop.statusReviewed"
    | "common.actionNeeded"
    | "common.resolved"
    | "desktop.statusNeedsYourReply"
    | "desktop.statusAnswered";
  ctaKey?: "common.ctaReview" | "common.ctaCheckBuild" | "common.ctaReply";
} {
  const ticketInbox = needsYouItems.filter((item) => item.ticketId === payload.ticketId);
  if (payload.gate === "delivered" || ticketState === "done") {
    return {
      resolved: true,
      showCta: false,
      tone: "is-done",
      dot: "is-ready",
      tagKey: "common.published",
    };
  }
  if (payload.gate === "ready-for-review") {
    const active = ticketInbox.some((item) => item.target === "review");
    return {
      resolved: !active,
      showCta: active,
      tone: active ? "is-ready" : "is-done",
      dot: "is-ready",
      tagKey: active ? "desktop.statusReadyForReview" : "desktop.statusReviewed",
      ...(active ? { ctaKey: "common.ctaReview" as const } : {}),
    };
  }
  if (payload.gate === "blocked") {
    const active = ticketInbox.some(
      (item) => item.id.startsWith("turn:") || item.target === "coding",
    );
    return {
      resolved: !active,
      showCta: active,
      tone: active ? "is-attention" : "is-done",
      dot: active ? "is-amber" : "is-ready",
      tagKey: active ? "common.actionNeeded" : "common.resolved",
      ...(active ? { ctaKey: "common.ctaCheckBuild" as const } : {}),
    };
  }
  const stillWaiting = ticketInbox.some(
    (item) => item.id.startsWith("question:") || item.target === "coding",
  );
  return {
    resolved: !stillWaiting,
    showCta: stillWaiting,
    tone: stillWaiting ? "is-attention" : "is-done",
    dot: stillWaiting ? "is-amber" : "is-ready",
    tagKey: stillWaiting ? "desktop.statusNeedsYourReply" : "desktop.statusAnswered",
    ...(stillWaiting ? { ctaKey: "common.ctaReply" as const } : {}),
  };
}

const VALID_TOOL_STATUSES = new Set(["pending", "streaming", "running", "completed", "error"]);

export type PersonalThreadDisplayItem =
  | { kind: "message"; id: string; message: PersonalCodingMessage; grouped: boolean }
  | { kind: "activity-group"; id: string; messages: AgentMessage[] };

function mapPersonalTool(
  message: PersonalCodingMessage,
  tool: PersonalCodingMessage["tools"][number],
  index: number,
): AgentMessage {
  const detail =
    tool.title && tool.filePath && tool.filePath !== tool.title
      ? `${tool.title} · ${tool.filePath}`
      : (tool.title ?? tool.filePath);
  return {
    id: `${message.id}:tool:${index}`,
    role: "tool",
    text: "",
    at: message.createdAt ?? 0,
    activity: {
      name: tool.name,
      status: VALID_TOOL_STATUSES.has(tool.status)
        ? (tool.status as NonNullable<AgentMessage["activity"]>["status"])
        : "completed",
      ...(detail ? { detail } : {}),
      ...(tool.filePath ? { navigation: { path: tool.filePath } } : {}),
    },
  };
}

export function buildPersonalThreadItems(
  messages: readonly PersonalCodingMessage[],
): PersonalThreadDisplayItem[] {
  const items: PersonalThreadDisplayItem[] = [];
  let pendingTools: AgentMessage[] = [];
  let lastBubbleRole: PersonalCodingMessage["role"] | undefined;
  const flushTools = () => {
    const first = pendingTools[0];
    if (!first) return;
    items.push({
      kind: "activity-group",
      id: `activity-group:${first.id}`,
      messages: pendingTools,
    });
    pendingTools = [];
  };
  for (const message of messages) {
    if (message.role === "user") {
      flushTools();
      items.push({ kind: "message", id: message.id, message, grouped: lastBubbleRole === "user" });
      lastBubbleRole = "user";
      continue;
    }
    pendingTools.push(...message.tools.map((tool, i) => mapPersonalTool(message, tool, i)));
    if (message.text.trim()) {
      const hadTools = pendingTools.length > 0;
      flushTools();
      items.push({
        kind: "message",
        id: message.id,
        message,
        grouped: lastBubbleRole === "assistant" || hadTools,
      });
      lastBubbleRole = "assistant";
    }
  }
  flushTools();
  return items;
}
