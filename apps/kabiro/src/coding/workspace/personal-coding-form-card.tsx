import { createMemo, createStore, For, Show, type StoreSetter, snapshot, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import { formatPlural, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import type {
  PersonalCodingDirtyFile,
  PersonalCodingFormField,
  PersonalCodingPendingForm,
} from "./contracts";

type AnswerValue = string | number | boolean | string[];
export type PersonalCodingFormAnswer = Record<string, AnswerValue>;

type FormState = {
  answers: PersonalCodingFormAnswer;
  customText: Record<string, string>;
  usingCustom: Record<string, boolean>;
};

const RECOMMENDED = /(\(recommended\)|\[recommended\]|\brecommended\b)/i;
const TEXT_INPUT_CLASS =
  "w-full h-8 min-h-8 px-2.5 py-0 border border-line-subtle rounded-xs bg-input text-xs text-ink placeholder:text-ink-faint transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard focus-visible:outline-2 focus-visible:outline-focus focus-visible:-outline-offset-1 focus-visible:border-line-accent disabled:cursor-not-allowed disabled:opacity-50";

const choiceModeOf = (f: PersonalCodingFormField): "single" | "multi" | undefined =>
  f.options?.length
    ? f.type === "string"
      ? "single"
      : f.type === "multiselect"
        ? "multi"
        : undefined
    : undefined;
const splitCustom = (raw: string) =>
  raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
const nonEmptyStrings = (value: unknown) =>
  Array.isArray(value)
    ? value.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
    : [];

function initChoice(field: PersonalCodingFormField, mode: "single" | "multi", state: FormState) {
  const options = field.options ?? [];
  if (mode === "single") {
    if (typeof field.default === "string" && field.default.length > 0) {
      if (options.some((o) => o.value === field.default)) {
        state.answers[field.key] = field.default;
        return;
      }
      if (field.custom) {
        state.answers[field.key] = "";
        state.customText[field.key] = field.default;
        state.usingCustom[field.key] = true;
        return;
      }
    }
    state.answers[field.key] = options.find((o) => RECOMMENDED.test(o.label))?.value ?? "";
    return;
  }
  if (!Array.isArray(field.default)) {
    state.answers[field.key] = options.filter((o) => RECOMMENDED.test(o.label)).map((o) => o.value);
    return;
  }
  const known = new Set(options.map((o) => o.value));
  const entries = nonEmptyStrings(field.default);
  state.answers[field.key] = [...new Set(entries.filter((e) => known.has(e)))];
  if (field.custom) {
    const extras = entries.filter((e) => !known.has(e)).map((e) => e.trim());
    if (extras.length) state.customText[field.key] = extras.join(", ");
  }
}

function initField(field: PersonalCodingFormField, state: FormState) {
  const mode = choiceModeOf(field);
  if (mode) return initChoice(field, mode, state);
  if (field.type === "boolean")
    state.answers[field.key] = typeof field.default === "boolean" ? field.default : false;
  else if (field.type === "multiselect")
    state.answers[field.key] = nonEmptyStrings(field.default)
      .map((e) => e.trim())
      .join(", ");
  else if (
    (field.type === "number" || field.type === "integer") &&
    typeof field.default === "number" &&
    Number.isFinite(field.default)
  )
    state.answers[field.key] = String(field.default);
  else state.answers[field.key] = typeof field.default === "string" ? field.default : "";
}

function buildInitialFormState(fields: readonly PersonalCodingFormField[]): FormState {
  const state: FormState = { answers: {}, customText: {}, usingCustom: {} };
  for (const field of fields) initField(field, state);
  return state;
}

function isFieldValid(field: PersonalCodingFormField, state: FormState): boolean {
  if (field.type === "boolean") return true;
  const raw = state.answers[field.key];
  const custom = state.customText[field.key] ?? "";
  const mode = choiceModeOf(field);
  if (mode === "single")
    return (
      !field.required ||
      (state.usingCustom[field.key]
        ? custom.trim().length > 0
        : typeof raw === "string" && raw.length > 0)
    );
  if (mode === "multi")
    return (
      !field.required ||
      (Array.isArray(raw) && raw.length > 0) ||
      (Boolean(field.custom) && splitCustom(custom).length > 0)
    );
  const text = typeof raw === "string" ? raw : "";
  const trimmed = text.trim();
  if (field.type === "multiselect") return !field.required || splitCustom(text).length > 0;
  if (field.type === "number" || field.type === "integer") {
    if (!trimmed) return !field.required;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && (field.type === "number" || Number.isInteger(parsed));
  }
  return !field.required || trimmed.length > 0;
}

function serializeScalar(field: PersonalCodingFormField, text: string): AnswerValue | undefined {
  const trimmed = text.trim();
  if (field.type === "number" || field.type === "integer") {
    const parsed = trimmed ? Number(trimmed) : Number.NaN;
    if (!Number.isFinite(parsed)) return undefined;
    return field.type === "integer" ? Math.trunc(parsed) : parsed;
  }
  if (field.type === "multiselect") return [...new Set(splitCustom(text))];
  return trimmed || field.required ? trimmed : undefined;
}

function serializeField(field: PersonalCodingFormField, state: FormState): AnswerValue | undefined {
  const raw = state.answers[field.key];
  const custom = state.customText[field.key] ?? "";
  const mode = choiceModeOf(field);
  if (field.type === "boolean") return Boolean(raw);
  if (mode === "single") {
    const s = state.usingCustom[field.key] ? custom.trim() : typeof raw === "string" ? raw : "";
    return s || field.required ? s : undefined;
  }
  if (mode === "multi")
    return [
      ...new Set([
        ...(Array.isArray(raw) ? raw : []),
        ...(field.custom ? splitCustom(custom) : []),
      ]),
    ];
  return serializeScalar(field, typeof raw === "string" ? raw : "");
}

function buildAnswerPayload(
  fields: readonly PersonalCodingFormField[],
  state: FormState,
): PersonalCodingFormAnswer {
  const answer: PersonalCodingFormAnswer = {};
  for (const field of fields) {
    const value = serializeField(field, state);
    if (value !== undefined) answer[field.key] = value;
  }
  return answer;
}

function OptionCopy(props: { label: string; description?: string | undefined }) {
  return (
    <span class="flex min-w-0 flex-1 flex-col gap-0.5">
      <span class="text-xs font-medium leading-tight text-ink">{props.label}</span>
      <Show when={props.description}>
        {(desc) => <span class="text-[11px] leading-snug text-ink-muted">{desc()}</span>}
      </Show>
    </span>
  );
}

function FormChoiceList(props: {
  formId: string;
  field: PersonalCodingFormField;
  mode: "single" | "multi";
  labelText: string;
  state: FormState;
  disabled: boolean;
  onPatch: StoreSetter<FormState>;
}) {
  const customText = () => props.state.customText[props.field.key] ?? "";
  const usingCustom = () => Boolean(props.state.usingCustom[props.field.key]);
  const isSelected = (value: string) => {
    const v = props.state.answers[props.field.key];
    return props.mode === "single"
      ? !usingCustom() && typeof v === "string" && v === value
      : Array.isArray(v) && v.includes(value);
  };

  return (
    <fieldset
      aria-label={props.labelText}
      class="m-0 -mx-3 flex flex-col divide-y divide-line-subtle/75 border-0 border-y border-line-subtle/80 p-0"
    >
      <For each={props.field.options ?? []}>
        {(option) => {
          const selected = () => isSelected(option.value);
          const onSelect = (checked: boolean) =>
            props.onPatch((draft) => {
              if (props.mode === "single") {
                draft.answers[props.field.key] = option.value;
                draft.usingCustom[props.field.key] = false;
                return;
              }
              const list = Array.isArray(draft.answers[props.field.key])
                ? (draft.answers[props.field.key] as string[])
                : [];
              draft.answers[props.field.key] = checked
                ? list.includes(option.value)
                  ? list
                  : [...list, option.value]
                : list.filter((item) => item !== option.value);
            });
          return (
            <label
              class={`flex items-start gap-2 w-full px-3 py-2 text-left cursor-pointer transition-colors duration-[var(--duration-fast)] ease-standard has-[input:focus-visible]:outline-2 has-[input:focus-visible]:-outline-offset-2 has-[input:focus-visible]:outline-focus ${
                props.disabled ? "cursor-not-allowed opacity-50" : ""
              } ${selected() ? "bg-river-soft/65 text-ink" : "bg-transparent text-ink hover:bg-river-soft/35"}`}
            >
              <Show
                when={props.mode === "single"}
                fallback={
                  <Checkbox
                    class="mt-0.5"
                    disabled={props.disabled}
                    checked={selected()}
                    onCheckedChange={(next) => onSelect(next === true)}
                  />
                }
              >
                <input
                  type="radio"
                  class="sr-only"
                  name={`pc-form-${props.formId}-${props.field.key}`}
                  value={option.value}
                  checked={selected()}
                  disabled={props.disabled}
                  onChange={() => onSelect(true)}
                />
                <span
                  class={`mt-0.5 inline-grid size-3.5 flex-none place-items-center rounded-full border transition-colors ${
                    selected()
                      ? "border-river-deep bg-river-deep"
                      : "border-line-default bg-transparent"
                  }`}
                  aria-hidden="true"
                >
                  <Show when={selected()}>
                    <span class="size-1.5 rounded-full bg-ink-inverse" />
                  </Show>
                </span>
              </Show>
              <OptionCopy label={option.label} description={option.description} />
            </label>
          );
        }}
      </For>
      <Show when={props.field.custom}>
        <div class="px-3 py-1.5">
          <Input
            type="text"
            disabled={props.disabled}
            class={`${TEXT_INPUT_CLASS} ${props.mode === "single" && usingCustom() ? "border-line-accent" : ""}`}
            aria-label={t("desktop.formCustomValueAria", { label: props.labelText })}
            placeholder={
              props.field.placeholder ||
              t(
                props.mode === "single"
                  ? "desktop.formCustomSinglePlaceholder"
                  : "desktop.formCustomMultiPlaceholder",
              )
            }
            value={customText()}
            onFocus={() => {
              if (props.mode === "single" && customText().trim())
                props.onPatch((draft) => {
                  draft.usingCustom[props.field.key] = true;
                });
            }}
            onValueChange={(value) =>
              props.onPatch((draft) => {
                draft.customText[props.field.key] = value;
                if (props.mode === "single")
                  draft.usingCustom[props.field.key] = value.trim().length > 0;
              })
            }
          />
        </div>
      </Show>
    </fieldset>
  );
}

export type PersonalCodingFormCardProps = {
  form: PersonalCodingPendingForm;
  submitting?: boolean | undefined;
  onReply: (answer: PersonalCodingFormAnswer) => void;
  onCancel: (message?: string) => void;
};

export function PersonalCodingFormCard(props: PersonalCodingFormCardProps) {
  const formID = createMemo(() => props.form.id);
  const [state, setState] = createStore<FormState>(
    () => {
      formID();
      return buildInitialFormState(untrack(() => props.form.fields));
    },
    { answers: {}, customText: {}, usingCustom: {} },
  );

  const isValid = createMemo(() => props.form.fields.every((field) => isFieldValid(field, state)));
  const isSubmitting = () => Boolean(props.submitting);
  const setAnswer = (key: string, value: AnswerValue) =>
    setState((draft) => {
      draft.answers[key] = value;
    });
  const submitCurrent = () => {
    if (!isSubmitting() && isValid())
      props.onReply(buildAnswerPayload(props.form.fields, snapshot(state)));
  };

  return (
    <form
      class="agent-message assistant flex w-[90%] max-w-[90%] self-start mt-2.5 flex-col overflow-hidden rounded-[16px_16px_16px_4px] border border-[color-mix(in_srgb,var(--line-accent)_75%,var(--line-subtle))] bg-[color-mix(in_srgb,var(--material-card)_86%,transparent)] text-ink animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none"
      aria-label={props.form.title}
      onSubmit={(e) => {
        e.preventDefault();
        submitCurrent();
      }}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault();
          submitCurrent();
        }
      }}
    >
      <div class="px-3 pt-2.5 pb-1">
        <h4 class="m-0 min-w-0 text-sm font-semibold leading-[1.35] text-ink">
          {props.form.title}
        </h4>
      </div>
      <div class="flex flex-col gap-2.5 px-3 py-1.5">
        <For each={props.form.fields}>
          {(field) => {
            const labelText = () => field.title || field.key;
            const mode = () => choiceModeOf(field);
            return (
              <div class="flex flex-col gap-1">
                <Show when={field.type !== "boolean"}>
                  <div class="flex items-baseline justify-between gap-2">
                    <span class="text-xs font-medium text-ink">
                      {labelText()}
                      <Show when={field.required}>
                        <span class="ml-0.5 text-river-deep" aria-hidden="true">
                          *
                        </span>
                      </Show>
                    </span>
                    <Show when={!field.required}>
                      <span class="text-[10.5px] text-ink-faint">{t("common.optional")}</span>
                    </Show>
                  </div>
                  <Show when={field.description}>
                    {(desc) => <p class="m-0 text-[11px] leading-snug text-ink-muted">{desc()}</p>}
                  </Show>
                </Show>
                <Show when={mode()}>
                  {(m) => (
                    <FormChoiceList
                      formId={props.form.id}
                      field={field}
                      mode={m()}
                      labelText={labelText()}
                      state={state}
                      disabled={isSubmitting()}
                      onPatch={setState}
                    />
                  )}
                </Show>
                <Show when={field.type === "boolean"}>
                  <label class="flex items-start gap-2 px-2.5 py-2 rounded-xs border border-line-subtle bg-input cursor-pointer transition-[border-color] duration-[var(--duration-fast)] ease-standard hover:border-line-strong">
                    <Checkbox
                      class="mt-0.5"
                      disabled={isSubmitting()}
                      checked={Boolean(state.answers[field.key])}
                      onCheckedChange={(checked) => setAnswer(field.key, checked === true)}
                    />
                    <OptionCopy label={labelText()} description={field.description} />
                  </label>
                </Show>
                <Show when={!mode() && field.type !== "boolean"}>
                  <Input
                    type={field.type === "number" || field.type === "integer" ? "number" : "text"}
                    step={
                      field.type === "integer" ? "1" : field.type === "number" ? "any" : undefined
                    }
                    disabled={isSubmitting()}
                    class={TEXT_INPUT_CLASS}
                    aria-label={labelText()}
                    placeholder={
                      field.placeholder ||
                      (field.type === "multiselect"
                        ? t("desktop.formCustomMultiPlaceholder")
                        : undefined)
                    }
                    value={
                      typeof state.answers[field.key] === "string"
                        ? (state.answers[field.key] as string)
                        : ""
                    }
                    onValueChange={(value) => setAnswer(field.key, value)}
                  />
                </Show>
              </div>
            );
          }}
        </For>
      </div>
      <div class="flex items-center justify-end gap-1.5 border-t border-line-subtle/75 px-3 py-1.5">
        <Button
          variant="ghost"
          size="xs"
          disabled={isSubmitting()}
          onClick={() => props.onCancel()}
        >
          {t("desktop.formSkip")}
        </Button>
        <Button type="submit" variant="primary" size="xs" disabled={props.submitting || !isValid()}>
          {props.submitting ? t("common.saving") : t("common.continue")}
        </Button>
      </div>
    </form>
  );
}

