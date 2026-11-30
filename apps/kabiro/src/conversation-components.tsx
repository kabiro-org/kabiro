import { createMemo, createSignal, For, Show } from "solid-js";
import { z } from "zod";
import {
  type InterviewAnswer,
  type InterviewQuestion,
  interviewAnswerInput,
  interviewQuestionInput,
} from "#conversation-domain/conversation";
import { requirementContentInput } from "#requirement-domain/content";
import type { AgentMessage } from "./agent/contracts";
import { composerKeyDown, resizeComposer } from "./assistant-interaction";
import { attachmentText, readAttachmentContent } from "./attachments/composer";
import { TextareaAttachments } from "./attachments/ui";
import { activeActivity, activityStatus } from "./conversation-activity";
import { diffSpecProposals, type SpecProposalSnapshot } from "./conversation-proposal-diff";
import { markdownHTML } from "./editor/client";
import { formatPlural, formatTime, t } from "./i18n/client";
import { Icon } from "./icon";
import { interviewOptions, splitInlineCode } from "./interview-options";
import type { ConversationEntry } from "./project-agent/contracts";
import { CopyButton } from "./ui/feedback";

export const MARKDOWN_BODY_CLASS =
  "markdown-body min-w-0 max-w-full text-sm leading-[1.54] text-ink [overflow-wrap:anywhere] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_:is(h1,h2,h3,h4,h5,h6)]:mt-3 [&_:is(h1,h2,h3,h4,h5,h6)]:mb-1 [&_:is(h1,h2,h3,h4,h5,h6)]:font-sans [&_:is(h1,h2,h3,h4,h5,h6)]:text-md [&_:is(h1,h2,h3,h4,h5,h6)]:font-medium [&_:is(h1,h2,h3,h4,h5,h6)]:leading-[var(--leading-body)] [&_:is(h1,h2,h3,h4,h5,h6)]:tracking-normal [&_:is(p,ul,ol,blockquote)]:my-2 [&_:is(ul,ol)]:ps-5 [&_li+li]:mt-1 [&_a]:text-river-deep [&_a]:underline-offset-[0.16em] [&_blockquote]:mx-0 [&_blockquote]:ps-3 [&_blockquote]:border-s [&_blockquote]:border-line-default [&_blockquote]:text-ink-muted [&_code]:text-sm [&_:not(pre)>code]:py-0.5 [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:rounded-[4px] [&_:not(pre)>code]:bg-code [&_:not(pre)>code]:font-mono [&_:not(pre)>code]:text-[0.875em] [&_pre]:max-w-full [&_pre]:my-2 [&_pre]:py-2.5 [&_pre]:px-3 [&_pre]:border [&_pre]:border-line-subtle [&_pre]:rounded-sm [&_pre]:bg-code [&_pre]:overflow-x-auto [&_pre]:whitespace-pre [&_pre]:[overflow-wrap:normal] [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_table]:whitespace-nowrap [&_table]:[overflow-wrap:normal] [&_.inline-citation]:inline [&_.inline-citation]:min-w-0 [&_.inline-citation]:min-h-0 [&_.inline-citation]:py-0 [&_.inline-citation]:px-1 [&_.inline-citation]:border-0 [&_.inline-citation]:text-ink-muted [&_.inline-citation]:bg-transparent [&_.inline-citation]:text-xs";

const USER_MARKDOWN_BODY_CLASS = `${MARKDOWN_BODY_CLASS} py-2 px-3.5 border border-line-accent rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-xs)_var(--radius-lg)] bg-[var(--material-message-user)] [background-image:var(--glass-sheen)] shadow-control`;

const ASSISTANT_BUBBLE_BASE =
  "agent-message assistant group/msg relative min-w-0 shrink-0 block box-border w-fit max-w-[84%] self-start first:mt-0 py-2.5 px-3.5 border border-glass-border rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-lg)_var(--radius-xs)] bg-card [background-image:var(--glass-sheen)] text-ink shadow-control animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";

const USER_BUBBLE_BASE =
  "agent-message user group/msg relative min-w-0 shrink-0 block box-border w-fit max-w-[80%] self-end p-0 border-0 animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none";

const MESSAGE_ACTIONS_CLASS =
  "agent-message-actions flex flex-wrap items-center gap-y-0 gap-x-2 text-ink-muted [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:absolute [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:z-[2] [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:-top-2 [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:end-2 [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:pointer-events-none [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:group-hover/msg:pointer-events-auto [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:group-focus-within/msg:pointer-events-auto [&_.copy-feedback]:min-w-11 [&_.copy-feedback]:min-h-7 [&_.copy-feedback]:p-1 [&_.copy-feedback]:rounded-xs [&_.copy-feedback]:text-xs [&_.copy-feedback]:bg-transparent [&_.copy-feedback]:border-transparent [&_.copy-feedback]:shadow-none [&_.copy-feedback]:translate-none [&_.copy-feedback:hover:not(:disabled)]:bg-accent [&_.copy-feedback>.feedback-mark]:hidden [&_.copy-feedback-label::after]:hidden [&_.copy-feedback-error]:basis-full max-[760px]:[&_.copy-feedback]:min-h-11 pointer-coarse:[&_.copy-feedback]:min-h-11 [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:min-w-0 [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:min-h-6 [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:py-0.5 [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:px-2 [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:border [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:border-line-subtle [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:rounded-pill [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:bg-[color-mix(in_srgb,var(--material-popover)_94%,transparent)] [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:shadow-control [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:text-ink-muted [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:text-xs [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:leading-[1.2] [@media(hover:hover)_and_(pointer:fine)_and_(min-width:761px)]:[&_.copy-feedback]:[backdrop-filter:blur(8px)] [&_.copy-feedback[data-feedback=idle]]:opacity-0 [&_.copy-feedback[data-feedback=idle]]:pointer-events-none [&_.copy-feedback[data-feedback=idle]]:transition-opacity [&_.copy-feedback[data-feedback=idle]]:duration-[var(--duration-fast)] [&_.copy-feedback[data-feedback=idle]]:ease-standard group-hover/msg:[&_.copy-feedback[data-feedback=idle]]:opacity-100 group-hover/msg:[&_.copy-feedback[data-feedback=idle]]:pointer-events-auto group-focus-within/msg:[&_.copy-feedback[data-feedback=idle]]:opacity-100 group-focus-within/msg:[&_.copy-feedback[data-feedback=idle]]:pointer-events-auto pointer-coarse:[&_.copy-feedback[data-feedback=idle]]:opacity-[0.72] pointer-coarse:[&_.copy-feedback[data-feedback=idle]]:pointer-events-auto";

