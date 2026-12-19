import { createMemo, For, Show } from "solid-js";
import { z } from "zod";
import { requirementContentInput } from "#domain/requirement";
import type { SpecProposalSnapshot } from "../../agents/conversations/client";
import {
  ChangeAgentActivityGroup,
  ChangeAgentMessage,
  ConversationEntryCard,
} from "../../agents/conversations/conversation-components";
import {
  ChatMessageBubble,
  formatChatClock,
  InlineCodeText,
} from "../../agents/conversations/conversation-message-parts";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { Ticket } from "../../coding/change/contracts";
import { PersonalCodingFormCard } from "../../coding/workspace/personal-coding-form-card";
import { repositoryLink } from "../../planning/knowledge/source-link";
import { ticketReference } from "../../planning/projects/contracts";
import {
  cancelPersonalCodingForm,
  replyPersonalCodingForm,
} from "../../platform/server-functions/coding";
import { type TranslationKey, t } from "../i18n/client";
import { Icon } from "../ui/icon";
import {
  buildPersonalThreadItems,
  nextReviewTicketID,
  type PersonalThreadDisplayItem,
  resolveWorkerBroadcastState,
  type WorkerBroadcastGate,
} from "./assistant-presentation";
import { buildTicketIndex, type TicketIndex } from "./board-projection";
import {
  ChatEmptyState,
  ChatScrollViewport,
  ChatWorkingBubble,
  changeStatusLabel,
  resolveOrchestratorTicketStage,
  STAGE_DOT_CLASS,
  TICKET_REF_CLASS,
} from "./chat-primitives";
import {
  type DesktopActionsContextValue,
  type DesktopLayoutContextValue,
  type DesktopProjectContextValue,
  type DesktopSessionContextValue,
  isRunningProjectChange,
  resolveTimelineItemChapter,
  type TicketNarrativeStage,
  useDesktopActions,
  useDesktopAssistant,
  useDesktopLayout,
  useDesktopProject,
  useDesktopSession,
} from "./desktop-space-state";
import { buildAgentActivityStopped, buildAgentEmptyMessage } from "./kabiro-agent-state";
import type { PersonalCodingController } from "./personal-coding-state";
import { writeDockDragPayload } from "./top-dock";

const TICKET_REF_RE = /\bTCK-([A-Z0-9]{4,10})\b/gi;
const ticketProposalSchema = z.object({
  title: z.string().max(200),
  description: z.string().max(10_000),
});
const STREAM_PILL =
  "chat-stream-pill self-center my-2 py-0.5 px-2.5 rounded-pill bg-[color-mix(in_srgb,var(--material-chrome)_70%,transparent)] text-ink-faint font-sans text-[11px] font-medium leading-[1.25] select-none";
const CHAPTER_KEYS: Record<
  TicketNarrativeStage,
  "common.planning" | "common.build" | "desktop.chapterReviewRevisions"
> = {
  Planning: "common.planning",
  Implementation: "common.build",
  "Review & revisions": "desktop.chapterReviewRevisions",
};
const PROGRESS_LABELS = {
  guidance: "desktop.progressGuidance",
  thinking: "desktop.progressPreparing",
  searching: "desktop.progressSearching",
  reading: "desktop.progressReading",
  validating: "desktop.progressValidating",
} as const;

type Entry = ConversationView["entries"][number];

function extractReferencedTickets(
  entry: Entry,
  tickets: readonly Ticket[],
  excludeID?: string,
  index?: TicketIndex,
): Ticket[] {
  if (entry.actor === "user" || (!index && !tickets.length)) return [];
  const resolved = index ?? buildTicketIndex(tickets);
  if (resolved.byID.size === 0) return [];
  const [found, seen] = [[] as Ticket[], new Set<string>()];
  const push = (tk: Ticket | undefined) => {
    if (!tk || tk.trashedAt || seen.has(tk.id) || tk.id === excludeID) return;
    seen.add(tk.id);
    found.push(tk);
  };
  for (const c of entry.citations) if (c.source === "ticket") push(resolved.byID.get(c.id));
  for (const m of entry.body.matchAll(TICKET_REF_RE)) {
    const exact = resolved.byRef.get(m[0].toUpperCase());
    if (exact) {
      push(exact);
      continue;
    }
    const code = m[1]?.toUpperCase();
    const prefix = code ? resolved.normalized.filter((i) => i.id.startsWith(code)) : [];
    if (prefix.length === 1) push(prefix[0]?.ticket);
  }
  return found;
}

