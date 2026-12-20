import { createMemo, createStore, For, Show, snapshot, untrack } from "solid-js";
import { formatPlural, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Checkbox } from "../../app/ui/checkbox";
import { Input } from "../../app/ui/input";
import { CodeDiffFileBlock } from "../review/code-diff-file";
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
const TEXT_INPUT =
  "w-full h-8 min-h-8 px-2.5 py-0 border border-line-subtle rounded-xs bg-input text-xs text-ink placeholder:text-ink-faint transition-[border-color,background-color] duration-[var(--duration-fast)] ease-standard focus-visible:outline-2 focus-visible:outline-focus focus-visible:-outline-offset-1 focus-visible:border-line-accent disabled:cursor-not-allowed disabled:opacity-50";
const LINK_BTN =
  "cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-ink-muted hover:text-ink disabled:opacity-45";
const DANGER_LINK =
  "cursor-pointer border-0 bg-transparent p-0 font-sans text-[10.5px] text-ink-faint hover:text-danger disabled:opacity-45";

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
const nonEmptyStrings = (v: unknown) =>
  Array.isArray(v)
    ? v.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
    : [];

function initChoiceField(
  field: PersonalCodingFormField,
  mode: "single" | "multi",
  state: FormState,
) {
  const opts = field.options ?? [];
  const def = field.default;
  if (mode === "single") {
    const s = typeof def === "string" ? def : "";
    if (s && opts.some((o) => o.value === s)) state.answers[field.key] = s;
    else if (s && field.custom) {
      state.answers[field.key] = "";
      state.customText[field.key] = s;
      state.usingCustom[field.key] = true;
    } else state.answers[field.key] = opts.find((o) => RECOMMENDED.test(o.label))?.value ?? "";
    return;
  }
  if (!Array.isArray(def)) {
    state.answers[field.key] = opts.filter((o) => RECOMMENDED.test(o.label)).map((o) => o.value);
    return;
  }
  const known = new Set(opts.map((o) => o.value));
  const entries = nonEmptyStrings(def);
  state.answers[field.key] = [...new Set(entries.filter((e) => known.has(e)))];
  const extras = field.custom ? entries.filter((e) => !known.has(e)).map((e) => e.trim()) : [];
  if (extras.length) state.customText[field.key] = extras.join(", ");
}

function initField(field: PersonalCodingFormField, state: FormState) {
  const mode = choiceModeOf(field);
  if (mode) return initChoiceField(field, mode, state);
  const def = field.default;
  state.answers[field.key] =
    field.type === "boolean"
      ? typeof def === "boolean" && def
      : field.type === "multiselect"
        ? nonEmptyStrings(def)
            .map((e) => e.trim())
            .join(", ")
        : (field.type === "number" || field.type === "integer") &&
            typeof def === "number" &&
            Number.isFinite(def)
          ? String(def)
          : typeof def === "string"
            ? def
            : "";
}

function resolveScalarField(
  field: PersonalCodingFormField,
  raw: unknown,
): { valid: boolean; value: AnswerValue | undefined } {
  const text = typeof raw === "string" ? raw : "";
  const trimmed = text.trim();
  if (field.type === "multiselect") {
    const list = [...new Set(splitCustom(text))];
    return { valid: !field.required || list.length > 0, value: list };
  }
  if (field.type === "number" || field.type === "integer") {
    if (!trimmed) return { valid: !field.required, value: undefined };
    const parsed = Number(trimmed);
    const ok = Number.isFinite(parsed) && (field.type === "number" || Number.isInteger(parsed));
    return {
      valid: ok,
      value: ok ? (field.type === "integer" ? Math.trunc(parsed) : parsed) : undefined,
    };
  }
  return {
    valid: !field.required || trimmed.length > 0,
    value: trimmed || field.required ? trimmed : undefined,
  };
}

