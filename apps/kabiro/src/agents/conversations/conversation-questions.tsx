import { createMemo, createSignal, For, Show } from "solid-js";
import {
  type ConversationEntry,
  type InterviewAnswer,
  type InterviewQuestion,
  interviewAnswerInput,
  interviewQuestionInput,
} from "#domain/conversation";
import { composerKeyDown, resizeComposer } from "../../app/desktop/assistant-interaction";
import { t } from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
import { Textarea } from "../../app/ui/input";
import { attachmentText, readAttachmentContent } from "../../planning/attachments/composer";
import { TextareaAttachments } from "../../planning/attachments/ui";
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
  USER_MARKDOWN_BODY_CLASS,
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

function restoreInterviewAnswer(
  storageKey: string,
  initialAnswer: InterviewAnswer | undefined,
): InterviewAnswer | undefined {
  try {
    return interviewAnswerInput.parse(JSON.parse(localStorage.getItem(storageKey) ?? "null"));
  } catch (cause) {
    void cause;
    // Use admitted pending answer or an empty form when localStorage is absent or invalid.
    return initialAnswer;
  }
}

function persistInterviewAnswer(storageKey: string, answer: InterviewAnswer): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(answer));
  } catch (cause) {
    void cause;
    // The visible form still retains input when localStorage cannot persist.
  }
}

function nextSelectedOptionIds(
  questionType: InterviewQuestion["type"],
  current: readonly string[],
  id: string,
  checked: boolean,
): string[] {
  if (questionType === "single-select") return [id];
  if (checked) return [...current, id];
  return current.filter((value) => value !== id);
}

function initialFormState(
  question: InterviewQuestion,
  storageKey: string,
  initialAnswer: InterviewAnswer | undefined,
  customOptionIds: readonly string[],
  unifiedComposer: boolean,
) {
  const restored = restoreInterviewAnswer(storageKey, initialAnswer);
  const restoredCustom = restored?.selectedOptionIds.some((id) => customOptionIds.includes(id));
  return {
    selected: restored?.selectedOptionIds.filter((id) => !customOptionIds.includes(id)) ?? [],
    customEnabled:
      !unifiedComposer &&
      (question.type === "free-text" || Boolean(restored?.customText) || Boolean(restoredCustom)),
    customText: restored?.customText ?? "",
  };
}

function OptionLabelContent(props: {
  label: string;
  description?: string | undefined;
  inlineCode?: boolean | undefined;
}) {
  return (
    <span>
      <strong>{props.inlineCode ? <InlineCodeText text={props.label} /> : props.label}</strong>
      <Show when={props.description}>
        {(description) => (
          <small>
            {props.inlineCode ? <InlineCodeText text={description()} /> : description()}
          </small>
        )}
      </Show>
    </span>
  );
}

function QuickSingleSelectChoices(props: {
  options: ReturnType<typeof interviewOptions>["options"];
  pending: boolean;
  onQuickAnswer: (answer: { selectedOptionIds: string[]; customText: string }) => void;
}) {
  return (
    <div class="interview-quick-choices -mx-3 -mb-2 mt-1 border-t border-line-subtle/80">
      <fieldset
        class="interview-choice-chips flex flex-col divide-y divide-line-subtle/75 m-0 p-0 border-0"
        aria-label={t("common.chatAnswerOptionsAria")}
      >
        <For each={props.options}>
          {(option) => (
            <button
              type="button"
              class="interview-choice-chip flex items-center justify-between gap-2 w-full py-2 px-3 max-[760px]:min-h-11 pointer-coarse:min-h-11 border-0 rounded-none bg-transparent text-ink text-left cursor-pointer transition-colors duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-river-soft/55 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus last:rounded-b-[14px]"
              disabled={props.pending}
              onClick={() =>
                props.onQuickAnswer({ selectedOptionIds: [option.id], customText: "" })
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
  );
}

function QuickMultiSelectForm(props: {
  options: ReturnType<typeof interviewOptions>["options"];
  selected: string[];
  pending: boolean;
  onChoose: (id: string, checked: boolean) => void;
  onSubmit: (event: SubmitEvent) => void;
  onQuickAnswer?:
    | ((answer: { selectedOptionIds: string[]; customText: string }) => void)
    | undefined;
}) {
  return (
    <form
      class="interview-poll-form grid gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (props.selected.length > 0 && props.onQuickAnswer) {
          props.onQuickAnswer({ selectedOptionIds: props.selected, customText: "" });
        } else {
          props.onSubmit(event);
        }
      }}
    >
      <fieldset class={INTERVIEW_OPTIONS_CLASS} aria-label={t("common.chatAnswerOptionsAria")}>
        <For each={props.options}>
          {(option) => (
            <label>
              <Checkbox
                name="option"
                value={option.id}
                checked={props.selected.includes(option.id)}
                onCheckedChange={(checked) => props.onChoose(option.id, checked === true)}
              />
              <OptionLabelContent
                label={option.label}
                description={option.description}
                inlineCode
              />
            </label>
          )}
        </For>
      </fieldset>
      <div class="interview-answer-actions flex flex-wrap items-center gap-2">
        <button
          type="submit"
          class={PRIMARY_SUBMIT_CLASS}
          disabled={props.pending || props.selected.length === 0}
        >
          {t("common.chatSendAnswer")}
        </button>
      </div>
    </form>
  );
}

