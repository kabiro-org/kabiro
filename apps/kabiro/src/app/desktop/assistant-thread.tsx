import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { z } from "zod";
import { requirementContentInput } from "#domain/requirement";
import type { SpecProposalSnapshot } from "../../agents/conversations/client";
import {
  ChangeAgentActivityGroup,
  ChangeAgentMessage,
  ConversationEntryCard,
  MARKDOWN_BODY_CLASS,
} from "../../agents/conversations/conversation-components";
import {
  ASSISTANT_BUBBLE_BASE,
  formatChatClock,
  USER_BUBBLE_BASE,
  USER_BUBBLE_SURFACE,
  USER_MARKDOWN_BODY_CLASS,
} from "../../agents/conversations/conversation-message-parts";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import { markdownHTML } from "../../planning/editor/client";
import { repositoryLink } from "../../planning/knowledge/source-link";
import { ticketReference } from "../../planning/projects/contracts";
import { t } from "../i18n/client";
import { Icon } from "../ui/icon";
import { followConversation } from "./assistant-interaction";
import { resolveWorkerBroadcastState, type WorkerBroadcastGate } from "./assistant-presentation";
import { resolveTimelineItemChapter, type TicketNarrativeStage } from "./desktop-space-state";
import { buildAgentActivityStopped, buildAgentEmptyMessage } from "./kabiro-agent-state";
import {
  type DesktopContext,
  type InterviewReplyTarget,
  isRunningProjectChange,
} from "./kabiro-view-models";
import { extractReferencedTickets, OrchestratorTicketCardRow } from "./orchestrator-objects";
import { ScrollToBottomFab } from "./personal-coding-thread";

const ticketProposalSchema = z.object({
  title: z.string().max(200),
  description: z.string().max(10_000),
});

const CHAPTER_LABEL_KEYS: Record<
  TicketNarrativeStage,
  "common.planning" | "common.build" | "desktop.chapterReviewRevisions"
> = {
  Planning: "common.planning",
  Implementation: "common.build",
  "Review & revisions": "desktop.chapterReviewRevisions",
};

function autoTransitionMilestoneLabel(
  entry: ConversationView["entries"][number],
): string | undefined {
  if (entry.kind !== "user-message" || entry.actor !== "user") return undefined;
  const text = entry.body.trim();
  if (text.startsWith("Plan this Ticket:")) return t("desktop.milestonePlanningStarted");
  if (
    text.startsWith("Prepare the technical design for the saved product specification") ||
    text.startsWith("Prepare the technical design for the confirmed product specification")
  )
    return t("desktop.milestoneTechnicalDesignStarted");
  if (text === "Start a requirements interview for this Ticket.")
    return t("desktop.milestoneClarificationStarted");
  return undefined;
}

