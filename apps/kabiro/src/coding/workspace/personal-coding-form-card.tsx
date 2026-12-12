import { createMemo, createSignal, For, Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import type {
  PersonalCodingDirtyFile,
  PersonalCodingFormField,
  PersonalCodingPendingForm,
} from "./contracts";

type FieldDraft =
  | {
      readonly kind: "single";
      readonly selected: string;
      readonly customText: string;
      readonly usingCustom: boolean;
    }
  | { readonly kind: "multi"; readonly selected: string[]; readonly customText: string }
  | { readonly kind: "boolean"; readonly checked: boolean }
  | { readonly kind: "text"; readonly value: string };

type FormDraftMap = Record<string, FieldDraft>;
type FieldOption = NonNullable<PersonalCodingFormField["options"]>[number];

const RECOMMENDED_PATTERN = /(\(recommended\)|\[recommended\]|\brecommended\b)/i;

function isRecommendedLabel(label: string): boolean {
  return RECOMMENDED_PATTERN.test(label);
}

function isChoiceSingleField(field: PersonalCodingFormField): boolean {
  return field.type === "string" && Boolean(field.options && field.options.length > 0);
}

function isMultiSelectField(field: PersonalCodingFormField): boolean {
  return field.type === "multiselect" && Boolean(field.options && field.options.length > 0);
}

function defaultSingleDraft(
  field: PersonalCodingFormField,
  options: readonly FieldOption[],
): FieldDraft {
  if (typeof field.default === "string" && field.default.length > 0) {
    const exact = options.find((opt) => opt.value === field.default);
    if (exact) {
      return { kind: "single", selected: exact.value, customText: "", usingCustom: false };
    }
    if (field.custom) {
      return { kind: "single", selected: "", customText: field.default, usingCustom: true };
    }
  }
  const recommended = options.find((opt) => isRecommendedLabel(opt.label));
  return {
    kind: "single",
    selected: recommended?.value ?? "",
    customText: "",
    usingCustom: false,
  };
}

function defaultMultiDraft(
  field: PersonalCodingFormField,
  options: readonly FieldOption[],
): FieldDraft {
  if (!Array.isArray(field.default)) {
    const recommended = options
      .filter((opt) => isRecommendedLabel(opt.label))
      .map((opt) => opt.value);
    return { kind: "multi", selected: recommended, customText: "" };
  }
  const optionValues = new Set(options.map((opt) => opt.value));
  const selected: string[] = [];
  const extras: string[] = [];
  for (const entry of field.default) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    if (optionValues.has(entry)) {
      if (!selected.includes(entry)) selected.push(entry);
    } else if (field.custom) {
      extras.push(entry.trim());
    }
  }
  return { kind: "multi", selected, customText: extras.join(", ") };
}

function splitCustomValues(raw: string): string[] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function defaultScalarDraft(field: PersonalCodingFormField): FieldDraft {
  if (field.type === "boolean") {
    return { kind: "boolean", checked: typeof field.default === "boolean" ? field.default : false };
  }
  if (field.type === "multiselect") {
    const values = Array.isArray(field.default)
      ? field.default
          .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
          .map((entry) => entry.trim())
      : [];
    return { kind: "text", value: values.join(", ") };
  }
  if (field.type === "number" || field.type === "integer") {
    if (typeof field.default === "number" && Number.isFinite(field.default)) {
      return { kind: "text", value: String(field.default) };
    }
    return { kind: "text", value: typeof field.default === "string" ? field.default : "" };
  }
  return { kind: "text", value: typeof field.default === "string" ? field.default : "" };
}

function defaultDraftForField(field: PersonalCodingFormField): FieldDraft {
  const options = field.options ?? [];
  if (isChoiceSingleField(field)) return defaultSingleDraft(field, options);
  if (isMultiSelectField(field)) return defaultMultiDraft(field, options);
  return defaultScalarDraft(field);
}

function buildInitialDrafts(fields: readonly PersonalCodingFormField[]): FormDraftMap {
  const drafts: FormDraftMap = {};
  for (const field of fields) {
    drafts[field.key] = defaultDraftForField(field);
  }
  return drafts;
}

function isNumericValid(type: "number" | "integer", raw: string, required: boolean): boolean {
  if (!raw) return !required;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return false;
  return type === "integer" ? Number.isInteger(parsed) : true;
}

