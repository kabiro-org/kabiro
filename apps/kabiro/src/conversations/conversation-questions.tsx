import { createMemo, For, Show } from "solid-js";
import {
  type InterviewAnswer,
  type InterviewQuestion,
  interviewQuestionInput,
} from "#domain/conversation/conversation";
import { markdownHTML } from "../editor/client";
import { t } from "../i18n/client";
import type { ConversationEntry } from "../project-agent/contracts";
import {
  conversationCitationRefs,
  delegateCitationClick,
  formatChatClock,
  InlineCodeText,
  MARKDOWN_BODY_CLASS,
  MessageCopy,
  USER_BUBBLE_BASE,
  USER_MARKDOWN_BODY_CLASS,
} from "./conversation-message-parts";
import { InterviewAnswerForm } from "./conversation-question-form";
import { interviewOptions } from "./interview-options";

export function conversationQuestion(entry: ConversationEntry): InterviewQuestion | undefined {
  const parsed = interviewQuestionInput.safeParse(entry.payload["question"]);
  return parsed.success ? parsed.data : undefined;
}

function AnsweredQuestionCard(props: {
  entry: ConversationEntry;
  options: ReturnType<typeof interviewOptions>["options"];
  questionMessageHTML: string;
  answerSummary: string | undefined;
  onCitationClick: (event: MouseEvent & { currentTarget: HTMLDivElement }) => void;
}) {
  const entry = props.entry;
  const normalizedAnswer = () => (props.answerSummary ?? "").toLowerCase();
  return (
    <>
      <article
        class="agent-message assistant conversation-question is-answered group/msg relative min-w-0 shrink-0 grid gap-2 box-border w-fit max-w-[84%] self-start mt-2 first:mt-0 py-3 px-3.5 border border-glass-border rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-lg)_var(--radius-xs)] bg-[color-mix(in_srgb,var(--material-card)_74%,transparent)] [background-image:var(--glass-sheen)] text-ink shadow-control animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none [&>p]:m-0 [&>p]:text-ink-muted [&>p]:text-sm [&>p]:leading-[var(--leading-body)] [&>strong]:text-md [&>strong]:font-medium [&>strong]:leading-[var(--leading-body)]"
        id={`conversation-entry-${entry.id}`}
        tabindex="-1"
        title={formatChatClock(entry.createdAt) || undefined}
      >
        <Show when={props.questionMessageHTML}>
          {(html) => (
            /* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: The parsed native citation buttons provide keyboard activation; this container only delegates their click events. */
            <div
              class={`${MARKDOWN_BODY_CLASS} text-ink-muted`}
              innerHTML={html()}
              onClick={props.onCitationClick}
            />
          )}
        </Show>
        <strong>
          <InlineCodeText text={entry.body} />
        </strong>
        <Show when={props.options.length > 0}>
          <ul
            class="interview-poll-frozen grid gap-1 mt-0.5 mb-0 mx-0 p-0 list-none"
            aria-label={t("common.chatAnsweredOptionsAria")}
          >
            <For each={props.options}>
              {(option) => {
                const chosen = () => normalizedAnswer().includes(option.label.toLowerCase());
                return (
                  <li
                    class={`interview-poll-frozen-item flex items-baseline gap-1.5 text-xs ${
                      chosen() ? "is-chosen text-ink font-medium" : "text-ink-faint"
                    }`}
                  >
                    <span
                      class="interview-poll-check flex-none text-river-deep text-xs"
                      aria-hidden="true"
                    >
                      {chosen() ? "✓" : "○"}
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
          text={[String(entry.payload["message"] ?? ""), entry.body].filter(Boolean).join("\n\n")}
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
  );
}

export function ConversationQuestionCard(props: {
  entry: ConversationEntry;
  question: InterviewQuestion;
  answered: boolean;
  answerSummary: string | undefined;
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
  onCitation(citation: ConversationEntry["citations"][number]): void;
}) {
  const entry = props.entry;
  const choices = interviewOptions(props.question);
  const questionMessage = () => String(entry.payload["message"] ?? "").trim();
  const questionMessageHTML = createMemo(() =>
    questionMessage()
      ? markdownHTML(questionMessage(), false, conversationCitationRefs(entry.citations))
      : "",
  );
  const handleCitationClick = (event: MouseEvent & { currentTarget: HTMLDivElement }) =>
    delegateCitationClick(event, entry.citations, props.onCitation);

  return (
    <Show
      when={!props.answered}
      fallback={
        <AnsweredQuestionCard
          entry={entry}
          options={choices.options}
          questionMessageHTML={questionMessageHTML()}
          answerSummary={props.answerSummary}
          onCitationClick={handleCitationClick}
        />
      }
    >
      <article
        class="agent-message assistant conversation-question group/msg relative min-w-0 shrink-0 grid gap-2 box-border w-[86%] max-w-[86%] self-start mt-2 first:mt-0 py-3 px-3.5 border border-glass-border rounded-[var(--radius-lg)_var(--radius-lg)_var(--radius-lg)_var(--radius-xs)] bg-card [background-image:var(--glass-sheen)] text-ink shadow-control animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none [&>p]:m-0 [&>p]:text-ink-muted [&>p]:text-sm [&>p]:leading-[var(--leading-body)] [&>strong]:text-md [&>strong]:font-medium [&>strong]:leading-[var(--leading-body)] [&_.attachment-file]:rounded-xs [&_.attachment-add_svg]:size-[14px] [&_.attachment-add:hover:not(:disabled)]:bg-accent [&_.attachment-help>summary]:rounded-xs max-[760px]:[&_.attachment-help>summary]:size-11 pointer-coarse:[&_.attachment-help>summary]:size-11 [&_.attachment-insert-strip_.attachment-add]:size-8 [&_.attachment-insert-strip_.attachment-add]:min-w-8 [&_.attachment-insert-strip_.attachment-add]:min-h-8 [&_.attachment-insert-strip_.attachment-add]:p-0 [&_.attachment-insert-strip_.attachment-add]:rounded-xs [&_.attachment-insert-strip_.attachment-add]:border-transparent [&_.attachment-insert-strip_.attachment-add]:bg-transparent max-[760px]:[&_.attachment-insert-strip_.attachment-add]:min-w-11 max-[760px]:[&_.attachment-insert-strip_.attachment-add]:min-h-11 pointer-coarse:[&_.attachment-insert-strip_.attachment-add]:min-w-11 pointer-coarse:[&_.attachment-insert-strip_.attachment-add]:min-h-11"
        id={`conversation-entry-${entry.id}`}
        tabindex="-1"
        title={formatChatClock(entry.createdAt) || undefined}
      >
        <Show when={questionMessageHTML()}>
          {(html) => (
            /* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: The parsed native citation buttons provide keyboard activation; this container only delegates their click events. */
            <div
              class={`${MARKDOWN_BODY_CLASS} text-ink-muted`}
              innerHTML={html()}
              onClick={handleCitationClick}
            />
          )}
        </Show>
        <strong>
          <InlineCodeText text={entry.body} />
        </strong>
        <MessageCopy
          text={[String(entry.payload["message"] ?? ""), entry.body].filter(Boolean).join("\n\n")}
          scope={entry.id}
        />
        <Show
          when={props.canAnswer}
          fallback={
            <button type="button" class="quiet-button" onClick={props.onResume}>
              {t("common.chatContinueClarification")}
            </button>
          }
        >
          <InterviewAnswerForm
            question={props.question}
            pending={props.pending}
            initialAnswer={props.initialAnswer}
            storageKey={props.answerStorageKey}
            onSubmit={(event) => props.onAnswer(event, props.question)}
            onQuickAnswer={
              props.onQuickAnswer
                ? (answer) => props.onQuickAnswer?.(props.question, answer)
                : undefined
            }
            onRequestCustomReply={
              props.onRequestCustomReply
                ? (selectedOptionIds) =>
                    props.onRequestCustomReply?.(props.question, selectedOptionIds)
                : undefined
            }
          />
        </Show>
      </article>
    </Show>
  );
}
