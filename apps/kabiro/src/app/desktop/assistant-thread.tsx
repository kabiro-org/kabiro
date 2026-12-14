import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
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
  InlineCodeText,
  USER_BUBBLE_BASE,
  USER_BUBBLE_SURFACE,
  USER_MARKDOWN_BODY_CLASS,
} from "../../agents/conversations/conversation-message-parts";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { Ticket } from "../../coding/change/contracts";
import { markdownHTML, streamingMarkdownHTML } from "../../planning/editor/client";
import { repositoryLink } from "../../planning/knowledge/source-link";
import { ticketReference } from "../../planning/projects/contracts";
import { t } from "../i18n/client";
import { Icon } from "../ui/icon";
import { ChatEmptyState, ChatScrollViewport, ChatWorkingBubble } from "./assistant-composer-shared";
import { resolveWorkerBroadcastState, type WorkerBroadcastGate } from "./assistant-presentation";
import { buildTicketIndex, type TicketIndex } from "./board-projection";
import { resolveTimelineItemChapter, type TicketNarrativeStage } from "./desktop-space-state";
import { buildAgentActivityStopped, buildAgentEmptyMessage } from "./kabiro-agent-state";
import {
  type DesktopContext,
  type InterviewReplyTarget,
  isRunningProjectChange,
  useDesktopWorkspace,
} from "./kabiro-view-models";
import {
  resolveOrchestratorTicketStage,
  STAGE_DOT_CLASS,
  TICKET_REF_CLASS,
} from "./orchestrator-chrome";
import { writeDockDragPayload } from "./top-dock";

const TICKET_REF_PATTERN = /\bTCK-([A-Z0-9]{4,10})\b/gi;

function extractReferencedTickets(
  entry: ConversationView["entries"][number],
  tickets: readonly Ticket[],
  excludeTicketID?: string,
  index?: TicketIndex,
): Ticket[] {
  if (entry.actor === "user" || (!index && tickets.length === 0)) return [];
  const resolved = index ?? buildTicketIndex(tickets);
  if (resolved.byID.size === 0) return [];
  const found: Ticket[] = [];
  const seen = new Set<string>();
  const push = (ticket: Ticket | undefined) => {
    if (!ticket || ticket.trashedAt || seen.has(ticket.id) || ticket.id === excludeTicketID) return;
    seen.add(ticket.id);
    found.push(ticket);
  };
  for (const c of entry.citations) if (c.source === "ticket") push(resolved.byID.get(c.id));
  for (const match of entry.body.matchAll(TICKET_REF_PATTERN)) {
    const exact = resolved.byRef.get(match[0].toUpperCase());
    if (exact) {
      push(exact);
      continue;
    }
    const code = match[1]?.toUpperCase();
    const prefix = code ? resolved.normalized.filter((i) => i.id.startsWith(code)) : [];
    if (prefix.length === 1) push(prefix[0]?.ticket);
  }
  return found;
}

function OrchestratorTicketCardRow(props: {
  tickets: readonly Ticket[];
  reviewTicketID?: string | undefined;
  selectedTicketID?: string | undefined;
  onOpen: (ticketID: string, splitHint?: boolean) => void;
}) {
  return (
    <Show when={props.tickets.length > 0}>
      <section
        class="orchestrator-ticket-row flex flex-wrap items-center gap-1 w-full max-w-[92%] self-start mt-1"
        aria-label={t("desktop.referencedTicketsAria")}
      >
        <For each={props.tickets} keyed={(ticket) => ticket.id}>
          {(ticket) => {
            const stage = () => resolveOrchestratorTicketStage(ticket(), props.reviewTicketID);
            const refCode = () => ticketReference(ticket().id);
            return (
              <button
                type="button"
                class={`orchestrator-ticket-card orchestrator-ticket-chip is-compact relative inline-flex items-center gap-1.5 max-w-full min-w-0 py-1 px-2 border rounded-pill text-ink text-left cursor-pointer transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-chrome-hover focus-visible:border-line-accent focus-visible:bg-chrome-hover focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-2 motion-reduce:hover:translate-none ${
                  props.selectedTicketID === ticket().id
                    ? "is-selected border-line-accent bg-chrome-hover"
                    : "border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_72%,transparent)]"
                }`}
                data-stage={stage().stage}
                draggable="true"
                title={t("desktop.ticketCardTitleTip", { ref: refCode(), title: ticket().title })}
                onDragStart={(e) =>
                  writeDockDragPayload(e, { kind: "ticket", ticketID: ticket().id })
                }
                onClick={(e) => props.onOpen(ticket().id, e.altKey)}
              >
                <span class={STAGE_DOT_CLASS} data-stage={stage().stage} aria-hidden="true" />
                <span class={TICKET_REF_CLASS}>{refCode()}</span>
                <span class="orchestrator-ticket-title flex-auto min-w-0 max-w-[180px] overflow-hidden text-ellipsis whitespace-nowrap text-ink font-sans text-xs font-medium leading-[1.3]">
                  {ticket().title}
                </span>
                <span class="orchestrator-ticket-stage flex-none text-ink-faint font-sans text-[10.5px] font-medium leading-[1.2]">
                  {stage().label}
                </span>
                <span
                  class="orchestrator-ticket-arrow flex-none text-ink-faint text-[11px] leading-none"
                  aria-hidden="true"
                >
                  ↗
                </span>
              </button>
            );
          }}
        </For>
      </section>
    </Show>
  );
}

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