const INTERVIEW_OPTIONS_CLASS =
  "interview-options grid min-w-0 m-0 p-0 border-0 gap-1.5 [&>label]:grid [&>label]:grid-cols-[auto_minmax(0,1fr)] [&>label]:items-start [&>label]:gap-2 [&>label]:py-1.5 [&>label]:px-2 [&>label]:border [&>label]:border-line-subtle [&>label]:rounded-xs [&>label]:bg-input [&>label]:cursor-pointer [&>label]:font-[inherit] [&>label]:tracking-normal [&>label]:normal-case max-[760px]:[&>label]:min-w-11 max-[760px]:[&>label]:min-h-11 pointer-coarse:[&>label]:min-w-11 pointer-coarse:[&>label]:min-h-11 [&_input]:size-[0.9rem] [&_input]:mt-0.5 [&_input]:mb-0 [&_input]:mx-0 [&_input]:p-0 [&_input]:accent-river-deep [&>label>span]:grid [&>label>span]:gap-1 [&>label>span]:text-sm [&_strong]:text-sm [&_strong]:font-medium [&_small]:text-ink-muted [&_small]:font-sans [&_small]:text-xs [&_small]:font-normal [&_small]:leading-[1.45] [&_small]:tracking-normal [&_small]:normal-case";

function InlineCodeText(props: { text: string }) {
  const parts = createMemo(() => splitInlineCode(props.text));
  return <For each={parts()}>{(part) => (part.code ? <code>{part.text}</code> : part.text)}</For>;
}

