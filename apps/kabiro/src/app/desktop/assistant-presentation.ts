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

export function createAssistantPresentation(dependencies: {
  core: Pick<
    DesktopCore,
    | "signals"
    | "board"
    | "permissions"
    | "windowState"
    | "conversationSelection"
    | "conversationState"
    | "assistantPending"
  >;
  agentState: Pick<
    ReturnType<typeof createKabiroAgentState>,
    "agent" | "observedAgentChangeID" | "agentCommandScope" | "readMessageDraft"
  >;
}) {
  const {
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

  const selectedChange = () => {
    const id = signals.selectedTicketID();
    return id ? board.changeFor(id) : undefined;
  };
  const threadChange = () => {
    const id = signals.assistantTicketID();
    return id ? board.changeFor(id) : undefined;
  };
  const conversationMode = (): ConversationMode => {
    if (!signals.assistantTicketID()) return "plan";
    const conv = conversation();
    if (conv?.contexts.find((c) => c.id === conv.contextId)?.kind === "research")
      return conv.mode ?? "plan";
    return conv?.mode === "build" ||
      (signals.correctionTarget() && signals.correctionTarget() === threadChange()?.id)
      ? "build"
      : assistantContext({ ticketChangeId: threadChange()?.id });
  };
  const interviewAnswers = createMemo(() => {
    const answers = new Map<string, string>();
    for (const e of conversation()?.entries ?? [])
      if (e.kind === "answer" && e.inReplyToEntryId && !answers.has(e.inReplyToEntryId))
        answers.set(e.inReplyToEntryId, e.body);
    return answers;
  });
  const currentInterviewQuestion = createMemo(() =>
    unansweredClarification(conversation()?.entries ?? []),
  );
  const historicalCoding = () =>
    conversation()?.mode === "build" && !conversation()?.isActiveCoding;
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
  const latestRevision = () => signals.detail()?.revisions[0];

  return {
    selectedChange,
    threadChange,
    latestRevision,
    preparingImplementation: () => {
      const p = signals.implementationPreparation();
      const d = signals.detail();
      return p &&
        p.projectID === signals.selectedProjectID() &&
        p.ticketID === signals.selectedTicketID() &&
        p.ticketID === signals.assistantTicketID() &&
        p.revisionID === d?.revisions[0]?.id &&
        d.ticket.state === "ready" &&
        !d.ticket.trashedAt &&
        !d.ticket.convertedToEpicId &&
        permissions.canDevelopProject() &&
        !selectedChange()
        ? p
        : undefined;
    },
    conversationMode,
    historicalCoding,
    canPromptBuild: () => {
      const cur = conversation();
      const separate =
        cur?.contexts.some((c) => c.id === cur.contextId && c.kind === "coding" && !c.original) ??
        false;
      return (
        conversationMode() === "build" &&
        agentCanRun() &&
        !historicalCoding() &&
        (separate ||
          signals.correctionTarget() === threadChange()?.id ||
          !buildAgentNeedsStart(agentState.agent()))
      );
    },
    pendingInterview: () =>
      signals.pendingInterviewAnswer()?.key !== assistantKey() &&
      conversationMode() === "plan" &&
      Boolean(currentInterviewQuestion()),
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
    latestRequirement: () =>
      requirementContent(signals.detail()?.documentRevisions[0] ?? latestRevision()),
    agentTurnBusy: () =>
      ["starting", "working"].includes(agentState.agent().state) ||
      isActiveTurnState(agentState.agent().turn?.state),
    agentViewLoaded: () => {
      const id = threadChange()?.id ?? selectedChange()?.id;
      return Boolean(id && agentState.observedAgentChangeID() === id);
    },
    agentCanRun,
    visibleConversation: createMemo(() =>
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
    ),
    answeredQuestionIDs: () => interviewAnswers(),
    answerSummary: (questionID: string) => {
      const pending = signals.pendingInterviewAnswer();
      return (
        interviewAnswers().get(questionID) ??
        (pending?.key === assistantKey() && pending.questionID === questionID
          ? pending.text
          : undefined)
      );
    },
    currentInterviewQuestion,
    retainedCodingDraft: () =>
      historicalCoding()
        ? agentState.readMessageDraft(
            agentState.agentCommandScope("change-prompt", threadChange()?.id),
          )
        : "",
    conversationPlaceholder: () =>
      t(
        signals.assistantTicketID()
          ? "desktop.placeholderClarifyTicket"
          : "desktop.placeholderPlanProject",
      ),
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
  if (payload.gate === "delivered" || ticketState === "done")
    return {
      resolved: true,
      showCta: false,
      tone: "is-done",
      dot: "is-ready",
      tagKey: "common.published",
    };
  const ticketInbox = needsYouItems.filter((i) => i.ticketId === payload.ticketId);
  if (payload.gate === "ready-for-review") {
    const active = ticketInbox.some((i) => i.target === "review");
    return {
      resolved: !active,
      showCta: active,
      tone: active ? "is-ready" : "is-done",
      dot: "is-ready",
      tagKey: active ? "desktop.statusReadyForReview" : "desktop.statusReviewed",
      ...(active ? { ctaKey: "common.ctaReview" as const } : {}),
    };
  }
  const active = ticketInbox.some((i) =>
    payload.gate === "blocked"
      ? i.id.startsWith("turn:") || i.target === "coding"
      : i.id.startsWith("question:") || i.target === "coding",
  );
  return {
    resolved: !active,
    showCta: active,
    tone: active ? "is-attention" : "is-done",
    dot: active ? "is-amber" : "is-ready",
    tagKey:
      payload.gate === "blocked"
        ? active
          ? "common.actionNeeded"
          : "common.resolved"
        : active
          ? "desktop.statusNeedsYourReply"
          : "desktop.statusAnswered",
    ...(active
      ? {
          ctaKey:
            payload.gate === "blocked"
              ? ("common.ctaCheckBuild" as const)
              : ("common.ctaReply" as const),
        }
      : {}),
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
