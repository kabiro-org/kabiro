import { createMemo, createSignal, For, Match, Show, Switch, untrack } from "solid-js";
import { z } from "zod";
import {
  type ConversationEntry,
  type InterviewQuestion,
  interviewAnswerInput,
  interviewQuestionInput,
} from "#domain/conversation";
import { requirementContentInput } from "#domain/requirement";
import { formatPlural, t } from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Icon } from "../../app/ui/icon";
import { markdownHTML } from "../../planning/editor/client";
import type { AgentMessage } from "../agent/contracts";
import {
  activeActivity,
  activityGroupState,
  activityGroupSummary,
  activityStatus,
  interviewOptions,
} from "./client";
import {
  ASSISTANT_BUBBLE_BASE,
  BUBBLE_TIME_CLASS,
  ChatMessageBubble,
  ConversationMessageBubble,
  conversationCitationRefs,
  delegateCitationClick,
  formatChatClock,
  InlineCodeText,
  MARKDOWN_BODY_CLASS,
  MessageCopy,
  USER_BUBBLE_BASE,
  USER_BUBBLE_SURFACE,
} from "./conversation-message-parts";

type AgentActivity = NonNullable<AgentMessage["activity"]>;

const ACTIVITY_NOTE_CLASS =
  "activity-truncation mt-2 mb-0 mx-0 text-ink-muted text-xs leading-[var(--leading-body)]";
const ACTIVITY_PRE_CLASS =
  "max-h-60 overflow-auto text-ink font-mono text-sm leading-[var(--leading-body)] whitespace-pre-wrap [overflow-wrap:anywhere]";
const ACTIVITY_NAV_BUTTON_CLASS =
  "quiet-button p-1 border-transparent rounded-xs bg-transparent shadow-none text-xs translate-none hover:not-disabled:bg-accent max-[760px]:min-h-11 pointer-coarse:min-h-11";
const INTERVIEW_OPTIONS_CLASS =
  "interview-options grid min-w-0 -mx-3 mt-1 mb-0 p-0 border-0 border-t border-line-subtle/80 divide-y divide-line-subtle/75 gap-0 [&>label]:grid [&>label]:grid-cols-[auto_minmax(0,1fr)] [&>label]:items-start [&>label]:gap-2 [&>label]:py-2 [&>label]:px-3 [&>label]:border-0 [&>label]:rounded-none [&>label]:bg-transparent [&>label]:cursor-pointer [&>label]:transition-colors [&>label]:duration-[var(--duration-fast)] [&>label:hover]:bg-river-soft/45 [&>label]:font-[inherit] [&>label]:tracking-normal [&>label]:normal-case max-[760px]:[&>label]:min-w-11 max-[760px]:[&>label]:min-h-11 pointer-coarse:[&>label]:min-w-11 pointer-coarse:[&>label]:min-h-11 [&_input]:size-[0.9rem] [&_input]:mt-0.5 [&_input]:mb-0 [&_input]:mx-0 [&_input]:p-0 [&_input]:accent-river-deep [&>label>span]:grid [&>label>span]:gap-0.5 [&>label>span]:text-sm [&_strong]:text-sm [&_strong]:font-medium [&_small]:text-ink-muted [&_small]:font-sans [&_small]:text-xs [&_small]:font-normal [&_small]:leading-[1.4] [&_small]:tracking-normal [&_small]:normal-case";
const COLLAPSIBLE_ERROR_TOOLS = new Set(["glob", "grep", "read", "list", "search"]);

const activityIndicatorClass = (status: string | undefined) =>
  status === "completed"
    ? "bg-success shadow-[var(--shadow-success-ring)]"
    : status === "running" || status === "streaming"
      ? "bg-river-deep shadow-[var(--shadow-accent-ring)] animate-[activity-pulse_var(--duration-activity)_var(--ease-standard)_infinite] motion-reduce:animate-none"
      : status === "error"
        ? "bg-danger"
        : "bg-ink-faint";