function resolveField(
  field: PersonalCodingFormField,
  state: FormState,
): { valid: boolean; value: AnswerValue | undefined } {
  const [raw, custom, mode] = [
    state.answers[field.key],
    state.customText[field.key] ?? "",
    choiceModeOf(field),
  ];
  if (field.type === "boolean") return { valid: true, value: Boolean(raw) };
  if (mode === "single") {
    const val = state.usingCustom[field.key] ? custom.trim() : typeof raw === "string" ? raw : "";
    return {
      valid: !field.required || val.length > 0,
      value: val || field.required ? val : undefined,
    };
  }
  if (mode === "multi") {
    const list = [
      ...new Set([
        ...(Array.isArray(raw) ? raw : []),
        ...(field.custom ? splitCustom(custom) : []),
      ]),
    ];
    return { valid: !field.required || list.length > 0, value: list };
  }
  return resolveScalarField(field, raw);
}

const OptionCopy = (props: { label: string; description?: string | undefined }) => (
  <span class="flex min-w-0 flex-1 flex-col gap-0.5">
    <span class="text-xs font-medium leading-tight text-ink">{props.label}</span>
    <Show when={props.description}>
      {(desc) => <span class="text-[11px] leading-snug text-ink-muted">{desc()}</span>}
    </Show>
  </span>
);