function ChoiceOptionRow(props: {
  multiSelect: boolean;
  name: string;
  value: string;
  checked: boolean;
  label: string;
  description?: string | undefined;
  inlineCode?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label>
      <Show
        when={props.multiSelect}
        fallback={
          <input
            type="radio"
            name={props.name}
            value={props.value}
            checked={props.checked}
            onChange={(event) => props.onChange(event.currentTarget.checked)}
          />
        }
      >
        <input
          type="checkbox"
          name={props.name}
          value={props.value}
          checked={props.checked}
          onChange={(event) => props.onChange(event.currentTarget.checked)}
        />
      </Show>
      <OptionLabelContent
        label={props.label}
        description={props.description}
        inlineCode={props.inlineCode}
      />
    </label>
  );
}

function ClassicInterviewForm(props: {
  question: InterviewQuestion;
  choices: ReturnType<typeof interviewOptions>;
  selected: string[];
  customEnabled: boolean;
  customText: string;
  pending: boolean;
  valid: boolean;
  storageKey: string;
  onChoose: (id: string, checked: boolean) => void;
  onToggleCustom: (enabled: boolean) => void;
  onCustomTextInput: (text: string) => void;
  onSubmit: (event: SubmitEvent) => void;
}) {
  let customTextarea: HTMLTextAreaElement | undefined;
  const choiceQuestion = () => (props.question.type === "free-text" ? undefined : props.question);
  const customPlaceholder = () =>
    props.question.type === "free-text"
      ? props.question.placeholder
      : t("common.chatCustomAnswerPlaceholder");
  const customOptionLabel = () =>
    props.question.type === "single-select"
      ? t("common.chatAnswerSomethingElse")
      : t("common.chatAnswerAddAnother");

  return (
    <form class="grid gap-2" onSubmit={props.onSubmit}>
      <Show when={choiceQuestion()}>
        {(choice) => (
          <fieldset class={INTERVIEW_OPTIONS_CLASS} aria-label={t("common.chatAnswerOptionsAria")}>
            <For each={props.choices.options}>
              {(option) => (
                <ChoiceOptionRow
                  multiSelect={props.question.type === "multi-select"}
                  name="option"
                  value={option.id}
                  checked={props.selected.includes(option.id)}
                  label={option.label}
                  description={option.description}
                  inlineCode
                  onChange={(checked) => props.onChoose(option.id, checked)}
                />
              )}
            </For>
            <Show when={choice().allowCustom}>
              <ChoiceOptionRow
                multiSelect={props.question.type === "multi-select"}
                name={props.question.type === "single-select" ? "option" : "custom-choice"}
                value=""
                checked={props.customEnabled}
                label={customOptionLabel()}
                description={props.choices.customDescription}
                onChange={props.onToggleCustom}
              />
            </Show>
          </fieldset>
        )}
      </Show>
      <Show when={props.customEnabled}>
        <TextareaAttachments
          disabled={props.pending}
          scopeKey={props.storageKey}
          content={props.customText}
          onContentChange={props.onCustomTextInput}
        >
          <Textarea
            ref={customTextarea}
            rows={1}
            class="min-h-12 p-2 rounded-xs resize-y text-md max-[760px]:text-lg pointer-coarse:text-lg"
            onKeyDown={composerKeyDown}
            name="custom"
            aria-label={t("common.chatCustomAnswerAria")}
            placeholder={customPlaceholder()}
            value={attachmentText(props.customText)}
            onValueChange={() => {
              if (!customTextarea) return;
              const text = readAttachmentContent(customTextarea);
              resizeComposer(customTextarea);
              props.onCustomTextInput(text);
            }}
          />
        </TextareaAttachments>
      </Show>
      <div class="interview-answer-actions flex flex-wrap items-center gap-2">
        <button type="submit" class={PRIMARY_SUBMIT_CLASS} disabled={props.pending || !props.valid}>
          {t("common.continue")}
        </button>
      </div>
    </form>
  );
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
}) {
  const question = props.question;
  const choices = interviewOptions(question);
  const initial = initialFormState(
    question,
    props.storageKey,
    props.initialAnswer,
    choices.customOptionIds,
    Boolean(props.onRequestCustomReply),
  );
  const [selected, setSelected] = createSignal<string[]>(initial.selected);
  const [customEnabled, setCustomEnabled] = createSignal(initial.customEnabled);
  const [customText, setCustomText] = createSignal(initial.customText);
  const retain = (answer: InterviewAnswer) => persistInterviewAnswer(props.storageKey, answer);
  const valid = () => selected().length > 0 || (customEnabled() && Boolean(customText().trim()));

  function choose(id: string, checked: boolean) {
    const ids = nextSelectedOptionIds(question.type, selected(), id, checked);
    setSelected(ids);
    if (question.type === "single-select") setCustomEnabled(false);
    retain({
      selectedOptionIds: ids,
      customText: question.type !== "single-select" && customEnabled() ? customText() : "",
    });
  }

  function toggleCustom(enabled: boolean) {
    setCustomEnabled(enabled);
    const nextIds = question.type === "single-select" ? [] : selected();
    if (question.type === "single-select") setSelected([]);
    retain({ selectedOptionIds: nextIds, customText: enabled ? customText() : "" });
  }

  // Unified-composer mode: Telegram-Poll style options inside the assistant bubble, zero Pause clutter!
  if (props.onRequestCustomReply) {
    if (question.type === "free-text") return null;
    if (question.type === "single-select" && props.onQuickAnswer) {
      return (
        <QuickSingleSelectChoices
          options={choices.options}
          pending={props.pending}
          onQuickAnswer={props.onQuickAnswer}
        />
      );
    }
    return (
      <QuickMultiSelectForm
        options={choices.options}
        selected={selected()}
        pending={props.pending}
        onChoose={choose}
        onSubmit={props.onSubmit}
        onQuickAnswer={props.onQuickAnswer}
      />
    );
  }

  return (
    <ClassicInterviewForm
      question={question}
      choices={choices}
      selected={selected()}
      customEnabled={customEnabled()}
      customText={customText()}
      pending={props.pending}
      valid={valid()}
      storageKey={props.storageKey}
      onChoose={choose}
      onToggleCustom={toggleCustom}
      onCustomTextInput={(text) => {
        setCustomText(text);
        retain({ selectedOptionIds: selected(), customText: text });
      }}
      onSubmit={props.onSubmit}
    />
  );
}

