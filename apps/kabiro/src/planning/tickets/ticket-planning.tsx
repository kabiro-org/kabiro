import { createSignal, createUniqueId, For, onCleanup, Repeat, Show } from "solid-js";
import type { TechnicalDesignContent } from "#domain/requirement";
import { type TranslationKey, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Textarea } from "../../app/ui/input";
import { plainErrorMessage } from "../../shared/command-error";
import { MarkdownReader } from "../editor/markdown-reader";
import { readLocalDraft, removeLocalDraft, scopedSignal, writeLocalDraft } from "../local-draft";
import type { TechnicalDesignView } from "./contracts";
import { technicalDraftInput, validateTechnicalDesignForSave } from "./ticket-section-state";

const CHAPTER_CLASS =
  "ticket-chapter min-w-0 scroll-mt-6 outline-none [.ticket-chapter+&]:mt-6 [.ticket-chapter+&]:border-t [.ticket-chapter+&]:border-line-subtle [.ticket-chapter+&]:pt-5 [&_h3]:m-0 [&_h3]:font-sans [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:text-ink";
const PROSE_CLASS =
  "markdown-body ticket-technical-prose text-md leading-[var(--leading-body)] [overflow-wrap:anywhere] [&>:first-child]:mt-0 [&>:last-child]:mb-0";

const FIELDS: ReadonlyArray<{
  key: keyof Omit<TechnicalDesignContent, "validation">;
  label: TranslationKey;
  list?: boolean;
}> = [
  { key: "context", label: "tickets.designCurrentSystem" },
  { key: "proposedChanges", label: "tickets.designProposedChanges" },
  { key: "decisions", label: "tickets.designDecisions", list: true },
  { key: "assumptions", label: "tickets.designAssumptions", list: true },
  { key: "risks", label: "tickets.designRisks", list: true },
];

type Props = {
  design: TechnicalDesignView;
  editable: boolean;
  storageKey: string;
  busy: boolean;
  onPlan?: (() => void) | undefined;
  onSave?: ((content: TechnicalDesignContent) => Promise<boolean>) | undefined;
  onEditing?(editing: boolean): void;
};

export const TechnicalDesignSections = (props: Props) => (
  <Show when={props.storageKey} keyed>
    {(storageKey) => <TechnicalDesignDocument {...props} storageKey={storageKey} />}
  </Show>
);