export function PersonalCodingFormCard(props: {
  form: PersonalCodingPendingForm;
  submitting?: boolean | undefined;
  onReply: (answer: PersonalCodingFormAnswer) => void;
  onCancel: (message?: string) => void;
}) {
  const formID = createMemo(() => props.form.id);
  const [state, setState] = createStore<FormState>(
    () => {
      formID();
      const next: FormState = { answers: {}, customText: {}, usingCustom: {} };
      for (const field of untrack(() => props.form.fields)) initField(field, next);
      return next;
    },
    { answers: {}, customText: {}, usingCustom: {} },
  );

  const isValid = createMemo(() =>
    props.form.fields.every((field) => resolveField(field, state).valid),
  );
  const isSubmitting = () => Boolean(props.submitting);
  const setAnswer = (key: string, value: AnswerValue) =>
    setState((d) => {
      d.answers[key] = value;
    });
  const submitCurrent = () => {
    if (isSubmitting() || !isValid()) return;
    const snap = snapshot(state);
    const answer: PersonalCodingFormAnswer = {};
    for (const field of props.form.fields) {
      const { value } = resolveField(field, snap);
      if (value !== undefined) answer[field.key] = value;
    }
    props.onReply(answer);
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
        <For each={props.form.fields} keyed={(f) => f.key}>
          {(field) => {
            const labelText = () => field().title || field().key;
            const mode = () => choiceModeOf(field());
            const customText = () => state.customText[field().key] ?? "";
            const usingCustom = () => Boolean(state.usingCustom[field().key]);
            const isSelected = (value: string) => {
              const v = state.answers[field().key];
              return mode() === "single"
                ? !usingCustom() && v === value
                : Array.isArray(v) && v.includes(value);
            };
            const selectOption = (value: string, checked: boolean) =>
              setState((d) => {
                const k = field().key;
                if (mode() === "single") {
                  d.answers[k] = value;
                  d.usingCustom[k] = false;
                  return;
                }
                const list = Array.isArray(d.answers[k]) ? (d.answers[k] as string[]) : [];
                d.answers[k] = checked
                  ? list.includes(value)
                    ? list
                    : [...list, value]
                  : list.filter((i) => i !== value);
              });

            return (
              <div class="flex flex-col gap-1">
                <Show when={field().type !== "boolean"}>
                  <div class="flex items-baseline justify-between gap-2">
                    <span class="text-xs font-medium text-ink">
                      {labelText()}
                      <Show when={field().required}>
                        <span class="ml-0.5 text-river-deep" aria-hidden="true">
                          *
                        </span>
                      </Show>
                    </span>
                    <Show when={!field().required}>
                      <span class="text-[10.5px] text-ink-faint">{t("common.optional")}</span>
                    </Show>
                  </div>
                  <Show when={field().description}>
                    {(desc) => <p class="m-0 text-[11px] leading-snug text-ink-muted">{desc()}</p>}
                  </Show>
                </Show>

                <Show when={mode()}>
                  {(m) => (
                    <fieldset
                      aria-label={labelText()}
                      class="m-0 -mx-3 flex flex-col divide-y divide-line-subtle/75 border-0 border-y border-line-subtle/80 p-0"
                    >
                      <For each={field().options ?? []} keyed={(o) => o.value}>
                        {(option) => {
                          const selected = () => isSelected(option().value);
                          return (
                            <label
                              class={[
                                "flex items-start gap-2 w-full px-3 py-2 text-left cursor-pointer transition-colors duration-[var(--duration-fast)] ease-standard has-[input:focus-visible]:outline-2 has-[input:focus-visible]:-outline-offset-2 has-[input:focus-visible]:outline-focus",
                                { "cursor-not-allowed opacity-50": isSubmitting() },
                                selected()
                                  ? "bg-river-soft/65 text-ink"
                                  : "bg-transparent text-ink hover:bg-river-soft/35",
                              ]}
                            >
                              <Show
                                when={m() === "single"}
                                fallback={
                                  <Checkbox
                                    class="mt-0.5"
                                    disabled={isSubmitting()}
                                    checked={selected()}
                                    onCheckedChange={(n) =>
                                      selectOption(option().value, n === true)
                                    }
                                  />
                                }
                              >
                                <input
                                  type="radio"
                                  class="sr-only"
                                  name={`pc-form-${props.form.id}-${field().key}`}
                                  value={option().value}
                                  checked={selected()}
                                  disabled={isSubmitting()}
                                  onChange={() => selectOption(option().value, true)}
                                />
                                <span
                                  class={[
                                    "mt-0.5 inline-grid size-3.5 flex-none place-items-center rounded-full border transition-colors",
                                    selected()
                                      ? "border-river-deep bg-river-deep"
                                      : "border-line-default bg-transparent",
                                  ]}
                                  aria-hidden="true"
                                >
                                  <Show when={selected()}>
                                    <span class="size-1.5 rounded-full bg-ink-inverse" />
                                  </Show>
                                </span>
                              </Show>
                              <OptionCopy
                                label={option().label}
                                description={option().description}
                              />
                            </label>
                          );
                        }}
                      </For>
                      <Show when={field().custom}>
                        <div class="px-3 py-1.5">
                          <Input
                            type="text"
                            disabled={isSubmitting()}
                            class={`${TEXT_INPUT} ${m() === "single" && usingCustom() ? "border-line-accent" : ""}`}
                            aria-label={t("desktop.formCustomValueAria", { label: labelText() })}
                            placeholder={
                              field().placeholder ||
                              t(
                                m() === "single"
                                  ? "desktop.formCustomSinglePlaceholder"
                                  : "desktop.formCustomMultiPlaceholder",
                              )
                            }
                            value={customText()}
                            onFocus={() => {
                              if (m() === "single" && customText().trim())
                                setState((d) => {
                                  d.usingCustom[field().key] = true;
                                });
                            }}
                            onValueChange={(value) =>
                              setState((d) => {
                                d.customText[field().key] = value;
                                if (m() === "single")
                                  d.usingCustom[field().key] = value.trim().length > 0;
                              })
                            }
                          />
                        </div>
                      </Show>
                    </fieldset>
                  )}
                </Show>

                <Show when={field().type === "boolean"}>
                  <label class="flex items-start gap-2 px-2.5 py-2 rounded-xs border border-line-subtle bg-input cursor-pointer transition-[border-color] duration-[var(--duration-fast)] ease-standard hover:border-line-strong">
                    <Checkbox
                      class="mt-0.5"
                      disabled={isSubmitting()}
                      checked={Boolean(state.answers[field().key])}
                      onCheckedChange={(checked) => setAnswer(field().key, checked === true)}
                    />
                    <OptionCopy label={labelText()} description={field().description} />
                  </label>
                </Show>

                <Show when={!mode() && field().type !== "boolean"}>
                  <Input
                    type={
                      field().type === "number" || field().type === "integer" ? "number" : "text"
                    }
                    step={
                      field().type === "integer"
                        ? "1"
                        : field().type === "number"
                          ? "any"
                          : undefined
                    }
                    disabled={isSubmitting()}
                    class={TEXT_INPUT}
                    aria-label={labelText()}
                    placeholder={
                      field().placeholder ||
                      (field().type === "multiselect"
                        ? t("desktop.formCustomMultiPlaceholder")
                        : undefined)
                    }
                    value={
                      typeof state.answers[field().key] === "string"
                        ? (state.answers[field().key] as string)
                        : ""
                    }
                    onValueChange={(value) => setAnswer(field().key, value)}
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
          {t(props.submitting ? "common.saving" : "common.continue")}
        </Button>
      </div>
    </form>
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
  return (
    <div class="border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-window)_55%,transparent)] text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
        <button
          type="button"
          class="inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-xs font-medium text-ink hover:text-river-deep focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus"
          aria-expanded={props.diffOpen ? "true" : "false"}
          onClick={() => props.onToggleDiff()}
        >
          <span class="size-1.5 flex-none rounded-full bg-success" aria-hidden="true" />
          <span>
            {formatPlural(props.dirtyFiles.length, {
              one: "common.attachmentFileOne",
              other: "common.attachmentFileOther",
            })}
          </span>
        </button>
        <div class="flex items-center gap-2">
          <button type="button" class={LINK_BTN} onClick={() => props.onToggleDiff()}>
            {t("common.chatDiff")}
          </button>
          <Show when={props.canUndoLast}>
            <button
              type="button"
              disabled={props.actionBusy}
              class={LINK_BTN}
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
            {t(props.shipping ? "desktop.workspaceShipping" : "desktop.workspaceShipToReview")}
          </button>
        </div>
      </div>
      <Show when={props.diffOpen}>
        <div class="grid max-h-56 gap-1 overflow-y-auto border-t border-line-subtle bg-window/65 p-2">
          <div class="flex items-center justify-end px-1 pb-0.5">
            <button
              type="button"
              disabled={props.actionBusy}
              class={[DANGER_LINK, "font-medium"]}
              onClick={() => props.onDiscard()}
            >
              {t("desktop.workspaceDiscardAll")}
            </button>
          </div>
          <For each={props.dirtyFiles} keyed={(file) => file.path}>
            {(file) => (
              <div class="grid gap-1">
                <div class="flex items-center justify-between gap-2 rounded-[5px] px-2 py-1 font-mono text-[11px] hover:bg-code/70">
                  <button
                    type="button"
                    class="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-ink"
                    onClick={() => props.onOpenFileDiff(file().path)}
                  >
                    <span class="mr-1.5 text-ink-faint">
                      {file().status === "untracked" || file().status === "added"
                        ? "+"
                        : file().status === "deleted"
                          ? "-"
                          : "~"}
                    </span>
                    {file().path}
                  </button>
                  <button
                    type="button"
                    disabled={props.actionBusy}
                    class={["flex-none", DANGER_LINK]}
                    onClick={() => props.onDiscard(file().path)}
                  >
                    {t("common.discard")}
                  </button>
                </div>
                <Show when={props.activeDiff?.path === file().path}>
                  <div class="max-h-48 overflow-auto">
                    <Show
                      when={!props.diffLoading && props.activeDiff?.diff}
                      fallback={
                        <div class="rounded-[6px] border border-line-subtle bg-code px-2.5 py-1.5 font-mono text-[10.5px] text-ink-muted">
                          {t(
                            props.diffLoading
                              ? "desktop.workspaceLoadingDiff"
                              : "desktop.workspaceNoDiff",
                          )}
                        </div>
                      }
                    >
                      {(diff) => (
                        <CodeDiffFileBlock
                          file={{
                            filename: file().path,
                            status:
                              file().status === "deleted"
                                ? "deleted"
                                : file().status === "modified"
                                  ? "modified"
                                  : "added",
                            additions: 0,
                            deletions: 0,
                            changes: 0,
                            truncated: false,
                            patch: diff(),
                          }}
                          open
                          viewed={false}
                          findings={[]}
                          postedComments={[]}
                          readOnly
                          onToggleViewed={() => {}}
                          onComment={async () => false}
                        />
                      )}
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