function buildProposalDraftMarkdown(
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

function resolveProposalCreatedTicketID(
  entry: Pick<ConversationView["entries"][number], "id" | "payload">,
  ticketList: readonly { id: string }[] | ReadonlyMap<string, { id: string }>,
): string | undefined {
  const payloadTicketId = entry.payload["ticketId"];
  if (typeof payloadTicketId === "string" && payloadTicketId.trim()) return payloadTicketId;
  return ticketList instanceof Map
    ? ticketList.get(entry.id)?.id
    : (ticketList as readonly { id: string }[]).find((item) => item.id === entry.id)?.id;
}

function reviewRequirements(desktop: DesktopContext, entry: ConversationView["entries"][number]) {
  const { signals, board, windowState, setError } = desktop.core;
  const { workspaceActions } = desktop.controllers;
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
    signals.assistantTicketID() ?? resolveProposalCreatedTicketID(entry, board.ticketIndex().byID);
  if (existingID) return workspaceActions.selectTicket(existingID);
  const ticket = ticketProposalSchema.safeParse(entry.payload["ticket"]);
  const requirement = requirementContentInput.safeParse(entry.payload["requirement"]);
  if (!ticket.success || !requirement.success) return;
  const description = buildProposalDraftMarkdown(ticket.data.description, requirement.data);
  if (description.length > 10_000) return setError(t("desktop.proposalTooLongError"));
  desktop.commands.projectCommands.openTicketDraft({
    id: entry.id,
    title: ticket.data.title,
    description,
  });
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
  const { workspaceActions, knowledge, urlSync } = desktop.controllers;
  if (citation.source === "ticket") return workspaceActions.selectTicket(citation.id);
  if (citation.source === "epic") {
    workspaceActions.openBoard();
    return desktop.core.planning.setSelectedEpicID(citation.id);
  }
  if (citation.source === "attachment") {
    return window.open(
      `/api/attachments/${encodeURIComponent(citation.id)}`,
      "_blank",
      "noopener,noreferrer",
    );
  }
  if (citation.source === "code") {
    const repo = desktop.browserRepository();
    const link =
      repo && citation.commitSha && citation.path
        ? repositoryLink(repo, citation.commitSha, citation.path)
        : undefined;
    if (link) window.open(link, "_blank", "noopener,noreferrer");
    return;
  }
  urlSync.selectKnowledgePage(citation.id);
  void knowledge.open(false);
}

const PROGRESS_LABELS = {
  guidance: "desktop.progressGuidance",
  thinking: "desktop.progressPreparing",
  searching: "desktop.progressSearching",
  reading: "desktop.progressReading",
  validating: "desktop.progressValidating",
} as const;

function replyProgressLabel(desktop: DesktopContext) {
  const { conversationState } = desktop.core;
  const progress = conversationState.liveProgress() ?? conversationState.current()?.turn?.progress;
  if (!progress) return t("desktop.progressPreparing");
  const label = t(PROGRESS_LABELS[progress.phase]);
  return progress.completedLookups
    ? t("desktop.progressWithLookups", { label, count: progress.completedLookups })
    : label;
}

interface WorkerBroadcastPayload {
  ticketId: string;
  gate: WorkerBroadcastGate;
  summary: string;
}

function parseWorkerBroadcast(
  entry: ConversationView["entries"][number],
): WorkerBroadcastPayload | undefined {
  const raw = entry.payload?.["workerBroadcast"] as
    | { ticketId?: unknown; gate?: unknown; summary?: unknown }
    | undefined;
  if (!raw || typeof raw.ticketId !== "string" || typeof raw.gate !== "string") return undefined;
  return {
    ticketId: raw.ticketId,
    gate: raw.gate as WorkerBroadcastGate,
    summary: typeof raw.summary === "string" ? raw.summary : entry.body,
  };
}

const BROADCAST_DOT_CLASSES: Record<string, string> = {
  "is-amber": "bg-warning",
  "is-ready": "bg-success",
};

function WorkerBroadcastBubble(props: {
  desktop: DesktopContext;
  entry: ConversationView["entries"][number];
  payload: WorkerBroadcastPayload;
}) {
  const clock = () => formatChatClock(props.entry.createdAt);
  const status = createMemo(() => {
    const ticket = props.desktop.core.board.ticketIndex().byID.get(props.payload.ticketId);
    const needsYou = props.desktop.derived.needsYouItems();
    const state = resolveWorkerBroadcastState(props.payload, ticket?.state, needsYou);
    const reviewInbox = needsYou.find(
      (i) => i.ticketId === props.payload.ticketId && i.target === "review",
    );
    return {
      tone: state.tone,
      dot: state.dot,
      tag: t(state.tagKey),
      cta: state.showCta && state.ctaKey ? t(state.ctaKey) : undefined,
      resolved: state.resolved,
      onClick: () => {
        if (props.payload.gate === "ready-for-review" && reviewInbox) {
          void props.desktop.derived.openInboxFromHome(reviewInbox, false);
        } else if (
          props.payload.gate === "ready-for-review" ||
          props.payload.gate === "delivered" ||
          ticket?.state === "done"
        ) {
          props.desktop.controllers.workspaceActions.selectTicket(props.payload.ticketId);
        } else {
          void props.desktop.commands.spaceActions.openTicketThread(props.payload.ticketId);
        }
      },
    };
  });

  return (
    <button
      type="button"
      id={`conversation-entry-${props.entry.id}`}
      class={`agent-message assistant orchestrator-broadcast-bubble ${status().tone}${status().resolved ? " is-resolved opacity-[0.74]" : ""} relative min-w-0 shrink-0 grid gap-1.5 box-border w-fit max-w-[90%] self-start mt-2.5 first:mt-0 py-2 px-3 border border-[color-mix(in_srgb,var(--line-subtle)_90%,var(--glass-border))] rounded-[16px_16px_16px_4px] bg-[color-mix(in_srgb,var(--material-card)_82%,transparent)] text-ink text-left cursor-pointer transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-chrome-hover/85 animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none`}
      title={clock() || undefined}
      onClick={() => status().onClick()}
    >
      <span class="orchestrator-broadcast-eyebrow flex items-center gap-1.5 min-w-0">
        <Show
          when={status().resolved}
          fallback={
            <span
              class={`chat-thread-dot ${status().dot} flex-none size-1.5 rounded-full ${BROADCAST_DOT_CLASSES[status().dot] ?? "bg-ink-faint"}`}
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
          · {status().tag}
        </span>
      </span>
      <span class="orchestrator-broadcast-body text-ink font-sans text-sm leading-[1.44] [overflow-wrap:anywhere]">
        <InlineCodeText text={props.entry.body.trim() || props.payload.summary} />
      </span>
      <Show when={status().cta || clock()}>
        <span class="flex items-center justify-between gap-3">
          <Show when={status().cta} fallback={<span />}>
            {(cta) => (
              <span class="orchestrator-broadcast-cta inline-flex items-center gap-1 rounded-pill bg-[color-mix(in_srgb,var(--color-river-deep)_12%,transparent)] px-2.5 py-1 font-sans text-xs font-semibold leading-none text-river-deep">
                <span>{cta()}</span>
                <span aria-hidden="true">→</span>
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

function buildChapteredTimelineItems(
  items: ReturnType<DesktopContext["presentation"]["visibleConversation"]>,
  isTicket: boolean,
) {
  let lastChapter: TicketNarrativeStage | undefined;
  let seenImplementation = false;
  let seenPlanning = false;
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
    if (chapter === "Planning") seenPlanning = true;
    if (chapter === "Implementation") seenImplementation = true;
    const divider = chapter && chapter !== lastChapter ? chapter : undefined;
    if (chapter) lastChapter = chapter;
    const showCodingRoleLabel =
      isTicket &&
      seenPlanning &&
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
  onRequestCustomReply?: (target: InterviewReplyTarget) => void;
}) {
  const desktop = useDesktopWorkspace();
  const { bootstrap, core, agentState, presentation, controllers, commands } = desktop;
  const { signals, permissions, board, windowState, conversationState } = core;
  const { workspaceActions, inboxState } = controllers;
  const { runtimeNavigation, conversationCommands } = commands;

  const [showColdLoading, setShowColdLoading] = createSignal(false);
  createEffect(core.assistantContextLoading, (loading) => {
    if (!loading) return void setShowColdLoading(false);
    const timer = setTimeout(() => setShowColdLoading(true), 150);
    return () => clearTimeout(timer);
  });

  const navigateActivity = () =>
    permissions.canDevelopProject()
      ? (
          message: Parameters<typeof runtimeNavigation.openChatActivity>[0],
          kind: "file" | "diff",
        ) => void runtimeNavigation.openChatActivity(message, kind)
      : undefined;

  const reviewTicketID = () => {
    const next = inboxState.nextInboxItem();
    return next?.target === "review" && next.ticketId ? next.ticketId : undefined;
  };

  const chapteredItems = createMemo(() =>
    buildChapteredTimelineItems(
      presentation.visibleConversation(),
      Boolean(signals.assistantTicketID()),
    ),
  );

  const provisionalUsers = () => conversationState.provisionalUserMessages();
  const provisionalHTML = createMemo(() =>
    streamingMarkdownHTML(conversationState.provisional()?.text ?? ""),
  );

  const previousRequirementByEntryID = createMemo(() => {
    const map = new Map<string, SpecProposalSnapshot>();
    let prior: SpecProposalSnapshot | undefined;
    for (const { item } of chapteredItems()) {
      if (
        item.kind !== "conversation" ||
        item.entry.kind !== "requirement" ||
        item.entry.payload["epicProposal"]
      )
        continue;
      const parsed = requirementContentInput.safeParse(item.entry.payload["requirement"]);
      if (!parsed.success) continue;
      const ticketParsed = ticketProposalSchema.safeParse(item.entry.payload["ticket"]);
      const snapshot: SpecProposalSnapshot = {
        title: ticketParsed.success ? ticketParsed.data.title : undefined,
        summary: parsed.data.summary,
        acceptanceCriteria: parsed.data.acceptanceCriteria,
      };
      if (prior) map.set(item.entry.id, prior);
      prior = snapshot;
    }
    return map;
  });

  const threadWorking = () => {
    if (core.assistantPending() && !conversationState.provisional()) return true;
    const change = signals.assistantTicketID() ? presentation.threadChange() : undefined;
    return Boolean(change && isRunningProjectChange(change, change.projectId));
  };

  const workingLabel = () => {
    if (core.assistantPending()) return replyProgressLabel(desktop);
    const state = presentation.threadChange()?.state;
    return t(
      state === "verifying"
        ? "desktop.verifyingBranch"
        : state === "delivering"
          ? "desktop.deliveringChanges"
          : "desktop.codingAgentWorking",
    );
  };

  const emptyMessage = () => {
    if (core.assistantContextLoading()) return t("desktop.loadingConversation");
    if (presentation.conversationMode() === "build") {
      if (presentation.preparingImplementation()) return t("desktop.chooseReasoningFirstBuild");
      if (!presentation.agentViewLoaded()) return t("desktop.loadingImplementation");
      return presentation.threadChange()
        ? buildAgentEmptyMessage(agentState.agent())
        : t("desktop.approveRequirementsToBuild");
    }
    return t(signals.assistantTicketID() ? "desktop.emptyTicketChat" : "desktop.emptyProjectChat");
  };

  return (
    <ChatScrollViewport
      resetKey={core.conversationSelection.key()}
      itemCount={presentation.visibleConversation().length}
      ariaLive="polite"
      class="scroll-auto"
      onScroller={(scroller) => {
        agentState.conversationScroll = scroller;
      }}
    >
      <For each={chapteredItems()} keyed={(entry) => entry.item.id}>
        {(entryItem) => {
          const item = () => entryItem().item;
          const convEntry = () => {
            const cur = item();
            return cur.kind === "conversation" ? cur.entry : undefined;
          };
          const milestone = () => {
            const e = convEntry();
            return e ? autoTransitionMilestoneLabel(e) : undefined;
          };
          return (
            <>
              <Show when={!milestone() ? entryItem().divider : undefined}>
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
                when={convEntry()}
                fallback={
                  <>
                    <Show when={item().kind === "activity-group"}>
                      <ChangeAgentActivityGroup
                        messages={
                          item().kind === "activity-group"
                            ? (
                                item() as Extract<
                                  ReturnType<typeof item>,
                                  { kind: "activity-group" }
                                >
                              ).messages
                            : []
                        }
                        stopped={buildAgentActivityStopped(agentState.agent())}
                        onNavigate={navigateActivity()}
                      />
                    </Show>
                    <Show when={item().kind === "change-agent"}>
                      <ChangeAgentMessage
                        message={
                          (item() as Extract<ReturnType<typeof item>, { kind: "change-agent" }>)
                            .message
                        }
                        stopped={buildAgentActivityStopped(agentState.agent())}
                        onNavigate={navigateActivity()}
                      />
                    </Show>
                  </>
                }
              >
                {(entry) => {
                  const referencedTickets = createMemo(() =>
                    extractReferencedTickets(
                      entry(),
                      board.ticketList(),
                      signals.assistantTicketID(),
                      board.ticketIndex(),
                    ),
                  );
                  const broadcastPayload = createMemo(() => parseWorkerBroadcast(entry()));
                  const createdTicketId = createMemo(() =>
                    resolveProposalCreatedTicketID(entry(), board.ticketIndex().byID),
                  );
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
                        when={broadcastPayload()}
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
                                presentation.latestRevision()?.id === entry().requirementRevisionId
                              }
                              previousRequirement={previousRequirementByEntryID().get(entry().id)}
                              requirementApproved={Boolean(
                                signals
                                  .detail()
                                  ?.revisions.find((r) => r.id === entry().requirementRevisionId)
                                  ?.approvedAt,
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
                              onResume={() => windowState.setAgentOpen(true)}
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
                              createdTicketId={createdTicketId()}
                              onReviewRequirements={() => reviewRequirements(desktop, entry())}
                              onCitation={(citation) => openCitation(desktop, citation)}
                            />
                            <Show when={referencedTickets().length > 0}>
                              <OrchestratorTicketCardRow
                                tickets={referencedTickets()}
                                reviewTicketID={reviewTicketID()}
                                selectedTicketID={signals.selectedTicketID()}
                                onOpen={(ticketID) => workspaceActions.selectTicket(ticketID)}
                              />
                            </Show>
                          </>
                        }
                      >
                        {(payload) => (
                          <WorkerBroadcastBubble
                            desktop={desktop}
                            entry={entry()}
                            payload={payload()}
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
        {(msg) => {
          const html = createMemo(() => markdownHTML(msg().text));
          return (
            <article
              class={`${USER_BUBBLE_BASE} mt-2.5 first:mt-0 ${msg().state === "failed" ? "opacity-100" : "opacity-85"}`}
              data-provisional="true"
              data-provisional-state={msg().state}
              aria-label={t("desktop.provisionalMessageAria")}
              aria-busy={msg().state === "sending" ? "true" : undefined}
            >
              <div
                class={`${USER_BUBBLE_SURFACE} ${msg().state === "failed" ? "border-line-danger" : ""}`}
              >
                <div class={USER_MARKDOWN_BODY_CLASS} innerHTML={html()} />
              </div>
              <span
                class={`mt-0.5 block text-end font-sans text-[10.5px] font-medium leading-[1.2] ${
                  msg().state === "failed" ? "text-danger" : "text-ink-faint"
                }`}
                role="status"
              >
                {t(
                  msg().state === "failed" ? "desktop.messageSendFailed" : "desktop.messageSending",
                )}
              </span>
            </article>
          );
        }}
      </For>
      <Show when={conversationState.provisional()}>
        <article
          class={`${ASSISTANT_BUBBLE_BASE} mt-2.5`}
          aria-label={t("desktop.assistantStreamingAria")}
          aria-busy="true"
        >
          <div class={MARKDOWN_BODY_CLASS} innerHTML={provisionalHTML()} />
        </article>
      </Show>
      <Show when={threadWorking()}>
        <ChatWorkingBubble label={workingLabel()} ariaLabel={t("desktop.assistantWorkingAria")} />
      </Show>
      <Show
        when={
          presentation.visibleConversation().length === 0 &&
          provisionalUsers().length === 0 &&
          !core.assistantPending() &&
          !["failed", "stopped"].includes(conversationState.current()?.turn?.state ?? "")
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
          <ChatEmptyState icon="agent" body={emptyMessage()} />
        </Show>
      </Show>
    </ChatScrollViewport>
  );
}