export function buildProposalDraftMarkdown(
  ticketDescription: string,
  requirement: {
    summary: string;
    acceptanceCriteria: readonly string[];
    nonGoals: readonly string[];
  },
): string {
  const summaryParts = [ticketDescription.trim(), requirement.summary.trim()].filter(
    (v, i, all) => v.length > 0 && all.indexOf(v) === i,
  );
  const bullets = (prefix: string, items: readonly string[]) =>
    items
      .map((item) =>
        item
          .trim()
          .replace(/\r\n?/g, "\n")
          .split("\n")
          .map((line, i) => (i === 0 ? `${prefix}${line}` : `  ${line}`))
          .join("\n"),
      )
      .filter(Boolean)
      .join("\n");
  return [
    ...summaryParts,
    `## Acceptance criteria\n\n${bullets("- [ ] ", requirement.acceptanceCriteria)}`,
    ...(requirement.nonGoals.length
      ? [`## Out of scope\n\n${bullets("- ", requirement.nonGoals)}`]
      : []),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function resolveProposalCreatedTicketID(
  entry: Pick<ConversationView["entries"][number], "id" | "payload">,
  ticketList: readonly { id: string }[],
): string | undefined {
  const payloadTicketId = entry.payload["ticketId"];
  return typeof payloadTicketId === "string" && payloadTicketId.trim()
    ? payloadTicketId
    : ticketList.find((item) => item.id === entry.id)?.id;
}

function reviewRequirements(desktop: DesktopContext, entry: ConversationView["entries"][number]) {
  const { signals, board, windowState, setError } = desktop.core;
  const { workspaceActions } = desktop.controllers;
  const { projectCommands } = desktop.commands;
  const epic = signals.epicProposals()[entry.id];
  if (epic) {
    const ticketID = signals.assistantTicketID();
    workspaceActions.openWorkspaceTab({
      id: `epic-proposal:${entry.id}`,
      view: "epic-proposal",
      label: epic.epic.title,
      proposalID: entry.id,
      ...(ticketID ? { ticketID } : {}),
    });
    windowState.setAgentOpen(false);
    return;
  }
  const existingID =
    signals.assistantTicketID() ?? resolveProposalCreatedTicketID(entry, board.ticketList());
  if (existingID) {
    workspaceActions.selectTicket(existingID);
    return;
  }
  const ticket = ticketProposalSchema.safeParse(entry.payload["ticket"]);
  const requirement = requirementContentInput.safeParse(entry.payload["requirement"]);
  if (!ticket.success || !requirement.success) return;
  const description = buildProposalDraftMarkdown(ticket.data.description, requirement.data);
  if (description.length > 10_000) {
    setError(t("desktop.proposalTooLongError"));
    return;
  }
  projectCommands.openTicketDraft({ id: entry.id, title: ticket.data.title, description });
}

function openCitation(
  desktop: DesktopContext,
  citation: {
    source: "ticket" | "epic" | "knowledge" | "code" | "attachment";
    id: string;
    commitSha?: string | undefined;
    path?: string | undefined;
  },
) {
  const { source, id, commitSha, path } = citation;
  const { planning } = desktop.core;
  const { workspaceActions, knowledge, urlSync } = desktop.controllers;
  if (source === "ticket") {
    workspaceActions.selectTicket(id);
  } else if (source === "epic") {
    workspaceActions.openBoard();
    planning.setSelectedEpicID(id);
  } else if (source === "attachment") {
    window.open(`/api/attachments/${encodeURIComponent(id)}`, "_blank", "noopener,noreferrer");
  } else if (source === "code") {
    const repository = desktop.browserRepository();
    const link =
      repository && commitSha && path ? repositoryLink(repository, commitSha, path) : undefined;
    if (link) window.open(link, "_blank", "noopener,noreferrer");
  } else {
    urlSync.selectKnowledgePage(id);
    void knowledge.open(false);
  }
}

function replyProgressLabel(desktop: DesktopContext) {
  const { conversationState } = desktop.core;
  const progress = conversationState.liveProgress() ?? conversationState.current()?.turn?.progress;
  if (!progress) return t("desktop.progressPreparing");
  const label = {
    guidance: t("desktop.progressGuidance"),
    thinking: t("desktop.progressPreparing"),
    searching: t("desktop.progressSearching"),
    reading: t("desktop.progressReading"),
    validating: t("desktop.progressValidating"),
  }[progress.phase];
  return progress.completedLookups
    ? t("desktop.progressWithLookups", { label, count: progress.completedLookups })
    : label;
}

interface WorkerBroadcastPayload {
  ticketId: string;
  gate: WorkerBroadcastGate;
  summary: string;
}

interface WorkerBroadcastStatus {
  tone: string;
  dot: string;
  tag: string;
  cta?: string | undefined;
  resolved: boolean;
  onClick: () => void;
}

function parseWorkerBroadcast(
  entry: ConversationView["entries"][number],
): WorkerBroadcastPayload | undefined {
  const raw = entry.payload?.["workerBroadcast"] as
    | { ticketId?: unknown; gate?: unknown; summary?: unknown }
    | undefined;
  if (!raw || typeof raw.ticketId !== "string" || typeof raw.gate !== "string") {
    return undefined;
  }
  return {
    ticketId: raw.ticketId,
    gate: raw.gate as WorkerBroadcastGate,
    summary: typeof raw.summary === "string" ? raw.summary : entry.body,
  };
}

function resolveWorkerBroadcastStatus(
  payload: WorkerBroadcastPayload,
  desktop: DesktopContext,
  hasLaterMessages: boolean,
): WorkerBroadcastStatus {
  const ticket = desktop.core.board
    .ticketList()
    .find((candidate) => candidate.id === payload.ticketId);
  const needsYou = desktop.derived.needsYouItems();
  const state = resolveWorkerBroadcastState(payload, ticket?.state, needsYou, hasLaterMessages);
  const reviewInbox = needsYou.find(
    (item) => item.ticketId === payload.ticketId && item.target === "review",
  );
  return {
    tone: state.tone,
    dot: state.dot,
    tag: t(state.tagKey),
    cta: state.showCta && state.ctaKey ? t(state.ctaKey) : undefined,
    resolved: state.resolved,
    onClick: () => {
      if (payload.gate === "ready-for-review") {
        if (reviewInbox) {
          void desktop.derived.openInboxFromHome(reviewInbox, false);
          return;
        }
        desktop.controllers.workspaceActions.selectTicket(payload.ticketId);
        return;
      }
      if (payload.gate === "delivered" || ticket?.state === "done") {
        desktop.controllers.workspaceActions.selectTicket(payload.ticketId);
        return;
      }
      void desktop.commands.spaceActions.openTicketThread(payload.ticketId);
    },
  };
}

const BROADCAST_ACCENT_CLASSES: Record<string, string> = {
  "is-attention": "border-l-warning",
  "is-ready": "border-l-success",
};
const BROADCAST_DOT_CLASSES: Record<string, string> = {
  "is-amber": "bg-warning",
  "is-ready": "bg-success",
};

function WorkerBroadcastBubble(props: {
  entryId: string;
  createdAt?: string | undefined;
  body: string;
  payload: WorkerBroadcastPayload;
  status: WorkerBroadcastStatus;
}) {
  const clock = () => formatChatClock(props.createdAt);
  return (
    <button
      type="button"
      id={`conversation-entry-${props.entryId}`}
      class={`agent-message assistant orchestrator-broadcast-bubble ${props.status.tone}${props.status.resolved ? " is-resolved opacity-[0.74]" : ""} relative min-w-0 shrink-0 grid gap-1.5 box-border w-fit max-w-[90%] self-start mt-2.5 first:mt-0 py-2 px-3 border border-[color-mix(in_srgb,var(--line-subtle)_90%,var(--glass-border))] rounded-[16px_16px_16px_4px] bg-[color-mix(in_srgb,var(--material-card)_82%,transparent)] text-ink text-left cursor-pointer transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-chrome-hover/85 animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none`}
      title={clock() || undefined}
      onClick={props.status.onClick}
    >
      <span
        class={`orchestrator-broadcast-eyebrow flex items-center gap-1.5 min-w-0 pl-2 border-l-2 ${BROADCAST_ACCENT_CLASSES[props.status.tone] ?? "border-l-river-deep"}`}
      >
        <Show
          when={props.status.resolved}
          fallback={
            <span
              class={`chat-thread-dot ${props.status.dot} flex-none size-1.5 rounded-full ${BROADCAST_DOT_CLASSES[props.status.dot] ?? "bg-ink-faint"}`}
              aria-hidden="true"
            />
          }
        >
          <span
            class="inline-grid flex-none place-items-center text-success [&_svg]:size-3"
            aria-hidden="true"
          >
            <Icon name="check" />
          </span>
        </Show>
        <span class="orchestrator-broadcast-ref flex-none text-river-deep font-mono text-[11px] font-semibold leading-none">
          {ticketReference(props.payload.ticketId)}
        </span>
        <span class="orchestrator-broadcast-state truncate text-ink-faint font-sans text-[11px] font-medium leading-[1.2]">
          · {props.status.tag}
        </span>
      </span>
      <span class="orchestrator-broadcast-body text-ink font-sans text-sm leading-[1.44] [overflow-wrap:anywhere]">
        {props.body.trim() || props.payload.summary}
      </span>
      <Show when={props.status.cta || clock()}>
        <span class="flex items-center justify-between gap-3">
          <Show when={props.status.cta} fallback={<span />}>
            {(cta) => (
              <span class="orchestrator-broadcast-cta font-sans text-xs font-semibold leading-[1.2] text-river-deep">
                {cta()}
              </span>
            )}
          </Show>
          <Show when={clock()}>
            {(time) => (
              <time class="font-sans text-[10px] leading-none tabular-nums text-ink-faint/80">
                {time()}
              </time>
            )}
          </Show>
        </span>
      </Show>
    </button>
  );
}

const STREAM_PILL_CLASS =
  "chat-stream-pill self-center my-2 py-0.5 px-2.5 rounded-pill bg-[color-mix(in_srgb,var(--material-chrome)_70%,transparent)] text-ink-faint font-sans text-[11px] font-medium leading-[1.25] select-none";

function isThreadWorking(desktop: DesktopContext): boolean {
  if (desktop.core.assistantPending() && !desktop.core.conversationState.provisional()) return true;
  const change = desktop.core.signals.assistantTicketID()
    ? desktop.presentation.threadChange()
    : undefined;
  return Boolean(change && isRunningProjectChange(change, change.projectId));
}

function workingBubbleLabel(desktop: DesktopContext): string {
  if (desktop.core.assistantPending()) return replyProgressLabel(desktop);
  const state = desktop.presentation.threadChange()?.state;
  if (state === "verifying") return t("desktop.verifyingBranch");
  if (state === "delivering") return t("desktop.deliveringChanges");
  return t("desktop.codingAgentWorking");
}

function emptyThreadMessage(desktop: DesktopContext): string {
  if (desktop.core.assistantContextLoading()) return t("desktop.loadingConversation");
  if (desktop.presentation.conversationMode() === "build") {
    if (desktop.presentation.preparingImplementation())
      return t("desktop.chooseReasoningFirstBuild");
    if (!desktop.presentation.agentViewLoaded()) return t("desktop.loadingImplementation");
    if (desktop.presentation.threadChange())
      return buildAgentEmptyMessage(desktop.agentState.agent());
    return t("desktop.approveRequirementsToBuild");
  }
  return desktop.core.signals.assistantTicketID()
    ? t("desktop.emptyTicketChat")
    : t("desktop.emptyProjectChat");
}

function buildChapteredTimelineItems(
  items: ReturnType<DesktopContext["presentation"]["visibleConversation"]>,
  isTicket: boolean,
) {
  let lastChapter: TicketNarrativeStage | undefined;
  let seenImplementation = false;
  let seenPlanningConversation = false;
  let shownCodingRoleLabel = false;
  return items.map((item, idx) => {
    const chapter = isTicket
      ? resolveTimelineItemChapter(
          item.kind === "conversation"
            ? { kind: "conversation", entry: item.entry }
            : { kind: item.kind },
          seenImplementation,
        )
      : undefined;
    if (chapter === "Planning") seenPlanningConversation = true;
    if (chapter === "Implementation") seenImplementation = true;
    const divider = chapter && chapter !== lastChapter ? chapter : undefined;
    if (chapter) lastChapter = chapter;
    const showCodingRoleLabel =
      isTicket &&
      seenPlanningConversation &&
      !shownCodingRoleLabel &&
      item.kind === "change-agent" &&
      item.message.role === "assistant";
    if (showCodingRoleLabel) shownCodingRoleLabel = true;
    const prev = idx > 0 ? items[idx - 1] : undefined;
    const grouped =
      !divider &&
      item.kind === "conversation" &&
      prev?.kind === "conversation" &&
      prev.entry.actor === item.entry.actor &&
      prev.entry.kind !== "question" &&
      item.entry.kind !== "question";
    return { item, divider, grouped, showCodingRoleLabel };
  });
}

export function AssistantThread(props: {
  desktop: DesktopContext;
  onRequestCustomReply?: (target: InterviewReplyTarget) => void;
}) {
  const { bootstrap, core, agentState, presentation, controllers, commands } = props.desktop;
  const { signals, permissions, board, windowState, conversationState } = core;
  const { workspaceActions, inboxState } = controllers;
  const { runtimeNavigation, spaceActions, conversationCommands } = commands;

  const [showColdLoading, setShowColdLoading] = createSignal(false);
  const [atBottom, setAtBottom] = createSignal(true);
  const [unreadWhileScrolled, setUnreadWhileScrolled] = createSignal(0);
  let lastCount = 0;

  createEffect(core.assistantContextLoading, (loading) => {
    if (!loading) {
      setShowColdLoading(false);
      return;
    }
    const timer = setTimeout(() => setShowColdLoading(true), 150);
    return () => clearTimeout(timer);
  });

  onCleanup(() => {
    agentState.conversationScroll?.dispose();
    agentState.conversationScroll = undefined;
  });

  createEffect(
    () => core.conversationSelection.key(),
    () => {
      lastCount = presentation.visibleConversation().length;
      setUnreadWhileScrolled(0);
      setAtBottom(true);
    },
  );

  createEffect(
    () => presentation.visibleConversation().length,
    (count) => {
      if (atBottom()) {
        setUnreadWhileScrolled(0);
      } else if (count > lastCount) {
        setUnreadWhileScrolled((prev) => prev + (count - lastCount));
      }
      lastCount = count;
    },
  );

  const navigateActivity = () =>
    permissions.canDevelopProject()
      ? (
          message: Parameters<typeof runtimeNavigation.openChatActivity>[0],
          kind: "file" | "diff",
        ) => void runtimeNavigation.openChatActivity(message, kind)
      : undefined;

  const reviewTicketID = () => {
    const next = inboxState.nextInboxItem();
    return next && next.target === "review" && next.ticketId ? next.ticketId : undefined;
  };

  const chapteredItems = createMemo(() =>
    buildChapteredTimelineItems(
      presentation.visibleConversation(),
      Boolean(signals.assistantTicketID()),
    ),
  );

  const provisionalUsers = createMemo(() => {
    const list = conversationState.provisionalUserMessages();
    if (list.length === 0) return list;
    const persisted = new Set<string>();
    for (const item of presentation.visibleConversation()) {
      if (item.kind === "conversation" && item.entry.kind === "user-message") {
        const commandId = item.entry.payload["commandId"];
        if (typeof commandId === "string") persisted.add(commandId);
      }
    }
    return persisted.size > 0 ? list.filter((msg) => !persisted.has(msg.commandId)) : list;
  });

  const previousRequirementByEntryID = createMemo(() => {
    const map = new Map<string, SpecProposalSnapshot>();
    let prior: SpecProposalSnapshot | undefined;
    for (const entryItem of chapteredItems()) {
      if (entryItem.item.kind !== "conversation") continue;
      const entry = entryItem.item.entry;
      if (entry.kind !== "requirement" || entry.payload["epicProposal"]) continue;
      const parsed = requirementContentInput.safeParse(entry.payload["requirement"]);
      if (!parsed.success) continue;
      const ticketParsed = ticketProposalSchema.safeParse(entry.payload["ticket"]);
      const snapshot: SpecProposalSnapshot = {
        title: ticketParsed.success ? ticketParsed.data.title : undefined,
        summary: parsed.data.summary,
        acceptanceCriteria: parsed.data.acceptanceCriteria,
      };
      if (prior) {
        map.set(entry.id, prior);
      }
      prior = snapshot;
    }
    return map;
  });

  return (
    <div class="relative flex min-h-0 flex-1 flex-col">
      <div
        class="agent-messages conversation-history flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto overflow-x-hidden overscroll-y-contain scroll-auto pt-2.5 px-2.5 pb-3.5 [scrollbar-gutter:stable] [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent]"
        aria-live="polite"
        ref={(element) => {
          agentState.conversationScroll?.dispose();
          agentState.conversationScroll = followConversation(element, {
            onAtBottomChange: (next) => {
              setAtBottom(next);
              if (next) setUnreadWhileScrolled(0);
            },
          });
        }}
      >
        <For each={chapteredItems()} keyed={(entry) => entry.item.id}>
          {(entryItem, itemIndex) => {
            const item = () => entryItem().item;
            const chapterDivider = () => entryItem().divider;
            const conversationEntry = () =>
              item().kind === "conversation"
                ? (item() as Extract<ReturnType<typeof item>, { kind: "conversation" }>).entry
                : undefined;
            const agentMessage = () =>
              item().kind === "change-agent"
                ? (item() as Extract<ReturnType<typeof item>, { kind: "change-agent" }>).message
                : undefined;
            const activityMessages = () =>
              item().kind === "activity-group"
                ? (item() as Extract<ReturnType<typeof item>, { kind: "activity-group" }>).messages
                : undefined;
            const isMilestoneEntry = () => {
              const entry = conversationEntry();
              return Boolean(entry && autoTransitionMilestoneLabel(entry));
            };
            return (
              <>
                <Show when={!isMilestoneEntry() ? chapterDivider() : undefined}>
                  {(label) => (
                    <div class={`chat-chapter-divider ${STREAM_PILL_CLASS}`} role="note">
                      {t(CHAPTER_LABEL_KEYS[label()])}
                    </div>
                  )}
                </Show>
                <Show when={entryItem().showCodingRoleLabel}>
                  <span class="self-start mt-2 px-1 text-[11px] font-medium text-ink-faint">
                    {t("desktop.codingAgent")}
                  </span>
                </Show>
                <Show
                  when={conversationEntry()}
                  fallback={
                    <Show
                      when={activityMessages()}
                      fallback={
                        <Show when={agentMessage()}>
                          {(message) => (
                            <ChangeAgentMessage
                              message={message()}
                              stopped={buildAgentActivityStopped(agentState.agent())}
                              onNavigate={navigateActivity()}
                            />
                          )}
                        </Show>
                      }
                    >
                      {(messages) => (
                        <ChangeAgentActivityGroup
                          messages={messages()}
                          stopped={buildAgentActivityStopped(agentState.agent())}
                          onNavigate={navigateActivity()}
                        />
                      )}
                    </Show>
                  }
                >
                  {(entry) => {
                    const milestone = () => autoTransitionMilestoneLabel(entry());
                    const referencedTickets = () =>
                      extractReferencedTickets(
                        entry(),
                        board.ticketList(),
                        signals.assistantTicketID(),
                      );
                    const broadcastData = () => {
                      const payload = parseWorkerBroadcast(entry());
                      if (!payload) return undefined;
                      const hasLaterMessages =
                        itemIndex() < chapteredItems().length - 1 || provisionalUsers().length > 0;
                      return {
                        payload,
                        status: resolveWorkerBroadcastStatus(
                          payload,
                          props.desktop,
                          hasLaterMessages,
                        ),
                      };
                    };
                    return (
                      <Show
                        when={!milestone()}
                        fallback={
                          <div class={`chat-milestone-pill ${STREAM_PILL_CLASS}`} role="note">
                            {milestone()}
                          </div>
                        }
                      >
                        <Show
                          when={broadcastData()}
                          fallback={
                            <>
                              <ConversationEntryCard
                                entry={entry()}
                                grouped={entryItem().grouped}
                                answered={
                                  presentation.answeredQuestionIDs().has(entry().id) ||
                                  Boolean(presentation.answerSummary(entry().id))
                                }
                                answerSummary={presentation.answerSummary(entry().id)}
                                requirementCurrent={
                                  presentation.latestRevision()?.id ===
                                  entry().requirementRevisionId
                                }
                                previousRequirement={previousRequirementByEntryID().get(entry().id)}
                                requirementApproved={Boolean(
                                  signals
                                    .detail()
                                    ?.revisions.find(
                                      (revision) => revision.id === entry().requirementRevisionId,
                                    )?.approvedAt,
                                )}
                                requirementVisible={
                                  windowState.workspaceView() === "ticket" &&
                                  Boolean(signals.assistantTicketID())
                                }
                                pending={core.assistantPending()}
                                initialAnswer={agentState.restoredInterviewAnswer(entry().id)}
                                answerStorageKey={`interview-answer:${bootstrap.session.user.id}:${entry().id}`}
                                canAnswer={
                                  presentation.pendingInterview() &&
                                  presentation.currentInterviewQuestion()?.id === entry().id
                                }
                                onResume={() => {
                                  windowState.setAgentOpen(true);
                                }}
                                onAnswer={(event, question) =>
                                  void conversationCommands.answerInterview(
                                    event,
                                    entry().id,
                                    question,
                                  )
                                }
                                onQuickAnswer={(question, answer) =>
                                  void conversationCommands.submitInterviewAnswer(
                                    entry().id,
                                    question,
                                    answer,
                                  )
                                }
                                onRequestCustomReply={
                                  props.onRequestCustomReply
                                    ? (question, selectedOptionIds) => {
                                        const ticketID = signals.assistantTicketID();
                                        props.onRequestCustomReply?.({
                                          entryID: entry().id,
                                          question,
                                          selectedOptionIds,
                                          label: ticketID
                                            ? t("desktop.replyingToTicketQuestion", {
                                                ref: ticketReference(ticketID),
                                              })
                                            : t("desktop.replyingToQuestion"),
                                        });
                                      }
                                    : undefined
                                }
                                createdTicketId={resolveProposalCreatedTicketID(
                                  entry(),
                                  board.ticketList(),
                                )}
                                onReviewRequirements={() =>
                                  reviewRequirements(props.desktop, entry())
                                }
                                onCitation={(citation) => openCitation(props.desktop, citation)}
                              />
                              <Show when={referencedTickets().length > 0}>
                                <OrchestratorTicketCardRow
                                  tickets={referencedTickets()}
                                  reviewTicketID={reviewTicketID()}
                                  selectedTicketID={signals.selectedTicketID()}
                                  onOpen={(ticketID) => workspaceActions.selectTicket(ticketID)}
                                  onOpenThread={(ticketID) =>
                                    void spaceActions.openTicketThread(ticketID)
                                  }
                                />
                              </Show>
                            </>
                          }
                        >
                          {(data) => (
                            <WorkerBroadcastBubble
                              entryId={entry().id}
                              createdAt={entry().createdAt}
                              body={entry().body}
                              payload={data().payload}
                              status={data().status}
                            />
                          )}
                        </Show>
                      </Show>
                    );
                  }}
                </Show>
              </>
            );
          }}
        </For>
        <For each={provisionalUsers()} keyed={(msg) => msg.commandId}>
          {(msg) => (
            <article
              class={`${USER_BUBBLE_BASE} mt-2.5 first:mt-0 ${
                msg().state === "failed" ? "opacity-100" : "opacity-85"
              }`}
              data-provisional="true"
              data-provisional-state={msg().state}
              aria-label={t("desktop.provisionalMessageAria")}
              aria-busy={msg().state === "sending" ? "true" : undefined}
            >
              <div
                class={`${USER_BUBBLE_SURFACE} ${
                  msg().state === "failed" ? "border-line-danger" : ""
                }`}
              >
                <div class={USER_MARKDOWN_BODY_CLASS} innerHTML={markdownHTML(msg().text)} />
              </div>
              <span
                class={`mt-0.5 block text-end font-sans text-[10.5px] font-medium leading-[1.2] ${
                  msg().state === "failed" ? "text-danger" : "text-ink-faint"
                }`}
                role="status"
              >
                {msg().state === "failed"
                  ? t("desktop.messageSendFailed")
                  : t("desktop.messageSending")}
              </span>
            </article>
          )}
        </For>
        <Show when={conversationState.provisional()}>
          <article
            class={`${ASSISTANT_BUBBLE_BASE} mt-2.5`}
            aria-label={t("desktop.assistantStreamingAria")}
            aria-busy="true"
          >
            <div
              class={MARKDOWN_BODY_CLASS}
              innerHTML={markdownHTML(conversationState.provisional()?.text ?? "")}
            />
          </article>
        </Show>
        <Show when={isThreadWorking(props.desktop)}>
          <div
            class="agent-message assistant is-working-bubble inline-flex items-center gap-2 self-start mt-2 first:mt-0 px-1 py-0.5 text-xs"
            role="status"
            aria-label={t("desktop.assistantWorkingAria")}
            aria-busy="true"
          >
            <span class="chat-working-label text-shimmer font-medium">
              {workingBubbleLabel(props.desktop)}
            </span>
          </div>
        </Show>
        <Show
          when={
            presentation.visibleConversation().length === 0 &&
            provisionalUsers().length === 0 &&
            !core.assistantPending() &&
            !["uncertain", "failed", "stopped"].includes(
              conversationState.current()?.turn?.state ?? "",
            )
          }
        >
          <Show
            when={!core.assistantContextLoading()}
            fallback={
              <Show when={showColdLoading()}>
                <div class="agent-empty compact flex-1 flex! flex-col! items-center! justify-center! gap-2 py-5 px-4 text-center">
                  <p class="text-shimmer m-0 text-xs font-medium">
                    {t("desktop.loadingConversation")}
                  </p>
                </div>
              </Show>
            }
          >
            <div class="agent-empty compact flex-1 flex! flex-col! items-center! justify-center! gap-2.5 py-6 px-4 text-center [&>svg]:size-9! [&>svg]:p-2 [&>svg]:rounded-pill [&>svg]:bg-accent [&>svg]:text-river-deep! [&>p]:max-w-[34ch]! [&>p]:m-0 [&>p]:text-ink-muted [&>p]:text-sm [&>p]:leading-[1.5]!">
              <Icon name="agent" />
              <p>{emptyThreadMessage(props.desktop)}</p>
            </div>
          </Show>
        </Show>
      </div>
      <ScrollToBottomFab
        visible={!atBottom()}
        unreadCount={unreadWhileScrolled()}
        onClick={() => agentState.conversationScroll?.scrollToBottom("smooth")}
      />
    </div>
  );
}
