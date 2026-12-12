import type { Accessor, SourceAccessor } from "solid-js";
import { createMemo } from "solid-js";
import {
  type ConversationMode,
  clarificationAction,
  unansweredClarification,
} from "#domain/conversation";
import { assistantContext } from "#domain/interface";
import type { CodingReasoning } from "#domain/models";
import type { AgentView } from "../../agents/agent/contracts";
import {
  conversationTimeline,
  groupConversationActivities,
} from "../../agents/conversations/client";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import { requirementContent } from "../../planning/projects/contracts";
import { isActiveTurnState } from "../../planning/tickets/client";
import { t } from "../i18n/client";
import type { TicketDetail } from "./contracts";
import { buildAgentNeedsStart } from "./kabiro-agent-state";

interface AssistantPresentationDependencies {
  selectedTicketID: SourceAccessor<string | undefined>;
  changeFor: (ticketID: string) =>
    | {
        id: string;
        projectId: string;
        ticketId: string;
        branchName: string;
        baseSha: string;
        state: string;
        branchState: string;
        approvedRequirementRevisionId?: string | undefined;
        version?: number | undefined;
        branchHeadSha?: string | undefined;
        runtimeAttemptId?: string | undefined;
        runtimeState?: string | undefined;
        verificationState?: string | undefined;
        buildTurnState?: string | undefined;
        buildTurnPurpose?: string | undefined;
        implementationState?: string | undefined;
        deliveryApprovedAt?: string | undefined;
        mergeState?: string | undefined;
        promotionState?: string | undefined;
        failure?: string | undefined;
      }
    | undefined;
  observedAgentChangeID: SourceAccessor<string | undefined>;
  implementationPreparation: SourceAccessor<
    | {
        projectID: string;
        ticketID: string;
        revisionID: string;
        reasoning: CodingReasoning | undefined;
        failure: string | undefined;
      }
    | undefined
  >;
  selectedProjectID: SourceAccessor<string | undefined>;
  assistantTicketID: () => string | undefined;
  detail: Accessor<TicketDetail | undefined>;
  canDevelopProject: () => boolean;
  conversation: Accessor<ConversationView | undefined>;
  correctionTarget: SourceAccessor<string | undefined>;
  pendingInterviewAnswer: SourceAccessor<
    { key: string; questionID: string; text: string } | undefined
  >;
  assistantKey: () => string;
  assistantPending: () => boolean;
  agentOpen: SourceAccessor<boolean>;
  agent: Accessor<AgentView>;
  agentCommandScope: (
    kind: string,
    identity?: string | null | undefined,
    projectID?: string | undefined,
  ) => string;
  messageDrafts: ReadonlyMap<string, string>;
  userID: string;
  agentCommandIds: {
    forInput(scope: string, input: string, draft?: string): string;
    latest(
      scope: string,
    ): { scope: string; input: string; commandId: string; draft?: string | undefined } | undefined;
    forget(scope: string, ...commandIds: string[]): boolean;
  };
}

