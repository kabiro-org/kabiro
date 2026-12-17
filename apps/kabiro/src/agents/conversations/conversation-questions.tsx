import { createMemo, createSignal, For, Match, Show, Switch, untrack } from "solid-js";
import {
  type ConversationEntry,
  type InterviewAnswer,
  type InterviewQuestion,
  interviewAnswerInput,
  interviewQuestionInput,
} from "#domain/conversation";
import { t } from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
import { markdownHTML } from "../../planning/editor/client";
import {
  BUBBLE_TIME_CLASS,
  conversationCitationRefs,
  delegateCitationClick,
  formatChatClock,
  InlineCodeText,
  MARKDOWN_BODY_CLASS,
  MessageCopy,
  USER_BUBBLE_BASE,
  USER_BUBBLE_SURFACE,
} from "./conversation-message-parts";
import { interviewOptions } from "./conversation-proposal-diff";

const INTERVIEW_OPTIONS_CLASS =
  "interview-options grid min-w-0 -mx-3 mt-1 mb-0 p-0 border-0 border-t border-line-subtle/80 divide-y divide-line-subtle/75 gap-0 [&>label]:grid [&>label]:grid-cols-[auto_minmax(0,1fr)] [&>label]:items-start [&>label]:gap-2 [&>label]:py-2 [&>label]:px-3 [&>label]:border-0 [&>label]:rounded-none [&>label]:bg-transparent [&>label]:cursor-pointer [&>label]:transition-colors [&>label]:duration-[var(--duration-fast)] [&>label:hover]:bg-river-soft/45 [&>label]:font-[inherit] [&>label]:tracking-normal [&>label]:normal-case max-[760px]:[&>label]:min-w-11 max-[760px]:[&>label]:min-h-11 pointer-coarse:[&>label]:min-w-11 pointer-coarse:[&>label]:min-h-11 [&_input]:size-[0.9rem] [&_input]:mt-0.5 [&_input]:mb-0 [&_input]:mx-0 [&_input]:p-0 [&_input]:accent-river-deep [&>label>span]:grid [&>label>span]:gap-0.5 [&>label>span]:text-sm [&_strong]:text-sm [&_strong]:font-medium [&_small]:text-ink-muted [&_small]:font-sans [&_small]:text-xs [&_small]:font-normal [&_small]:leading-[1.4] [&_small]:tracking-normal [&_small]:normal-case";

const PRIMARY_SUBMIT_CLASS =
  "agent-control primary ms-auto inline-flex h-8 items-center justify-center gap-1.5 px-2 border border-transparent rounded-xs text-ink-inverse bg-river-deep text-sm max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11";

export function conversationQuestion(entry: ConversationEntry): InterviewQuestion | undefined {
  const parsed = interviewQuestionInput.safeParse(entry.payload["question"]);
  return parsed.success ? parsed.data : undefined;
}