function isFieldValid(field: PersonalCodingFormField, draft: FieldDraft | undefined): boolean {
  if (!draft) return !field.required;
  if (draft.kind === "boolean") return true;
  if (draft.kind === "single") {
    if (!field.required) return true;
    return draft.usingCustom ? draft.customText.trim().length > 0 : draft.selected.length > 0;
  }
  if (draft.kind === "multi") {
    if (!field.required) return true;
    return (
      draft.selected.length > 0 ||
      (Boolean(field.custom) && splitCustomValues(draft.customText).length > 0)
    );
  }
  const trimmed = draft.value.trim();
  if (field.type === "multiselect") {
    return !field.required || splitCustomValues(draft.value).length > 0;
  }
  if (field.type === "number" || field.type === "integer") {
    return isNumericValid(field.type, trimmed, Boolean(field.required));
  }
  return !field.required || trimmed.length > 0;
}

type PersonalCodingFormAnswerValue = string | number | boolean | string[];
export type PersonalCodingFormAnswer = Record<string, PersonalCodingFormAnswerValue>;

function serializeTextDraft(
  field: PersonalCodingFormField,
  raw: string,
): PersonalCodingFormAnswerValue | undefined {
  const trimmed = raw.trim();
  if (field.type === "number" || field.type === "integer") {
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return undefined;
    return field.type === "integer" ? Math.trunc(parsed) : parsed;
  }
  if (field.type === "multiselect") {
    const out: string[] = [];
    for (const item of splitCustomValues(raw)) {
      if (!out.includes(item)) out.push(item);
    }
    return out;
  }
  return trimmed || field.required ? trimmed : undefined;
}

function serializeFieldDraft(
  field: PersonalCodingFormField,
  draft: FieldDraft,
): PersonalCodingFormAnswerValue | undefined {
  if (draft.kind === "boolean") return draft.checked;
  if (draft.kind === "single") {
    const value = draft.usingCustom ? draft.customText.trim() : draft.selected;
    return value || field.required ? value : undefined;
  }
  if (draft.kind === "multi") {
    const out = [...draft.selected];
    if (field.custom) {
      for (const item of splitCustomValues(draft.customText)) {
        if (!out.includes(item)) out.push(item);
      }
    }
    return out;
  }
  return serializeTextDraft(field, draft.value);
}

function buildAnswerPayload(
  fields: readonly PersonalCodingFormField[],
  drafts: FormDraftMap,
): PersonalCodingFormAnswer {
  const answer: PersonalCodingFormAnswer = {};
  for (const field of fields) {
    const value = serializeFieldDraft(field, drafts[field.key] ?? defaultDraftForField(field));
    if (value !== undefined) answer[field.key] = value;
  }
  return answer;
}

const TEXT_INPUT_CLASS =
  "w-full h-8 min-h-8 px-2.5 py-0 border border-line-subtle rounded-xs bg-input text-xs text-ink placeholder:text-ink-faint transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard focus-visible:outline-2 focus-visible:outline-focus focus-visible:-outline-offset-1 focus-visible:border-line-accent disabled:cursor-not-allowed disabled:opacity-50";

function FormBooleanField(props: {
  field: PersonalCodingFormField;
  draft: FieldDraft;
  labelText: string;
  disabled: boolean;
  onUpdate: (next: FieldDraft) => void;
}) {
  return (
    <label class="flex items-start gap-2 px-2.5 py-2 rounded-xs border border-line-subtle bg-input cursor-pointer transition-[border-color] duration-[var(--duration-fast)] ease-standard hover:border-line-strong">
      <Checkbox
        class="mt-0.5"
        disabled={props.disabled}
        checked={props.draft.kind === "boolean" ? props.draft.checked : false}
        onCheckedChange={(nextChecked) =>
          props.onUpdate({ kind: "boolean", checked: nextChecked === true })
        }
      />
      <span class="flex min-w-0 flex-1 flex-col gap-0.5">
        <span class="text-xs font-medium leading-tight text-ink">{props.labelText}</span>
        <Show when={props.field.description}>
          {(desc) => <span class="text-[11px] leading-snug text-ink-muted">{desc()}</span>}
        </Show>
      </span>
    </label>
  );
}

