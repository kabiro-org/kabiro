import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import { z } from "zod";
import type { ConversationEntry, InterviewAnswer, InterviewQuestion } from "#domain/conversation";
import { requirementContentInput } from "#domain/requirement";
import { formatPlural, t } from "../../app/i18n/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import { markdownHTML } from "../../planning/editor/client";
import type { AgentMessage } from "../agent/contracts";
import {
  activeActivity,
  activityGroupState,
  activityGroupSummary,
  activityStatus,
} from "./conversation-activity";
import {
  ASSISTANT_BUBBLE_BASE,
  BUBBLE_TIME_CLASS,
  ConversationMessageBubble,
  formatChatClock,
  InlineCodeText,
  MARKDOWN_BODY_CLASS,
  MessageCopy,
  USER_BUBBLE_BASE,
  USER_BUBBLE_SURFACE,
  USER_MARKDOWN_BODY_CLASS,
} from "./conversation-message-parts";
import {
  diffSpecProposals,
  type SpecProposalDiff,
  type SpecProposalSnapshot,
} from "./conversation-proposal-diff";
import { ConversationQuestionCard, conversationQuestion } from "./conversation-questions";

export { conversationQuestion, MARKDOWN_BODY_CLASS };

type AgentActivity = NonNullable<AgentMessage["activity"]>;

const ACTIVITY_NOTE_CLASS =
  "activity-truncation mt-2 mb-0 mx-0 text-ink-muted text-xs leading-[var(--leading-body)]";
const ACTIVITY_PRE_CLASS =
  "max-h-60 overflow-auto text-ink font-mono text-sm leading-[var(--leading-body)] whitespace-pre-wrap [overflow-wrap:anywhere]";
const ACTIVITY_NAV_BUTTON_CLASS =
  "quiet-button p-1 border-transparent rounded-xs bg-transparent shadow-none text-xs translate-none hover:not-disabled:bg-accent max-[760px]:min-h-11 pointer-coarse:min-h-11";

function activityIndicatorClass(status: string | undefined): string {
  if (status === "completed") return "bg-success shadow-[var(--shadow-success-ring)]";
  if (status === "running" || status === "streaming") {
    return "bg-river-deep shadow-[var(--shadow-accent-ring)] animate-[activity-pulse_var(--duration-activity)_var(--ease-standard)_infinite] motion-reduce:animate-none";
  }
  if (status === "error") return "bg-danger";
  return "bg-ink-faint";
}

function activityStatusLabel(
  status: string | undefined,
  activityState: AgentActivity["status"],
): string {
  if (status === "interrupted") return t("common.chatActivityInterrupted");
  if (activityState === "completed") return t("common.done");
  if (activityState === "error") return t("common.chatActivityFailed");
  if (activityState === "pending") return t("common.chatActivityQueued");
  return t("common.chatActivityRunning");
}

function messageBubbleClass(role: AgentMessage["role"]): string {
  if (role === "user") return `${USER_BUBBLE_BASE} mt-2.5`;
  if (role === "tool") {
    return "agent-message tool group/msg relative min-w-0 shrink-0 max-w-full py-0.5 px-0 border-0 text-ink-muted bg-transparent animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";
  }
  return `${ASSISTANT_BUBBLE_BASE} mt-2.5`;
}

