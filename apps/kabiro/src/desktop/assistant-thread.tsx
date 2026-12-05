import { createMemo, For, Show } from "solid-js";
import { z } from "zod";
import { requirementContentInput } from "#domain/requirement/content";
import { buildAgentActivityStopped, buildAgentEmptyMessage } from "../agent-view-state";
import { followConversation } from "../assistant-interaction";
import {
  ChangeAgentActivityGroup,
  ChangeAgentMessage,
  ConversationEntryCard,
  MARKDOWN_BODY_CLASS,
} from "../conversation-components";
import type { SpecProposalSnapshot } from "../conversation-proposal-diff";
import { markdownHTML } from "../editor/client";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { repositoryLink } from "../knowledge/source-link";
import type { ConversationView } from "../project-agent/contracts";
import { ticketReference } from "../projects/ticket-content";
import type { AssistantPanelModel, InterviewReplyTarget } from "./kabiro-view-models";
import { resolveTimelineItemChapter, type TicketNarrativeStage } from "./desktop-space-state";
import { OrchestratorActionCards } from "./orchestrator-chrome";
import {
  extractReferencedTickets,
  OrchestratorPulseWelcome,
  OrchestratorTicketCardRow,
} from "./orchestrator-objects";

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
  const ticketID = model.assistantTicketID();
  if (ticketID) {
    model.selectTicket(ticketID);
    return;
  }
  const ticket = ticketProposalSchema.safeParse(entry.payload["ticket"]);
  const requirement = requirementContentInput.safeParse(entry.payload["requirement"]);
  if (!ticket.success || !requirement.success) return;
  const description = [
    ticket.data.description,
    requirement.data.summary,
    "## Acceptance criteria",
    ...requirement.data.acceptanceCriteria.map((value) => `- [ ] ${value}`),
    ...(requirement.data.nonGoals.length
      ? ["## Out of scope", ...requirement.data.nonGoals.map((value) => `- ${value}`)]
      : []),
  ].join("\n\n");
  if (description.length > 10_000) {
    model.setError(t("desktop.proposalTooLongError"));
    return;
  }
  model.openTicketDraft({
    id: entry.id,
    title: ticket.data.title,
    description,
  });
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

