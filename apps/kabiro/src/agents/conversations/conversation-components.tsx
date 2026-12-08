import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import type { InterviewAnswer, InterviewQuestion } from "#domain/conversation/conversation";
import type { ConversationEntry } from "#domain/conversation/conversation-view";
import type { AgentMessage } from "../agent/contracts";
import { markdownHTML } from "../../planning/editor/client";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import {
  activeActivity,
  activityGroupState,
  activityGroupSummary,
  activityStatus,
} from "./conversation-activity";
import {
  ASSISTANT_BUBBLE_BASE,
  ConversationMessageBubble,
  MARKDOWN_BODY_CLASS,
  MessageCopy,
  USER_BUBBLE_BASE,
  USER_MARKDOWN_BODY_CLASS,
} from "./conversation-message-parts";
import { ConversationProposalCard } from "./conversation-proposal-card";
import type { SpecProposalSnapshot } from "./conversation-proposal-diff";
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
  if (role === "user") return `${USER_BUBBLE_BASE} mt-2`;
  if (role === "tool") {
    return "agent-message tool group/msg relative min-w-0 shrink-0 max-w-full py-1 px-0 border-0 text-ink-muted bg-transparent animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";
  }
  return `${ASSISTANT_BUBBLE_BASE} mt-2`;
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
        class={`agent-activity-heading grid w-full grid-cols-[var(--space-4)_minmax(0,1fr)_auto] items-center gap-1.5 min-h-[var(--control-height)] max-[760px]:min-h-11 pointer-coarse:min-h-11 p-1 rounded-xs cursor-pointer leading-[1.25] [&>svg]:size-4 [&>svg]:fill-none [&>svg]:stroke-current [&>svg]:[stroke-width:1.6] [&>svg]:text-ink-muted [&>svg]:-rotate-90 group-data-[open]/activity:[&>svg]:rotate-0 focus-visible:outline-2 focus-visible:outline-river-deep focus-visible:outline-offset-1 ${
          status() === "error" ? "bg-danger-surface" : ""
        }`}
      >
        <Icon name="chevron" />
        <span class="activity-name sr-only">{props.activity.name}</span>
        <span
          class="activity-command min-w-0 overflow-hidden text-ink-muted font-mono text-sm leading-[var(--leading-label)] text-ellipsis whitespace-nowrap"
          title={props.message.text}
        >
          {props.message.text}
        </span>
        <span class="activity-status inline-flex items-center gap-1 text-ink-muted font-sans text-xs leading-[var(--leading-label)] whitespace-nowrap">
          <span
            class={`activity-indicator size-[0.42rem] flex-none rounded-full ${activityIndicatorClass(status())}`}
            aria-hidden="true"
          />
          {activityStatusLabel(status(), props.activity.status)}
        </span>
      </CollapsibleTrigger>
      <CollapsiblePanel class="agent-activity-content py-1.5 px-2 rounded-xs bg-code">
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
        <article
          class={messageBubbleClass(props.message.role)}
          id={`coding-message-${props.message.id}`}
          tabindex="-1"
        >
          <small class="sr-only">
            {props.message.role === "user"
              ? t("common.chatActorYou")
              : t("common.chatActorAssistant")}
          </small>
          <div
            class={props.message.role === "user" ? USER_MARKDOWN_BODY_CLASS : MARKDOWN_BODY_CLASS}
            innerHTML={markdownHTML(props.message.text)}
          />
          <Show when={props.message.truncated}>
            <p class={ACTIVITY_NOTE_CLASS}>{t("common.chatShortenedMessagePreview")}</p>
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

function isGroupedActivityHidden(
  message: AgentMessage,
  total: number,
  expanded: boolean,
  stopped: boolean | undefined,
  opened: ReadonlySet<string>,
): boolean {
  return (
    total > 1 &&
    !expanded &&
    !activeActivity(message, stopped) &&
    activityStatus(message, stopped) !== "interrupted" &&
    message.activity?.status !== "error" &&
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
          class="activity-group-toggle grid grid-cols-[14px_minmax(0,1fr)_auto] items-center gap-1.5 w-full min-h-7 max-[760px]:min-h-11 pointer-coarse:min-h-11 py-1 px-1.5 border-0 rounded-xs text-ink-muted bg-transparent text-left font-[inherit] text-xs cursor-pointer transition-[background-color] duration-[var(--duration-fast)] ease-standard hover:bg-card-hover focus-visible:outline-2 focus-visible:outline-river-deep focus-visible:outline-offset-1 [&>svg]:flex-none [&>svg]:size-[14px] [&>svg]:fill-none [&>svg]:stroke-current [&>svg]:[stroke-width:1.5] [&>svg]:-rotate-90 aria-expanded:[&>svg]:rotate-0"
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
          <span class="activity-group-state shrink-0 ms-auto text-xs">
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
          onReviewRequirements={props.onReviewRequirements}
        />
      </Match>
    </Switch>
  );
}
