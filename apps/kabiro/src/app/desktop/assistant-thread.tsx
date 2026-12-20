import { createMemo, For, Match, Show, Switch } from "solid-js";
import { requirementContentInput } from "#domain/requirement";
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
import { formatRequirementMarkdown } from "../../planning/tickets/ticket-workspace-draft";
import {
  cancelPersonalCodingForm,
  replyPersonalCodingForm,
} from "../../platform/server-functions/coding";
import { type TranslationKey, t } from "../i18n/client";
import { IconBox } from "../ui/icon";
import {
  buildPersonalThreadItems,
  nextReviewTicketID,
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
import type { ChatSessionAdapter } from "./chat-session-adapter";
import {
  type DesktopShellContextValue,
  isRunningProjectChange,
  resolveTimelineItemChapter,
  type TicketNarrativeStage,
  useDesktopAssistant,
  useDesktopShell,
} from "./desktop-space-state";
import { buildAgentActivityStopped, buildAgentEmptyMessage } from "./kabiro-agent-state";
import { ProjectAssistantWelcome } from "./orchestrator-chrome";
import type { PersonalCodingController } from "./personal-coding-state";
import { writeDockDragPayload } from "./top-dock";

const TICKET_REF_RE = /\bTCK-([A-Z0-9]{4,10})\b/gi;
const STREAM_PILL =
  "chat-stream-pill self-center my-2 py-0.5 px-2.5 rounded-pill border border-line-subtle bg-subpane text-ink-faint font-sans text-[11px] font-medium leading-[1.25] select-none";
const CHAPTER_KEYS: Record<TicketNarrativeStage, TranslationKey> = {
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
  if (!resolved.byID.size) return [];
  const [found, seen] = [[] as Ticket[], new Set<string>()];
  const push = (tk: Ticket | undefined) => {
    if (!tk || tk.trashedAt || seen.has(tk.id) || tk.id === excludeID) return;
    seen.add(tk.id);
    found.push(tk);
  };
  for (const c of entry.citations) if (c.source === "ticket") push(resolved.byID.get(c.id));
  for (const m of entry.body.matchAll(TICKET_REF_RE)) {
    const exact = resolved.byRef.get(m[0].toUpperCase());
    if (exact) push(exact);
    else {
      const code = m[1]?.toUpperCase();
      const prefix = code ? resolved.normalized.filter((i) => i.id.startsWith(code)) : [];
      if (prefix.length === 1) push(prefix[0]?.ticket);
    }
  }
  return found;
}

function autoMilestone(entry: Entry) {
  if (entry.kind !== "user-message" || entry.actor !== "user") return undefined;
  const text = entry.body.trim();
  if (text.startsWith("Plan this Ticket:")) return t("desktop.milestonePlanningStarted");
  if (/^Prepare the technical design for the (?:saved|confirmed) product specification/.test(text))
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

function reviewRequirements(shell: DesktopShellContextValue, entry: Entry) {
  const { store, assistantTicketID, board, windowState, setError, controllers, commands } = shell;
  const epic = store.epicProposals[entry.id];
  if (epic) {
    const ticketID = assistantTicketID();
    controllers.workspaceActions.openWorkspaceTab({
      id: `epic-proposal:${entry.id}`,
      view: "epic-proposal",
      label: epic.epic.title,
      proposalID: entry.id,
      ...(ticketID ? { ticketID } : {}),
    });
    return void windowState.setAgentOpen(false);
  }
  const existingID = assistantTicketID() ?? proposalTicketID(entry, board.ticketIndex().byID);
  if (existingID) return controllers.workspaceActions.selectTicket(existingID);
  const rawTicket = entry.payload["ticket"] as
    | { title?: unknown; description?: unknown }
    | undefined;
  const req = requirementContentInput.safeParse(entry.payload["requirement"]);
  if (
    !rawTicket ||
    typeof rawTicket.title !== "string" ||
    rawTicket.title.length > 200 ||
    typeof rawTicket.description !== "string" ||
    rawTicket.description.length > 10_000 ||
    !req.success
  )
    return;
  const trimmedDesc = rawTicket.description.trim();
  const formattedReq = formatRequirementMarkdown({
    ...req.data,
    summary: req.data.summary.trim() === trimmedDesc ? "" : req.data.summary,
  });
  const description = [trimmedDesc, formattedReq].filter(Boolean).join("\n\n");
  if (description.length > 10_000) return setError(t("desktop.proposalTooLongError"));
  commands.projectCommands.openTicketDraft({ id: entry.id, title: rawTicket.title, description });
}

function openCitation(
  shell: DesktopShellContextValue,
  c: {
    source: "ticket" | "epic" | "knowledge" | "code" | "attachment";
    id: string;
    commitSha?: string | undefined;
    path?: string | undefined;
  },
) {
  const { workspaceActions, knowledge, urlSync } = shell.controllers;
  if (c.source === "ticket") return workspaceActions.selectTicket(c.id);
  if (c.source === "epic") {
    workspaceActions.openBoard();
    return shell.planning.setSelectedEpicID(c.id);
  }
  if (c.source === "attachment")
    return void window.open(
      `/api/attachments/${encodeURIComponent(c.id)}`,
      "_blank",
      "noopener,noreferrer",
    );
  if (c.source === "code") {
    const repo = shell.browserRepository();
    const link =
      repo && c.commitSha && c.path ? repositoryLink(repo, c.commitSha, c.path) : undefined;
    if (link) window.open(link, "_blank", "noopener,noreferrer");
    return;
  }
  urlSync.selectKnowledgePage(c.id);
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
  const { board, derived, controllers, commands } = useDesktopShell();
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
        "relative min-w-0 shrink-0 grid gap-1.5 box-border w-fit max-w-[92%] self-start mt-2.5 first:mt-0 py-2 px-3 border border-line-subtle rounded-md bg-subpane text-ink text-left cursor-pointer transition-colors hover:border-line-accent hover:bg-row-hover animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none",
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
                "chat-thread-dot flex-none size-1.5 rounded-full",
                status().dot,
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
          <IconBox name="check" class="text-success [&_svg]:size-3" />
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

function PersonalCodingMessages(props: { c: PersonalCodingController; queuedCount: number }) {
  const { controllers } = useDesktopShell();
  const messages = () => props.c.view()?.messages ?? [];
  const pendingForm = () => props.c.view()?.pendingForm ?? null;
  const displayItems = createMemo(() => buildPersonalThreadItems(messages()));
  const wakingWithQueue = () => props.queuedCount > 0 && !props.c.isAvailable();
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
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line-subtle bg-success-soft px-3 py-1.5 text-xs text-[var(--color-success)]">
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
            <Switch>
              <Match when={item().kind === "message" ? item() : undefined}>
                {(entry) => {
                  const cur = () =>
                    entry() as Extract<ReturnType<typeof item>, { kind: "message" }>;
                  return (
                    <ChatMessageBubble
                      sender={cur().message.role}
                      text={cur().message.text}
                      copyScope={cur().message.id}
                      streaming={
                        props.c.isWorking() &&
                        cur().message.role === "assistant" &&
                        displayItems().at(-1)?.id === cur().id
                      }
                      grouped={cur().grouped}
                      groupedAssistantMargin="mt-1"
                      timestamp={cur().message.createdAt}
                    />
                  );
                }}
              </Match>
              <Match when={item().kind === "activity-group" ? item() : undefined}>
                {(group) => (
                  <div class="mt-1.5 w-full min-w-0">
                    <ChangeAgentActivityGroup
                      messages={
                        (group() as Extract<ReturnType<typeof item>, { kind: "activity-group" }>)
                          .messages
                      }
                      stopped={!props.c.isWorking()}
                    />
                  </div>
                )}
              </Match>
            </Switch>
          )}
        </For>
        <Show when={pendingForm()}>
          {(form) => {
            const base = () => ({ sessionId: form().sessionId, formID: form().id });
            return (
              <PersonalCodingFormCard
                form={form()}
                submitting={props.c.busyAction() === "replying"}
                onReply={(answer) =>
                  void props.c.submitForm((id) =>
                    replyPersonalCodingForm({ data: { id, input: { ...base(), answer } } }),
                  )
                }
                onCancel={(message) =>
                  void props.c.submitForm((id) =>
                    cancelPersonalCodingForm({
                      data: { id, input: { ...base(), ...(message ? { message } : {}) } },
                    }),
                  )
                }
              />
            );
          }}
        </Show>
        <Show when={statusKey()}>{(key) => <ChatWorkingBubble label={t(key())} />}</Show>
      </Show>
    </>
  );
}