export type QueuedCodingPromptItem = {
  readonly id: string;
  readonly text: string;
  readonly focus?: StudioFocus | undefined;
};

function queuedPromptLabel(item: QueuedCodingPromptItem): string {
  const firstLine =
    item.text
      .split("\n")
      .find((line) => line.trim())
      ?.trim() ?? item.text.trim();
  const combined =
    item.focus?.label && firstLine
      ? `${item.focus.label}: ${firstLine}`
      : firstLine || item.focus?.label || "";
  return combined.length > 56 ? `${combined.slice(0, 55)}…` : combined;
}

const dirtyFileMarker = (status: PersonalCodingDirtyFile["status"]) =>
  status === "untracked" || status === "added" ? "+" : status === "deleted" ? "-" : "~";

export function PersonalCodingQueuedStrip(props: {
  items: readonly QueuedCodingPromptItem[];
  isAvailable: boolean;
  paused?: boolean | undefined;
  onRetry?: (() => void) | undefined;
  onRemove: (id: string) => void;
}) {
  const queuedLabel = () => t("desktop.formQueuedCount", { count: props.items.length });
  return (
    <div
      class="flex flex-col gap-1 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-accent)_32%,transparent)] px-3 py-1.5"
      role="status"
      aria-label={queuedLabel()}
    >
      <div class="flex items-center justify-between gap-2">
        <span class="font-sans text-[11px] font-medium text-river-deep">{queuedLabel()}</span>
        <div class="flex items-center gap-2">
          <Show when={!props.isAvailable}>
            <span class="font-sans text-[11px] text-ink-faint">{t("desktop.workspaceWaking")}</span>
          </Show>
          <Show when={props.paused && props.onRetry}>
            {(retry) => (
              <Button
                variant="quiet"
                size="xs"
                class="h-5 min-h-5 px-2 text-[10.5px]"
                onClick={() => retry()()}
              >
                {t("common.retry")}
              </Button>
            )}
          </Show>
        </div>
      </div>
      <div class="flex flex-wrap gap-1">
        <For each={props.items} keyed={(item) => item.id}>
          {(item) => (
            <span
              class="inline-flex max-w-full items-center gap-1 rounded-pill border border-line-subtle bg-card/85 py-0.5 pl-2 pr-1 text-[11px] text-ink"
              title={item().text}
            >
              <span class="min-w-0 max-w-[200px] truncate">{queuedPromptLabel(item())}</span>
              <button
                type="button"
                class="inline-grid size-4 flex-none place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-faint cursor-pointer hover:bg-chrome-hover hover:text-ink [&_svg]:size-2.5"
                aria-label={t("desktop.removeQueuedMessageAria")}
                onClick={() => props.onRemove(item().id)}
              >
                <Icon name="close" />
              </button>
            </span>
          )}
        </For>
      </div>
    </div>
  );
}

