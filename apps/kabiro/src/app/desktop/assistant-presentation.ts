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
import type { ComposerStopConfig, ComposerSubmitConfig } from "./chat-primitives";
import type {
  DesktopActionsContextValue,
  DesktopAssistantContextValue,
  DesktopLayoutContextValue,
  DesktopProjectContextValue,
  DesktopSessionContextValue,
  InterviewReplyTarget,
} from "./desktop-space-state";
import {
  buildAgentHint,
  buildAgentNeedsStart,
  type createKabiroAgentState,
} from "./kabiro-agent-state";
import type { DesktopCore } from "./kabiro-workspace-state";
import type { PersonalCodingController } from "./personal-coding-state";

export const nextReviewTicketID = (
  item: { target?: string; ticketId?: string | null } | undefined,
): string | undefined => (item?.target === "review" && item.ticketId ? item.ticketId : undefined);

export const interviewReplyLabel = (ticketID: string | undefined): string =>
  ticketID
    ? t("desktop.replyingToTicketQuestion", { ref: ticketReference(ticketID) })
    : t("desktop.replyingToQuestion");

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
    return conv?.mode === "build"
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
        (separate || !buildAgentNeedsStart(agentState.agent()))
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
) {
  if (payload.gate === "delivered" || ticketState === "done")
    return {
      resolved: true,
      showCta: false,
      tone: "is-done",
      dot: "is-ready",
      tagKey: "common.published" as const,
      ctaKey: undefined,
    };
  const ticketInbox = needsYouItems.filter((i) => i.ticketId === payload.ticketId);
  if (payload.gate === "ready-for-review") {
    const active = ticketInbox.some((i) => i.target === "review");
    return {
      resolved: !active,
      showCta: active,
      tone: active ? "is-ready" : "is-done",
      dot: "is-ready",
      tagKey: active
        ? ("desktop.statusReadyForReview" as const)
        : ("desktop.statusReviewed" as const),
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
          ? ("common.actionNeeded" as const)
          : ("common.resolved" as const)
        : active
          ? ("desktop.statusNeedsYourReply" as const)
          : ("desktop.statusAnswered" as const),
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

export function buildPersonalThreadItems(
  messages: readonly PersonalCodingMessage[],
): PersonalThreadDisplayItem[] {
  const items: PersonalThreadDisplayItem[] = [];
  let pendingTools: AgentMessage[] = [];
  let lastRole: PersonalCodingMessage["role"] | undefined;
  const flush = () => {
    const first = pendingTools[0];
    if (!first) return;
    items.push({
      kind: "activity-group",
      id: `activity-group:${first.id}`,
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

export function resolveStageContext(deps: {
  session: DesktopSessionContextValue;
  project: DesktopProjectContextValue;
  layout: DesktopLayoutContextValue;
  actions: DesktopActionsContextValue;
}) {
  const { permissions } = deps.session;
  const { signals, board } = deps.project;
  const { windowState } = deps.layout;
  const { spaceActions, composerRequests } = deps.actions.commands;
  const [target, view] = [signals.chatTarget(), windowState.workspaceView()];
  if (view === "ticket") {
    const id = signals.selectedTicketID();
    if (!id || (target.kind === "ticket" && target.ticketID === id)) return undefined;
    return {
      key: `ticket:${id}`,
      emphasis: ticketReference(id),
      subtitle: board.ticketIndex().byID.get(id)?.title,
      actionLabel: t("desktop.switchToThread"),
      onAction: () => void spaceActions.openTicketThread(id),
    };
  }
  if (view === "ticket-draft") {
    const title = windowState.activeWorkspaceTab()?.label || t("common.newTicket");
    const inMain = target.kind === "orchestrator";
    return {
      key: `draft:${title}`,
      emphasis: t("common.draft"),
      subtitle: title || undefined,
      actionLabel: t(inMain ? "desktop.askAboutDraft" : "desktop.switchToOrchestrator"),
      onAction: () =>
        inMain
          ? composerRequests.requestComposer({
              text: t("desktop.refineDraftPrefill", { title }),
              focus: true,
            })
          : void spaceActions.selectChatTarget({ kind: "orchestrator" }),
    };
  }
  if (view !== "ide" || !permissions.canDevelopProject()) return undefined;
  if (target.kind === "coding") return undefined;
  const label = t("desktop.ide");
  return {
    key: "studio:ide",
    emphasis: label,
    subtitle: undefined,
    actionLabel: t("desktop.openSpaceThread", { space: label }),
    onAction: () => void spaceActions.selectChatTarget({ kind: "coding" }),
  };
}

function resolveCodingControls(coding: PersonalCodingController) {
  const working = coding.isWorking();
  return {
    placeholder: working
      ? t("desktop.steerPlaceholder")
      : t(
          coding.mode() === "plan"
            ? "desktop.codingPlanPlaceholder"
            : "desktop.codingBuildPlaceholder",
          { space: t("desktop.ide") },
        ),
    stop: {
      show: working,
      class: "h-7 min-h-7 flex-none rounded-pill px-2 bg-transparent",
      ariaLabel: t("common.stop"),
      onStop: () => void coding.stop(),
    },
    submit: {
      disabled: !coding.draft().trim(),
      ariaLabel: t(working ? "desktop.steerMessageAria" : "common.send"),
      tip: t(working ? "desktop.steerMessageTip" : "desktop.sendMessage"),
      tipKbd: "Enter",
    },
  };
}

function resolveBuildControls(
  deps: {
    session: DesktopSessionContextValue;
    project: DesktopProjectContextValue;
    assistant: DesktopAssistantContextValue;
    actions: DesktopActionsContextValue;
  },
  canQueueBuild: boolean,
  showingBuildStop: boolean,
  stopShownAt: number,
) {
  const { signals, board } = deps.project;
  const { pending } = deps.actions;
  const { agentState, presentation, assistantContextLoading } = deps.assistant;
  const [a, canPrompt] = [agentState.agent(), presentation.canPromptBuild()];
  const failed = a.state === "failed";
  const busy = presentation.agentTurnBusy();
  const placeholder = failed
    ? t("desktop.placeholderBuildFailed")
    : t(
        a.state !== "stopped" && busy
          ? "desktop.queueNextMessagePlaceholder"
          : "desktop.placeholderBuildDefault",
      );
  let ariaLabel = t(failed ? "desktop.retryImplementation" : "desktop.startImplementation");
  if (canQueueBuild) ariaLabel = t("desktop.queueMessageAria");
  else if (canPrompt) ariaLabel = t("desktop.sendMessage");
  let srLabel = t(a.state === "stopped" ? "common.resume" : "common.send");
  if (canQueueBuild) srLabel = t("desktop.queueShort");
  const idleTitle = deps.session.modelRelayConfigured()
    ? buildAgentHint(a)
    : t("desktop.connectModelBeforeImplement");
  return {
    placeholder,
    stop: {
      show: showingBuildStop,
      disabled: pending(),
      ariaLabel: t("desktop.stopCoding"),
      srLabel: t("common.stop"),
      onStop: () =>
        Date.now() - stopShownAt >= 350 && void deps.actions.commands.codingCommands.stopAgent(),
    },
    submit: {
      show: !busy || canQueueBuild,
      disabled:
        pending() ||
        assistantContextLoading() ||
        !presentation.agentViewLoaded() ||
        (!canPrompt && !deps.session.modelRelayConfigured()) ||
        board.blockersFor(signals.assistantTicketID() ?? "").length > 0,
      icon: (canPrompt ? "send" : "play") as "send" | "play",
      label: canPrompt ? undefined : t(failed ? "common.retry" : "common.start"),
      srLabel,
      ariaLabel,
      tip: canQueueBuild ? t("desktop.queueNextMessageTip") : undefined,
      tipKbd: canQueueBuild ? "Enter" : undefined,
      title: canQueueBuild ? undefined : idleTitle,
    },
  };
}

export function resolveComposerControls(input: {
  session: DesktopSessionContextValue;
  project: DesktopProjectContextValue;
  assistant: DesktopAssistantContextValue;
  actions: DesktopActionsContextValue;
  coding: PersonalCodingController | undefined;
  isBuild: boolean;
  canQueueBuild: boolean;
  showingBuildStop: boolean;
  stopShownAt: number;
  inputDisabled: boolean;
  reply: InterviewReplyTarget | undefined;
}): { placeholder: string; stop: ComposerStopConfig; submit: ComposerSubmitConfig } {
  if (input.coding) return resolveCodingControls(input.coding);
  if (input.isBuild)
    return resolveBuildControls(
      input,
      input.canQueueBuild,
      input.showingBuildStop,
      input.stopShownAt,
    );
  const busy = input.assistant.assistantPending();
  const reply = input.reply;
  const placeholder = reply
    ? reply.question.type === "free-text"
      ? reply.question.placeholder || t("desktop.writeYourAnswerPlaceholder")
      : t("desktop.customAnswerPlaceholder")
    : busy
      ? t("desktop.queueNextMessagePlaceholder")
      : input.assistant.presentation.conversationPlaceholder();
  return {
    placeholder,
    stop: {
      show: busy,
      class: "gap-1.5 h-8 px-2 rounded-xs bg-card-hover",
      ariaLabel: t("desktop.stopResponse"),
      onStop: () => void input.actions.commands.conversationCommands.stopProjectTurn(),
    },
    submit: {
      disabled: input.inputDisabled,
      srLabel: t(busy ? "desktop.queueShort" : "common.send"),
      ariaLabel: t(busy ? "desktop.queueMessageAria" : "desktop.sendMessage"),
      tip: t(busy ? "desktop.queueNextMessageTip" : "desktop.sendMessage"),
      tipKbd: "Enter",
    },
  };
}