const activityStatusLabel = (status: string | undefined, state: AgentActivity["status"]) =>
  t(
    status === "interrupted"
      ? "common.chatActivityInterrupted"
      : state === "completed"
        ? "common.done"
        : state === "error"
          ? "common.chatActivityFailed"
          : state === "pending"
            ? "common.chatActivityQueued"
            : "common.chatActivityRunning",
  );

export function conversationQuestion(entry: ConversationEntry): InterviewQuestion | undefined {
  const parsed = interviewQuestionInput.safeParse(entry.payload["question"]);
  return parsed.success ? parsed.data : undefined;
}

export function ChangeAgentMessage(props: {
  message: AgentMessage;
  stopped?: boolean;
  onActivityToggle?: (open: boolean) => void;
  onNavigate?: ((message: AgentMessage, kind: "file" | "diff") => void) | undefined;
}) {
  return (
    <Show
      when={props.message.activity}
      fallback={
        <ChatMessageBubble
          sender={props.message.role}
          text={props.message.text}
          id={`coding-message-${props.message.id}`}
          copyScope={props.message.id}
          timestamp={props.message.at}
          showTime={props.message.role !== "tool"}
          truncated={props.message.truncated}
          actorLabel={t(
            props.message.role === "user" ? "common.chatActorYou" : "common.chatActorAssistant",
          )}
        />
      }
    >
      {(activity) => {
        const status = () => activityStatus(props.message, props.stopped);
        return (
          <Collapsible
            class={`agent-activity group/activity ${status()} shrink-0 min-w-0 rounded-xs bg-transparent`}
            onOpenChange={(open) => props.onActivityToggle?.(open)}
          >
            <CollapsibleTrigger
              class={`agent-activity-heading grid w-full grid-cols-[12px_minmax(0,1fr)_auto] items-center gap-1.5 min-h-6 max-[760px]:min-h-10 pointer-coarse:min-h-10 py-0.5 px-1.5 rounded-xs cursor-pointer leading-[1.25] hover:bg-card-hover/60 [&>svg]:size-3 [&>svg]:text-ink-faint [&>svg]:-rotate-90 group-data-[open]/activity:[&>svg]:rotate-0 focus-visible:outline-2 focus-visible:outline-river-deep focus-visible:outline-offset-1 ${status() === "error" ? "bg-danger-surface" : ""}`}
            >
              <Icon name="chevron" />
              <span class="activity-name sr-only">{activity().name}</span>
              <span
                class="activity-command min-w-0 overflow-hidden text-ink-muted font-mono text-[11.5px] leading-[1.3] text-ellipsis whitespace-nowrap"
                title={props.message.text}
              >
                {props.message.text}
              </span>
              <span class="activity-status inline-flex items-center gap-1 text-ink-faint font-sans text-[11px] leading-[1.2] whitespace-nowrap">
                <span
                  class={[
                    "activity-indicator size-[6px] flex-none rounded-full",
                    activityIndicatorClass(status()),
                  ]}
                  aria-hidden="true"
                />
                {activityStatusLabel(status(), activity().status)}
              </span>
            </CollapsibleTrigger>
            <CollapsiblePanel class="agent-activity-content mt-0.5 mb-1 ml-3 py-1.5 px-2.5 rounded-xs border border-line-subtle bg-code/80">
              <Show when={status() === "interrupted"}>
                <p class={ACTIVITY_NOTE_CLASS} role="note">
                  {t("common.chatActivityInterruptedNote")}
                </p>
              </Show>
              <Show when={activity().navigation && props.onNavigate}>
                <div class="agent-activity-navigation flex flex-wrap gap-y-1 gap-x-3 mb-1.5">
                  <button
                    type="button"
                    class={ACTIVITY_NAV_BUTTON_CLASS}
                    onClick={() => props.onNavigate?.(props.message, "file")}
                  >
                    {t("common.chatOpenFileInIde")}
                  </button>
                  <Show when={activity().navigation?.diff}>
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
              <pre class={["activity-command-full m-0", ACTIVITY_PRE_CLASS]}>
                {props.message.text}
              </pre>
              <Show when={activity().detail}>
                {(detail) => (
                  <pre class={["activity-output mt-1.5 mb-0 mx-0", ACTIVITY_PRE_CLASS]}>
                    {detail()}
                  </pre>
                )}
              </Show>
              <Show when={activity().truncated}>
                <p class={ACTIVITY_NOTE_CLASS} role="note">
                  {t("common.chatActivityTruncatedNote")}
                </p>
              </Show>
            </CollapsiblePanel>
          </Collapsible>
        );
      }}
    </Show>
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
  const isHidden = (message: AgentMessage) => {
    const keepErrored =
      message.activity?.status === "error" &&
      !COLLAPSIBLE_ERROR_TOOLS.has(message.activity.name.toLowerCase());
    return (
      props.messages.length > 1 &&
      !expanded() &&
      !activeActivity(message, props.stopped) &&
      activityStatus(message, props.stopped) !== "interrupted" &&
      !keepErrored &&
      !opened().has(message.id)
    );
  };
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
            <div hidden={isHidden(message())}>
              <ChangeAgentMessage
                message={message()}
                stopped={props.stopped ?? false}
                onNavigate={props.onNavigate}
                onActivityToggle={(open) =>
                  setOpened((prev) => {
                    const next = new Set(prev);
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

function InterviewAnswerForm(props: {
  question: InterviewQuestion;
  pending: boolean;
  storageKey: string;
  onSubmit(event: SubmitEvent): void;
  onQuickAnswer?:
    | ((answer: { selectedOptionIds: string[]; customText: string }) => void)
    | undefined;
}) {
  const choices = createMemo(() => interviewOptions(props.question));
  const [selected, setSelected] = createSignal<string[]>(
    untrack(() => {
      try {
        return interviewAnswerInput
          .parse(JSON.parse(localStorage.getItem(props.storageKey) ?? "null"))
          .selectedOptionIds.filter((id) => !choices().customOptionIds.includes(id));
      } catch {
        return [];
      }
    }),
  );
  const choose = (id: string, checked: boolean) => {
    const ids =
      props.question.type === "single-select"
        ? [id]
        : checked
          ? [...selected(), id]
          : selected().filter((v) => v !== id);
    setSelected(ids);
    try {
      localStorage.setItem(
        props.storageKey,
        JSON.stringify({ selectedOptionIds: ids, customText: "" }),
      );
    } catch {}
  };

  return (
    <Switch>
      <Match when={props.question.type === "free-text"}>{null}</Match>
      <Match when={props.question.type === "single-select" ? props.onQuickAnswer : undefined}>
        {(quickAnswer) => (
          <div class="interview-quick-choices -mx-3 -mb-2 mt-1 border-t border-line-subtle/80">
            <fieldset
              class="interview-choice-chips flex flex-col divide-y divide-line-subtle/75 m-0 p-0 border-0"
              aria-label={t("common.chatAnswerOptionsAria")}
            >
              <For each={choices().options} keyed={(o) => o.id}>
                {(option) => (
                  <button
                    type="button"
                    class="interview-choice-chip flex items-center justify-between gap-2 w-full py-2 px-3 max-[760px]:min-h-11 pointer-coarse:min-h-11 border-0 rounded-none bg-transparent text-ink text-left cursor-pointer transition-colors duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-river-soft/55 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus last:rounded-b-[14px]"
                    disabled={props.pending}
                    onClick={() =>
                      quickAnswer()({ selectedOptionIds: [option().id], customText: "" })
                    }
                  >
                    <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                      <strong class="text-sm font-medium text-ink">
                        <InlineCodeText text={option().label} />
                      </strong>
                      <Show when={option().description}>
                        {(description) => (
                          <small class="text-xs text-ink-muted font-normal normal-case tracking-normal leading-[1.4]">
                            <InlineCodeText text={description()} />
                          </small>
                        )}
                      </Show>
                    </span>
                    <span class="flex-none text-xs text-river-deep/70" aria-hidden="true">
                      →
                    </span>
                  </button>
                )}
              </For>
            </fieldset>
          </div>
        )}
      </Match>
      <Match when={props.question.type === "multi-select"}>
        <form
          class="interview-poll-form grid gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (selected().length > 0 && props.onQuickAnswer)
              props.onQuickAnswer({ selectedOptionIds: selected(), customText: "" });
            else props.onSubmit(event);
          }}
        >
          <fieldset class={INTERVIEW_OPTIONS_CLASS} aria-label={t("common.chatAnswerOptionsAria")}>
            <For each={choices().options} keyed={(o) => o.id}>
              {(option) => (
                <label>
                  <Checkbox
                    name="option"
                    value={option().id}
                    checked={selected().includes(option().id)}
                    onCheckedChange={(checked) => choose(option().id, checked === true)}
                  />
                  <span>
                    <strong>
                      <InlineCodeText text={option().label} />
                    </strong>
                    <Show when={option().description}>
                      {(description) => (
                        <small>
                          <InlineCodeText text={description()} />
                        </small>
                      )}
                    </Show>
                  </span>
                </label>
              )}
            </For>
          </fieldset>
          <div class="interview-answer-actions flex flex-wrap items-center gap-2">
            <button
              type="submit"
              class="agent-control primary ms-auto inline-flex h-8 items-center justify-center gap-1.5 px-2 border border-transparent rounded-xs text-ink-inverse bg-river-deep text-sm max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11"
              disabled={props.pending || selected().length === 0}
            >
              {t("common.chatSendAnswer")}
            </button>
          </div>
        </form>
      </Match>
    </Switch>
  );
}

function ConversationQuestionCard(props: {
  entry: ConversationEntry;
  question: InterviewQuestion;
  answered: boolean;
  answerSummary: string | undefined;
  selectedOptionIds?: readonly string[] | undefined;
  canAnswer: boolean;
  pending: boolean;
  answerStorageKey: string;
  onAnswer(event: SubmitEvent, question: InterviewQuestion): void;
  onQuickAnswer?:
    | ((
        question: InterviewQuestion,
        answer: { selectedOptionIds: string[]; customText: string },
      ) => void)
    | undefined;
  onResume(): void;
  onCitation(citation: ConversationEntry["citations"][number]): void;
}) {
  const choices = createMemo(() => interviewOptions(props.question));
  const questionMessageHTML = createMemo(() => {
    const msg = String(props.entry.payload["message"] ?? "").trim();
    return msg ? markdownHTML(msg, false, conversationCitationRefs(props.entry.citations)) : "";
  });
  const copyText = () =>
    [String(props.entry.payload["message"] ?? ""), props.entry.body].filter(Boolean).join("\n\n");
  const clock = () => formatChatClock(props.entry.createdAt);
  const selectedIds = createMemo(() => new Set(props.selectedOptionIds ?? []));

  return (
    <>
      <article
        class={[
          "agent-message assistant conversation-question group/msg relative min-w-0 shrink-0 grid gap-1.5 box-border max-w-[90%] self-start mt-2.5 first:mt-0 py-2 px-3 rounded-[16px_16px_16px_4px] text-ink animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none",
          props.answered
            ? "is-answered w-fit border border-[color-mix(in_srgb,var(--line-subtle)_85%,var(--glass-border))] bg-[color-mix(in_srgb,var(--material-card)_70%,transparent)] [&>p]:m-0 [&>p]:text-ink-muted [&>p]:text-sm [&>p]:leading-[var(--leading-body)] [&>strong]:text-sm [&>strong]:font-semibold [&>strong]:leading-[1.45]"
            : "w-[90%] border border-[color-mix(in_srgb,var(--line-accent)_75%,var(--line-subtle))] bg-[color-mix(in_srgb,var(--material-card)_86%,transparent)]",
        ]}
        id={`conversation-entry-${props.entry.id}`}
        tabindex="-1"
        title={clock() || undefined}
      >
        <Show when={questionMessageHTML()}>
          {(html) => (
            /* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: The parsed native citation buttons provide keyboard activation; this container only delegates their click events. */
            <div
              class={[MARKDOWN_BODY_CLASS, "text-ink-muted"]}
              innerHTML={html()}
              onClick={(event) =>
                delegateCitationClick(event, props.entry.citations, props.onCitation)
              }
            />
          )}
        </Show>
        <strong>
          <InlineCodeText text={props.entry.body} />
        </strong>
        <Show
          when={props.answered}
          fallback={
            <Show
              when={props.canAnswer}
              fallback={
                <button type="button" class="quiet-button" onClick={() => props.onResume()}>
                  {t("common.chatContinueClarification")}
                </button>
              }
            >
              <InterviewAnswerForm
                question={props.question}
                pending={props.pending}
                storageKey={props.answerStorageKey}
                onSubmit={(event) => props.onAnswer(event, props.question)}
                onQuickAnswer={
                  props.onQuickAnswer
                    ? (answer) => props.onQuickAnswer?.(props.question, answer)
                    : undefined
                }
              />
            </Show>
          }
        >
          <Show when={choices().options.length > 0}>
            <ul
              class="interview-poll-frozen grid gap-1 mt-0.5 mb-0 mx-0 p-0 list-none"
              aria-label={t("common.chatAnsweredOptionsAria")}
            >
              <For each={choices().options} keyed={(o) => o.id}>
                {(option) => {
                  const chosen = () => selectedIds().has(option().id);
                  return (
                    <li
                      class={[
                        "interview-poll-frozen-item flex items-baseline gap-1.5 text-xs",
                        chosen() ? "is-chosen text-ink font-medium" : "text-ink-faint",
                      ]}
                    >
                      <span
                        class="interview-poll-check flex-none text-river-deep text-xs"
                        aria-hidden="true"
                      >
                        {chosen() ? "✓" : "○"}
                      </span>
                      <span>
                        <InlineCodeText text={option().label} />
                      </span>
                    </li>
                  );
                }}
              </For>
            </ul>
          </Show>
          <Show when={clock()}>{(time) => <time class={BUBBLE_TIME_CLASS}>{time()}</time>}</Show>
        </Show>
        <MessageCopy text={copyText()} scope={props.entry.id} />
      </article>
      <Show when={props.answered ? props.answerSummary : undefined}>
        {(summary) => (
          <article
            class={[USER_BUBBLE_BASE, "is-poll-answer mt-1.5"]}
            id={`conversation-entry-${props.entry.id}-answer`}
            tabindex="-1"
          >
            <small class="sr-only">{t("common.chatYourAnswer")}</small>
            <div class={USER_BUBBLE_SURFACE}>
              <div class={MARKDOWN_BODY_CLASS} innerHTML={markdownHTML(summary())} />
            </div>
            <MessageCopy text={summary()} scope={`${props.entry.id}:answer`} user />
          </article>
        )}
      </Show>
    </>
  );
}

const proposalTicketSchema = z.object({
  title: z.string().trim().min(1),
  description: z.string().optional(),
});
const proposalEpicSchema = z.object({
  epic: z.object({ title: z.string().trim().min(1), description: z.string().default("") }),
  members: z.array(z.object({ title: z.string().trim().min(1) })).default([]),
});

function parseProposalCardPreview(entry: ConversationEntry) {
  const body = entry.body.trim();
  const epicParsed = proposalEpicSchema.safeParse(entry.payload["epicProposal"]);
  if (epicParsed.success) {
    const summary = epicParsed.data.epic.description.trim();
    return {
      badge: t("common.chatEpicProposal"),
      title: epicParsed.data.epic.title,
      summary: summary || body,
      memberCount: epicParsed.data.members.length,
      showBodyNote: Boolean(body && summary && body !== summary),
    };
  }
  const reqParsed = requirementContentInput.safeParse(entry.payload["requirement"]);
  if (!reqParsed.success) return undefined;
  const ticketParsed = proposalTicketSchema.safeParse(entry.payload["ticket"]);
  const summary = reqParsed.data.summary.trim();
  return {
    badge: t("common.chatSpecProposal"),
    title: ticketParsed.success ? ticketParsed.data.title : t("common.chatProposedSpecification"),
    summary,
    memberCount: undefined,
    showBodyNote: Boolean(body && body !== summary),
  };
}

function ConversationProposalCard(props: {
  entry: ConversationEntry;
  grouped?: boolean | undefined;
  requirementApproved: boolean;
  requirementCurrent: boolean;
  pending: boolean;
  requirementVisible: boolean;
  createdTicketId?: string | undefined;
  onReviewRequirements(): void;
}) {
  const entry = () => props.entry;
  const preview = createMemo(() => parseProposalCardPreview(entry()));
  const isEpic = () => Boolean(entry().payload["epicProposal"]);
  const clock = () => formatChatClock(entry().createdAt);
  const bodyHTML = createMemo(() => markdownHTML(entry().body));

  return (
    <>
      <Show when={preview()?.showBodyNote}>
        <article
          class={[ASSISTANT_BUBBLE_BASE, props.grouped ? "is-grouped mt-0.5" : "mt-2.5"]}
          tabindex="-1"
          title={clock() || undefined}
        >
          <div class={["spec-proposal-commentary", MARKDOWN_BODY_CLASS]} innerHTML={bodyHTML()} />
        </article>
      </Show>
      <article
        class={[
          "agent-message assistant conversation-requirement spec-proposal-card group/msg relative min-w-0 shrink-0 grid gap-2 box-border w-[90%] max-w-[90%] self-start first:mt-0 py-2.5 px-3 border border-[color-mix(in_srgb,var(--line-subtle)_90%,var(--glass-border))] rounded-[14px_14px_14px_4px] bg-[color-mix(in_srgb,var(--material-card)_86%,transparent)] text-ink transition-[border-color] duration-[var(--duration-fast)] ease-standard hover:border-line-default animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none",
          { "is-epic": Boolean(isEpic()) },
          props.grouped || preview()?.showBodyNote ? "is-grouped mt-1" : "mt-2.5",
        ]}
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
                t(isEpic() ? "common.chatEpicProposal" : "common.chatSpecProposal")}
            </span>
          </span>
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
          when={preview()?.summary}
          fallback={<div class={MARKDOWN_BODY_CLASS} innerHTML={bodyHTML()} />}
        >
          {(summary) => (
            <p class="spec-proposal-summary m-0 text-ink-muted text-sm leading-[1.55] [overflow-wrap:anywhere] line-clamp-3">
              <InlineCodeText text={summary()} />
            </p>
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
              onClick={() => props.onReviewRequirements()}
            >
              <span>
                {t(
                  isEpic()
                    ? "common.chatReviewEpic"
                    : props.createdTicketId || entry().payload["ticketId"]
                      ? "common.chatOpenSpec"
                      : "common.chatReviewCreateTicket",
                )}
              </span>
              <span aria-hidden="true">→</span>
            </button>
          </Show>
        </footer>
      </article>
    </>
  );
}

export function ConversationEntryCard(props: {
  entry: ConversationEntry;
  grouped?: boolean | undefined;
  answered: boolean;
  answerSummary: string | undefined;
  selectedOptionIds?: readonly string[] | undefined;
  requirementApproved: boolean;
  requirementCurrent: boolean;
  canAnswer: boolean;
  pending: boolean;
  answerStorageKey: string;
  onAnswer(event: SubmitEvent, question: InterviewQuestion): void;
  onQuickAnswer?:
    | ((
        question: InterviewQuestion,
        answer: { selectedOptionIds: string[]; customText: string },
      ) => void)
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
            selectedOptionIds={props.selectedOptionIds}
            canAnswer={props.canAnswer}
            pending={props.pending}
            answerStorageKey={props.answerStorageKey}
            onAnswer={props.onAnswer}
            onQuickAnswer={props.onQuickAnswer}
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
          pending={props.pending}
          requirementVisible={props.requirementVisible}
          createdTicketId={props.createdTicketId}
          onReviewRequirements={props.onReviewRequirements}
        />
      </Match>
    </Switch>
  );
}
