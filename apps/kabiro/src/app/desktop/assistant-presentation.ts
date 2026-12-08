import type { Accessor, SourceAccessor } from "solid-js";
import { createMemo } from "solid-js";
import { clarificationAction, unansweredClarification } from "#domain/conversation/clarification";
import type { ConversationMode } from "#domain/conversation/conversation";
import type { CodingReasoning } from "#domain/conversation/model-settings";
import { assistantContext } from "#domain/interface/assistant-context";
import type { AgentView, WriterView } from "../../agents/agent/contracts";
import { buildAgentNeedsStart } from "./agent-view-state";
import {
  conversationTimeline,
  groupConversationActivities,
} from "../../agents/conversations/client";
import { t } from "../i18n/client";
import type { ConversationView } from "../../agents/project-agent/contracts";
import { requirementContent } from "../../planning/projects/ticket-content";
import { isActiveTurnState } from "../../planning/tickets/client";
import type { TicketDetail } from "./contracts";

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
        requirementApprovalId?: string | undefined;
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
  codingWriter: SourceAccessor<{ changeID: string; view: WriterView | undefined } | undefined>;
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

  const codingWriterBlocked = () => {
    const current = dependencies.codingWriter();
    return (
      current?.changeID === threadChange()?.id &&
      (current?.view?.state === "handoff" ||
        (current?.view?.state === "human" && !current.view.canWrite))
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
    codingWriterBlocked,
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
