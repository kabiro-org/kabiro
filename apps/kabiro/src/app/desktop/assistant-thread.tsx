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
  USER_BUBBLE_BASE,
  USER_MARKDOWN_BODY_CLASS,
} from "../../agents/conversations/conversation-message-parts";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { PersonalCodingMessage, PersonalCodingSpace } from "../../coding/workspace/contracts";
import { markdownHTML } from "../../planning/editor/client";
import { repositoryLink } from "../../planning/knowledge/source-link";
import { ticketReference } from "../../planning/projects/contracts";
import { t } from "../i18n/client";
import { Icon } from "../ui/icon";
import { followConversation } from "./assistant-interaction";
import { resolveWorkerBroadcastState, type WorkerBroadcastGate } from "./assistant-presentation";
import { resolveTimelineItemChapter, type TicketNarrativeStage } from "./desktop-space-state";
import { buildAgentActivityStopped, buildAgentEmptyMessage } from "./kabiro-agent-state";
import type { AssistantPanelModel, InterviewReplyTarget } from "./kabiro-view-models";
import { extractReferencedTickets, OrchestratorTicketCardRow } from "./orchestrator-objects";
import { StudioFocusChip } from "./studio-focus-chip";
import { spaceIconFor } from "./window-header";

const ticketProposalSchema = z.object({
  title: z.string().max(200),
  description: z.string().max(10_000),
});

function chapterLabel(stage: TicketNarrativeStage): string {
  switch (stage) {
    case "Planning":
      return t("desktop.chapterPlanning");
    case "Implementation":
      return t("desktop.chapterImplementation");
    case "Review & revisions":
      return t("desktop.chapterReviewRevisions");
  }
}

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

function reviewRequirements(
  model: AssistantPanelModel,
  entry: ConversationView["entries"][number],
) {
  const epic = model.epicProposals()[entry.id];
  if (epic) {
    const ticketID = model.assistantTicketID();
    model.openWorkspaceTab({
      id: `epic-proposal:${entry.id}`,
      view: "epic-proposal",
      label: epic.epic.title,
      proposalID: entry.id,
      ...(ticketID ? { ticketID } : {}),
    });
    model.setAgentOpen(false);
    return;
  }
  const existingID =
    model.assistantTicketID() ?? resolveProposalCreatedTicketID(entry, model.ticketList());
  if (existingID) {
    model.selectTicket(existingID);
    return;
  }
  const ticket = ticketProposalSchema.safeParse(entry.payload["ticket"]);
  const requirement = requirementContentInput.safeParse(entry.payload["requirement"]);
  if (!ticket.success || !requirement.success) return;
  const description = buildProposalDraftMarkdown(ticket.data.description, requirement.data);
  if (description.length > 10_000) {
    model.setError(t("desktop.proposalTooLongError"));
    return;
  }
  model.openTicketDraft({ id: entry.id, title: ticket.data.title, description });
}

function openCitation(
  model: AssistantPanelModel,
  citation: {
    source: "ticket" | "epic" | "knowledge" | "code" | "attachment";
    id: string;
    commitSha?: string | undefined;
    path?: string | undefined;
  },
) {
  const { source, id, commitSha, path } = citation;
  if (source === "ticket") {
    model.selectTicket(id);
  } else if (source === "epic") {
    model.openBoard?.();
    model.setSelectedEpicID(id);
  } else if (source === "attachment") {
    window.open(`/api/attachments/${encodeURIComponent(id)}`, "_blank", "noopener,noreferrer");
  } else if (source === "code") {
    const repository = model.browserRepository();
    const link =
      repository && commitSha && path ? repositoryLink(repository, commitSha, path) : undefined;
    if (link) window.open(link, "_blank", "noopener,noreferrer");
  } else {
    model.selectKnowledgePage(id);
    void model.openKnowledge(false);
  }
}