function TechnicalDesignDocument(props: Props) {
  const formID = createUniqueId();
  const [draft, setDraft] = createSignal<TechnicalDesignContent>();
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = scopedSignal(
    () => props.storageKey,
    () => "",
  );
  onCleanup(() => props.onEditing?.(false));

  const locked = () => saving() || props.busy;
  const Prose = (p: { value: string; label: string }) => (
    <MarkdownReader value={p.value} label={p.label} class={PROSE_CLASS} />
  );
  const setContent = (content: TechnicalDesignContent) => {
    setDraft(content);
    setError("");
    writeLocalDraft(props.storageKey, content);
  };
  const closeDraft = () => {
    removeLocalDraft(props.storageKey);
    setDraft(undefined);
    setError("");
    props.onEditing?.(false);
  };
  const openEditor = () => {
    const saved = readLocalDraft(props.storageKey, (raw) => {
      const res = technicalDraftInput.safeParse(raw);
      return res.success ? res.data : undefined;
    });
    setDraft(saved ?? props.design.content);
    setError("");
    props.onEditing?.(true);
  };

  async function save(content: TechnicalDesignContent) {
    if (locked() || !props.onSave) return;
    const res = validateTechnicalDesignForSave(content);
    if (!res.ok) return setError(res.error);
    setSaving(true);
    setError("");
    try {
      if (await props.onSave(res.data)) closeDraft();
      else setError(t("tickets.designSaveError"));
    } catch (c) {
      setError(c instanceof Error ? plainErrorMessage(c.message) : t("tickets.designSaveError"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <section
        id="ticket-technical"
        class={CHAPTER_CLASS}
        aria-label={t("tickets.chapterTechnicalDesign")}
        tabindex="-1"
      >
        <div class="ticket-chapter-heading mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h2 class="m-0 font-sans text-md font-semibold tracking-[-0.015em] text-ink">
            {t("tickets.chapterTechnicalDesign")}
          </h2>
          <div class="ticket-chapter-actions flex flex-wrap items-center gap-1.5">
            <Show when={draft()}>
              <Button type="submit" variant="primary" size="xs" form={formID} disabled={locked()}>
                {t(saving() ? "tickets.designSaving" : "tickets.designSave")}
              </Button>
              <Button variant="ghost" size="xs" disabled={locked()} onClick={closeDraft}>
                {t("tickets.designDiscardEdits")}
              </Button>
            </Show>
            <Show when={props.editable && !draft()}>
              <Button variant="ghost" size="xs" disabled={locked()} onClick={openEditor}>
                {t("tickets.designEdit")}
              </Button>
              <Show when={props.onPlan}>
                <Button
                  variant="quiet"
                  size="xs"
                  disabled={locked()}
                  onClick={() => props.onPlan?.()}
                >
                  {t("tickets.designReplan")}
                </Button>
              </Show>
            </Show>
          </div>
        </div>
        <p class="ticket-design-provenance mt-0 mb-3 flex flex-wrap items-center gap-1.5 rounded-xs border border-line-subtle bg-subpane px-2.5 py-1.5 text-xs text-ink-muted [&_code]:font-mono [&_code]:text-ink">
          <Show when={props.design.sourceCommit}>
            {(sha) => (
              <>
                {t("tickets.designSourceLabel")} <code>{sha().slice(0, 8)}</code> ·{" "}
              </>
            )}
          </Show>
          <span>{t("tickets.designDevAccess")}</span>
        </p>
        <Show when={error()}>
          {(m) => (
            <p class="inline-error" role="alert">
              {m()}
            </p>
          )}
        </Show>
        <Show
          when={draft()}
          fallback={
            <div class="ticket-design-sections grid gap-3">
              <For each={FIELDS}>
                {(f) => (
                  <Show when={!f.list || props.design.content[f.key].length > 0}>
                    <div
                      class={[
                        "ticket-design-card grid gap-2 border-t border-line-subtle pt-3 first:border-t-0 first:pt-0",
                        f.list ? "ticket-design-list" : "",
                      ]}
                    >
                      <h3>{t(f.label)}</h3>
                      <Show
                        when={f.list}
                        fallback={
                          <Prose value={props.design.content[f.key] as string} label={t(f.label)} />
                        }
                      >
                        <ul class="m-0 ps-5 [&>li+li]:mt-1.5">
                          <Repeat count={(props.design.content[f.key] as string[]).length}>
                            {(i) => (
                              <li>
                                <Prose
                                  value={(props.design.content[f.key] as string[])[i] ?? ""}
                                  label={t(f.label)}
                                />
                              </li>
                            )}
                          </Repeat>
                        </ul>
                      </Show>
                    </div>
                  </Show>
                )}
              </For>
            </div>
          }
        >
          {(active) => (
            <form
              id={formID}
              class="ticket-design-editor"
              onSubmit={(e) => {
                e.preventDefault();
                const cur = draft();
                if (cur) void save(cur);
              }}
            >
              <fieldset class="m-0 grid gap-4 border-0 p-0" disabled={locked()}>
                <For each={FIELDS}>
                  {(f) => (
                    <label class="grid gap-1.5 text-sm font-medium text-ink">
                      {f.list ? t("tickets.designOnePerLine", { label: t(f.label) }) : t(f.label)}
                      <Textarea
                        class="min-h-0 resize-y font-normal leading-[var(--leading-body)]"
                        rows={f.list ? 3 : 6}
                        value={
                          f.list
                            ? (active()[f.key] as string[]).join("\n")
                            : (active()[f.key] as string)
                        }
                        onValueChange={(v) =>
                          setContent({ ...active(), [f.key]: f.list ? v.split("\n") : v })
                        }
                      />
                    </label>
                  )}
                </For>
                <Repeat count={active().validation.length}>
                  {(i) => (
                    <label class="grid gap-1.5 text-sm font-medium text-ink">
                      {t("tickets.designValidationForCriterion", {
                        criterion: active().validation[i]?.criterion,
                      })}
                      <Textarea
                        class="min-h-0 resize-y font-normal leading-[var(--leading-body)]"
                        rows={2}
                        value={active().validation[i]?.check ?? ""}
                        onValueChange={(check) =>
                          setContent({
                            ...active(),
                            validation: active().validation.map((v, idx) =>
                              idx === i ? { ...v, check } : v,
                            ),
                          })
                        }
                      />
                    </label>
                  )}
                </Repeat>
              </fieldset>
            </form>
          )}
        </Show>
      </section>
      <section
        id="ticket-validation"
        class={CHAPTER_CLASS}
        aria-label={t("tickets.chapterValidation")}
        tabindex="-1"
      >
        <h2 class="m-0 mb-3 font-sans text-md font-semibold tracking-[-0.015em] text-ink">
          {t("tickets.chapterValidation")}
        </h2>
        <p class="mt-0 mb-3 text-sm text-ink-muted">{t("tickets.designValidationDescription")}</p>
        <ol class="ticket-validation-list m-0 grid list-none gap-2 p-0">
          <For each={props.design.content.validation} keyed={(item) => item.criterion}>
            {(item) => (
              <li class="grid gap-1.5 [&+li]:border-t [&+li]:border-line-subtle [&+li]:pt-2">
                <span class="inline-flex w-fit items-center rounded-pill bg-metadata px-2 py-0.5 font-mono text-xs text-ink-muted">
                  {t("tickets.designCriterionBadge", { criterion: item().criterion })}
                </span>
                <Prose
                  value={item().check}
                  label={t("tickets.designValidationForCriterion", { criterion: item().criterion })}
                />
              </li>
            )}
          </For>
        </ol>
      </section>
    </>
  );
}
