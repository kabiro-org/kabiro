import { createStore, For, Show, untrack } from "solid-js";
import { formatPlural, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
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

export function PersonalCodingFormCard(props: {
  form: PersonalCodingPendingForm;
  submitting?: boolean | undefined;
  onReply: (answer: PersonalCodingFormAnswer) => void;
  onCancel: (message?: string) => void;
}) {
  const [state, setState] = createStore<Record<string, string | string[]>>(() => {
    props.form.id;
    const init: Record<string, string | string[]> = {};
    for (const f of untrack(() => props.form.fields)) {
      if (f.type === "multiselect") {
        const defaults = Array.isArray(f.default) ? f.default : [];
        const optValues = new Set((f.options ?? []).map((o) => o.value));
        init[f.key] = optValues.size ? defaults.filter((d) => optValues.has(d)) : [];
      } else init[f.key] = typeof f.default === "string" ? f.default : "";
    }
    return init;
  }, {});
  const [customText, setCustomText] = createStore<Record<string, string>>(() => {
    props.form.id;
    const init: Record<string, string> = {};
    for (const f of untrack(() => props.form.fields)) {
      if (f.type !== "multiselect") continue;
      const defaults = Array.isArray(f.default) ? f.default : [];
      const optValues = new Set((f.options ?? []).map((o) => o.value));
      const extra = optValues.size ? defaults.filter((d) => !optValues.has(d)) : defaults;
      init[f.key] = extra.join(", ");
    }
    return init;
  }, {});
  const valOf = (f: PersonalCodingFormField) => {
    if (f.type === "multiselect") {
      const checked = Array.isArray(state[f.key]) ? (state[f.key] as string[]) : [];
      const extra = (customText[f.key] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const list = [...new Set([...checked, ...extra])].filter(Boolean);
      return list.length ? list : undefined;
    }
    const v = state[f.key];
    const s = (typeof v === "string" ? v : "").trim();
    return s || undefined;
  };
  const valid = () => props.form.fields.every((f) => !f.required || valOf(f) !== undefined);

  return (
    <form
      class="agent-message assistant mt-2.5 flex w-[90%] max-w-[90%] flex-col self-start overflow-hidden rounded-[16px_16px_16px_4px] border border-[color-mix(in_srgb,var(--line-accent)_75%,var(--line-subtle))] bg-subpane text-ink"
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
                      {(opt) => {
                        const checked = () => {
                          const v = state[field().key];
                          return multi()
                            ? Array.isArray(v) && v.includes(opt().value)
                            : v === opt().value;
                        };
                        const rowCls = () =>
                          `flex cursor-pointer items-start gap-2 px-3 py-2 ${checked() ? "bg-river-soft/65" : "hover:bg-river-soft/35"}`;
                        const copy = (
                          <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span class="font-medium text-ink">{opt().label}</span>
                            {opt().description && (
                              <span class="text-[11px] text-ink-muted">{opt().description}</span>
                            )}
                          </span>
                        );
                        return multi() ? (
                          <label class={rowCls()}>
                            <input
                              type="checkbox"
                              class="mt-0.5 accent-river-deep"
                              value={opt().value}
                              checked={checked()}
                              disabled={Boolean(props.submitting)}
                              onChange={(e) =>
                                setState((d) => {
                                  const cur = Array.isArray(d[field().key])
                                    ? (d[field().key] as string[])
                                    : [];
                                  d[field().key] = e.currentTarget.checked
                                    ? [...new Set([...cur, opt().value])]
                                    : cur.filter((x) => x !== opt().value);
                                })
                              }
                            />
                            {copy}
                          </label>
                        ) : (
                          <label class={rowCls()}>
                            <input
                              type="radio"
                              class="mt-0.5 accent-river-deep"
                              name={`pc-${props.form.id}-${field().key}`}
                              value={opt().value}
                              checked={checked()}
                              disabled={Boolean(props.submitting)}
                              onChange={() =>
                                setState((d) => {
                                  d[field().key] = opt().value;
                                })
                              }
                            />
                            {copy}
                          </label>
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
                        ? (customText[field().key] ?? "")
                        : typeof state[field().key] === "string"
                          ? (state[field().key] as string)
                          : ""
                    }
                    onValueChange={(v) =>
                      multi()
                        ? setCustomText((d) => {
                            d[field().key] = v;
                          })
                        : setState((d) => {
                            d[field().key] = v;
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
        <Button type="submit" variant="primary" size="xs" disabled={props.submitting || !valid()}>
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