function autoMilestone(entry: Entry) {
  if (entry.kind !== "user-message" || entry.actor !== "user") return undefined;
  const text = entry.body.trim();
  if (text.startsWith("Plan this Ticket:")) return t("desktop.milestonePlanningStarted");
  if (
    text.startsWith("Prepare the technical design for the saved product specification") ||
    text.startsWith("Prepare the technical design for the confirmed product specification")
  )
    return t("desktop.milestoneTechnicalDesignStarted");
  return text === "Start a requirements interview for this Ticket."
    ? t("desktop.milestoneClarificationStarted")
    : undefined;
}

const proposalTicketID = (
  entry: Pick<Entry, "id" | "payload">,
  ticketMap: ReadonlyMap<string, { id: string }>,
) =>
  typeof entry.payload["ticketId"] === "string" && entry.payload["ticketId"].trim()
    ? entry.payload["ticketId"]
    : ticketMap.get(entry.id)?.id;

function reviewRequirements(
  deps: {
    project: DesktopProjectContextValue;
    layout: DesktopLayoutContextValue;
    actions: DesktopActionsContextValue;
  },
  entry: Entry,
) {
  const { signals, board } = deps.project;
  const { windowState } = deps.layout;
  const { setError } = deps.actions;
  const { workspaceActions } = deps.actions.controllers;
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
    return void windowState.setAgentOpen(false);
  }
  const existingID =
    signals.assistantTicketID() ?? proposalTicketID(entry, board.ticketIndex().byID);
  if (existingID) return workspaceActions.selectTicket(existingID);
  const [ticket, req] = [
    ticketProposalSchema.safeParse(entry.payload["ticket"]),
    requirementContentInput.safeParse(entry.payload["requirement"]),
  ];
  if (!ticket.success || !req.success) return;
  const bullets = (prefix: string, list: readonly string[]) =>
    list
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
  const description = [
    ...[ticket.data.description.trim(), req.data.summary.trim()].filter(
      (v, i, all) => v.length > 0 && all.indexOf(v) === i,
    ),
    `## Acceptance criteria\n\n${bullets("- [ ] ", req.data.acceptanceCriteria)}`,
    ...(req.data.nonGoals.length ? [`## Out of scope\n\n${bullets("- ", req.data.nonGoals)}`] : []),
  ]
    .filter(Boolean)
    .join("\n\n");
  if (description.length > 10_000) return setError(t("desktop.proposalTooLongError"));
  deps.actions.commands.projectCommands.openTicketDraft({
    id: entry.id,
    title: ticket.data.title,
    description,
  });
}

