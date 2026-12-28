import { createStore, For, Match, onSettled, Show, Switch, untrack } from "solid-js";
import { formatPlural, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { hasOpenDialog } from "../../app/ui/client";
import { Input } from "../../app/ui/input";
import { CodeDiffFileBlock } from "../review/code-diff-file";
import type {
  PersonalCodingDirtyFile,
  PersonalCodingFormField,
  PersonalCodingPendingForm,
} from "./contracts";

export type PersonalCodingFormAnswer = Record<string, string | number | boolean | string[]>;
const LINK_BTN =
  "cursor-pointer border-0 bg-transparent p-0 text-[11px] font-medium text-ink-muted hover:text-ink disabled:opacity-45";
const DANGER_LINK =
  "cursor-pointer border-0 bg-transparent p-0 font-sans text-[10.5px] text-ink-faint hover:text-danger disabled:opacity-45";

function parseScalarField(type: PersonalCodingFormField["type"], raw: unknown) {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return undefined;
  if (type === "boolean")
    return trimmed === "true" || trimmed === "yes"
      ? true
      : trimmed === "false" || trimmed === "no"
        ? false
        : undefined;
  if (type === "number" || type === "integer") {
    const n = Number(trimmed);
    return Number.isFinite(n) && (type === "number" || Number.isInteger(n)) ? n : undefined;
  }
  return trimmed;
}

function initFormValues(fields: readonly PersonalCodingFormField[]) {
  const [values, custom]: [Record<string, string | string[]>, Record<string, string>] = [{}, {}];
  for (const f of fields) {
    if (f.type === "multiselect") {
      const defaults = Array.isArray(f.default) ? f.default : [];
      const optSet = new Set((f.options ?? []).map((o) => o.value));
      values[f.key] = optSet.size ? defaults.filter((d) => optSet.has(d)) : [];
      custom[f.key] = (optSet.size ? defaults.filter((d) => !optSet.has(d)) : defaults).join(", ");
    } else {
      values[f.key] =
        typeof f.default === "string"
          ? f.default
          : typeof f.default === "boolean" || typeof f.default === "number"
            ? String(f.default)
            : "";
    }
  }
  return { values, custom };
}

export function PersonalCodingFormCard(props: {
  form: PersonalCodingPendingForm;
  submitting?: boolean | undefined;
  onReply: (answer: PersonalCodingFormAnswer) => void;
  onCancel: (message?: string) => void;
}) {
  const [formState, setFormState] = createStore<{
    values: Record<string, string | string[]>;
    custom: Record<string, string>;
  }>(
    () => {
      props.form.id;
      return initFormValues(untrack(() => props.form.fields));
    },
    { values: {}, custom: {} },
  );
  const valOf = (f: PersonalCodingFormField) => {
    if (f.type === "multiselect") {
      const checked = Array.isArray(formState.values[f.key])
        ? (formState.values[f.key] as string[])
        : [];
      const extra = (formState.custom[f.key] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const list = [...new Set([...checked, ...extra])];
      return list.length ? list : undefined;
    }
    return parseScalarField(f.type, formState.values[f.key]);
  };
  const valid = () => props.form.fields.every((f) => !f.required || valOf(f) !== undefined);
  let formEl: HTMLFormElement | undefined;
  const singleQuickField = () =>
    props.form.fields.length === 1 &&
    props.form.fields[0]?.type !== "multiselect" &&
    (props.form.fields[0]?.options?.length ?? 0) > 0
      ? props.form.fields[0]
      : undefined;

  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const f = singleQuickField();
      const el = e.target as HTMLElement | null;
      if (
        !f ||
        !formEl ||
        formEl.offsetParent === null ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        e.shiftKey ||
        props.submitting ||
        hasOpenDialog() ||
        (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) ||
        el?.isContentEditable
      )
        return;
      const num = Number(e.key);
      const opt = Number.isInteger(num) && num >= 1 && num <= 8 ? f.options?.[num - 1] : undefined;
      if (!opt) return;
      e.preventDefault();
      props.onReply({ [f.key]: parseScalarField(f.type, opt.value) ?? opt.value });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  return (
    <form
      ref={formEl}
      class="agent-message assistant conversation-question mt-2.5 flex w-full max-w-full flex-col self-start overflow-hidden rounded-md border border-line-accent bg-subpane text-ink shadow-card"
      aria-label={props.form.title}
      onSubmit={(e) => {
        e.preventDefault();
        if (props.submitting || !valid()) return;
        const out: PersonalCodingFormAnswer = {};
        for (const f of props.form.fields) {
          const v = valOf(f);
          if (v !== undefined) out[f.key] = v;
        }
        props.onReply(out);
      }}
    >
      <h4 class="m-0 px-3 pt-2.5 pb-1 text-sm font-semibold text-ink">{props.form.title}</h4>
      <div class="flex flex-col gap-2.5 px-3 py-1.5 text-xs">
        <For each={props.form.fields} keyed={(f) => f.key}>
          {(field) => {
            const label = () => field().title || field().key;
            const multi = () => field().type === "multiselect";
            return (
              <div class="flex flex-col gap-1">
                <div class="flex items-baseline justify-between gap-2">
                  <span class="font-medium text-ink">
                    {label()}
                    {field().required && (
                      <span class="ml-0.5 text-river-deep" aria-hidden="true">
                        *
                      </span>
                    )}
                  </span>
                  {!field().required && (
                    <span class="text-[10.5px] text-ink-faint">{t("common.optional")}</span>
                  )}
                </div>
                {field().description && (
                  <p class="m-0 text-[11px] text-ink-muted">{field().description}</p>
                )}
                <Show when={field().options?.length}>
                  <fieldset
                    aria-label={label()}
                    class="m-0 -mx-3 flex flex-col divide-y divide-line-subtle/75 border-0 border-y border-line-subtle/80 p-0"
                  >
                    <For each={field().options ?? []} keyed={(o) => o.value}>
                      {(opt, optIdx) => {
                        const checked = () => {
                          const v = formState.values[field().key];
                          return multi()
                            ? Array.isArray(v) && v.includes(opt().value)
                            : v === opt().value;
                        };
                        const rowCls = () =>
                          `flex cursor-pointer items-center gap-2.5 px-3 py-2 transition-colors ${checked() ? "bg-river-soft/65" : "hover:bg-river-soft/35"}`;
                        const copy = () => (
                          <span class="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
                            <span class="font-medium text-ink">{opt().label}</span>
                            <Show when={opt().description}>
                              {(desc) => <span class="text-[11px] text-ink-muted">{desc()}</span>}
                            </Show>
                          </span>
                        );
                        return (
                          <Switch
                            fallback={
                              <label class={rowCls()}>
                                <input
                                  type="radio"
                                  class="mt-0.5 accent-river-deep"
                                  name={`pc-${props.form.id}-${field().key}`}
                                  value={opt().value}
                                  checked={checked()}
                                  disabled={Boolean(props.submitting)}
                                  onChange={() =>
                                    setFormState((d) => {
                                      d.values[field().key] = opt().value;
                                    })
                                  }
                                />
                                {copy()}
                              </label>
                            }
                          >
                            <Match when={singleQuickField()?.key === field().key}>
                              <button
                                type="button"
                                class={`${rowCls()} w-full border-0 bg-transparent`}
                                disabled={Boolean(props.submitting)}
                                onClick={() =>
                                  props.onReply({
                                    [field().key]:
                                      parseScalarField(field().type, opt().value) ?? opt().value,
                                  })
                                }
                              >
                                <span
                                  class="inline-grid size-5 flex-none place-items-center rounded-xs border border-line-subtle bg-chrome/60 font-mono text-[11px] font-medium text-ink-faint select-none"
                                  aria-hidden="true"
                                >
                                  {optIdx() + 1}
                                </span>
                                {copy()}
                                <span
                                  class="flex-none text-xs text-river-deep/70"
                                  aria-hidden="true"
                                >
                                  →
                                </span>
                              </button>
                            </Match>
                            <Match when={multi()}>
                              <label class={rowCls()}>
                                <input
                                  type="checkbox"
                                  class="mt-0.5 accent-river-deep"
                                  value={opt().value}
                                  checked={checked()}
                                  disabled={Boolean(props.submitting)}
                                  onChange={(e) =>
                                    setFormState((d) => {
                                      const cur = Array.isArray(d.values[field().key])
                                        ? (d.values[field().key] as string[])
                                        : [];
                                      d.values[field().key] = e.currentTarget.checked
                                        ? [...new Set([...cur, opt().value])]
                                        : cur.filter((x) => x !== opt().value);
                                    })
                                  }
                                />
                                {copy()}
                              </label>
                            </Match>
                          </Switch>
                        );
                      }}
                    </For>
                  </fieldset>
                </Show>
                <Show when={!field().options?.length || field().custom}>
                  <Input
                    type="text"
                    disabled={props.submitting}
                    class="h-8 w-full rounded-xs border border-line-subtle bg-input px-2.5 text-xs text-ink"
                    aria-label={
                      field().options?.length
                        ? t("desktop.formCustomValueAria", { label: label() })
                        : label()
                    }
                    placeholder={
                      field().placeholder ||
                      (field().options?.length
                        ? t(
                            multi()
                              ? "desktop.formCustomMultiPlaceholder"
                              : "desktop.formCustomSinglePlaceholder",
                          )
                        : undefined)
                    }
                    value={
                      multi()
                        ? (formState.custom[field().key] ?? "")
                        : typeof formState.values[field().key] === "string"
                          ? (formState.values[field().key] as string)
                          : ""
                    }
                    onValueChange={(v) =>
                      setFormState((d) => {
                        if (multi()) d.custom[field().key] = v;
                        else d.values[field().key] = v;
                      })
                    }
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
          disabled={Boolean(props.submitting)}
          onClick={() => props.onCancel()}
        >
          {t("desktop.formSkip")}
        </Button>
        <Show when={!singleQuickField() || Boolean(singleQuickField()?.custom)}>
          <Button type="submit" variant="primary" size="xs" disabled={props.submitting || !valid()}>
            {t(props.submitting ? "common.saving" : "common.continue")}
          </Button>
        </Show>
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
    <div class="border-b border-line-subtle bg-subpane text-xs">
      <div class="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
        <button
          type="button"
          class="inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-xs font-medium text-ink hover:text-river-deep"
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
            class="inline-flex h-6 cursor-pointer items-center rounded-pill border border-line-accent bg-river-deep px-2.5 text-[11px] font-medium text-ink-inverse disabled:opacity-45"
            onClick={() => props.onShipToReview()}
          >
            {t(props.shipping ? "desktop.workspaceShipping" : "desktop.workspaceShipToReview")}
          </button>
        </div>
      </div>
      <Show when={props.diffOpen}>
        <div class="grid max-h-56 gap-1 overflow-y-auto border-t border-line-subtle p-2">
          <div class="flex justify-end px-1 pb-0.5">
            <button
              type="button"
              disabled={props.actionBusy}
              class={[DANGER_LINK, "font-medium"]}
              onClick={() => props.onDiscard()}
            >
              {t("desktop.workspaceDiscardAll")}
            </button>
          </div>
          <For each={props.dirtyFiles} keyed={(f) => f.path}>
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
                          findings={[]}
                          postedComments={[]}
                          readOnly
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