function replyProgressLabel(model: AssistantPanelModel) {
  const progress = model.liveProgress?.() ?? model.conversation()?.turn?.progress;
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
  model: AssistantPanelModel,
  hasLaterMessages: boolean,
): WorkerBroadcastStatus {
  const ticket = model.ticketList().find((candidate) => candidate.id === payload.ticketId);
  const needsYou = model.needsYouItems();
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
          void model.openInboxItem(reviewInbox, false);
          return;
        }
        model.selectTicket(payload.ticketId);
        return;
      }
      if (payload.gate === "delivered" || ticket?.state === "done") {
        model.selectTicket(payload.ticketId);
        return;
      }
      model.openTicketThread(payload.ticketId);
    },
  };
}

function broadcastBorderClass(tone: string): string {
  if (tone === "is-attention") {
    return "border-[color-mix(in_srgb,var(--color-warning)_28%,var(--line-subtle))]";
  }
  if (tone === "is-ready") {
    return "border-[color-mix(in_srgb,var(--color-success)_28%,var(--line-subtle))]";
  }
  return "border-glass-border";
}

function broadcastDotClass(dot: string): string {
  if (dot === "is-amber") return "bg-warning";
  if (dot === "is-ready") return "bg-success";
  return "bg-ink-faint";
}

function WorkerBroadcastBubble(props: {
  entryId: string;
  body: string;
  payload: WorkerBroadcastPayload;
  status: WorkerBroadcastStatus;
}) {
  return (
    <button
      type="button"
      id={`conversation-entry-${props.entryId}`}
      class={`agent-message assistant orchestrator-broadcast-bubble ${props.status.tone}${props.status.resolved ? " is-resolved opacity-[0.78]" : ""} relative min-w-0 shrink-0 grid gap-1 box-border w-fit max-w-[84%] self-start mt-2 first:mt-0 py-2.5 px-3.5 border ${broadcastBorderClass(props.status.tone)} rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-lg)_var(--radius-xs)] bg-card [background-image:var(--glass-sheen)] text-ink shadow-control text-left cursor-pointer transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-chrome-hover animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none`}
      onClick={props.status.onClick}
    >
      <span class="orchestrator-broadcast-eyebrow flex items-center gap-1.5 min-w-0">
        <Show
          when={props.status.resolved}
          fallback={
            <span
              class={`chat-thread-dot ${props.status.dot} flex-none size-[7px] rounded-full ${broadcastDotClass(props.status.dot)}`}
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
        <span class="orchestrator-broadcast-state text-ink-faint font-sans text-[11px] font-medium leading-[1.2]">
          {props.status.tag}
        </span>
      </span>
      <span class="orchestrator-broadcast-body text-ink font-sans text-sm font-medium leading-[1.42] [overflow-wrap:anywhere]">
        {props.body.trim() || props.payload.summary}
      </span>
      <Show when={props.status.cta}>
        {(cta) => (
          <span class="orchestrator-broadcast-cta font-sans text-xs font-semibold leading-[1.2] text-river-deep">
            {cta()}
          </span>
        )}
      </Show>
    </button>
  );
}

function isThreadWorking(model: AssistantPanelModel): boolean {
  if (model.assistantPending() && !model.streamedAnswer()) return true;
  const change = model.assistantTicketID() ? model.threadChange() : undefined;
  if (!change) return false;
  return (
    change.buildTurnState === "running" ||
    change.buildTurnState === "queued" ||
    change.state === "working" ||
    change.state === "verifying" ||
    change.state === "delivering"
  );
}

function workingBubbleLabel(model: AssistantPanelModel): string {
  if (model.assistantPending()) return replyProgressLabel(model);
  const state = model.threadChange()?.state;
  if (state === "verifying") return t("desktop.verifyingBranch");
  if (state === "delivering") return t("desktop.deliveringChanges");
  return t("desktop.codingAgentWorking");
}

function emptyThreadMessage(model: AssistantPanelModel): string {
  if (model.assistantContextLoading()) return t("desktop.loadingConversation");
  if (model.conversationMode() === "build") {
    if (model.preparingImplementation()) return t("desktop.chooseReasoningFirstBuild");
    if (!model.agentViewLoaded()) return t("desktop.loadingImplementation");
    if (model.threadChange()) return buildAgentEmptyMessage(model.agent());
    return t("desktop.approveRequirementsToBuild");
  }
  return model.assistantTicketID() ? t("desktop.emptyTicketChat") : t("desktop.emptyProjectChat");
}

export function AssistantThread(props: {
  model: AssistantPanelModel;
  onRequestCustomReply?: (target: InterviewReplyTarget) => void;
}) {
  const [showColdLoading, setShowColdLoading] = createSignal(false);
  let coldLoadTimer: ReturnType<typeof setTimeout> | undefined;
  const clearColdLoadTimer = () => {
    if (coldLoadTimer !== undefined) {
      clearTimeout(coldLoadTimer);
      coldLoadTimer = undefined;
    }
  };
  createEffect(
    () => props.model.assistantContextLoading(),
    (loading) => {
      clearColdLoadTimer();
      if (!loading) {
        setShowColdLoading(false);
        return;
      }
      coldLoadTimer = setTimeout(() => {
        coldLoadTimer = undefined;
        setShowColdLoading(true);
      }, 150);
    },
  );
  onCleanup(clearColdLoadTimer);

  const reviewTicketID = () => {
    const next = props.model.nextInboxItem?.();
    return next && next.target === "review" && next.ticketId ? next.ticketId : undefined;
  };

  const chapteredItems = createMemo(() => {
    const items = props.model.visibleConversation();
    const isTicket = Boolean(props.model.assistantTicketID());
    let lastChapter: TicketNarrativeStage | undefined;
    let seenImplementation = false;
    return items.map((item, idx) => {
      const chapter = isTicket
        ? resolveTimelineItemChapter(
            item.kind === "conversation"
              ? { kind: "conversation", entry: item.entry }
              : { kind: item.kind },
            seenImplementation,
          )
        : undefined;
      if (chapter === "Implementation") seenImplementation = true;
      const divider = chapter && chapter !== lastChapter ? chapter : undefined;
      if (chapter) lastChapter = chapter;
      const prev = idx > 0 ? items[idx - 1] : undefined;
      const grouped =
        !divider &&
        item.kind === "conversation" &&
        prev?.kind === "conversation" &&
        prev.entry.actor === item.entry.actor &&
        prev.entry.kind !== "question" &&
        item.entry.kind !== "question";
      return { item, divider, grouped };
    });
  });

  const provisionalUsers = createMemo(() => {
    const list = props.model.provisionalUserMessages?.() ?? [];
    if (list.length === 0) return list;
    const persisted = new Set<string>();
    for (const item of props.model.visibleConversation()) {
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
    <div
      class="agent-messages conversation-history flex min-h-0 flex-1 flex-col gap-1.5 overflow-auto overflow-x-hidden overscroll-y-contain scroll-auto pt-3.5 px-4 pb-8 [scrollbar-gutter:stable] [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent] [mask-image:linear-gradient(to_bottom,#000_0%,#000_calc(100%-26px),rgb(0_0_0/28%)_100%)]"
      aria-live="polite"
      ref={(element) => {
        props.model.conversationScroll?.dispose();
        props.model.conversationScroll = followConversation(element);
      }}
    >
      <For each={chapteredItems()} keyed={(entry) => entry.item.id}>
        {(entryItem, itemIndex) => {
          const item = () => entryItem().item;
          const chapterDivider = () => entryItem().divider;
          const conversationEntry = () => {
            const current = item();
            return current.kind === "conversation" ? current.entry : undefined;
          };
          const agentMessage = () => {
            const current = item();
            return current.kind === "change-agent" ? current.message : undefined;
          };
          const activityMessages = () => {
            const current = item();
            return current.kind === "activity-group" ? current.messages : undefined;
          };
          const isMilestoneEntry = () => {
            const entry = conversationEntry();
            return entry ? Boolean(autoTransitionMilestoneLabel(entry)) : false;
          };
          return (
            <>
              <Show when={!isMilestoneEntry() ? chapterDivider() : undefined}>
                {(label) => (
                  <div class="chat-chapter-divider flex items-center gap-2 w-full mt-1.5 mb-0.5 text-ink-faint font-mono text-[10.5px] font-medium leading-[1.2] tracking-[0.08em] uppercase flex-none before:content-[''] before:flex-1 before:h-px before:bg-line-subtle after:content-[''] after:flex-1 after:h-px after:bg-line-subtle">
                    <span>{chapterLabel(label())}</span>
                  </div>
                )}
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
                            stopped={buildAgentActivityStopped(props.model.agent())}
                            onNavigate={
                              props.model.canDevelopProject()
                                ? (message, kind) =>
                                    void props.model.openChatActivity(message, kind)
                                : undefined
                            }
                          />
                        )}
                      </Show>
                    }
                  >
                    {(messages) => (
                      <ChangeAgentActivityGroup
                        messages={messages()}
                        stopped={buildAgentActivityStopped(props.model.agent())}
                        onNavigate={
                          props.model.canDevelopProject()
                            ? (message, kind) => void props.model.openChatActivity(message, kind)
                            : undefined
                        }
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
                      props.model.ticketList(),
                      props.model.assistantTicketID(),
                    );
                  const broadcastData = () => {
                    const payload = parseWorkerBroadcast(entry());
                    if (!payload) return undefined;
                    const hasLaterMessages =
                      itemIndex() < chapteredItems().length - 1 || provisionalUsers().length > 0;
                    return {
                      payload,
                      status: resolveWorkerBroadcastStatus(payload, props.model, hasLaterMessages),
                    };
                  };
                  return (
                    <Show
                      when={!milestone()}
                      fallback={
                        <div
                          class="chat-milestone-pill flex items-center justify-center gap-2 my-0.5 text-ink-faint font-mono text-[11px] font-medium leading-[1.2] tracking-[0.04em] before:content-[''] before:flex-1 before:h-px before:bg-line-subtle after:content-[''] after:flex-1 after:h-px after:bg-line-subtle"
                          role="note"
                        >
                          <span class="py-0.5 px-2.5 border border-line-subtle rounded-pill bg-[color-mix(in_srgb,var(--material-card)_70%,transparent)]">
                            {milestone()}
                          </span>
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
                                props.model.answeredQuestionIDs().has(entry().id) ||
                                Boolean(props.model.answerSummary(entry().id))
                              }
                              answerSummary={props.model.answerSummary(entry().id)}
                              requirementCurrent={
                                props.model.latestRevision()?.id === entry().requirementRevisionId
                              }
                              previousRequirement={previousRequirementByEntryID().get(entry().id)}
                              requirementApproved={Boolean(
                                props.model
                                  .detail()
                                  ?.revisions.find(
                                    (revision) => revision.id === entry().requirementRevisionId,
                                  )?.approvedAt,
                              )}
                              requirementVisible={
                                props.model.workspaceView() === "ticket" &&
                                Boolean(props.model.assistantTicketID())
                              }
                              pending={props.model.assistantPending()}
                              initialAnswer={props.model.restoredInterviewAnswer(entry().id)}
                              answerStorageKey={`interview-answer:${props.model.bootstrap.session.user.id}:${entry().id}`}
                              canAnswer={
                                props.model.pendingInterview() &&
                                props.model.currentInterviewQuestion()?.id === entry().id
                              }
                              onResume={() => {
                                props.model.setAgentOpen(true);
                              }}
                              onAnswer={(event, question) =>
                                void props.model.answerInterview(event, entry().id, question)
                              }
                              onQuickAnswer={(question, answer) =>
                                void props.model.submitInterviewAnswer(entry().id, question, answer)
                              }
                              onRequestCustomReply={
                                props.onRequestCustomReply
                                  ? (question, selectedOptionIds) => {
                                      const ticketID = props.model.assistantTicketID();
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
                                props.model.ticketList(),
                              )}
                              onReviewRequirements={() => reviewRequirements(props.model, entry())}
                              onCitation={(citation) => openCitation(props.model, citation)}
                            />
                            <Show when={referencedTickets().length > 0}>
                              <OrchestratorTicketCardRow
                                tickets={referencedTickets()}
                                reviewTicketID={reviewTicketID()}
                                selectedTicketID={props.model.selectedTicketID()}
                                onOpen={(ticketID) => props.model.selectTicket(ticketID)}
                                onOpenThread={(ticketID) => props.model.openTicketThread(ticketID)}
                              />
                            </Show>
                          </>
                        }
                      >
                        {(data) => (
                          <WorkerBroadcastBubble
                            entryId={entry().id}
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
            class={`agent-message user relative min-w-0 shrink-0 block box-border w-fit max-w-[80%] self-end mt-2 first:mt-0 p-0 border-0 animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none ${
              msg().state === "failed" ? "opacity-100" : "opacity-85"
            }`}
            data-provisional="true"
            data-provisional-state={msg().state}
            aria-label={t("desktop.provisionalMessageAria")}
            aria-busy={msg().state === "sending" ? "true" : undefined}
          >
            <div
              class={`${MARKDOWN_BODY_CLASS} py-2 px-3.5 border rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-xs)_var(--radius-lg)] bg-[var(--material-message-user)] [background-image:var(--glass-sheen)] shadow-control ${
                msg().state === "failed" ? "border-line-danger" : "border-line-accent"
              }`}
              innerHTML={markdownHTML(msg().text)}
            />
            <span
              class={`mt-1 block text-end font-sans text-[11px] font-medium leading-[1.2] ${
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
      <Show when={props.model.streamedAnswer()}>
        <article
          class="agent-message assistant relative min-w-0 shrink-0 block box-border w-fit max-w-[84%] self-start mt-2 first:mt-0 py-2.5 px-3.5 border border-glass-border rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-lg)_var(--radius-xs)] bg-card [background-image:var(--glass-sheen)] text-ink shadow-control animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none"
          aria-label={t("desktop.assistantStreamingAria")}
          aria-busy="true"
        >
          <div
            class={MARKDOWN_BODY_CLASS}
            innerHTML={markdownHTML(props.model.streamedAnswer()?.text ?? "")}
          />
        </article>
      </Show>
      <Show when={isThreadWorking(props.model)}>
        <div
          class="agent-message assistant is-working-bubble inline-flex items-center gap-2 self-start mt-2 first:mt-0 px-1 py-1 text-xs"
          role="status"
          aria-label={t("desktop.assistantWorkingAria")}
          aria-busy="true"
        >
          <span class="chat-working-label text-shimmer font-medium">
            {workingBubbleLabel(props.model)}
          </span>
        </div>
      </Show>
      <Show
        when={
          props.model.visibleConversation().length === 0 &&
          provisionalUsers().length === 0 &&
          !props.model.assistantPending() &&
          !["uncertain", "failed", "stopped"].includes(
            props.model.conversation()?.turn?.state ?? "",
          )
        }
      >
        <Show
          when={!props.model.assistantContextLoading()}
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
            <p>{emptyThreadMessage(props.model)}</p>
          </div>
        </Show>
      </Show>
    </div>
  );
}

function emptyStateCopy(space: PersonalCodingSpace): { heading: string; description: string } {
  if (space === "system") {
    return {
      heading: t("desktop.codingEmptySystemTitle"),
      description: t("desktop.codingEmptySystemBody"),
    };
  }
  if (space === "agents") {
    return {
      heading: t("desktop.codingEmptyAgentsTitle"),
      description: t("desktop.codingEmptyAgentsBody"),
    };
  }
  return {
    heading: t("desktop.codingEmptyIdeTitle"),
    description: t("desktop.codingEmptyIdeBody"),
  };
}

function ToolProgressDisclosure(props: { tools: PersonalCodingMessage["tools"] }) {
  const [expanded, setExpanded] = createSignal(false);
  const count = () => props.tools.length;
  const activeTool = () =>
    [...props.tools]
      .reverse()
      .find((tool) => tool.status === "running" || tool.status === "pending");
  const hasError = () => props.tools.some((tool) => tool.status === "error");
  const latestTool = () => activeTool() ?? props.tools[props.tools.length - 1];
  const latestLabel = () => latestTool()?.title || latestTool()?.name || "";
  const stepsLabel = () =>
    count() === 1
      ? t("desktop.codingToolStepsOne")
      : t("desktop.codingToolStepsOther", { count: count() });
  const isActive = () => Boolean(activeTool());

  return (
    <div class="flex flex-col gap-1 min-w-0">
      <button
        type="button"
        aria-expanded={expanded() ? "true" : "false"}
        class="inline-flex items-center gap-1.5 self-start max-w-full px-2 py-0.5 rounded-pill border border-line-subtle bg-card-subtle/80 text-[11px] font-medium text-ink-muted cursor-pointer transition-[border-color,background-color,color] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus"
        onClick={() => setExpanded((prev) => !prev)}
      >
        <Show
          when={isActive()}
          fallback={
            <span
              class={`flex-none leading-none font-semibold ${
                hasError() ? "text-danger" : "text-success"
              }`}
              aria-hidden="true"
            >
              {hasError() ? "!" : "✓"}
            </span>
          }
        >
          <span
            class="size-1.5 flex-none rounded-full bg-river-deep animate-pulse"
            aria-hidden="true"
          />
        </Show>
        <span class="flex-none">
          {isActive() ? `${t("desktop.sessionStateWorking")} · ${stepsLabel()}` : stepsLabel()}
        </span>
        <Show when={latestLabel()}>
          {(label) => (
            <>
              <span class="flex-none text-ink-faint" aria-hidden="true">
                ·
              </span>
              <span class="min-w-0 truncate font-mono text-[10.5px] text-ink-faint">{label()}</span>
            </>
          )}
        </Show>
        <span
          class={`flex-none text-[10px] text-ink-faint transition-transform duration-[var(--duration-fast)] ${
            expanded() ? "rotate-90" : ""
          }`}
          aria-hidden="true"
        >
          ▸
        </span>
      </button>

      <Show when={expanded()}>
        <ul class="m-0 flex flex-col gap-1 list-none rounded-sm border border-line-subtle bg-window/70 p-2">
          <For each={props.tools}>
            {(tool) => (
              <li class="flex items-center gap-1.5 min-w-0 font-mono text-[11px] text-ink-muted">
                <span
                  class={
                    tool.status === "error"
                      ? "flex-none text-danger font-semibold"
                      : tool.status === "running" || tool.status === "pending"
                        ? "flex-none text-river-deep"
                        : "flex-none text-success"
                  }
                  aria-hidden="true"
                >
                  {tool.status === "error"
                    ? "!"
                    : tool.status === "running" || tool.status === "pending"
                      ? "●"
                      : "✓"}
                </span>
                <span class="min-w-0 truncate text-ink">{tool.title || tool.name}</span>
                <Show when={tool.filePath}>
                  {(path) => (
                    <span class="min-w-0 truncate text-[10.5px] text-ink-faint">{path()}</span>
                  )}
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
}

function AssistantMessageArticle(props: { message: PersonalCodingMessage }) {
  return (
    <article class={`${ASSISTANT_BUBBLE_BASE} mt-2 flex flex-col gap-1.5`}>
      <Show when={props.message.tools.length > 0}>
        <ToolProgressDisclosure tools={props.message.tools} />
      </Show>
      <Show when={props.message.text}>
        <div class={MARKDOWN_BODY_CLASS} innerHTML={markdownHTML(props.message.text)} />
      </Show>
    </article>
  );
}

export function PersonalCodingThread(props: {
  ref?: ((el: HTMLDivElement) => void) | undefined;
  space: PersonalCodingSpace;
  messages: readonly PersonalCodingMessage[];
  queuedCount?: number | undefined;
  isAvailable?: boolean | undefined;
  shippedResult: { ticketId: string; branch: string } | null;
  isWorking: boolean;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
}) {
  const emptyCopy = () => emptyStateCopy(props.space);
  const hasQueuedWhileWaking = () => (props.queuedCount ?? 0) > 0 && props.isAvailable === false;

  return (
    <div
      ref={props.ref}
      class="agent-messages conversation-history flex min-h-0 flex-1 flex-col gap-1.5 overflow-auto overflow-x-hidden overscroll-y-contain pt-3.5 px-4 pb-8 [scrollbar-gutter:stable] [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent] [mask-image:linear-gradient(to_bottom,#000_0%,#000_calc(100%-26px),rgb(0_0_0/28%)_100%)]"
    >
      <Show when={props.shippedResult}>
        {(shipped) => (
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-line-subtle bg-success-surface px-3 py-2 text-xs text-[var(--color-success)]">
            <span class="font-medium">
              {t("desktop.workspaceShippedReview")} ({shipped().branch})
            </span>
            <Show when={props.onOpenTicket}>
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-river-deep hover:underline"
                onClick={() => props.onOpenTicket?.(shipped().ticketId)}
              >
                {t("desktop.systemOpenTicket")} →
              </button>
            </Show>
          </div>
        )}
      </Show>

      <Show
        when={props.messages.length > 0 || hasQueuedWhileWaking()}
        fallback={
          <div class="my-auto flex flex-col items-center justify-center gap-2 text-center px-4 py-8">
            <span class="inline-grid place-items-center size-9 rounded-full bg-accent text-river-deep [&_svg]:size-4">
              <Icon name={spaceIconFor(props.space)} />
            </span>
            <h3 class="m-0 text-sm font-semibold text-ink">{emptyCopy().heading}</h3>
            <p class="m-0 max-w-xs text-xs text-ink-muted leading-relaxed">
              {emptyCopy().description}
            </p>
          </div>
        }
      >
        <For each={props.messages} keyed={(msg) => msg.id}>
          {(msg) => (
            <Show
              when={msg().role === "user"}
              fallback={<AssistantMessageArticle message={msg()} />}
            >
              <article class={`${USER_BUBBLE_BASE} mt-2`}>
                <Show when={msg().studioFocus}>
                  {(focus) => <StudioFocusChip focus={focus()} inline />}
                </Show>
                <div class={`${USER_MARKDOWN_BODY_CLASS} whitespace-pre-wrap`}>{msg().text}</div>
              </article>
            </Show>
          )}
        </For>

        <Show when={hasQueuedWhileWaking() && !props.isWorking}>
          <div
            class="agent-message assistant is-working-bubble inline-flex items-center gap-2 self-start mt-2 px-1 py-1 text-xs"
            role="status"
            aria-busy="true"
          >
            <span class="text-shimmer font-medium">{t("desktop.workspaceWaking")}</span>
          </div>
        </Show>

        <Show when={props.isWorking}>
          <div
            class="agent-message assistant is-working-bubble inline-flex items-center gap-2 self-start mt-2 px-1 py-1 text-xs"
            role="status"
            aria-busy="true"
          >
            <span class="text-shimmer font-medium">{t("desktop.workspaceWorking")}</span>
          </div>
        </Show>
      </Show>
    </div>
  );
}
