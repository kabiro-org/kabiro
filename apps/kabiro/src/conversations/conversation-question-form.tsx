import { createSignal, For, Show } from "solid-js";
import {
  type InterviewAnswer,
  type InterviewQuestion,
  interviewAnswerInput,
} from "#domain/conversation/conversation";
import { composerKeyDown, resizeComposer } from "../assistant-interaction";
import { attachmentText, readAttachmentContent } from "../attachments/composer";
import { TextareaAttachments } from "../attachments/ui";
import { t } from "../i18n/client";
import { Checkbox } from "../ui/checkbox";
import { Textarea } from "../ui/input";
import { InlineCodeText } from "./conversation-message-parts";
import { interviewOptions } from "./interview-options";

const INTERVIEW_OPTIONS_CLASS =
  "interview-options grid min-w-0 m-0 p-0 border-0 gap-1.5 [&>label]:grid [&>label]:grid-cols-[auto_minmax(0,1fr)] [&>label]:items-start [&>label]:gap-2 [&>label]:py-1.5 [&>label]:px-2 [&>label]:border [&>label]:border-line-subtle [&>label]:rounded-xs [&>label]:bg-input [&>label]:cursor-pointer [&>label]:font-[inherit] [&>label]:tracking-normal [&>label]:normal-case max-[760px]:[&>label]:min-w-11 max-[760px]:[&>label]:min-h-11 pointer-coarse:[&>label]:min-w-11 pointer-coarse:[&>label]:min-h-11 [&_input]:size-[0.9rem] [&_input]:mt-0.5 [&_input]:mb-0 [&_input]:mx-0 [&_input]:p-0 [&_input]:accent-river-deep [&>label>span]:grid [&>label>span]:gap-1 [&>label>span]:text-sm [&_strong]:text-sm [&_strong]:font-medium [&_small]:text-ink-muted [&_small]:font-sans [&_small]:text-xs [&_small]:font-normal [&_small]:leading-[1.45] [&_small]:tracking-normal [&_small]:normal-case";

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

function QuickSingleSelectChoices(props: {
  options: ReturnType<typeof interviewOptions>["options"];
  pending: boolean;
  onQuickAnswer: (answer: { selectedOptionIds: string[]; customText: string }) => void;
}) {
  return (
    <div class="interview-quick-choices flex flex-col gap-1.5 mt-1">
      <fieldset
        class="interview-choice-chips flex flex-col gap-1 m-0 p-0 border-0"
        aria-label={t("common.chatAnswerOptionsAria")}
      >
        <For each={props.options}>
          {(option) => (
            <button
              type="button"
              class="interview-choice-chip flex flex-col gap-0.5 w-full py-2 px-2.5 border border-[color-mix(in_srgb,var(--line-subtle)_85%,transparent)] rounded-sm bg-[color-mix(in_srgb,var(--material-window)_72%,transparent)] text-ink text-left cursor-pointer transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-line-accent hover:not-disabled:bg-river-soft"
              disabled={props.pending}
              onClick={() =>
                props.onQuickAnswer({ selectedOptionIds: [option.id], customText: "" })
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
        <button
          type="submit"
          class="agent-control primary ms-auto inline-flex h-8 items-center justify-center gap-1.5 px-2 border border-transparent rounded-xs text-ink-inverse bg-river-deep text-sm max-[760px]:min-w-11 max-[760px]:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11"
          disabled={props.pending || !props.valid}
        >
          {t("common.continue")}
        </button>
      </div>
    </form>
  );
}

export function InterviewAnswerForm(props: {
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