function FormScalarInput(props: {
  field: PersonalCodingFormField;
  draft: FieldDraft;
  labelText: string;
  disabled: boolean;
  onUpdate: (next: FieldDraft) => void;
}) {
  const inputType = () =>
    props.field.type === "number" || props.field.type === "integer" ? "number" : "text";
  const step = () =>
    props.field.type === "integer" ? "1" : props.field.type === "number" ? "any" : undefined;
  const placeholder = () =>
    props.field.placeholder ||
    (props.field.type === "multiselect" ? t("desktop.formCustomMultiPlaceholder") : undefined);

  return (
    <Input
      type={inputType()}
      step={step()}
      disabled={props.disabled}
      class={TEXT_INPUT_CLASS}
      aria-label={props.labelText}
      placeholder={placeholder()}
      value={props.draft.kind === "text" ? props.draft.value : ""}
      onValueChange={(value) => props.onUpdate({ kind: "text", value })}
    />
  );
}

export type PersonalCodingFormCardProps = {
  form: PersonalCodingPendingForm;
  submitting?: boolean | undefined;
  onReply: (answer: PersonalCodingFormAnswer) => void;
  onCancel: (message?: string) => void;
};

export function PersonalCodingFormCard(props: PersonalCodingFormCardProps) {
  const [drafts, setDrafts] = createSignal<FormDraftMap>(buildInitialDrafts(props.form.fields));

  createChangeEffect(
    () => props.form.id,
    () => {
      setDrafts(buildInitialDrafts(props.form.fields));
    },
  );

  const isValid = createMemo(() => {
    const current = drafts();
    return props.form.fields.every((field) => isFieldValid(field, current[field.key]));
  });

  const isSubmitting = () => Boolean(props.submitting);

  function updateField(key: string, next: FieldDraft) {
    setDrafts((prev) => ({ ...prev, [key]: next }));
  }

  function submitCurrent() {
    if (isSubmitting() || !isValid()) return;
    props.onReply(buildAnswerPayload(props.form.fields, drafts()));
  }

  return (
    <form
      class="flex flex-col overflow-hidden rounded-md border border-line-accent bg-card [background-image:var(--glass-sheen)] shadow-control animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none"
      aria-label={props.form.title}
      onSubmit={(event) => {
        event.preventDefault();
        submitCurrent();
      }}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          submitCurrent();
        }
      }}
    >
      <div class="flex items-center justify-between gap-2 border-b border-line-subtle/80 bg-[color-mix(in_srgb,var(--material-accent)_35%,transparent)] px-3.5 py-2">
        <div class="flex min-w-0 items-center gap-2">
          <span
            class="inline-grid size-5 flex-none place-items-center rounded-pill bg-accent text-river-deep [&_svg]:size-3"
            aria-hidden="true"
          >
            <Icon name="agent" />
          </span>
          <h4 class="m-0 min-w-0 truncate text-xs font-semibold text-ink">{props.form.title}</h4>
        </div>
      </div>

      <div class="flex max-h-[42vh] flex-col gap-3 overflow-y-auto px-3.5 py-2.5 [scrollbar-width:thin] [scrollbar-color:var(--line-strong)_transparent]">
        <For each={props.form.fields}>
          {(field) => {
            const fieldDraft = () => drafts()[field.key] ?? defaultDraftForField(field);
            const labelText = () => field.title || field.key;

            return (
              <div class="flex flex-col gap-1.5">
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

                <Show when={isChoiceSingleField(field)}>
                  <fieldset aria-label={labelText()} class="m-0 flex flex-col gap-1 border-0 p-0">
                    <For each={field.options ?? []}>
                      {(option) => {
                        const selected = () => {
                          const d = fieldDraft();
                          return (
                            d.kind === "single" && !d.usingCustom && d.selected === option.value
                          );
                        };
                        return (
                          <label
                            class={`flex items-start gap-2 w-full px-2.5 py-1.5 rounded-xs border text-left cursor-pointer transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-1 has-[input:focus-visible]:outline-focus ${
                              props.submitting ? "cursor-not-allowed opacity-50" : ""
                            } ${
                              selected()
                                ? "border-line-accent bg-river-soft/75 text-ink"
                                : "border-line-subtle bg-input text-ink hover:border-line-strong"
                            }`}
                          >
                            <input
                              type="radio"
                              class="sr-only"
                              name={`pc-form-${props.form.id}-${field.key}`}
                              value={option.value}
                              checked={selected()}
                              disabled={isSubmitting()}
                              onChange={() => {
                                const current = fieldDraft();
                                updateField(field.key, {
                                  kind: "single",
                                  selected: option.value,
                                  customText: current.kind === "single" ? current.customText : "",
                                  usingCustom: false,
                                });
                              }}
                            />
                            <span
                              class={`mt-0.5 inline-grid size-3.5 flex-none place-items-center rounded-full border transition-colors ${
                                selected()
                                  ? "border-river-deep bg-river-deep"
                                  : "border-line-default bg-card"
                              }`}
                              aria-hidden="true"
                            >
                              <Show when={selected()}>
                                <span class="size-1.5 rounded-full bg-white" />
                              </Show>
                            </span>
                            <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                              <span class="text-xs font-medium leading-tight text-ink">
                                {option.label}
                              </span>
                              <Show when={option.description}>
                                {(desc) => (
                                  <span class="text-[11px] leading-snug text-ink-muted">
                                    {desc()}
                                  </span>
                                )}
                              </Show>
                            </span>
                          </label>
                        );
                      }}
                    </For>
                    <Show when={field.custom}>
                      <div class="mt-0.5">
                        <Input
                          type="text"
                          disabled={isSubmitting()}
                          class={`${TEXT_INPUT_CLASS} ${
                            fieldDraft().kind === "single" &&
                            (fieldDraft() as Extract<FieldDraft, { kind: "single" }>).usingCustom
                              ? "border-line-accent"
                              : ""
                          }`}
                          aria-label={t("desktop.formCustomValueAria", { label: labelText() })}
                          placeholder={
                            field.placeholder || t("desktop.formCustomSinglePlaceholder")
                          }
                          value={
                            fieldDraft().kind === "single"
                              ? (fieldDraft() as Extract<FieldDraft, { kind: "single" }>).customText
                              : ""
                          }
                          onFocus={() => {
                            const current = fieldDraft();
                            if (current.kind === "single" && current.customText.trim()) {
                              updateField(field.key, { ...current, usingCustom: true });
                            }
                          }}
                          onValueChange={(value) => {
                            const current = fieldDraft();
                            updateField(field.key, {
                              kind: "single",
                              selected: current.kind === "single" ? current.selected : "",
                              customText: value,
                              usingCustom: value.trim().length > 0,
                            });
                          }}
                        />
                      </div>
                    </Show>
                  </fieldset>
                </Show>

                <Show when={isMultiSelectField(field)}>
                  <div class="flex flex-col gap-1">
                    <For each={field.options ?? []}>
                      {(option) => {
                        const checked = () => {
                          const d = fieldDraft();
                          return d.kind === "multi" && d.selected.includes(option.value);
                        };
                        return (
                          <label
                            class={`flex items-start gap-2 px-2.5 py-1.5 rounded-xs border cursor-pointer transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard ${
                              checked()
                                ? "border-line-accent bg-river-soft/75"
                                : "border-line-subtle bg-input hover:border-line-strong"
                            }`}
                          >
                            <Checkbox
                              class="mt-0.5"
                              disabled={isSubmitting()}
                              checked={checked()}
                              onCheckedChange={(nextChecked) => {
                                const current = fieldDraft();
                                const prev = current.kind === "multi" ? current.selected : [];
                                const selected =
                                  nextChecked === true
                                    ? prev.includes(option.value)
                                      ? prev
                                      : [...prev, option.value]
                                    : prev.filter((item) => item !== option.value);
                                updateField(field.key, {
                                  kind: "multi",
                                  selected,
                                  customText: current.kind === "multi" ? current.customText : "",
                                });
                              }}
                            />
                            <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                              <span class="text-xs font-medium leading-tight text-ink">
                                {option.label}
                              </span>
                              <Show when={option.description}>
                                {(desc) => (
                                  <span class="text-[11px] leading-snug text-ink-muted">
                                    {desc()}
                                  </span>
                                )}
                              </Show>
                            </span>
                          </label>
                        );
                      }}
                    </For>
                    <Show when={field.custom}>
                      <div class="mt-0.5">
                        <Input
                          type="text"
                          disabled={isSubmitting()}
                          class={TEXT_INPUT_CLASS}
                          aria-label={t("desktop.formCustomValueAria", { label: labelText() })}
                          placeholder={field.placeholder || t("desktop.formCustomMultiPlaceholder")}
                          value={
                            fieldDraft().kind === "multi"
                              ? (fieldDraft() as Extract<FieldDraft, { kind: "multi" }>).customText
                              : ""
                          }
                          onValueChange={(value) => {
                            const current = fieldDraft();
                            updateField(field.key, {
                              kind: "multi",
                              selected: current.kind === "multi" ? current.selected : [],
                              customText: value,
                            });
                          }}
                        />
                      </div>
                    </Show>
                  </div>
                </Show>

                <Show when={field.type === "boolean"}>
                  <FormBooleanField
                    field={field}
                    draft={fieldDraft()}
                    labelText={labelText()}
                    disabled={isSubmitting()}
                    onUpdate={(next) => updateField(field.key, next)}
                  />
                </Show>

                <Show
                  when={
                    !isChoiceSingleField(field) &&
                    !isMultiSelectField(field) &&
                    field.type !== "boolean"
                  }
                >
                  <FormScalarInput
                    field={field}
                    draft={fieldDraft()}
                    labelText={labelText()}
                    disabled={isSubmitting()}
                    onUpdate={(next) => updateField(field.key, next)}
                  />
                </Show>
              </div>
            );
          }}
        </For>
      </div>

      <div class="flex items-center justify-between gap-2 border-t border-line-subtle/80 bg-window/55 px-3.5 py-2">
        <span class="font-mono text-[10.5px] text-ink-faint">⌘↵</span>
        <div class="flex items-center gap-1.5">
          <Button
            variant="ghost"
            size="xs"
            disabled={isSubmitting()}
            onClick={() => props.onCancel()}
          >
            {t("desktop.formSkip")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="xs"
            disabled={props.submitting || !isValid()}
          >
            {props.submitting ? t("common.saving") : t("common.continue")}
          </Button>
        </div>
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

function dirtyFileMarker(status: PersonalCodingDirtyFile["status"]): string {
  if (status === "untracked" || status === "added") return "+";
  if (status === "deleted") return "-";
  return "~";
}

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
      class="flex flex-col gap-1.5 rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-accent)_45%,var(--material-card))] px-2.5 py-1.5"
      role="status"
      aria-label={queuedLabel()}
    >
      <div class="flex items-center justify-between gap-2">
        <span class="font-mono text-[10.5px] font-semibold tracking-[0.04em] uppercase text-river-deep">
          {queuedLabel()}
        </span>
        <div class="flex items-center gap-2">
          <Show when={!props.isAvailable}>
            <span class="font-mono text-[10.5px] text-ink-faint">
              {t("desktop.workspaceWaking")}
            </span>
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
      <div class="flex flex-wrap gap-1.5">
        <For each={props.items} keyed={(item) => item.id}>
          {(item) => (
            <span
              class="inline-flex max-w-full items-center gap-1 rounded-pill border border-line-subtle bg-card/90 py-0.5 pl-2 pr-1 text-[11px] text-ink"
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

export function PersonalCodingChangeReceipt(props: {
  dirtyFiles: readonly PersonalCodingDirtyFile[];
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
  const fileCountLabel = () =>
    t("desktop.workspaceFilesChanged", { count: String(props.dirtyFiles.length) });

  return (
    <div class="overflow-hidden rounded-sm border border-line-subtle bg-card/90 text-xs shadow-control">
      <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
        <button
          type="button"
          class="inline-flex items-center gap-2 border-0 bg-transparent p-0 text-xs font-medium text-ink cursor-pointer hover:text-river-deep focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus"
          aria-expanded={props.diffOpen ? "true" : "false"}
          onClick={() => props.onToggleDiff()}
        >
          <span class="size-2 flex-none rounded-full bg-success" aria-hidden="true" />
          <span>{fileCountLabel()}</span>
        </button>

        <div class="flex items-center gap-2">
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-ink-muted hover:text-ink"
            onClick={() => props.onToggleDiff()}
          >
            {t("desktop.workspaceDiff")}
          </button>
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
            class="inline-flex h-6 cursor-pointer items-center rounded-pill border border-line-accent bg-river-deep px-2.5 text-[11px] font-medium text-white shadow-none transition-opacity hover:not-disabled:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
            onClick={() => props.onShipToReview()}
          >
            {props.shipping ? t("desktop.workspaceShipping") : t("desktop.workspaceShipToReview")}
          </button>
        </div>
      </div>

      <Show when={props.diffOpen}>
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
                    {t("desktop.workspaceDiscardFile")}
                  </button>
                </div>
                <Show when={props.activeDiff?.path === file.path}>
                  <pre class="m-0 max-h-40 overflow-auto rounded-[6px] bg-code p-2 font-mono text-[10.5px] leading-snug text-ink-soft">
                    {props.diffLoading
                      ? t("desktop.workspaceLoadingDiff")
                      : props.activeDiff?.diff || t("desktop.workspaceNoDiff")}
                  </pre>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