function restoreSelectedOptionIds(
  storageKey: string,
  initialAnswer: InterviewAnswer | undefined,
  customOptionIds: readonly string[],
): string[] {
  let restored = initialAnswer;
  try {
    restored = interviewAnswerInput.parse(JSON.parse(localStorage.getItem(storageKey) ?? "null"));
  } catch {
    /* Use admitted pending answer or empty form when localStorage is absent/invalid. */
  }
  return restored?.selectedOptionIds.filter((id) => !customOptionIds.includes(id)) ?? [];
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
}) {
  const choices = createMemo(() => interviewOptions(props.question));
  const [selected, setSelected] = createSignal<string[]>(
    untrack(() =>
      restoreSelectedOptionIds(props.storageKey, props.initialAnswer, choices().customOptionIds),
    ),
  );

  function choose(id: string, checked: boolean) {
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
    } catch {
      /* Ignore storage quota/availability errors. */
    }
  }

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
              <For each={choices().options}>
                {(option) => (
                  <button
                    type="button"
                    class="interview-choice-chip flex items-center justify-between gap-2 w-full py-2 px-3 max-[760px]:min-h-11 pointer-coarse:min-h-11 border-0 rounded-none bg-transparent text-ink text-left cursor-pointer transition-colors duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-river-soft/55 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus last:rounded-b-[14px]"
                    disabled={props.pending}
                    onClick={() =>
                      quickAnswer()({ selectedOptionIds: [option.id], customText: "" })
                    }
                  >
                    <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                      <strong class="text-sm font-medium text-ink">
                        <InlineCodeText text={option.label} />
                      </strong>
                      <Show when={option.description}>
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
            <For each={choices().options}>
              {(option) => (
                <label>
                  <Checkbox
                    name="option"
                    value={option.id}
                    checked={selected().includes(option.id)}
                    onCheckedChange={(checked) => choose(option.id, checked === true)}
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
              class={PRIMARY_SUBMIT_CLASS}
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

const QuestionPromptContent = (props: {
  body: string;
  questionMessageHTML: string;
  onCitationClick: (event: MouseEvent & { currentTarget: HTMLDivElement }) => void;
}) => (
  <>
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
      <InlineCodeText text={props.body} />
    </strong>
  </>
);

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
  const choices = createMemo(() => interviewOptions(props.question));
  const questionMessage = () => String(props.entry.payload["message"] ?? "").trim();
  const questionMessageHTML = createMemo(() =>
    questionMessage()
      ? markdownHTML(questionMessage(), false, conversationCitationRefs(props.entry.citations))
      : "",
  );
  const handleCitationClick = (event: MouseEvent & { currentTarget: HTMLDivElement }) =>
    delegateCitationClick(event, props.entry.citations, props.onCitation);
  const copyText = () =>
    [String(props.entry.payload["message"] ?? ""), props.entry.body].filter(Boolean).join("\n\n");
  const clock = () => formatChatClock(props.entry.createdAt);
  const normalizedAnswer = () => (props.answerSummary ?? "").toLowerCase();

  return (
    <Show
      when={!props.answered}
      fallback={
        <>
          <article
            class="agent-message assistant conversation-question is-answered group/msg relative min-w-0 shrink-0 grid gap-1.5 box-border w-fit max-w-[90%] self-start mt-2.5 first:mt-0 py-2 px-3 border border-[color-mix(in_srgb,var(--line-subtle)_85%,var(--glass-border))] rounded-[16px_16px_16px_4px] bg-[color-mix(in_srgb,var(--material-card)_70%,transparent)] text-ink animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none [&>p]:m-0 [&>p]:text-ink-muted [&>p]:text-sm [&>p]:leading-[var(--leading-body)] [&>strong]:text-sm [&>strong]:font-semibold [&>strong]:leading-[1.45]"
            id={`conversation-entry-${props.entry.id}`}
            tabindex="-1"
            title={clock() || undefined}
          >
            <QuestionPromptContent
              body={props.entry.body}
              questionMessageHTML={questionMessageHTML()}
              onCitationClick={handleCitationClick}
            />
            <Show when={choices().options.length > 0}>
              <ul
                class="interview-poll-frozen grid gap-1 mt-0.5 mb-0 mx-0 p-0 list-none"
                aria-label={t("common.chatAnsweredOptionsAria")}
              >
                <For each={choices().options}>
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
            <Show when={clock()}>{(time) => <time class={BUBBLE_TIME_CLASS}>{time()}</time>}</Show>
            <MessageCopy text={copyText()} scope={props.entry.id} />
          </article>
          <Show when={props.answerSummary}>
            {(summary) => (
              <article
                class={`${USER_BUBBLE_BASE} is-poll-answer mt-1.5`}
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
      }
    >
      <article
        class="agent-message assistant conversation-question group/msg relative min-w-0 shrink-0 grid gap-1.5 box-border w-[90%] max-w-[90%] self-start mt-2.5 first:mt-0 py-2 px-3 border border-[color-mix(in_srgb,var(--line-accent)_75%,var(--line-subtle))] rounded-[16px_16px_16px_4px] bg-[color-mix(in_srgb,var(--material-card)_86%,transparent)] text-ink animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none"
        id={`conversation-entry-${props.entry.id}`}
        tabindex="-1"
        title={clock() || undefined}
      >
        <QuestionPromptContent
          body={props.entry.body}
          questionMessageHTML={questionMessageHTML()}
          onCitationClick={handleCitationClick}
        />
        <MessageCopy text={copyText()} scope={props.entry.id} />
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
          />
        </Show>
      </article>
    </Show>
  );
}