function ReferencedTicketRow(props: {
  tickets: readonly Ticket[];
  reviewTicketID?: string | undefined;
}) {
  const { store, controllers } = useDesktopShell();
  return (
    <Show when={props.tickets.length > 0}>
      <section
        class="orchestrator-ticket-row flex flex-wrap items-center gap-1 w-full max-w-[92%] self-start mt-1"
        aria-label={t("desktop.referencedTicketsAria")}
      >
        <For each={props.tickets} keyed={(tk) => tk.id}>
          {(ticket) => {
            const stage = () => resolveOrchestratorTicketStage(ticket(), props.reviewTicketID);
            const refCode = () => ticketReference(ticket().id);
            return (
              <button
                type="button"
                class={[
                  "orchestrator-ticket-card orchestrator-ticket-chip is-compact relative inline-flex items-center gap-1.5 max-w-full min-w-0 py-1 px-2 border rounded-pill text-ink text-left cursor-pointer transition-colors hover:border-line-accent hover:bg-row-hover focus-visible:border-line-accent focus-visible:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-2",
                  store.selectedTicketID === ticket().id
                    ? "is-selected border-line-accent bg-row-hover"
                    : "border-line-subtle bg-subpane",
                ]}
                data-stage={stage().stage}
                draggable="true"
                title={t("desktop.ticketCardTitleTip", { ref: refCode(), title: ticket().title })}
                onDragStart={(e) =>
                  writeDockDragPayload(e, { kind: "ticket", ticketID: ticket().id })
                }
                onClick={() => controllers.workspaceActions.selectTicket(ticket().id)}
              >
                <span class={STAGE_DOT_CLASS} data-stage={stage().stage} aria-hidden="true" />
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
  );
}

/** Unified thread viewport for Orchestrator/Ticket and Personal Coding sessions. */
export function AssistantThread(props: { session: ChatSessionAdapter }) {
  const shell = useDesktopShell();
  const { conversationState, agentState, presentation, assistantContextLoading, assistantPending } =
    useDesktopAssistant();
  const {
    bootstrap,
    permissions,
    assistantTicketID,
    detail,
    board,
    windowState,
    controllers,
    commands,
  } = shell;

  const navigateActivity = () =>
    permissions.canDevelopProject()
      ? (
          message: Parameters<typeof commands.runtimeNavigation.openChatActivity>[0],
          kind: "file" | "diff",
        ) => void commands.runtimeNavigation.openChatActivity(message, kind)
      : undefined;
  const reviewTicketID = () => nextReviewTicketID(controllers.inboxState.nextInboxItem());

  const chaptered = createMemo(() => {
    const items = presentation.visibleConversation();
    const isTicket = Boolean(assistantTicketID());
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
      const prev = items[idx - 1];
      const grouped =
        !divider &&
        item.kind === "conversation" &&
        prev?.kind === "conversation" &&
        prev.entry.actor === item.entry.actor &&
        prev.entry.kind !== "question" &&
        item.entry.kind !== "question";
      return { item, divider, grouped, showRole };
    });
  });

  const threadWorking = () => {
    if (assistantPending() && !conversationState.provisional()) return true;
    const change = assistantTicketID() ? presentation.threadChange() : undefined;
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
    if (presentation.conversationMode() === "build")
      return !presentation.agentViewLoaded()
        ? t("desktop.loadingImplementation")
        : presentation.threadChange()
          ? buildAgentEmptyMessage(agentState.agent())
          : t("desktop.approveRequirementsToBuild");
    return t(assistantTicketID() ? "desktop.emptyTicketChat" : "desktop.emptyProjectChat");
  };

  return (
    <ChatScrollViewport {...props.session.viewport()}>
      <Show
        when={!props.session.coding()}
        fallback={
          <Show when={props.session.coding()}>
            {(c) => <PersonalCodingMessages c={c()} queuedCount={props.session.queuedCount()} />}
          </Show>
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
                <Switch>
                  <Match when={item().kind === "activity-group" ? item() : undefined}>
                    {(group) => (
                      <ChangeAgentActivityGroup
                        messages={
                          (group() as Extract<ReturnType<typeof item>, { kind: "activity-group" }>)
                            .messages
                        }
                        stopped={buildAgentActivityStopped(agentState.agent())}
                        onNavigate={navigateActivity()}
                      />
                    )}
                  </Match>
                  <Match when={item().kind === "change-agent" ? item() : undefined}>
                    {(agentMsg) => (
                      <ChangeAgentMessage
                        message={
                          (agentMsg() as Extract<ReturnType<typeof item>, { kind: "change-agent" }>)
                            .message
                        }
                        stopped={buildAgentActivityStopped(agentState.agent())}
                        onNavigate={navigateActivity()}
                      />
                    )}
                  </Match>
                  <Match when={convEntry()}>
                    {(entry) => {
                      const refs = createMemo(() =>
                        extractReferencedTickets(
                          entry(),
                          board.ticketList(),
                          assistantTicketID(),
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
                                  selectedOptionIds={presentation.selectedOptionIds(entry().id)}
                                  requirementCurrent={
                                    presentation.latestRevision()?.id ===
                                    entry().requirementRevisionId
                                  }
                                  requirementApproved={Boolean(
                                    detail()?.documentRevisions.find(
                                      (r) =>
                                        (r.kind === "requirement" ||
                                          r.id === r.requirementRevisionId) &&
                                        r.id === entry().requirementRevisionId,
                                    )?.approvedAt,
                                  )}
                                  requirementVisible={
                                    windowState.workspaceView() === "ticket" &&
                                    Boolean(assistantTicketID())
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
                                  onReviewRequirements={() => reviewRequirements(shell, entry())}
                                  onCitation={(c) => openCitation(shell, c)}
                                />
                                <ReferencedTicketRow
                                  tickets={refs()}
                                  reviewTicketID={reviewTicketID()}
                                />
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
                  </Match>
                </Switch>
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
            !presentation.visibleConversation().length &&
            !conversationState.provisionalUserMessages().length &&
            !assistantPending() &&
            !["failed", "stopped"].includes(conversationState.current()?.turn?.state ?? "")
          }
        >
          <Show
            when={!assistantContextLoading()}
            fallback={
              <div class="agent-empty compact flex-1 flex! flex-col! items-center! justify-center! gap-2 py-5 px-4 text-center opacity-0 animate-[window-in_120ms_150ms_forwards] motion-reduce:animate-none motion-reduce:opacity-100">
                <p class="text-shimmer m-0 text-xs font-medium">
                  {t("desktop.loadingConversation")}
                </p>
              </div>
            }
          >
            <Show
              when={!assistantTicketID() && !props.session.isBuild()}
              fallback={<ChatEmptyState icon="ticket" body={emptyMessage()} />}
            >
              <ProjectAssistantWelcome />
            </Show>
          </Show>
        </Show>
      </Show>
    </ChatScrollViewport>
  );
}