function ActivityCollapsibleCard(props: {
  message: AgentMessage;
  activity: AgentActivity;
  stopped?: boolean | undefined;
  onActivityToggle?: ((open: boolean) => void) | undefined;
  onNavigate?: ((message: AgentMessage, kind: "file" | "diff") => void) | undefined;
}) {
  const status = () => activityStatus(props.message, props.stopped);
  return (
    <Collapsible
      class={`agent-activity group/activity ${status()} shrink-0 min-w-0 rounded-xs bg-transparent`}
      onOpenChange={(open) => props.onActivityToggle?.(open)}
    >
      <CollapsibleTrigger
        class={`agent-activity-heading grid w-full grid-cols-[12px_minmax(0,1fr)_auto] items-center gap-1.5 min-h-6 max-[760px]:min-h-10 pointer-coarse:min-h-10 py-0.5 px-1.5 rounded-xs cursor-pointer leading-[1.25] hover:bg-card-hover/60 [&>svg]:size-3 [&>svg]:text-ink-faint [&>svg]:-rotate-90 group-data-[open]/activity:[&>svg]:rotate-0 focus-visible:outline-2 focus-visible:outline-river-deep focus-visible:outline-offset-1 ${
          status() === "error" ? "bg-danger-surface" : ""
        }`}
      >
        <Icon name="chevron" />
        <span class="activity-name sr-only">{props.activity.name}</span>
        <span
          class="activity-command min-w-0 overflow-hidden text-ink-muted font-mono text-[11.5px] leading-[1.3] text-ellipsis whitespace-nowrap"
          title={props.message.text}
        >
          {props.message.text}
        </span>
        <span class="activity-status inline-flex items-center gap-1 text-ink-faint font-sans text-[11px] leading-[1.2] whitespace-nowrap">
          <span
            class={`activity-indicator size-[6px] flex-none rounded-full ${activityIndicatorClass(status())}`}
            aria-hidden="true"
          />
          {activityStatusLabel(status(), props.activity.status)}
        </span>
      </CollapsibleTrigger>
      <CollapsiblePanel class="agent-activity-content mt-0.5 mb-1 ml-3 py-1.5 px-2.5 rounded-xs border border-line-subtle bg-code/80">
        <Show when={status() === "interrupted"}>
          <p class={ACTIVITY_NOTE_CLASS} role="note">
            {t("common.chatActivityInterruptedNote")}
          </p>
        </Show>
        <Show when={props.activity.navigation && props.onNavigate}>
          <div class="agent-activity-navigation flex flex-wrap gap-y-1 gap-x-3 mb-1.5">
            <button
              type="button"
              class={ACTIVITY_NAV_BUTTON_CLASS}
              onClick={() => props.onNavigate?.(props.message, "file")}
            >
              {t("common.chatOpenFileInIde")}
            </button>
            <Show when={props.activity.navigation?.diff}>
              <button
                type="button"
                class={ACTIVITY_NAV_BUTTON_CLASS}
                onClick={() => props.onNavigate?.(props.message, "diff")}
              >
                {t("common.chatOpenRecordedDiff")}
              </button>
            </Show>
          </div>
        </Show>
        <pre class={`activity-command-full m-0 ${ACTIVITY_PRE_CLASS}`} tabindex="0">
          {props.message.text}
        </pre>
        <Show when={props.activity.detail}>
          {(detail) => (
            <pre class={`activity-output mt-1.5 mb-0 mx-0 ${ACTIVITY_PRE_CLASS}`} tabindex="0">
              {detail()}
            </pre>
          )}
        </Show>
        <Show when={props.activity.truncated}>
          <p class={ACTIVITY_NOTE_CLASS} role="note">
            {t("common.chatActivityTruncatedNote")}
          </p>
        </Show>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function MessageBubbleBody(props: {
  bodyClass: string;
  text: string;
  truncated?: boolean | undefined;
  clock: string;
}) {
  const text = createMemo(() => props.text);
  const html = createMemo(() => markdownHTML(text()));
  return (
    <>
      <div class={props.bodyClass} innerHTML={html()} />
      <Show when={props.truncated}>
        <p class={ACTIVITY_NOTE_CLASS}>{t("common.chatShortenedMessagePreview")}</p>
      </Show>
      <Show when={props.clock}>{(time) => <time class={BUBBLE_TIME_CLASS}>{time()}</time>}</Show>
    </>
  );
}

export function ChangeAgentMessage(props: {
  message: AgentMessage;
  stopped?: boolean;
  onActivityToggle?: (open: boolean) => void;
  onNavigate?: ((message: AgentMessage, kind: "file" | "diff") => void) | undefined;
}) {
  const clock = () => {
    const raw = props.message.at;
    if (!raw) return "";
    const ms = raw < 10_000_000_000 ? raw * 1_000 : raw;
    return formatChatClock(new Date(ms).toISOString());
  };
  return (
    <Show
      when={props.message.activity}
      fallback={
        <article
          class={messageBubbleClass(props.message.role)}
          id={`coding-message-${props.message.id}`}
          tabindex="-1"
          title={clock() || undefined}
        >
          <small class="sr-only">
            {props.message.role === "user"
              ? t("common.chatActorYou")
              : t("common.chatActorAssistant")}
          </small>
          <Show
            when={props.message.role === "user"}
            fallback={
              <MessageBubbleBody
                bodyClass={MARKDOWN_BODY_CLASS}
                text={props.message.text}
                truncated={props.message.truncated}
                clock={props.message.role !== "tool" ? clock() : ""}
              />
            }
          >
            <div class={USER_BUBBLE_SURFACE}>
              <MessageBubbleBody
                bodyClass={USER_MARKDOWN_BODY_CLASS}
                text={props.message.text}
                truncated={props.message.truncated}
                clock={clock()}
              />
            </div>
          </Show>
          <Show when={props.message.role !== "tool"}>
            <MessageCopy
              text={props.message.text}
              scope={props.message.id}
              user={props.message.role === "user"}
            />
          </Show>
        </article>
      }
    >
      {(activity) => (
        <ActivityCollapsibleCard
          message={props.message}
          activity={activity()}
          stopped={props.stopped}
          onActivityToggle={props.onActivityToggle}
          onNavigate={props.onNavigate}
        />
      )}
    </Show>
  );
}

const COLLAPSIBLE_ERROR_TOOLS = new Set(["glob", "grep", "read", "list", "search"]);

function isGroupedActivityHidden(
  message: AgentMessage,
  total: number,
  expanded: boolean,
  stopped: boolean | undefined,
  opened: ReadonlySet<string>,
): boolean {
  const toolName = message.activity?.name?.toLowerCase() ?? "";
  const keepErroredVisible =
    message.activity?.status === "error" && !COLLAPSIBLE_ERROR_TOOLS.has(toolName);
  return (
    total > 1 &&
    !expanded &&
    !activeActivity(message, stopped) &&
    activityStatus(message, stopped) !== "interrupted" &&
    !keepErroredVisible &&
    !opened.has(message.id)
  );
}

export function ChangeAgentActivityGroup(props: {
  messages: AgentMessage[];
  stopped?: boolean;
  onNavigate?: ((message: AgentMessage, kind: "file" | "diff") => void) | undefined;
}) {
  const [expanded, setExpanded] = createSignal(false);
  const [opened, setOpened] = createSignal<ReadonlySet<string>>(new Set());
  const contentID = () =>
    `activity-group-${props.messages[0]?.id.replaceAll(/[^a-zA-Z0-9_-]/g, "-")}`;
  return (
    <fieldset
      class="agent-activity-group min-w-0 m-0 p-0 border-0"
      aria-label={t("common.chatGroupedActivityAria")}
    >
      <Show when={props.messages.length > 1}>
        <button
          type="button"
          class="activity-group-toggle grid grid-cols-[12px_minmax(0,1fr)_auto] items-center gap-1.5 w-full min-h-6 max-[760px]:min-h-10 pointer-coarse:min-h-10 py-0.5 px-1.5 border-0 rounded-xs text-ink-faint bg-transparent text-left font-[inherit] text-[11.5px] cursor-pointer transition-[background-color,color] duration-[var(--duration-fast)] ease-standard hover:bg-card-hover/60 hover:text-ink-muted focus-visible:outline-2 focus-visible:outline-river-deep focus-visible:outline-offset-1 [&>svg]:flex-none [&>svg]:size-3 [&>svg]:-rotate-90 aria-expanded:[&>svg]:rotate-0"
          aria-expanded={expanded() ? "true" : "false"}
          aria-controls={contentID()}
          onClick={() => setExpanded((value) => !value)}
        >
          <Icon name="chevron" />
          <span
            class="activity-group-summary min-w-0 overflow-hidden text-ellipsis whitespace-nowrap"
            title={activityGroupSummary(props.messages)}
          >
            {activityGroupSummary(props.messages)}
          </span>
          <span class="activity-group-state shrink-0 ms-auto text-[11px]">
            {activityGroupState(props.messages, props.stopped)}
          </span>
        </button>
      </Show>
      <div id={contentID()} class="activity-group-calls [&>[hidden]]:hidden">
        <For each={props.messages} keyed={(message) => message.id}>
          {(message) => (
            <div
              hidden={isGroupedActivityHidden(
                message(),
                props.messages.length,
                expanded(),
                props.stopped,
                opened(),
              )}
            >
              <ChangeAgentMessage
                message={message()}
                stopped={props.stopped ?? false}
                onNavigate={props.onNavigate}
                onActivityToggle={(open) =>
                  setOpened((previous) => {
                    const next = new Set(previous);
                    if (open) next.add(message().id);
                    else next.delete(message().id);
                    return next;
                  })
                }
              />
            </div>
          )}
        </For>
      </div>
    </fieldset>
  );
}

export function ConversationEntryCard(props: {
  entry: ConversationEntry;
  grouped?: boolean | undefined;
  answered: boolean;
  answerSummary: string | undefined;
  requirementApproved: boolean;
  requirementCurrent: boolean;
  previousRequirement?: SpecProposalSnapshot | undefined;
  canAnswer: boolean;
  pending: boolean;
  initialAnswer: InterviewAnswer | undefined;
  answerStorageKey: string;
  onAnswer(event: SubmitEvent, question: InterviewQuestion): void;
  onQuickAnswer?:
    | ((
        question: InterviewQuestion,
        answer: { selectedOptionIds: string[]; customText: string },
      ) => void)
    | undefined;
  onRequestCustomReply?:
    | ((question: InterviewQuestion, selectedOptionIds: string[]) => void)
    | undefined;
  onResume(): void;
  requirementVisible: boolean;
  createdTicketId?: string | undefined;
  onReviewRequirements(): void;
  onCitation(citation: ConversationEntry["citations"][number]): void;
}) {
  const question = createMemo(() =>
    props.entry.kind === "question" ? conversationQuestion(props.entry) : undefined,
  );
  return (
    <Switch
      fallback={
        <ConversationMessageBubble
          entry={props.entry}
          grouped={props.grouped}
          onCitation={props.onCitation}
        />
      }
    >
      <Match when={question()}>
        {(currentQuestion) => (
          <ConversationQuestionCard
            entry={props.entry}
            question={currentQuestion()}
            answered={props.answered}
            answerSummary={props.answerSummary}
            canAnswer={props.canAnswer}
            pending={props.pending}
            initialAnswer={props.initialAnswer}
            answerStorageKey={props.answerStorageKey}
            onAnswer={props.onAnswer}
            onQuickAnswer={props.onQuickAnswer}
            onRequestCustomReply={props.onRequestCustomReply}
            onResume={props.onResume}
            onCitation={props.onCitation}
          />
        )}
      </Match>
      <Match when={props.entry.kind === "requirement"}>
        <ConversationProposalCard
          entry={props.entry}
          grouped={props.grouped}
          requirementApproved={props.requirementApproved}
          requirementCurrent={props.requirementCurrent}
          previousRequirement={props.previousRequirement}
          pending={props.pending}
          requirementVisible={props.requirementVisible}
          createdTicketId={props.createdTicketId}
          onReviewRequirements={props.onReviewRequirements}
        />
      </Match>
    </Switch>
  );
}

const proposalTicketSchema = z.object({
  title: z.string().trim().min(1),
  description: z.string().optional(),
});

const proposalEpicSchema = z.object({
  epic: z.object({
    title: z.string().trim().min(1),
    description: z.string().default(""),
  }),
  members: z
    .array(
      z.object({
        title: z.string().trim().min(1),
      }),
    )
    .default([]),
});

interface ProposalCardPreview {
  readonly kind: "spec" | "epic";
  readonly badge: string;
  readonly title: string;
  readonly summary: string;
  readonly checklistLabel: string;
  readonly checklistItems: readonly string[];
  readonly memberCount?: number | undefined;
  readonly showBodyNote: boolean;
}

function parseProposalCardPreview(entry: ConversationEntry): ProposalCardPreview | undefined {
  const epicParsed = proposalEpicSchema.safeParse(entry.payload["epicProposal"]);
  if (epicParsed.success) {
    const { epic, members } = epicParsed.data;
    const summary = epic.description.trim();
    const body = entry.body.trim();
    return {
      kind: "epic",
      badge: t("common.chatEpicProposal"),
      title: epic.title,
      summary: summary || body,
      checklistLabel: t("common.chatProposedTickets"),
      checklistItems: members.map((member) => member.title),
      memberCount: members.length,
      showBodyNote: Boolean(body && summary && body !== summary),
    };
  }
  const requirementParsed = requirementContentInput.safeParse(entry.payload["requirement"]);
  if (requirementParsed.success) {
    const ticketParsed = proposalTicketSchema.safeParse(entry.payload["ticket"]);
    const summary = requirementParsed.data.summary.trim();
    const body = entry.body.trim();
    return {
      kind: "spec",
      badge: t("common.chatSpecProposal"),
      title: ticketParsed.success ? ticketParsed.data.title : t("common.chatProposedSpecification"),
      summary,
      checklistLabel: t("common.chatAcceptanceCriteria"),
      checklistItems: requirementParsed.data.acceptanceCriteria,
      showBodyNote: Boolean(body && body !== summary),
    };
  }
  return undefined;
}

const DIFF_LINE_BASE_CLASS =
  "spec-diff-line flex items-start gap-1.5 m-0 py-1 px-2 rounded-xs text-xs leading-[1.45]";
const DIFF_REMOVED_CLASS =
  "bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] text-ink-muted line-through";
const DIFF_ADDED_CLASS = "bg-[color-mix(in_srgb,var(--color-success)_11%,transparent)] text-ink";

function DiffChangeBlock(props: { change: { readonly before: string; readonly after: string } }) {
  return (
    <div class="spec-diff-block grid gap-1 m-0 p-0 list-none">
      <p class={`${DIFF_LINE_BASE_CLASS} is-removed ${DIFF_REMOVED_CLASS}`}>
        − {props.change.before}
      </p>
      <p class={`${DIFF_LINE_BASE_CLASS} is-added ${DIFF_ADDED_CLASS}`}>+ {props.change.after}</p>
    </div>
  );
}

function ProposalDiffSection(props: { diff: SpecProposalDiff }) {
  return (
    <section class="spec-proposal-diff grid gap-2" aria-label={t("common.chatSpecChangesAria")}>
      <Show when={props.diff.titleChange}>{(change) => <DiffChangeBlock change={change()} />}</Show>
      <Show when={props.diff.summaryChange}>
        {(change) => <DiffChangeBlock change={change()} />}
      </Show>
      <Show when={props.diff.criteria.length > 0}>
        <ul class="spec-diff-criteria grid gap-1 m-0 p-0 list-none">
          <For each={props.diff.criteria}>
            {(line) => (
              <li
                class={`${DIFF_LINE_BASE_CLASS} is-${line.kind} ${
                  line.kind === "added"
                    ? DIFF_ADDED_CLASS
                    : line.kind === "removed"
                      ? DIFF_REMOVED_CLASS
                      : "text-ink-muted"
                }`}
              >
                <span class="spec-diff-sign flex-none font-mono font-semibold" aria-hidden="true">
                  {line.kind === "added" ? "+" : line.kind === "removed" ? "−" : "·"}
                </span>
                <span>
                  <InlineCodeText text={line.text} />
                </span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}

function ProposalSummaryBody(props: {
  card: ProposalCardPreview;
  visibleCriteria: readonly string[];
  remainingCriteria: number;
}) {
  return (
    <>
      <Show when={props.card.summary}>
        {(summary) => (
          <p class="spec-proposal-summary m-0 text-ink-muted text-sm leading-[1.55] [overflow-wrap:anywhere] line-clamp-2">
            <InlineCodeText text={summary()} />
          </p>
        )}
      </Show>
      <Show when={props.visibleCriteria.length > 0}>
        <ul class="spec-proposal-checklist grid gap-1.5 m-0 p-0 list-none text-ink text-sm leading-[1.45]">
          <For each={props.visibleCriteria}>
            {(criterion) => (
              <li class="spec-proposal-checklist-item grid grid-cols-[auto_minmax(0,1fr)] items-start gap-2">
                <span
                  class="spec-proposal-checkbox size-[13px] mt-1 border-[1.5px] border-line-strong rounded-[3.5px] bg-input"
                  aria-hidden="true"
                />
                <span class="spec-proposal-criterion-text line-clamp-1 text-xs text-ink-soft">
                  <InlineCodeText text={criterion} />
                </span>
              </li>
            )}
          </For>
          <Show when={props.remainingCriteria > 0}>
            <li class="spec-proposal-more pl-5 text-ink-faint font-mono text-xs font-medium leading-[1.3]">
              {props.remainingCriteria === 1
                ? t("common.chatMoreCriteriaOne")
                : t("common.chatMoreCriteria", { count: props.remainingCriteria })}
            </li>
          </Show>
        </ul>
      </Show>
    </>
  );
}

function ConversationProposalCard(props: {
  entry: ConversationEntry;
  grouped?: boolean | undefined;
  requirementApproved: boolean;
  requirementCurrent: boolean;
  previousRequirement?: SpecProposalSnapshot | undefined;
  pending: boolean;
  requirementVisible: boolean;
  createdTicketId?: string | undefined;
  onReviewRequirements(): void;
}) {
  const entry = () => props.entry;
  const preview = createMemo(() => parseProposalCardPreview(entry()));
  const isEpic = () => Boolean(entry().payload["epicProposal"]);
  const actionLabel = () => {
    if (isEpic()) return t("common.chatReviewEpic");
    if (props.createdTicketId || entry().payload["ticketId"]) return t("common.chatOpenSpec");
    return t("common.chatReviewCreateTicket");
  };
  const visibleCriteria = () => preview()?.checklistItems.slice(0, 2) ?? [];
  const remainingCriteria = () => {
    const current = preview();
    return current ? Math.max(0, current.checklistItems.length - visibleCriteria().length) : 0;
  };
  const [showDiff, setShowDiff] = createSignal(true);
  const proposalDiff = createMemo(() => {
    const current = preview();
    if (!current || isEpic()) return undefined;
    return diffSpecProposals(props.previousRequirement, {
      title: current.title,
      summary: current.summary,
      acceptanceCriteria: current.checklistItems,
    });
  });

  const clock = () => formatChatClock(entry().createdAt);
  const bodyText = createMemo(() => entry().body);
  const bodyHTML = createMemo(() => markdownHTML(bodyText()));

  return (
    <>
      <Show when={preview()?.showBodyNote}>
        <article
          class={`${ASSISTANT_BUBBLE_BASE}${props.grouped ? " is-grouped mt-0.5" : " mt-2.5"}`}
          tabindex="-1"
          title={clock() || undefined}
        >
          <div class={`spec-proposal-commentary ${MARKDOWN_BODY_CLASS}`} innerHTML={bodyHTML()} />
        </article>
      </Show>

      <article
        class={`agent-message assistant conversation-requirement spec-proposal-card group/msg relative min-w-0 shrink-0 grid gap-2 box-border w-[90%] max-w-[90%] self-start first:mt-0 py-2.5 px-3 border border-[color-mix(in_srgb,var(--line-subtle)_90%,var(--glass-border))] rounded-[14px_14px_14px_4px] bg-[color-mix(in_srgb,var(--material-card)_86%,transparent)] text-ink transition-[border-color] duration-[var(--duration-fast)] ease-standard hover:border-line-default animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none${
          isEpic() ? " is-epic" : ""
        }${props.grouped || preview()?.showBodyNote ? " is-grouped mt-1" : " mt-2.5"}`}
        id={`conversation-entry-${entry().id}`}
        tabindex="-1"
        title={clock() || undefined}
      >
        <MessageCopy text={entry().body} scope={entry().id} />

        <header class="spec-proposal-top flex flex-wrap items-center gap-y-0.5 gap-x-2">
          <span
            class="spec-proposal-badge inline-flex items-center gap-1 text-river-deep font-sans text-[11px] font-medium leading-[1.2] whitespace-nowrap [&>svg]:size-3 [&>svg]:flex-none"
            data-kind={isEpic() ? "epic" : "spec"}
          >
            <Icon name={isEpic() ? "epic" : "ticket"} />
            <span>
              {preview()?.badge ??
                (isEpic() ? t("common.chatEpicProposal") : t("common.chatSpecProposal"))}
            </span>
          </span>
          <Show when={proposalDiff()?.hasDiff ? proposalDiff() : undefined}>
            {(diff) => (
              <button
                type="button"
                class="spec-proposal-diff-toggle inline-flex items-center gap-1 ms-auto py-0.5 px-2 min-h-0 border border-line-subtle rounded-pill bg-chrome/60 text-ink-soft font-mono text-[10.5px] font-medium leading-[1.3] cursor-pointer aria-pressed:border-line-accent aria-pressed:bg-accent aria-pressed:text-river-deep"
                aria-pressed={showDiff() ? "true" : "false"}
                onClick={() => setShowDiff((open) => !open)}
              >
                {showDiff() ? t("common.chatDiff") : t("common.chatViewDiff")}
                <Show when={diff().addedCount > 0}>
                  <span class="is-added text-success">+{diff().addedCount}</span>
                </Show>
                <Show when={diff().removedCount > 0}>
                  <span class="is-removed text-danger">-{diff().removedCount}</span>
                </Show>
              </button>
            )}
          </Show>
          <Show when={preview()?.memberCount}>
            {(count) => (
              <span class="spec-proposal-count text-ink-faint font-sans text-[11px] font-medium leading-[1.3] whitespace-nowrap">
                ·{" "}
                {formatPlural(count(), {
                  one: "common.ticketCountOne",
                  other: "common.ticketCountOther",
                })}
              </span>
            )}
          </Show>
          <Show when={preview()?.title}>
            {(title) => (
              <h3 class="spec-proposal-title flex-[1_1_100%] mt-0.5 mb-0 mx-0 text-ink font-sans text-sm font-semibold leading-[1.35] [overflow-wrap:anywhere]">
                {title()}
              </h3>
            )}
          </Show>
        </header>

        <Show
          when={preview()}
          fallback={<div class={MARKDOWN_BODY_CLASS} innerHTML={bodyHTML()} />}
        >
          {(card) => (
            <Show
              when={proposalDiff()?.hasDiff && showDiff() ? proposalDiff() : undefined}
              fallback={
                <ProposalSummaryBody
                  card={card()}
                  visibleCriteria={visibleCriteria()}
                  remainingCriteria={remainingCriteria()}
                />
              }
            >
              {(diff) => <ProposalDiffSection diff={diff()} />}
            </Show>
          )}
        </Show>

        <footer class="spec-proposal-footer flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-line-subtle/80">
          <div class="spec-proposal-meta flex flex-wrap items-center gap-2">
            <Show when={props.requirementApproved}>
              <span class="approved justify-self-start inline-flex items-center py-0.5 px-2 rounded-pill text-success bg-success-soft font-sans text-[11px] font-semibold leading-[1.3]">
                {t("common.chatApproved")}
              </span>
            </Show>
            <Show when={entry().requirementRevisionId && !props.requirementCurrent}>
              <small class="spec-proposal-superseded text-ink-faint font-sans text-[11px] font-medium leading-[1.3] tracking-normal normal-case">
                {t("common.chatSupersededRevision")}
              </small>
            </Show>
            <Show when={clock()}>
              {(time) => (
                <time class="font-sans text-[10px] tabular-nums text-ink-faint/80">{time()}</time>
              )}
            </Show>
          </div>
          <Show when={isEpic() || !props.requirementVisible}>
            <button
              type="button"
              class="spec-proposal-cta inline-flex items-center gap-1 py-1 px-2.5 border border-line-accent rounded-pill bg-accent text-river-deep font-sans text-xs font-semibold leading-[1.3] cursor-pointer transition-[background-color,color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-river-deep hover:not-disabled:text-ink-inverse max-[760px]:min-h-10 pointer-coarse:min-h-10"
              disabled={props.pending}
              onClick={props.onReviewRequirements}
            >
              <span>{actionLabel()}</span>
              <span aria-hidden="true">→</span>
            </button>
          </Show>
        </footer>
      </article>
    </>
  );
}