export function AssistantThread(props: {
  model: AssistantPanelModel;
  onRequestCustomReply?: (target: InterviewReplyTarget) => void;
}) {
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
        {(entryItem) => {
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
                  const broadcastPayload = () => {
                    const raw = entry().payload?.["workerBroadcast"] as
                      | { ticketId?: unknown; gate?: unknown; summary?: unknown }
                      | undefined;
                    if (!raw || typeof raw.ticketId !== "string" || typeof raw.gate !== "string") {
                      return undefined;
                    }
                    return {
                      ticketId: raw.ticketId,
                      gate: raw.gate as
                        | "needs-reply"
                        | "ready-for-review"
                        | "blocked"
                        | "delivered",
                      summary: typeof raw.summary === "string" ? raw.summary : entry().body,
                    };
                  };
                  const broadcastStatus = () => {
                    const payload = broadcastPayload();
                    if (!payload) return undefined;
                    const ticket = props.model
                      .ticketList()
                      .find((candidate) => candidate.id === payload.ticketId);
                    const pendingInbox = props.model
                      .needsYouItems()
                      .find((item) => item.ticketId === payload.ticketId);
                    if (payload.gate === "delivered" || ticket?.state === "done") {
                      return {
                        tone: "is-done",
                        dot: "is-ready",
                        tag: t("desktop.statusDelivered"),
                        cta: t("desktop.ctaOpenExternal"),
                        resolved: true,
                        onClick: () => props.model.selectTicket(payload.ticketId),
                      };
                    }
                    if (payload.gate === "ready-for-review") {
                      const active = pendingInbox?.target === "review";
                      return {
                        tone: active ? "is-ready" : "is-done",
                        dot: "is-ready",
                        tag: active
                          ? t("desktop.statusReadyForReview")
                          : t("desktop.statusReviewed"),
                        cta: active ? t("desktop.ctaReview") : t("desktop.ctaOpenExternal"),
                        resolved: !active,
                        onClick: () => {
                          if (pendingInbox && pendingInbox.target === "review") {
                            void props.model.openInboxItem(pendingInbox, false);
                            return;
                          }
                          props.model.selectTicket(payload.ticketId);
                        },
                      };
                    }
                    if (payload.gate === "blocked") {
                      const active = Boolean(pendingInbox);
                      return {
                        tone: active ? "is-attention" : "is-done",
                        dot: active ? "is-amber" : "is-ready",
                        tag: active
                          ? t("desktop.statusNeedsAttention")
                          : t("desktop.statusResolved"),
                        cta: active ? t("desktop.ctaCheckBuild") : t("desktop.ctaOpenThread"),
                        resolved: !active,
                        onClick: () => props.model.openTicketThread(payload.ticketId),
                      };
                    }
                    // needs-reply
                    const stillWaiting = Boolean(pendingInbox && pendingInbox.target !== "review");
                    return {
                      tone: stillWaiting ? "is-attention" : "is-done",
                      dot: stillWaiting ? "is-amber" : "is-ready",
                      tag: stillWaiting
                        ? t("desktop.statusNeedsYourReply")
                        : t("desktop.statusAnswered"),
                      cta: stillWaiting ? t("desktop.ctaReply") : t("desktop.ctaThread"),
                      resolved: !stillWaiting,
                      onClick: () => props.model.openTicketThread(payload.ticketId),
                    };
                  };
                  const broadcastData = () => {
                    const payload = broadcastPayload();
                    const status = broadcastStatus();
                    return payload && status ? { payload, status } : undefined;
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
                                  )?.approvalId,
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
                          <button
                            type="button"
                            id={`conversation-entry-${entry().id}`}
                            class={`agent-message assistant orchestrator-broadcast-bubble ${data().status.tone}${data().status.resolved ? " is-resolved opacity-[0.78]" : ""} relative min-w-0 shrink-0 grid gap-1 box-border w-fit max-w-[84%] self-start mt-2 first:mt-0 py-2.5 px-3.5 border ${
                              data().status.tone === "is-attention"
                                ? "border-[color-mix(in_srgb,var(--color-warning)_28%,var(--line-subtle))]"
                                : data().status.tone === "is-ready"
                                  ? "border-[color-mix(in_srgb,var(--color-success)_28%,var(--line-subtle))]"
                                  : "border-glass-border"
                            } rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-lg)_var(--radius-xs)] bg-card [background-image:var(--glass-sheen)] text-ink shadow-control text-left cursor-pointer transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-chrome-hover animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none`}
                            onClick={data().status.onClick}
                          >
                            <span class="orchestrator-broadcast-eyebrow flex items-center gap-1.5 min-w-0">
                              <span
                                class={`chat-thread-dot ${data().status.dot} flex-none size-[7px] rounded-full ${
                                  data().status.dot === "is-amber"
                                    ? "bg-warning"
                                    : data().status.dot === "is-ready"
                                      ? "bg-success"
                                      : "bg-ink-faint"
                                }`}
                                aria-hidden="true"
                              />
                              <span class="orchestrator-broadcast-ref flex-none text-river-deep font-mono text-[11px] font-semibold leading-none">
                                {ticketReference(data().payload.ticketId)}
                              </span>
                              <span class="orchestrator-broadcast-state text-ink-faint font-sans text-[11px] font-medium leading-[1.2]">
                                {data().status.tag}
                              </span>
                            </span>
                            <span class="orchestrator-broadcast-body text-ink font-sans text-sm font-medium leading-[1.42] [overflow-wrap:anywhere]">
                              {entry().body.trim() || data().payload.summary}
                            </span>
                            <span
                              class={`orchestrator-broadcast-cta font-sans text-xs font-semibold leading-[1.2] ${
                                data().status.resolved ? "text-ink-faint" : "text-river-deep"
                              }`}
                            >
                              {data().status.cta}
                            </span>
                          </button>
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
      <OrchestratorActionCards model={props.model} />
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
      <Show
        when={
          (props.model.assistantPending() && !props.model.streamedAnswer()) ||
          Boolean(
            props.model.assistantTicketID() &&
              props.model.threadChange() &&
              (props.model.threadChange()?.buildTurnState === "running" ||
                props.model.threadChange()?.buildTurnState === "queued" ||
                props.model.threadChange()?.state === "working" ||
                props.model.threadChange()?.state === "verifying" ||
                props.model.threadChange()?.state === "delivering"),
          )
        }
      >
        <article
          class="agent-message assistant is-working-bubble relative min-w-0 shrink-0 inline-flex items-center gap-2 box-border w-fit max-w-[84%] self-start mt-2 first:mt-0 py-2 px-3 border border-glass-border rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-lg)_var(--radius-xs)] bg-card [background-image:var(--glass-sheen)] text-ink-muted text-xs shadow-control animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none"
          role="status"
          aria-label={t("desktop.assistantWorkingAria")}
          aria-busy="true"
        >
          <span class="chat-working-dots inline-flex items-center gap-1" aria-hidden="true">
            <span class="size-[5px] rounded-full bg-river-deep animate-[activity-pulse_1.2s_ease-in-out_infinite] motion-reduce:animate-none" />
            <span class="size-[5px] rounded-full bg-river-deep animate-[activity-pulse_1.2s_ease-in-out_infinite] [animation-delay:0.16s] motion-reduce:animate-none" />
            <span class="size-[5px] rounded-full bg-river-deep animate-[activity-pulse_1.2s_ease-in-out_infinite] [animation-delay:0.32s] motion-reduce:animate-none" />
          </span>
          <span class="chat-working-label text-ink-muted font-medium">
            {props.model.assistantPending()
              ? replyProgressLabel(props.model)
              : props.model.threadChange()?.state === "verifying"
                ? t("desktop.verifyingBranch")
                : props.model.threadChange()?.state === "delivering"
                  ? t("desktop.deliveringChanges")
                  : t("desktop.codingAgentWorking")}
          </span>
        </article>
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
          when={
            !props.model.assistantContextLoading() &&
            props.model.conversationMode() === "plan" &&
            !props.model.assistantTicketID()
          }
          fallback={
            <div class="agent-empty compact flex-1 flex! flex-col! items-center! justify-center! gap-3 py-5 px-4 text-center [&>svg]:size-10! [&>svg]:p-2.5 [&>svg]:rounded-pill [&>svg]:bg-accent [&>svg]:text-river-deep! [&>p]:max-w-[34ch]! [&>p]:m-0 [&>p]:text-ink-muted [&>p]:text-sm [&>p]:leading-[1.5]!">
              <Icon name="agent" />
              <p>
                {props.model.assistantContextLoading()
                  ? t("desktop.loadingConversation")
                  : props.model.conversationMode() === "build"
                    ? props.model.preparingImplementation()
                      ? t("desktop.chooseReasoningFirstBuild")
                      : !props.model.agentViewLoaded()
                        ? t("desktop.loadingImplementation")
                        : props.model.threadChange()
                          ? buildAgentEmptyMessage(props.model.agent())
                          : t("desktop.approveRequirementsToBuild")
                    : props.model.assistantTicketID()
                      ? t("desktop.emptyTicketChat")
                      : t("desktop.emptyProjectChat")}
              </p>
            </div>
          }
        >
          <OrchestratorPulseWelcome model={props.model} />
        </Show>
      </Show>
    </div>
  );
}