function QuestionPromptContent(props: {
  body: string;
  questionMessageHTML: string;
  onCitationClick: (event: MouseEvent & { currentTarget: HTMLDivElement }) => void;
}) {
  return (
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
}

function questionCopyText(entry: ConversationEntry): string {
  return [String(entry.payload["message"] ?? ""), entry.body].filter(Boolean).join("\n\n");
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
  const clock = () => formatChatClock(entry.createdAt);
  return (
    <>
      <article
        class="agent-message assistant conversation-question is-answered group/msg relative min-w-0 shrink-0 grid gap-1.5 box-border w-fit max-w-[90%] self-start mt-2.5 first:mt-0 py-2 px-3 border border-[color-mix(in_srgb,var(--line-subtle)_85%,var(--glass-border))] rounded-[16px_16px_16px_4px] bg-[color-mix(in_srgb,var(--material-card)_70%,transparent)] text-ink animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none [&>p]:m-0 [&>p]:text-ink-muted [&>p]:text-sm [&>p]:leading-[var(--leading-body)] [&>strong]:text-sm [&>strong]:font-semibold [&>strong]:leading-[1.45]"
        id={`conversation-entry-${entry.id}`}
        tabindex="-1"
        title={clock() || undefined}
      >
        <QuestionPromptContent
          body={entry.body}
          questionMessageHTML={props.questionMessageHTML}
          onCitationClick={props.onCitationClick}
        />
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
        <Show when={clock()}>{(time) => <time class={BUBBLE_TIME_CLASS}>{time()}</time>}</Show>
        <MessageCopy text={questionCopyText(entry)} scope={entry.id} />
      </article>
      <Show when={props.answerSummary}>
        {(summary) => (
          <article
            class={`${USER_BUBBLE_BASE} is-poll-answer mt-1.5`}
            id={`conversation-entry-${entry.id}-answer`}
            tabindex="-1"
          >
            <small class="sr-only">{t("common.chatYourAnswer")}</small>
            <div class={USER_BUBBLE_SURFACE}>
              <div class={USER_MARKDOWN_BODY_CLASS} innerHTML={markdownHTML(summary())} />
            </div>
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
        class="agent-message assistant conversation-question group/msg relative min-w-0 shrink-0 grid gap-1.5 box-border w-[90%] max-w-[90%] self-start mt-2.5 first:mt-0 py-2 px-3 border border-[color-mix(in_srgb,var(--line-accent)_75%,var(--line-subtle))] rounded-[16px_16px_16px_4px] bg-[color-mix(in_srgb,var(--material-card)_86%,transparent)] text-ink animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none"
        id={`conversation-entry-${entry.id}`}
        tabindex="-1"
        title={formatChatClock(entry.createdAt) || undefined}
      >
        <QuestionPromptContent
          body={entry.body}
          questionMessageHTML={questionMessageHTML()}
          onCitationClick={handleCitationClick}
        />
        <MessageCopy text={questionCopyText(entry)} scope={entry.id} />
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