const diffLineClass = (line: string) =>
  line.startsWith("+") && !line.startsWith("+++")
    ? "bg-[color-mix(in_srgb,var(--color-success)_12%,transparent)] text-success"
    : line.startsWith("-") && !line.startsWith("---")
      ? "bg-[color-mix(in_srgb,var(--color-danger)_12%,transparent)] text-danger"
      : line.startsWith("@@")
        ? "text-river-deep bg-accent/40"
        : "text-ink-soft";

export function PersonalCodingChangeReceipt(props: {
  dirtyFiles: readonly PersonalCodingDirtyFile[];
  inlineDiff?: boolean | undefined;
  canUndoLast: boolean;
  diffOpen: boolean;
  activeDiff: { path: string; diff: string } | null;
  diffLoading: boolean;
  actionBusy: boolean;
  shipping: boolean;
  onToggleDiff: () => void;
  onUndoLast: () => void;
  onDiscard: (path?: string) => void;
  onOpenFileDiff: (path: string) => void;
  onShipToReview: () => void;
}) {
  const showInlineDiff = () => props.inlineDiff !== false;
  const fileCountLabel = () =>
    formatPlural(props.dirtyFiles.length, {
      one: "common.attachmentFileOne",
      other: "common.attachmentFileOther",
    });
  const countBadge = () => (
    <>
      <span class="size-1.5 flex-none rounded-full bg-success" aria-hidden="true" />
      <span>{fileCountLabel()}</span>
    </>
  );

  return (
    <div class="border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-window)_55%,transparent)] text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
        <Show
          when={showInlineDiff()}
          fallback={
            <span class="inline-flex items-center gap-1.5 text-xs font-medium text-ink">
              {countBadge()}
            </span>
          }
        >
          <button
            type="button"
            class="inline-flex items-center gap-1.5 border-0 bg-transparent p-0 text-xs font-medium text-ink cursor-pointer hover:text-river-deep focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus"
            aria-expanded={props.diffOpen ? "true" : "false"}
            onClick={() => props.onToggleDiff()}
          >
            {countBadge()}
          </button>
        </Show>
        <div class="flex items-center gap-2">
          <Show when={showInlineDiff()}>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-ink-muted hover:text-ink"
              onClick={() => props.onToggleDiff()}
            >
              {t("common.chatDiff")}
            </button>
          </Show>
          <Show when={props.canUndoLast}>
            <button
              type="button"
              disabled={props.actionBusy}
              class="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-ink-muted hover:text-ink disabled:opacity-45"
              onClick={() => props.onUndoLast()}
            >
              {t("desktop.workspaceUndoLast")}
            </button>
          </Show>
          <button
            type="button"
            disabled={props.shipping || props.actionBusy}
            class="inline-flex h-6 cursor-pointer items-center rounded-pill border border-line-accent bg-river-deep px-2.5 text-[11px] font-medium text-ink-inverse shadow-none transition-opacity hover:not-disabled:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
            onClick={() => props.onShipToReview()}
          >
            {props.shipping ? t("desktop.workspaceShipping") : t("desktop.workspaceShipToReview")}
          </button>
        </div>
      </div>
      <Show when={showInlineDiff() && props.diffOpen}>
        <div class="grid max-h-56 gap-1 overflow-y-auto border-t border-line-subtle bg-window/65 p-2">
          <div class="flex items-center justify-end px-1 pb-0.5">
            <button
              type="button"
              disabled={props.actionBusy}
              class="cursor-pointer border-0 bg-transparent p-0 font-sans text-[10.5px] font-medium text-ink-faint hover:text-danger disabled:opacity-45"
              onClick={() => props.onDiscard()}
            >
              {t("desktop.workspaceDiscardAll")}
            </button>
          </div>
          <For each={props.dirtyFiles}>
            {(file) => (
              <div class="grid gap-1">
                <div class="flex items-center justify-between gap-2 rounded-[5px] px-2 py-1 font-mono text-[11px] hover:bg-code/70">
                  <button
                    type="button"
                    class="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-ink"
                    onClick={() => props.onOpenFileDiff(file.path)}
                  >
                    <span class="mr-1.5 text-ink-faint">{dirtyFileMarker(file.status)}</span>
                    {file.path}
                  </button>
                  <button
                    type="button"
                    disabled={props.actionBusy}
                    class="flex-none cursor-pointer border-0 bg-transparent p-0 font-sans text-[10.5px] text-ink-faint hover:text-danger"
                    onClick={() => props.onDiscard(file.path)}
                  >
                    {t("common.discard")}
                  </button>
                </div>
                <Show when={props.activeDiff?.path === file.path}>
                  <div class="max-h-44 overflow-auto rounded-[6px] border border-line-subtle bg-code py-1 font-mono text-[10.5px] leading-[1.45]">
                    <Show
                      when={!props.diffLoading && props.activeDiff?.diff}
                      fallback={
                        <div class="px-2.5 py-1 text-ink-muted">
                          {props.diffLoading
                            ? t("desktop.workspaceLoadingDiff")
                            : t("desktop.workspaceNoDiff")}
                        </div>
                      }
                    >
                      <For each={(props.activeDiff?.diff ?? "").split("\n")}>
                        {(line) => (
                          <div class={`whitespace-pre px-2.5 ${diffLineClass(line)}`}>
                            {line || " "}
                          </div>
                        )}
                      </For>
                    </Show>
                  </div>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