function openCitation(
  deps: {
    session: DesktopSessionContextValue;
    project: DesktopProjectContextValue;
    actions: DesktopActionsContextValue;
  },
  citation: {
    source: "ticket" | "epic" | "knowledge" | "code" | "attachment";
    id: string;
    commitSha?: string | undefined;
    path?: string | undefined;
  },
) {
  const { workspaceActions, knowledge, urlSync } = deps.actions.controllers;
  if (citation.source === "ticket") return workspaceActions.selectTicket(citation.id);
  if (citation.source === "epic") {
    workspaceActions.openBoard();
    return deps.project.planning.setSelectedEpicID(citation.id);
  }
  if (citation.source === "attachment")
    return window.open(
      `/api/attachments/${encodeURIComponent(citation.id)}`,
      "_blank",
      "noopener,noreferrer",
    );
  if (citation.source === "code") {
    const repo = deps.session.browserRepository();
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

function parseBroadcast(entry: Entry) {
  const raw = entry.payload?.["workerBroadcast"] as
    | { ticketId?: unknown; gate?: unknown; summary?: unknown }
    | undefined;
  return raw && typeof raw.ticketId === "string" && typeof raw.gate === "string"
    ? {
        ticketId: raw.ticketId,
        gate: raw.gate as WorkerBroadcastGate,
        summary: typeof raw.summary === "string" ? raw.summary : entry.body,
      }
    : undefined;
}

function WorkerBroadcastBubble(props: {
  entry: Entry;
  payload: { ticketId: string; gate: WorkerBroadcastGate; summary: string };
}) {
  const { board } = useDesktopProject();
  const { derived, controllers, commands } = useDesktopActions();
  const clock = () => formatChatClock(props.entry.createdAt);
  const status = createMemo(() => {
    const ticket = board.ticketIndex().byID.get(props.payload.ticketId);
    const needs = derived.needsYouItems();
    const state = resolveWorkerBroadcastState(props.payload, ticket?.state, needs);
    const reviewInbox = needs.find(
      (i) => i.ticketId === props.payload.ticketId && i.target === "review",
    );
    return {
      ...state,
      tag: t(state.tagKey),
      cta: state.showCta && state.ctaKey ? t(state.ctaKey) : undefined,
      onClick: () => {
        if (props.payload.gate === "ready-for-review" && reviewInbox)
          void derived.openInboxFromHome(reviewInbox, false);
        else if (
          props.payload.gate === "ready-for-review" ||
          props.payload.gate === "delivered" ||
          ticket?.state === "done"
        )
          controllers.workspaceActions.selectTicket(props.payload.ticketId);
        else void commands.spaceActions.openTicketThread(props.payload.ticketId);
      },
    };
  });

  return (
    <button
      type="button"
      id={`conversation-entry-${props.entry.id}`}
      class={[
        "agent-message assistant orchestrator-broadcast-bubble",
        status().tone,
        { "is-resolved opacity-[0.74]": Boolean(status().resolved) },
        "relative min-w-0 shrink-0 grid gap-1.5 box-border w-fit max-w-[90%] self-start mt-2.5 first:mt-0 py-2 px-3 border border-[color-mix(in_srgb,var(--line-subtle)_90%,var(--glass-border))] rounded-[16px_16px_16px_4px] bg-[color-mix(in_srgb,var(--material-card)_82%,transparent)] text-ink text-left cursor-pointer transition-colors hover:border-line-accent hover:bg-chrome-hover/85 animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none",
      ]}
      title={clock() || undefined}
      onClick={() => status().onClick()}
    >
      <span class="orchestrator-broadcast-eyebrow flex items-center gap-1.5 min-w-0">
        <Show
          when={status().resolved}
          fallback={
            <span
              class={[
                "chat-thread-dot",
                status().dot,
                "flex-none size-1.5 rounded-full",
                status().dot === "is-amber"
                  ? "bg-warning"
                  : status().dot === "is-ready"
                    ? "bg-success"
                    : "bg-ink-faint",
              ]}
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

function PersonalCodingMessages(props: { c: PersonalCodingController }) {
  const { controllers } = useDesktopActions();
  const messages = () => props.c.view()?.messages ?? [];
  const pendingForm = () => props.c.view()?.pendingForm ?? null;
  const displayItems = createMemo(() => buildPersonalThreadItems(messages()));
  const wakingWithQueue = () => props.c.promptQueue.items().length > 0 && !props.c.isAvailable();
  const hasActiveTool = createMemo(() => {
    const last = messages().at(-1);
    return Boolean(
      last?.role === "assistant" &&
        last.tools.some((tool) => tool.status === "running" || tool.status === "pending"),
    );
  });
  const statusKey = (): TranslationKey | undefined =>
    wakingWithQueue() && !props.c.isWorking()
      ? "desktop.workspaceWaking"
      : props.c.isWorking() && !hasActiveTool()
        ? "desktop.workspaceWorking"
        : undefined;

  return (
    <>
      <Show when={props.c.ui.shippedResult}>
        {(shipped) => (
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line-subtle bg-success-surface px-3 py-1.5 text-xs text-[var(--color-success)]">
            <span class="font-medium">
              {t("desktop.workspaceShippedReview")} ({shipped().branch})
            </span>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-river-deep hover:underline"
              onClick={() => controllers.workspaceActions.selectTicket(shipped().ticketId)}
            >
              {t("desktop.openTicket")} →
            </button>
          </div>
        )}
      </Show>
      <Show
        when={messages().length > 0 || wakingWithQueue() || Boolean(pendingForm())}
        fallback={
          <ChatEmptyState
            icon="ide"
            title={t("desktop.codingEmptyIdeTitle")}
            body={t("desktop.codingEmptyIdeBody")}
          />
        }
      >
        <For each={displayItems()} keyed={(item) => item.id}>
          {(item) => (
            <Show
              when={(() => {
                const cur = item();
                return cur.kind === "message" ? cur : undefined;
              })()}
              fallback={
                <div class="mt-1.5 w-full min-w-0">
                  <ChangeAgentActivityGroup
                    messages={
                      (item() as Extract<PersonalThreadDisplayItem, { kind: "activity-group" }>)
                        .messages
                    }
                    stopped={!props.c.isWorking()}
                  />
                </div>
              }
            >
              {(entry) => (
                <ChatMessageBubble
                  sender={entry().message.role}
                  text={entry().message.text}
                  copyScope={entry().message.id}
                  streaming={
                    props.c.isWorking() &&
                    entry().message.role === "assistant" &&
                    displayItems().at(-1)?.id === entry().id
                  }
                  grouped={entry().grouped}
                  groupedAssistantMargin="mt-1"
                  timestamp={entry().message.createdAt}
                />
              )}
            </Show>
          )}
        </For>
        <Show when={pendingForm()}>
          {(form) => (
            <PersonalCodingFormCard
              form={form()}
              submitting={props.c.busyAction() === "replying"}
              onReply={(answer) =>
                void props.c.submitForm((ws) =>
                  replyPersonalCodingForm({
                    data: {
                      id: ws,
                      input: {
                        sessionId: form().sessionId,
                        formID: form().id,
                        answer,
                      },
                    },
                  }),
                )
              }
              onCancel={(message) =>
                void props.c.submitForm((ws) =>
                  cancelPersonalCodingForm({
                    data: {
                      id: ws,
                      input: {
                        sessionId: form().sessionId,
                        formID: form().id,
                        ...(message ? { message } : {}),
                      },
                    },
                  }),
                )
              }
            />
          )}
        </Show>
        <Show when={statusKey()}>{(key) => <ChatWorkingBubble label={t(key())} />}</Show>
      </Show>
    </>
  );
}

/** Unified thread viewport for Orchestrator/Ticket and Personal Coding sessions. */
export function AssistantThread(props: {
  codingController?: PersonalCodingController | undefined;
}) {
  const session = useDesktopSession();
  const project = useDesktopProject();
  const layout = useDesktopLayout();
  const assistant = useDesktopAssistant();
  const actions = useDesktopActions();
  const { bootstrap, permissions } = session;
  const { signals, board } = project;
  const { windowState } = layout;
  const {
    conversationSelection,
    conversationState,
    agentState,
    presentation,
    assistantContextLoading,
    assistantPending,
  } = assistant;
  const { controllers, commands } = actions;

  const navigateActivity = () =>
    permissions.canDevelopProject()
      ? (
          message: Parameters<typeof commands.runtimeNavigation.openChatActivity>[0],
          kind: "file" | "diff",
        ) => void commands.runtimeNavigation.openChatActivity(message, kind)
      : undefined;
  const reviewTicketID = () => nextReviewTicketID(controllers.inboxState.nextInboxItem());
  const isGroupedEntry = (
    item: ReturnType<typeof presentation.visibleConversation>[number],
    prev: ReturnType<typeof presentation.visibleConversation>[number] | undefined,
    hasDivider: boolean,
  ) =>
    !hasDivider &&
    item.kind === "conversation" &&
    prev?.kind === "conversation" &&
    prev.entry.actor === item.entry.actor &&
    prev.entry.kind !== "question" &&
    item.entry.kind !== "question";

  const chaptered = createMemo(() => {
    const items = presentation.visibleConversation();
    const isTicket = Boolean(signals.assistantTicketID());
    let [lastChapter, seenImpl, seenPlan, shownRole] = [
      undefined as TicketNarrativeStage | undefined,
      false,
      false,
      false,
    ];
    return items.map((item, idx) => {
      const chapter = isTicket
        ? resolveTimelineItemChapter(
            item.kind === "conversation"
              ? { kind: "conversation", entry: item.entry }
              : { kind: item.kind },
            seenImpl,
          )
        : undefined;
      seenPlan ||= chapter === "Planning";
      seenImpl ||= chapter === "Implementation";
      const divider = chapter && chapter !== lastChapter ? chapter : undefined;
      if (chapter) lastChapter = chapter;
      const showRole =
        isTicket &&
        seenPlan &&
        !shownRole &&
        item.kind === "change-agent" &&
        item.message.role === "assistant";
      shownRole ||= showRole;
      return {
        item,
        divider,
        grouped: isGroupedEntry(item, items[idx - 1], Boolean(divider)),
        showRole,
      };
    });
  });

  const previousReqByID = createMemo(() => {
    const map = new Map<string, SpecProposalSnapshot>();
    let prior: SpecProposalSnapshot | undefined;
    for (const { item } of chaptered()) {
      if (
        item.kind !== "conversation" ||
        item.entry.kind !== "requirement" ||
        item.entry.payload["epicProposal"]
      )
        continue;
      const parsed = requirementContentInput.safeParse(item.entry.payload["requirement"]);
      if (!parsed.success) continue;
      const tk = ticketProposalSchema.safeParse(item.entry.payload["ticket"]);
      if (prior) map.set(item.entry.id, prior);
      prior = {
        title: tk.success ? tk.data.title : undefined,
        summary: parsed.data.summary,
        acceptanceCriteria: parsed.data.acceptanceCriteria,
      };
    }
    return map;
  });

  const threadWorking = () => {
    if (assistantPending() && !conversationState.provisional()) return true;
    const change = signals.assistantTicketID() ? presentation.threadChange() : undefined;
    return Boolean(change && isRunningProjectChange(change, change.projectId));
  };
  const workingLabel = () => {
    if (assistantPending()) {
      const progress =
        conversationState.liveProgress() ?? conversationState.current()?.turn?.progress;
      if (!progress) return t("desktop.progressPreparing");
      const label = t(PROGRESS_LABELS[progress.phase]);
      return progress.completedLookups
        ? t("desktop.progressWithLookups", { label, count: progress.completedLookups })
        : label;
    }
    const change = presentation.threadChange();
    return change ? changeStatusLabel(change, false) : t("desktop.codingAgentWorking");
  };
  const emptyMessage = () => {
    if (assistantContextLoading()) return t("desktop.loadingConversation");
    if (presentation.conversationMode() === "build") {
      if (!presentation.agentViewLoaded()) return t("desktop.loadingImplementation");
      return presentation.threadChange()
        ? buildAgentEmptyMessage(agentState.agent())
        : t("desktop.approveRequirementsToBuild");
    }
    return t(signals.assistantTicketID() ? "desktop.emptyTicketChat" : "desktop.emptyProjectChat");
  };

  return (
    <ChatScrollViewport
      resetKey={
        props.codingController ? props.codingController.queueKey() : conversationSelection.key()
      }
      itemCount={
        props.codingController
          ? (props.codingController.view()?.messages.length ?? 0)
          : presentation.visibleConversation().length
      }
      ariaLive={props.codingController ? undefined : "polite"}
      class={props.codingController ? undefined : "scroll-auto"}
    >
      <Show
        when={!props.codingController}
        fallback={
          <Show when={props.codingController}>{(c) => <PersonalCodingMessages c={c()} />}</Show>
        }
      >
        <For each={chaptered()} keyed={(e) => e.item.id}>
          {(entryItem) => {
            const item = () => entryItem().item;
            const convEntry = () => {
              const cur = item();
              return cur.kind === "conversation" ? cur.entry : undefined;
            };
            const milestone = () => {
              const e = convEntry();
              return e ? autoMilestone(e) : undefined;
            };
            return (
              <>
                <Show when={!milestone() ? entryItem().divider : undefined}>
                  {(label) => (
                    <div class={["chat-chapter-divider", STREAM_PILL]} role="note">
                      {t(CHAPTER_KEYS[label()])}
                    </div>
                  )}
                </Show>
                <Show when={entryItem().showRole}>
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
                    const refs = createMemo(() =>
                      extractReferencedTickets(
                        entry(),
                        board.ticketList(),
                        signals.assistantTicketID(),
                        board.ticketIndex(),
                      ),
                    );
                    const broadcast = createMemo(() => parseBroadcast(entry()));
                    return (
                      <Show
                        when={!milestone()}
                        fallback={
                          <div class={["chat-milestone-pill", STREAM_PILL]} role="note">
                            {milestone()}
                          </div>
                        }
                      >
                        <Show
                          when={broadcast()}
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
                                previousRequirement={previousReqByID().get(entry().id)}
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
                                pending={assistantPending()}
                                answerStorageKey={`interview-answer:${bootstrap.session.user.id}:${entry().id}`}
                                canAnswer={
                                  presentation.pendingInterview() &&
                                  presentation.currentInterviewQuestion()?.id === entry().id
                                }
                                onResume={() => windowState.setAgentOpen(true)}
                                onAnswer={(e, q) =>
                                  void commands.conversationCommands.answerInterview(
                                    e,
                                    entry().id,
                                    q,
                                  )
                                }
                                onQuickAnswer={(q, a) =>
                                  void commands.conversationCommands.submitInterviewAnswer(
                                    entry().id,
                                    q,
                                    a,
                                  )
                                }
                                createdTicketId={proposalTicketID(
                                  entry(),
                                  board.ticketIndex().byID,
                                )}
                                onReviewRequirements={() =>
                                  reviewRequirements({ project, layout, actions }, entry())
                                }
                                onCitation={(c) => openCitation({ session, project, actions }, c)}
                              />
                              <Show when={refs().length > 0}>
                                <section
                                  class="orchestrator-ticket-row flex flex-wrap items-center gap-1 w-full max-w-[92%] self-start mt-1"
                                  aria-label={t("desktop.referencedTicketsAria")}
                                >
                                  <For each={refs()} keyed={(tk) => tk.id}>
                                    {(ticket) => {
                                      const stage = () =>
                                        resolveOrchestratorTicketStage(ticket(), reviewTicketID());
                                      const refCode = () => ticketReference(ticket().id);
                                      return (
                                        <button
                                          type="button"
                                          class={[
                                            "orchestrator-ticket-card orchestrator-ticket-chip is-compact relative inline-flex items-center gap-1.5 max-w-full min-w-0 py-1 px-2 border rounded-pill text-ink text-left cursor-pointer transition-colors hover:border-line-accent hover:bg-chrome-hover focus-visible:border-line-accent focus-visible:bg-chrome-hover focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-2",
                                            signals.selectedTicketID() === ticket().id
                                              ? "is-selected border-line-accent bg-chrome-hover"
                                              : "border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_72%,transparent)]",
                                          ]}
                                          data-stage={stage().stage}
                                          draggable="true"
                                          title={t("desktop.ticketCardTitleTip", {
                                            ref: refCode(),
                                            title: ticket().title,
                                          })}
                                          onDragStart={(e) =>
                                            writeDockDragPayload(e, {
                                              kind: "ticket",
                                              ticketID: ticket().id,
                                            })
                                          }
                                          onClick={() =>
                                            controllers.workspaceActions.selectTicket(ticket().id)
                                          }
                                        >
                                          <span
                                            class={STAGE_DOT_CLASS}
                                            data-stage={stage().stage}
                                            aria-hidden="true"
                                          />
                                          <span class={TICKET_REF_CLASS}>{refCode()}</span>
                                          <span class="orchestrator-ticket-title flex-auto min-w-0 max-w-[180px] truncate text-ink font-sans text-xs font-medium leading-[1.3]">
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
                            </>
                          }
                        >
                          {(payload) => (
                            <WorkerBroadcastBubble entry={entry()} payload={payload()} />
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
        <For each={conversationState.provisionalUserMessages()} keyed={(m) => m.commandId}>
          {(msg) => (
            <ChatMessageBubble
              sender="user"
              text={msg().text}
              showCopy={false}
              articleClass={`first:mt-0 ${msg().state === "failed" ? "opacity-100" : "opacity-85"}`}
              surfaceClass={msg().state === "failed" ? "border-line-danger" : undefined}
              provisionalState={msg().state}
              ariaLabel={t("desktop.provisionalMessageAria")}
              ariaBusy={msg().state === "sending" ? "true" : undefined}
              footer={
                <span
                  class={[
                    "mt-0.5 block text-end font-sans text-[10.5px] font-medium leading-[1.2]",
                    msg().state === "failed" ? "text-danger" : "text-ink-faint",
                  ]}
                  role="status"
                >
                  {t(
                    msg().state === "failed"
                      ? "desktop.messageSendFailed"
                      : "desktop.messageSending",
                  )}
                </span>
              }
            />
          )}
        </For>
        <Show when={conversationState.provisional()}>
          {(prov) => (
            <ChatMessageBubble
              sender="assistant"
              text={prov().text}
              streaming
              showCopy={false}
              ariaLabel={t("desktop.assistantStreamingAria")}
              ariaBusy="true"
            />
          )}
        </Show>
        <Show when={threadWorking()}>
          <ChatWorkingBubble label={workingLabel()} ariaLabel={t("desktop.assistantWorkingAria")} />
        </Show>
        <Show
          when={
            presentation.visibleConversation().length === 0 &&
            conversationState.provisionalUserMessages().length === 0 &&
            !assistantPending() &&
            !["failed", "stopped"].includes(conversationState.current()?.turn?.state ?? "")
          }
        >
          <Show
            when={!assistantContextLoading()}
            fallback={
              <div class="agent-empty compact flex-1 flex! flex-col! items-center! justify-center! gap-2 py-5 px-4 text-center opacity-0 animate-[window-in_120ms_150ms_forwards]">
                <p class="text-shimmer m-0 text-xs font-medium">
                  {t("desktop.loadingConversation")}
                </p>
              </div>
            }
          >
            <ChatEmptyState icon="agent" body={emptyMessage()} />
          </Show>
        </Show>
      </Show>
    </ChatScrollViewport>
  );
}