export function createAssistantPresentation(dependencies: AssistantPresentationDependencies) {
  function selectedChange() {
    const ticketID = dependencies.selectedTicketID();
    return ticketID ? dependencies.changeFor(ticketID) : undefined;
  }

  const threadChange = () => {
    const ticketID = dependencies.assistantTicketID();
    return ticketID ? dependencies.changeFor(ticketID) : undefined;
  };

  const agentViewLoaded = () => {
    const changeID = threadChange()?.id ?? selectedChange()?.id;
    return Boolean(changeID && dependencies.observedAgentChangeID() === changeID);
  };

  const preparingImplementation = () => {
    const prepared = dependencies.implementationPreparation();
    return prepared &&
      prepared.projectID === dependencies.selectedProjectID() &&
      prepared.ticketID === dependencies.selectedTicketID() &&
      prepared.ticketID === dependencies.assistantTicketID() &&
      prepared.revisionID === dependencies.detail()?.revisions[0]?.id &&
      dependencies.detail()?.ticket.state === "ready" &&
      !dependencies.detail()?.ticket.trashedAt &&
      !dependencies.detail()?.ticket.convertedToEpicId &&
      dependencies.canDevelopProject() &&
      !selectedChange()
      ? prepared
      : undefined;
  };

  const conversationMode = (): ConversationMode => {
    const ticketID = dependencies.assistantTicketID();
    if (!ticketID) {
      // Main Orchestrator (Router) stays in conversational planning mode
      // regardless of which Ticket, IDE, or Preview is open on the right.
      return "plan";
    }
    return dependencies
      .conversation()
      ?.contexts.find((context) => context.id === dependencies.conversation()?.contextId)?.kind ===
      "research"
      ? (dependencies.conversation()?.mode ?? "plan")
      : dependencies.conversation()?.mode === "build" ||
          (dependencies.correctionTarget() &&
            dependencies.correctionTarget() === threadChange()?.id)
        ? "build"
        : assistantContext({
            ticketChangeId: threadChange()?.id,
          });
  };

  const interviewAnswers = createMemo(() => {
    const answers = new Map<string, string>();
    for (const entry of dependencies.conversation()?.entries ?? [])
      if (entry.kind === "answer" && entry.inReplyToEntryId && !answers.has(entry.inReplyToEntryId))
        answers.set(entry.inReplyToEntryId, entry.body);
    return answers;
  });

  const answeredQuestionIDs = () => interviewAnswers();

  const currentInterviewQuestion = createMemo(() =>
    unansweredClarification(dependencies.conversation()?.entries ?? []),
  );

  const pendingInterview = () =>
    dependencies.pendingInterviewAnswer()?.key !== dependencies.assistantKey() &&
    conversationMode() === "plan" &&
    !!currentInterviewQuestion();

  const ticketClarificationAction = () => ({
    ...clarificationAction({
      question: !!currentInterviewQuestion(),
      working: dependencies.assistantPending(),
      open: dependencies.agentOpen(),
      started: Boolean(
        dependencies
          .conversation()
          ?.entries.some((entry) => entry.kind === "question" || entry.kind === "requirement"),
      ),
    }),
    question: !!currentInterviewQuestion() && !dependencies.assistantPending(),
    working: dependencies.assistantPending(),
  });

  const conversationPlaceholder = () =>
    dependencies.assistantTicketID()
      ? t("desktop.placeholderClarifyTicket")
      : t("desktop.placeholderPlanProject");

  const answerSummary = (questionID: string) => {
    const pendingAnswer = dependencies.pendingInterviewAnswer();
    return (
      interviewAnswers().get(questionID) ??
      (pendingAnswer?.key === dependencies.assistantKey() && pendingAnswer.questionID === questionID
        ? pendingAnswer.text
        : undefined)
    );
  };

  const agentCanRun = () => {
    const change = threadChange();
    if (!change) return false;
    if (
      dependencies.detail()?.ticket.id === dependencies.assistantTicketID() &&
      dependencies.detail()?.ticket.trashedAt
    )
      return false;
    return (
      ["active", "starting"].includes(change.state) ||
      (change.state === "failed" &&
        ["failed", "stopped"].includes(change.runtimeState ?? "") &&
        ["failed", "stopped"].includes(dependencies.agent().state))
    );
  };

  const canPromptBuild = () => {
    const conversation = dependencies.conversation();
    const separateCodingContext =
      conversation?.contexts.some(
        (context) =>
          context.id === conversation.contextId && context.kind === "coding" && !context.original,
      ) ?? false;
    // The original Build already has an approved initial request. Its context
    // does not replace Start/Retry when native startup failed before a session.
    return (
      conversationMode() === "build" &&
      agentCanRun() &&
      !historicalCoding() &&
      (separateCodingContext ||
        dependencies.correctionTarget() === threadChange()?.id ||
        !buildAgentNeedsStart(dependencies.agent()))
    );
  };

  const historicalCoding = () =>
    dependencies.conversation()?.mode === "build" && !dependencies.conversation()?.isActiveCoding;

  const retainedCodingDraft = () => {
    if (!historicalCoding()) return "";
    const scope = dependencies.agentCommandScope("change-prompt", threadChange()?.id);
    try {
      return (
        dependencies.messageDrafts.get(scope) ??
        sessionStorage.getItem(`chat-draft:${dependencies.userID}:${scope}`) ??
        dependencies.agentCommandIds.latest(scope)?.draft ??
        ""
      );
    } catch {
      return dependencies.messageDrafts.get(scope) ?? "";
    }
  };

  const agentTurnBusy = () =>
    ["starting", "working"].includes(dependencies.agent().state) ||
    isActiveTurnState(dependencies.agent().turn?.state);

  const agentNeedsResolution = () => dependencies.agent().turn?.state === "uncertain";

  const latestRevision = () => dependencies.detail()?.revisions[0];

  const latestRequirement = () =>
    requirementContent(dependencies.detail()?.documentRevisions[0] ?? latestRevision());

  const visibleConversation = createMemo(() =>
    groupConversationActivities(
      conversationTimeline(
        dependencies.conversation()?.entries ?? [],
        dependencies.assistantTicketID() && threadChange() && conversationMode() === "build"
          ? historicalCoding()
            ? [
                ...(dependencies.conversation()?.codingHistory?.messages ?? []),
                ...(dependencies.conversation()?.codingHistory?.admittedMessages ?? []),
              ]
            : [...dependencies.agent().messages, ...(dependencies.agent().admittedMessages ?? [])]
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
    agentNeedsResolution,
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
  hasLaterMessages: boolean,
): {
  resolved: boolean;
  showCta: boolean;
  tone: string;
  dot: string;
  tagKey:
    | "desktop.statusDelivered"
    | "desktop.statusReadyForReview"
    | "desktop.statusReviewed"
    | "desktop.statusNeedsAttention"
    | "desktop.statusResolved"
    | "desktop.statusNeedsYourReply"
    | "desktop.statusAnswered";
  ctaKey?: "desktop.ctaReview" | "desktop.ctaCheckBuild" | "desktop.ctaReply";
} {
  const ticketInbox = needsYouItems.filter((item) => item.ticketId === payload.ticketId);
  if (payload.gate === "delivered" || ticketState === "done") {
    return {
      resolved: true,
      showCta: false,
      tone: "is-done",
      dot: "is-ready",
      tagKey: "desktop.statusDelivered",
    };
  }
  if (payload.gate === "ready-for-review") {
    const active = ticketInbox.some((item) => item.target === "review");
    return {
      resolved: !active,
      showCta: active && !hasLaterMessages,
      tone: active ? "is-ready" : "is-done",
      dot: "is-ready",
      tagKey: active ? "desktop.statusReadyForReview" : "desktop.statusReviewed",
      ...(active ? { ctaKey: "desktop.ctaReview" as const } : {}),
    };
  }
  if (payload.gate === "blocked") {
    const active = ticketInbox.some(
      (item) => item.id.startsWith("turn:") || item.target === "coding",
    );
    return {
      resolved: !active,
      showCta: active && !hasLaterMessages,
      tone: active ? "is-attention" : "is-done",
      dot: active ? "is-amber" : "is-ready",
      tagKey: active ? "desktop.statusNeedsAttention" : "desktop.statusResolved",
      ...(active ? { ctaKey: "desktop.ctaCheckBuild" as const } : {}),
    };
  }
  const stillWaiting = ticketInbox.some(
    (item) => item.id.startsWith("question:") || item.target === "coding",
  );
  return {
    resolved: !stillWaiting,
    showCta: stillWaiting && !hasLaterMessages,
    tone: stillWaiting ? "is-attention" : "is-done",
    dot: stillWaiting ? "is-amber" : "is-ready",
    tagKey: stillWaiting ? "desktop.statusNeedsYourReply" : "desktop.statusAnswered",
    ...(stillWaiting ? { ctaKey: "desktop.ctaReply" as const } : {}),
  };
}