function MessageCopy(props: { text: string; scope: string; user?: boolean }) {
  return (
    <div class={`${MESSAGE_ACTIONS_CLASS} ${props.user ? "justify-end" : "justify-start"}`}>
      <CopyButton
        class="quiet-button"
        value={props.text}
        scope={props.scope}
        accessibleLabel={
          props.user ? t("common.chatCopyUserMessage") : t("common.chatCopyAssistantMessage")
        }
      />
    </div>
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

function localizedConversationMode(mode: ConversationEntry["mode"]): string {
  switch (mode) {
    case "investigate":
      return t("common.chatModeInvestigate");
    case "plan":
      return t("common.chatModePlan");
    case "build":
      return t("common.chatModeBuild");
  }
}

function localizedActivityGroupState(
  messages: Pick<AgentMessage, "activity">[],
  stopped = false,
): string {
  const active = messages.filter((message) => activeActivity(message, stopped)).length;
  const interrupted = messages.filter(
    (message) => activityStatus(message, stopped) === "interrupted",
  ).length;
  const failed = messages.filter((message) => message.activity?.status === "error").length;
  return (
    [
      active ? t("common.chatActivityGroupActive", { count: active }) : "",
      interrupted ? t("common.chatActivityGroupInterrupted", { count: interrupted }) : "",
      failed ? t("common.chatActivityGroupFailed", { count: failed }) : "",
    ]
      .filter(Boolean)
      .join(" · ") || t("common.chatActivityGroupCompleted")
  );
}

type ActivitySummaryCategory = "fileRead" | "fileChange" | "command" | "search" | "activity";

function localizedActivityGroupSummary(messages: Pick<AgentMessage, "activity">[]): string {
  const counts = new Map<ActivitySummaryCategory, number>();
  for (const message of messages) {
    const name = message.activity?.name;
    const category: ActivitySummaryCategory =
      name === "read"
        ? "fileRead"
        : ["write", "edit", "apply_patch"].includes(name ?? "")
          ? "fileChange"
          : ["shell", "bash"].includes(name ?? "")
            ? "command"
            : ["grep", "glob", "search"].includes(name ?? "")
              ? "search"
              : "activity";
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  return [...counts]
    .map(([category, count]) => {
      switch (category) {
        case "fileRead":
          return formatPlural(count, {
            one: "common.chatActivityFileReadOne",
            other: "common.chatActivityFileReadOther",
          });
        case "fileChange":
          return formatPlural(count, {
            one: "common.chatActivityFileChangeOne",
            other: "common.chatActivityFileChangeOther",
          });
        case "command":
          return formatPlural(count, {
            one: "common.chatActivityCommandOne",
            other: "common.chatActivityCommandOther",
          });
        case "search":
          return formatPlural(count, {
            one: "common.chatActivitySearchOne",
            other: "common.chatActivitySearchOther",
          });
        default:
          return formatPlural(count, {
            one: "common.chatActivityOtherOne",
            other: "common.chatActivityOtherOther",
          });
      }
    })
    .join(" · ");
}

export function conversationQuestion(entry: ConversationEntry): InterviewQuestion | undefined {
  const parsed = interviewQuestionInput.safeParse(entry.payload["question"]);
  return parsed.success ? parsed.data : undefined;
}

function InterviewAnswerForm(props: {
  question: InterviewQuestion;
  pending: boolean;
  initialAnswer: InterviewAnswer | undefined;
  storageKey: string;
  onSubmit(event: SubmitEvent): void;
  onQuickAnswer?:
    | ((answer: { selectedOptionIds: string[]; customText: string }) => void)
    | undefined;
  onRequestCustomReply?: ((selectedOptionIds: string[]) => void) | undefined;
  onPause(): void;
}) {
  const question = props.question;
  let restored = props.initialAnswer;
  try {
    restored = interviewAnswerInput.parse(
      JSON.parse(localStorage.getItem(props.storageKey) ?? "null"),
    );
  } catch {
    /* Use admitted pending answer or an empty form. */
  }
  const choiceQuestion = question.type === "free-text" ? undefined : question;
  const choices = interviewOptions(question);
  const restoredCustom = restored?.selectedOptionIds.some((id) =>
    choices.customOptionIds.includes(id),
  );
  const [selected, setSelected] = createSignal<string[]>(
    restored?.selectedOptionIds.filter((id) => !choices.customOptionIds.includes(id)) ?? [],
  );
  const [customEnabled, setCustomEnabled] = createSignal(
    !props.onRequestCustomReply &&
      (question.type === "free-text" || !!restored?.customText || !!restoredCustom),
  );
  const [customText, setCustomText] = createSignal(restored?.customText ?? "");
  function retain(answer: InterviewAnswer) {
    try {
      localStorage.setItem(props.storageKey, JSON.stringify(answer));
    } catch {
      /* The visible form still retains input. */
    }
  }
  const valid = () => selected().length > 0 || (customEnabled() && !!customText().trim());
  function choose(id: string, checked: boolean) {
    const ids =
      question.type === "single-select"
        ? [id]
        : checked
          ? [...selected(), id]
          : selected().filter((value) => value !== id);
    setSelected(ids);
    if (question.type === "single-select") {
      setCustomEnabled(false);
    }
    retain({
      selectedOptionIds: ids,
      customText: question.type !== "single-select" && customEnabled() ? customText() : "",
    });
  }

  // Unified-composer mode: Telegram-Poll style options inside the assistant bubble, zero Pause clutter!
  if (props.onRequestCustomReply) {
    if (question.type === "free-text") {
      return null;
    }
    if (question.type === "single-select" && props.onQuickAnswer) {
      return (
        <div class="interview-quick-choices flex flex-col gap-1.5 mt-1">
          <fieldset
            class="interview-choice-chips flex flex-col gap-1 m-0 p-0 border-0"
            aria-label={t("common.chatAnswerOptionsAria")}
          >
            <For each={choices.options}>
              {(option) => (
                <button
                  type="button"
                  class="interview-choice-chip flex flex-col gap-0.5 w-full py-2 px-2.5 border border-[color-mix(in_srgb,var(--line-subtle)_85%,transparent)] rounded-sm bg-[color-mix(in_srgb,var(--material-window)_72%,transparent)] text-ink text-left cursor-pointer transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-line-accent hover:not-disabled:bg-river-soft"
                  disabled={props.pending}
                  onClick={() =>
                    props.onQuickAnswer?.({ selectedOptionIds: [option.id], customText: "" })
                  }
                >
                  <strong class="text-sm font-medium">
                    <InlineCodeText text={option.label} />
                  </strong>
                  <Show when={option.description}>
                    {(description) => (
                      <small class="text-xs text-ink-muted font-normal normal-case tracking-normal leading-[1.45]">
                        <InlineCodeText text={description()} />
                      </small>
                    )}
                  </Show>
                </button>
              )}
            </For>
          </fieldset>
        </div>
      );
    }
    // Multi-select inside the assistant bubble
    return (
      <form
        class="interview-poll-form grid gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (selected().length > 0 && props.onQuickAnswer) {
            props.onQuickAnswer({ selectedOptionIds: selected(), customText: "" });
          } else {
            props.onSubmit(event);
          }
        }}
      >
        <fieldset class={INTERVIEW_OPTIONS_CLASS} aria-label={t("common.chatAnswerOptionsAria")}>
          <For each={choices.options}>
            {(option) => (
              <label>
                <input
                  type="checkbox"
                  name="option"
                  value={option.id}
                  checked={selected().includes(option.id)}
                  onChange={(event) => choose(option.id, event.currentTarget.checked)}
                />
                <span>
                  <strong>
                    <InlineCodeText text={option.label} />
                  </strong>
                  <Show when={option.description}>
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
    );
  }

  return (
    <form class="grid gap-2" onSubmit={props.onSubmit}>
      <Show when={choiceQuestion}>
        <fieldset class={INTERVIEW_OPTIONS_CLASS} aria-label={t("common.chatAnswerOptionsAria")}>
          <For each={choices.options}>
            {(option) => (
              <label>
                <input
                  type={question.type === "multi-select" ? "checkbox" : "radio"}
                  name="option"
                  value={option.id}
                  checked={selected().includes(option.id)}
                  onChange={(event) => choose(option.id, event.currentTarget.checked)}
                />
                <span>
                  <strong>
                    <InlineCodeText text={option.label} />
                  </strong>
                  <Show when={option.description}>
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
          <Show when={choiceQuestion?.allowCustom}>
            <label>
              <input
                type={question.type === "multi-select" ? "checkbox" : "radio"}
                name={question.type === "single-select" ? "option" : "custom-choice"}
                value=""
                checked={customEnabled()}
                onChange={(event) => {
                  const enabled = event.currentTarget.checked;
                  setCustomEnabled(enabled);
                  if (question.type === "single-select") setSelected([]);
                  retain({
                    selectedOptionIds: question.type === "single-select" ? [] : selected(),
                    customText: enabled ? customText() : "",
                  });
                }}
              />
              <span>
                <strong>
                  {question.type === "single-select"
                    ? t("common.chatAnswerSomethingElse")
                    : t("common.chatAnswerAddAnother")}
                </strong>
                <Show when={choices.customDescription}>
                  <small>{choices.customDescription}</small>
                </Show>
              </span>
            </label>
          </Show>
        </fieldset>
      </Show>
      <Show when={customEnabled()}>
        <TextareaAttachments
          disabled={props.pending}
          scopeKey={props.storageKey}
          content={customText()}
        >
          <textarea
            rows={1}
            class="min-h-12 p-2 rounded-xs resize-y text-md max-[760px]:text-lg pointer-coarse:text-lg"
            onKeyDown={composerKeyDown}
            name="custom"
            aria-label={t("common.chatCustomAnswerAria")}
            placeholder={
              question.type === "free-text"
                ? question.placeholder
                : t("common.chatCustomAnswerPlaceholder")
            }
            value={attachmentText(customText())}
            onInput={(event) => {
              const text = readAttachmentContent(event.currentTarget);
              setCustomText(text);
              resizeComposer(event.currentTarget);
              retain({ selectedOptionIds: selected(), customText: text });
            }}
          />
        </TextareaAttachments>
      </Show>
      <div class="interview-answer-actions flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="quiet-button px-2 border-transparent bg-transparent shadow-none translate-none rounded-xs hover:bg-accent max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11"
          onClick={props.onPause}
        >
          {t("common.chatPauseClarification")}
        </button>
        <button
          type="submit"
          class="agent-control primary ms-auto inline-flex h-8 items-center justify-center gap-1.5 px-2 border border-transparent rounded-xs text-ink-inverse bg-river-deep text-sm max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11"
          disabled={props.pending || !valid()}
        >
          {t("common.continue")}
        </button>
      </div>
    </form>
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
          class={
            props.message.role === "user"
              ? `${USER_BUBBLE_BASE} mt-2`
              : props.message.role === "tool"
                ? "agent-message tool group/msg relative min-w-0 shrink-0 max-w-full py-1 px-0 border-0 text-ink-muted bg-transparent animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none"
                : `${ASSISTANT_BUBBLE_BASE} mt-2`
          }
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
            <p class="activity-truncation mt-2 mb-0 mx-0 text-ink-muted text-xs leading-[var(--leading-body)]">
              {t("common.chatShortenedMessagePreview")}
            </p>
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
      {(activity) => {
        const status = () => activityStatus(props.message, props.stopped);
        return (
          <details
            class={`agent-activity group/activity ${status()} shrink-0 min-w-0 rounded-xs bg-transparent`}
            onToggle={(event) => props.onActivityToggle?.(event.currentTarget.open)}
          >
            <summary
              class={`agent-activity-heading grid grid-cols-[var(--space-4)_minmax(0,1fr)_auto] items-center gap-1.5 min-h-[var(--control-height)] max-[760px]:min-h-11 pointer-coarse:min-h-11 p-1 rounded-xs cursor-pointer list-none leading-[1.25] [&::-webkit-details-marker]:hidden [&>svg]:size-4 [&>svg]:fill-none [&>svg]:stroke-current [&>svg]:[stroke-width:1.6] [&>svg]:text-ink-muted [&>svg]:-rotate-90 group-open/activity:[&>svg]:rotate-0 focus-visible:outline-2 focus-visible:outline-river-deep focus-visible:outline-offset-1 ${
                status() === "error" ? "bg-danger-surface" : ""
              }`}
            >
              <Icon name="chevron" />
              <span class="activity-name sr-only">{activity().name}</span>
              <span
                class="activity-command min-w-0 overflow-hidden text-ink-muted font-mono text-sm leading-[var(--leading-label)] text-ellipsis whitespace-nowrap"
                title={props.message.text}
              >
                {props.message.text}
              </span>
              <span class="activity-status inline-flex items-center gap-1 text-ink-muted font-sans text-xs leading-[var(--leading-label)] whitespace-nowrap">
                <span
                  class={`activity-indicator size-[0.42rem] flex-none rounded-full ${
                    status() === "completed"
                      ? "bg-success shadow-[var(--shadow-success-ring)]"
                      : status() === "running" || status() === "streaming"
                        ? "bg-river-deep shadow-[var(--shadow-accent-ring)] animate-[activity-pulse_var(--duration-activity)_var(--ease-standard)_infinite] motion-reduce:animate-none"
                        : status() === "error"
                          ? "bg-danger"
                          : "bg-ink-faint"
                  }`}
                  aria-hidden="true"
                />
                {status() === "interrupted"
                  ? t("common.chatActivityInterrupted")
                  : activity().status === "completed"
                    ? t("common.done")
                    : activity().status === "error"
                      ? t("common.chatActivityFailed")
                      : activity().status === "pending"
                        ? t("common.chatActivityQueued")
                        : t("common.chatActivityRunning")}
              </span>
            </summary>
            <div class="agent-activity-content py-1.5 px-2 rounded-xs bg-code">
              <Show when={status() === "interrupted"}>
                <p
                  class="activity-truncation mt-2 mb-0 mx-0 text-ink-muted text-xs leading-[var(--leading-body)]"
                  role="note"
                >
                  {t("common.chatActivityInterruptedNote")}
                </p>
              </Show>
              <Show when={activity().navigation && props.onNavigate}>
                <div class="agent-activity-navigation flex flex-wrap gap-y-1 gap-x-3 mb-1.5">
                  <button
                    type="button"
                    class="quiet-button p-1 border-transparent rounded-xs bg-transparent shadow-none text-xs translate-none hover:not-disabled:bg-accent max-[760px]:min-h-11 pointer-coarse:min-h-11"
                    onClick={() => props.onNavigate?.(props.message, "file")}
                  >
                    {t("common.chatOpenFileInIde")}
                  </button>
                  <Show when={activity().navigation?.diff}>
                    <button
                      type="button"
                      class="quiet-button p-1 border-transparent rounded-xs bg-transparent shadow-none text-xs translate-none hover:not-disabled:bg-accent max-[760px]:min-h-11 pointer-coarse:min-h-11"
                      onClick={() => props.onNavigate?.(props.message, "diff")}
                    >
                      {t("common.chatOpenRecordedDiff")}
                    </button>
                  </Show>
                </div>
              </Show>
              <pre
                class="activity-command-full max-h-60 m-0 overflow-auto text-ink font-mono text-sm leading-[var(--leading-body)] whitespace-pre-wrap [overflow-wrap:anywhere]"
                tabindex="0"
              >
                {props.message.text}
              </pre>
              <Show when={activity().detail}>
                {(detail) => (
                  <pre
                    class="activity-output max-h-60 mt-1.5 mb-0 mx-0 overflow-auto text-ink font-mono text-sm leading-[var(--leading-body)] whitespace-pre-wrap [overflow-wrap:anywhere]"
                    tabindex="0"
                  >
                    {detail()}
                  </pre>
                )}
              </Show>
              <Show when={activity().truncated}>
                <p
                  class="activity-truncation mt-2 mb-0 mx-0 text-ink-muted text-xs leading-[var(--leading-body)]"
                  role="note"
                >
                  {t("common.chatActivityTruncatedNote")}
                </p>
              </Show>
            </div>
          </details>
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
            title={localizedActivityGroupSummary(props.messages)}
          >
            {localizedActivityGroupSummary(props.messages)}
          </span>
          <span class="activity-group-state shrink-0 ms-auto text-xs">
            {localizedActivityGroupState(props.messages, props.stopped)}
          </span>
        </button>
      </Show>
      <div id={contentID()} class="activity-group-calls [&>[hidden]]:hidden">
        <For each={props.messages} keyed={(message) => message.id}>
          {(message) => (
            <div
              hidden={
                props.messages.length > 1 &&
                !expanded() &&
                !activeActivity(message(), props.stopped) &&
                activityStatus(message(), props.stopped) !== "interrupted" &&
                message().activity?.status !== "error" &&
                !opened().has(message().id)
              }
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

function formatChatClock(iso: string | undefined): string {
  if (!iso) return "";
  return formatTime(iso);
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
  onPause(): void;
  onResume(): void;
  requirementVisible: boolean;
  onReviewRequirements(): void;
  onCitation(citation: ConversationEntry["citations"][number]): void;
}) {
  const entry = props.entry;
  const question = conversationQuestion(entry);
  if (entry.kind === "question" && question) {
    const choices = interviewOptions(question);
    const normalizedAnswer = (props.answerSummary ?? "").toLowerCase();
    return (
      <Show
        when={!props.answered}
        fallback={
          <>
            <article
              class="agent-message assistant conversation-question is-answered group/msg relative min-w-0 shrink-0 grid gap-2 box-border w-fit max-w-[84%] self-start mt-2 first:mt-0 py-3 px-3.5 border border-glass-border rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-lg)_var(--radius-xs)] bg-[color-mix(in_srgb,var(--material-card)_74%,transparent)] [background-image:var(--glass-sheen)] text-ink shadow-control animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none [&>p]:m-0 [&>p]:text-ink-muted [&>p]:text-sm [&>p]:leading-[var(--leading-body)] [&>strong]:text-md [&>strong]:font-medium [&>strong]:leading-[var(--leading-body)]"
              id={`conversation-entry-${entry.id}`}
              tabindex="-1"
              title={formatChatClock(entry.createdAt) || undefined}
            >
              <Show when={String(entry.payload["message"] ?? "")}>
                {(message) => (
                  <p>
                    <InlineCodeText text={message()} />
                  </p>
                )}
              </Show>
              <strong>
                <InlineCodeText text={entry.body} />
              </strong>
              <Show when={choices.options.length > 0}>
                <ul
                  class="interview-poll-frozen grid gap-1 mt-0.5 mb-0 mx-0 p-0 list-none"
                  aria-label={t("common.chatAnsweredOptionsAria")}
                >
                  <For each={choices.options}>
                    {(option) => {
                      const chosen = normalizedAnswer.includes(option.label.toLowerCase());
                      return (
                        <li
                          class={`interview-poll-frozen-item flex items-baseline gap-1.5 text-xs ${
                            chosen ? "is-chosen text-ink font-medium" : "text-ink-faint"
                          }`}
                        >
                          <span
                            class="interview-poll-check flex-none text-river-deep text-xs"
                            aria-hidden="true"
                          >
                            {chosen ? "✓" : "○"}
                          </span>
                          <span>
                            <InlineCodeText text={option.label} />
                          </span>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </Show>
              <MessageCopy
                text={[String(entry.payload["message"] ?? ""), entry.body]
                  .filter(Boolean)
                  .join("\n\n")}
                scope={entry.id}
              />
            </article>
            <Show when={props.answerSummary}>
              {(summary) => (
                <article
                  class={`${USER_BUBBLE_BASE} is-poll-answer mt-1`}
                  id={`conversation-entry-${entry.id}-answer`}
                  tabindex="-1"
                >
                  <small class="sr-only">{t("common.chatYourAnswer")}</small>
                  <div class={USER_MARKDOWN_BODY_CLASS} innerHTML={markdownHTML(summary())} />
                  <MessageCopy text={summary()} scope={`${entry.id}:answer`} user />
                </article>
              )}
            </Show>
          </>
        }
      >
        <article
          class="agent-message assistant conversation-question group/msg relative min-w-0 shrink-0 grid gap-2 box-border w-[86%] max-w-[86%] self-start mt-2 first:mt-0 py-3 px-3.5 border border-glass-border rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-lg)_var(--radius-xs)] bg-card [background-image:var(--glass-sheen)] text-ink shadow-control animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none [&>p]:m-0 [&>p]:text-ink-muted [&>p]:text-sm [&>p]:leading-[var(--leading-body)] [&>strong]:text-md [&>strong]:font-medium [&>strong]:leading-[var(--leading-body)] [&_.attachment-file]:rounded-xs [&_.attachment-add_svg]:size-[14px] [&_.attachment-add:hover:not(:disabled)]:bg-accent [&_.attachment-help>summary]:rounded-xs max-[760px]:[&_.attachment-help>summary]:size-11 pointer-coarse:[&_.attachment-help>summary]:size-11 [&_.attachment-insert-strip_.attachment-add]:size-8 [&_.attachment-insert-strip_.attachment-add]:min-w-8 [&_.attachment-insert-strip_.attachment-add]:min-h-8 [&_.attachment-insert-strip_.attachment-add]:p-0 [&_.attachment-insert-strip_.attachment-add]:rounded-xs [&_.attachment-insert-strip_.attachment-add]:border-transparent [&_.attachment-insert-strip_.attachment-add]:bg-transparent max-[760px]:[&_.attachment-insert-strip_.attachment-add]:min-w-11 max-[760px]:[&_.attachment-insert-strip_.attachment-add]:min-h-11 pointer-coarse:[&_.attachment-insert-strip_.attachment-add]:min-w-11 pointer-coarse:[&_.attachment-insert-strip_.attachment-add]:min-h-11"
          id={`conversation-entry-${entry.id}`}
          tabindex="-1"
          title={formatChatClock(entry.createdAt) || undefined}
        >
          <Show when={String(entry.payload["message"] ?? "")}>
            {(message) => (
              <p>
                <InlineCodeText text={message()} />
              </p>
            )}
          </Show>
          <strong>
            <InlineCodeText text={entry.body} />
          </strong>
          <MessageCopy
            text={[String(entry.payload["message"] ?? ""), entry.body].filter(Boolean).join("\n\n")}
            scope={entry.id}
          />
          <Show when={!props.answered}>
            <Show
              when={props.canAnswer}
              fallback={
                <button type="button" class="quiet-button" onClick={props.onResume}>
                  {t("common.chatContinueClarification")}
                </button>
              }
            >
              <InterviewAnswerForm
                question={question}
                pending={props.pending}
                initialAnswer={props.initialAnswer}
                storageKey={props.answerStorageKey}
                onSubmit={(event) => props.onAnswer(event, question)}
                onQuickAnswer={
                  props.onQuickAnswer
                    ? (answer) => props.onQuickAnswer?.(question, answer)
                    : undefined
                }
                onRequestCustomReply={
                  props.onRequestCustomReply
                    ? (selectedOptionIds) =>
                        props.onRequestCustomReply?.(question, selectedOptionIds)
                    : undefined
                }
                onPause={props.onPause}
              />
            </Show>
          </Show>
        </article>
      </Show>
    );
  }
  if (entry.kind === "requirement") {
    const preview = createMemo(() => parseProposalCardPreview(entry));
    const isEpic = Boolean(entry.payload["epicProposal"]);
    const actionLabel = () =>
      isEpic
        ? t("common.chatReviewEpic")
        : entry.payload["ticketId"]
          ? t("common.chatOpenSpec")
          : t("common.chatReviewCreateTicket");
    const visibleCriteria = () => preview()?.checklistItems.slice(0, 2) ?? [];
    const remainingCriteria = () => {
      const current = preview();
      return current ? Math.max(0, current.checklistItems.length - visibleCriteria().length) : 0;
    };
    const [showDiff, setShowDiff] = createSignal(true);
    const proposalDiff = createMemo(() => {
      const current = preview();
      if (!current || isEpic) return undefined;
      return diffSpecProposals(props.previousRequirement, {
        title: current.title,
        summary: current.summary,
        acceptanceCriteria: current.checklistItems,
      });
    });

    return (
      <article
        class={`agent-message assistant conversation-requirement spec-proposal-card group/msg relative min-w-0 shrink-0 grid gap-2 box-border w-[88%] max-w-[88%] self-start first:mt-0 py-2.5 px-3 border border-glass-border rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-lg)_var(--radius-xs)] bg-card [background-image:var(--glass-sheen)] text-ink shadow-control animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none${
          isEpic ? " is-epic" : ""
        }${props.grouped ? " is-grouped mt-0.5" : " mt-2"}`}
        id={`conversation-entry-${entry.id}`}
        tabindex="-1"
        title={formatChatClock(entry.createdAt) || undefined}
      >
        <MessageCopy text={entry.body} scope={entry.id} />

        <Show when={preview()?.showBodyNote}>
          <div
            class={`spec-proposal-commentary mb-2 ${MARKDOWN_BODY_CLASS}`}
            innerHTML={markdownHTML(entry.body)}
          />
        </Show>

        <div class="spec-proposal-sheet grid gap-2 py-2.5 px-3 border border-line-subtle border-l-2 border-l-river-deep rounded-sm text-ink bg-[color-mix(in_srgb,var(--material-window)_68%,transparent)] transition-[border-color] duration-[var(--duration-fast)] ease-standard hover:border-line-default hover:border-l-river-deep">
          <header class="spec-proposal-top flex flex-wrap items-center gap-y-1 gap-x-2">
            <span
              class="spec-proposal-badge inline-flex items-center gap-1 text-river-deep font-mono text-[10.5px] font-semibold leading-[1.2] tracking-[0.04em] uppercase whitespace-nowrap [&>svg]:size-3 [&>svg]:flex-none"
              data-kind={isEpic ? "epic" : "spec"}
            >
              <Icon name={isEpic ? "epic" : "ticket"} />
              <span>
                {preview()?.badge ??
                  (isEpic ? t("common.chatEpicProposal") : t("common.chatSpecProposal"))}
              </span>
            </span>
            <Show when={proposalDiff()?.hasDiff}>
              {(hasDiff) => (
                <Show when={hasDiff()}>
                  <button
                    type="button"
                    class="spec-proposal-diff-toggle inline-flex items-center gap-1 ms-auto py-0.5 px-2 min-h-0 border border-line-subtle rounded-pill bg-chrome text-ink-soft font-mono text-[11px] font-medium leading-[1.3] cursor-pointer aria-pressed:border-line-accent aria-pressed:bg-accent aria-pressed:text-river-deep"
                    aria-pressed={showDiff() ? "true" : "false"}
                    onClick={() => setShowDiff((open) => !open)}
                  >
                    {showDiff() ? t("common.chatDiff") : t("common.chatViewDiff")}
                    <Show when={(proposalDiff()?.addedCount ?? 0) > 0}>
                      <span class="is-added text-success">+{proposalDiff()?.addedCount}</span>
                    </Show>
                    <Show when={(proposalDiff()?.removedCount ?? 0) > 0}>
                      <span class="is-removed text-danger">-{proposalDiff()?.removedCount}</span>
                    </Show>
                  </button>
                </Show>
              )}
            </Show>
            <Show when={preview()?.memberCount}>
              {(count) => (
                <span class="spec-proposal-count py-0.5 px-1.5 border border-line-subtle rounded-pill text-ink-muted bg-card font-mono text-[10.5px] font-medium leading-[1.3] whitespace-nowrap">
                  {formatPlural(count(), {
                    one: "common.ticketCountOne",
                    other: "common.ticketCountOther",
                  })}
                </span>
              )}
            </Show>
            <Show when={preview()?.title}>
              {(title) => (
                <h3 class="spec-proposal-title flex-[1_1_100%] mt-0.5 mb-0 mx-0 text-ink font-sans text-md font-semibold leading-[1.35] [overflow-wrap:anywhere]">
                  {title()}
                </h3>
              )}
            </Show>
          </header>

          <Show
            when={preview()}
            fallback={<div class={MARKDOWN_BODY_CLASS} innerHTML={markdownHTML(entry.body)} />}
          >
            {(card) => (
              <Show
                when={proposalDiff()?.hasDiff && showDiff()}
                fallback={
                  <>
                    <Show when={card().summary}>
                      {(summary) => (
                        <p class="spec-proposal-summary m-0 text-ink-muted text-sm leading-[1.55] [overflow-wrap:anywhere] line-clamp-2">
                          {summary()}
                        </p>
                      )}
                    </Show>

                    <Show when={visibleCriteria().length > 0}>
                      <ul class="spec-proposal-checklist grid gap-1.5 m-0 p-0 list-none text-ink text-sm leading-[1.45]">
                        <For each={visibleCriteria()}>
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
                        <Show when={remainingCriteria() > 0}>
                          <li class="spec-proposal-more pl-5 text-ink-faint font-mono text-xs font-medium leading-[1.3]">
                            {t("common.chatMoreCriteria", { count: remainingCriteria() })}
                          </li>
                        </Show>
                      </ul>
                    </Show>
                  </>
                }
              >
                <section
                  class="spec-proposal-diff grid gap-2"
                  aria-label={t("common.chatSpecChangesAria")}
                >
                  <Show when={proposalDiff()?.titleChange}>
                    {(change) => (
                      <div class="spec-diff-block grid gap-1 m-0 p-0 list-none">
                        <p class="spec-diff-line is-removed flex items-start gap-1.5 m-0 py-1 px-2 rounded-xs text-xs leading-[1.45] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] text-ink-muted line-through">
                          − {change().before}
                        </p>
                        <p class="spec-diff-line is-added flex items-start gap-1.5 m-0 py-1 px-2 rounded-xs text-xs leading-[1.45] bg-[color-mix(in_srgb,var(--color-success)_11%,transparent)] text-ink">
                          + {change().after}
                        </p>
                      </div>
                    )}
                  </Show>
                  <Show when={proposalDiff()?.summaryChange}>
                    {(change) => (
                      <div class="spec-diff-block grid gap-1 m-0 p-0 list-none">
                        <p class="spec-diff-line is-removed flex items-start gap-1.5 m-0 py-1 px-2 rounded-xs text-xs leading-[1.45] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] text-ink-muted line-through">
                          − {change().before}
                        </p>
                        <p class="spec-diff-line is-added flex items-start gap-1.5 m-0 py-1 px-2 rounded-xs text-xs leading-[1.45] bg-[color-mix(in_srgb,var(--color-success)_11%,transparent)] text-ink">
                          + {change().after}
                        </p>
                      </div>
                    )}
                  </Show>
                  <Show when={(proposalDiff()?.criteria.length ?? 0) > 0}>
                    <ul class="spec-diff-criteria grid gap-1 m-0 p-0 list-none">
                      <For each={proposalDiff()?.criteria ?? []}>
                        {(line) => (
                          <li
                            class={`spec-diff-line is-${line.kind} flex items-start gap-1.5 m-0 py-1 px-2 rounded-xs text-xs leading-[1.45] ${
                              line.kind === "added"
                                ? "bg-[color-mix(in_srgb,var(--color-success)_11%,transparent)] text-ink"
                                : line.kind === "removed"
                                  ? "bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)] text-ink-muted line-through"
                                  : "text-ink-muted"
                            }`}
                          >
                            <span
                              class="spec-diff-sign flex-none font-mono font-semibold"
                              aria-hidden="true"
                            >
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
              </Show>
            )}
          </Show>

          <footer class="spec-proposal-footer flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-line-subtle">
            <div class="spec-proposal-meta flex flex-wrap items-center gap-2">
              <Show when={props.requirementApproved}>
                <span class="approved justify-self-start inline-flex items-center py-0.5 px-2 rounded-pill text-success bg-success-soft font-sans text-xs font-semibold leading-[1.3]">
                  {t("common.chatApproved")}
                </span>
              </Show>
              <Show when={entry.requirementRevisionId && !props.requirementCurrent}>
                <small class="spec-proposal-superseded text-ink-faint font-sans text-xs font-medium leading-[1.3] tracking-normal normal-case">
                  {t("common.chatSupersededRevision")}
                </small>
              </Show>
            </div>
            <Show when={isEpic || !props.requirementVisible}>
              <button
                type="button"
                class="spec-proposal-cta inline-flex items-center gap-1 py-1 px-2.5 border border-line-accent rounded-xs bg-accent text-river-deep font-sans text-xs font-semibold leading-[1.3] cursor-pointer transition-[background-color,color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-river-deep hover:not-disabled:text-ink-inverse max-[760px]:min-h-11 pointer-coarse:min-h-11"
                disabled={props.pending}
                onClick={props.onReviewRequirements}
              >
                <span>{actionLabel()}</span>
                <span aria-hidden="true">→</span>
              </button>
            </Show>
          </footer>
        </div>
      </article>
    );
  }
  if (entry.kind === "mode-change") {
    return (
      <article class="conversation-boundary grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2 w-full py-1 px-0 text-ink-muted">
        <span class="font-sans text-xs font-medium capitalize">
          {localizedConversationMode(entry.mode)}
        </span>
        <p class="m-0 text-xs leading-[var(--leading-body)]">{entry.body}</p>
      </article>
    );
  }
  const rendered = createMemo(() =>
    markdownHTML(
      entry.body,
      false,
      entry.citations.map((citation, index) => ({
        reference: citation.reference ?? index + 1,
        label: citation.label,
      })),
    ),
  );
  const isUser = entry.actor === "user";
  if (isUser) {
    return (
      <article
        class={`${USER_BUBBLE_BASE}${props.grouped ? " is-grouped mt-1" : " mt-2"}`}
        id={`conversation-entry-${entry.id}`}
        tabindex="-1"
        title={formatChatClock(entry.createdAt) || undefined}
      >
        <small class="sr-only">
          {entry.kind === "answer" ? t("common.chatYourAnswer") : t("common.chatActorYou")}
        </small>
        <div class={USER_MARKDOWN_BODY_CLASS} innerHTML={rendered()} />
        <MessageCopy text={entry.body} scope={entry.id} user />
      </article>
    );
  }
  return (
    <article
      class={`${ASSISTANT_BUBBLE_BASE}${props.grouped ? " is-grouped mt-0.5" : " mt-2"}`}
      id={`conversation-entry-${entry.id}`}
      tabindex="-1"
      title={formatChatClock(entry.createdAt) || undefined}
    >
      <small class="sr-only">{t("common.chatActorAssistant")}</small>
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: The parsed native citation buttons provide keyboard activation; this container only delegates their click events. */}
      <div
        class={MARKDOWN_BODY_CLASS}
        innerHTML={rendered()}
        onClick={(event) => {
          if (!(event.target instanceof Element)) return;
          const button = event.target.closest<HTMLButtonElement>("button[data-citation]");
          if (!button || !event.currentTarget.contains(button)) return;
          const reference = Number(button.dataset["citation"]);
          const citation = entry.citations.find(
            (value, index) => (value.reference ?? index + 1) === reference,
          );
          if (citation) props.onCitation(citation);
        }}
      />
      <Show when={entry.actor !== "system"}>
        <MessageCopy text={entry.body} scope={entry.id} user={false} />
      </Show>
      <Show when={entry.citations.length && !rendered().includes('class="inline-citation"')}>
        <details class="conversation-sources text-ink-muted text-xs">
          <summary>{t("common.chatSources")}</summary>
          <For each={entry.citations}>
            {(citation) => (
              <button
                type="button"
                class="block mt-1 py-1 px-0 min-h-0 border-0 text-inherit bg-transparent text-left"
                title={citation.label}
                onClick={() => props.onCitation(citation)}
              >
                {citation.label}
              </button>
            )}
          </For>
        </details>
      </Show>
    </article>
  );
}
