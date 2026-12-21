import { createMemo, createSignal, createUniqueId, For, onCleanup, Repeat, Show } from "solid-js";
import type { TechnicalDesignContent } from "#domain/requirement";
import { type TranslationKey, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Textarea } from "../../app/ui/input";
import { plainErrorMessage } from "../../shared/command-error";
import { MarkdownReader } from "../editor/markdown-reader";
import { readLocalDraft, removeLocalDraft, scopedSignal, writeLocalDraft } from "../local-draft";
import type { TechnicalDesignRevision } from "./contracts";
import { formatTechnicalDesignHTML } from "./technical-design-html";
import {
  technicalDesignStale,
  technicalDraftInput,
  validateTechnicalDesignForSave,
} from "./ticket-section-state";

const CHAPTER_CLASS =
  "ticket-chapter min-w-0 scroll-mt-6 outline-none [.ticket-chapter+&]:mt-6 [.ticket-chapter+&]:border-t [.ticket-chapter+&]:border-line-subtle [.ticket-chapter+&]:pt-5 [&_h3]:m-0 [&_h3]:font-sans [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:text-ink";
const CARD_CLASS =
  "ticket-design-card grid gap-2 border-t border-line-subtle pt-3 first:border-t-0 first:pt-0";
const PROSE_CLASS =
  "markdown-body ticket-technical-prose text-md leading-[var(--leading-body)] [overflow-wrap:anywhere] [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_.inline-citation]:ms-[0.15em] [&_.inline-citation]:inline [&_.inline-citation]:rounded-pill [&_.inline-citation]:border-0 [&_.inline-citation]:bg-metadata [&_.inline-citation]:px-[0.25em] [&_.inline-citation]:align-super [&_.inline-citation]:font-mono [&_.inline-citation]:text-[0.72em] [&_.inline-citation]:text-river-deep [&_.ticket-citation-ref]:ms-[0.15em] [&_.ticket-citation-ref]:inline-block [&_.ticket-citation-ref]:rounded-pill [&_.ticket-citation-ref]:bg-metadata [&_.ticket-citation-ref]:px-[0.25em] [&_.ticket-citation-ref]:align-super [&_.ticket-citation-ref]:font-mono [&_.ticket-citation-ref]:text-[0.72em] [&_.ticket-citation-ref]:text-ink-muted";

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
  revision: TechnicalDesignRevision;
  productRevisionID: string | undefined;
  editable: boolean;
  storageKey: string;
  busy: boolean;
  onPlan?: (() => void) | undefined;
  onSave?: ((revisionID: string, content: TechnicalDesignContent) => Promise<boolean>) | undefined;
  onEditing?(editing: boolean): void;
};

export const TechnicalDesignSections = (props: Props) => (
  <Show when={props.storageKey} keyed>
    {(storageKey) => <TechnicalDesignDocument {...props} storageKey={storageKey} />}
  </Show>
);

function TechnicalDesignDocument(props: Props) {
  const formID = createUniqueId();
  const [draft, setDraft] = createSignal<{ baseID: string; content: TechnicalDesignContent }>();
  const [saving, setSaving] = createSignal(false);
  const [sourcesOpen, setSourcesOpen] = createSignal(false);
  const [error, setError] = scopedSignal(
    () => `${props.revision.id}:${props.productRevisionID ?? ""}`,
    () => "",
  );
  let sourcesEl: HTMLDivElement | undefined;
  onCleanup(() => props.onEditing?.(false));

  const stale = () => technicalDesignStale(props.revision, props.productRevisionID);
  const locked = () => saving() || props.busy;
  const revealSources = () => {
    setSourcesOpen(true);
    sourcesEl?.scrollIntoView({ block: "nearest" });
  };
  const Prose = (p: { value: string; label: string; cite?: boolean }) => (
    <MarkdownReader
      value={p.value}
      label={p.label}
      class={PROSE_CLASS}
      html={createMemo(() => formatTechnicalDesignHTML(p.value, props.revision.citations))()}
      onCitation={p.cite ? revealSources : undefined}
    />
  );
  const Act = (a: {
    v: "primary" | "quiet" | "ghost";
    k: TranslationKey;
    onClick?: (() => void) | undefined;
    form?: string;
  }) => (
    <Button
      type={a.form ? "submit" : "button"}
      variant={a.v}
      size="xs"
      disabled={locked()}
      {...(a.form ? { form: a.form } : {})}
      {...(a.onClick ? { onClick: a.onClick } : {})}
    >
      {t(a.k)}
    </Button>
  );
  const Field = (f: {
    label: string;
    rows: number;
    value: string;
    onChange: (v: string) => void;
  }) => (
    <label class="grid gap-1.5 text-sm font-medium text-ink">
      {f.label}
      <Textarea
        class="min-h-0 resize-y font-normal leading-[var(--leading-body)]"
        rows={f.rows}
        value={f.value}
        onValueChange={f.onChange}
      />
    </label>
  );
  const setContent = (content: TechnicalDesignContent) => {
    const baseID = draft()?.baseID ?? props.revision.id;
    setDraft({ baseID, content });
    setError("");
    writeLocalDraft(props.storageKey, { id: baseID, content });
  };
  const closeDraft = () => {
    removeLocalDraft(props.storageKey);
    setDraft(undefined);
    setError("");
    props.onEditing?.(false);
  };
  const openEditor = () => {
    const saved = readLocalDraft(props.storageKey, (raw) => {
      const r = raw as { id?: unknown; content?: unknown } | null;
      const res =
        r?.id === props.revision.id ? technicalDraftInput.safeParse(r.content) : undefined;
      return res?.success ? res.data : undefined;
    });
    setDraft({ baseID: props.revision.id, content: saved ?? props.revision.content });
    setError("");
    props.onEditing?.(true);
  };

  async function save(baseID: string, content: TechnicalDesignContent, isDraft: boolean) {
    if (locked() || !props.onSave) return;
    if (isDraft) {
      const res = validateTechnicalDesignForSave(
        { kind: "editing", baseID, draft: content },
        props.revision.id,
      );
      if (!res.ok) return setError(res.error);
      content = res.data;
    }
    setSaving(true);
    setError("");
    try {
      if (await props.onSave(baseID, content)) {
        if (isDraft) closeDraft();
      } else setError(t("tickets.designSaveError"));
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
              <Act
                v="primary"
                form={formID}
                k={saving() ? "tickets.designSaving" : "tickets.designSave"}
              />
              <Act v="ghost" k="tickets.designDiscardEdits" onClick={closeDraft} />
            </Show>
            <Show when={props.editable && !draft()}>
              <Act v="ghost" k="tickets.designEdit" onClick={openEditor} />
              <Show when={props.onPlan && !stale()}>
                <Act v="quiet" k="tickets.designReplan" onClick={props.onPlan} />
              </Show>
            </Show>
          </div>
        </div>
        <p class="ticket-design-provenance mt-0 mb-3 flex flex-wrap items-center gap-1.5 rounded-xs border border-line-subtle bg-subpane px-2.5 py-1.5 text-xs text-ink-muted [&_code]:font-mono [&_code]:text-ink">
          {t(props.revision.approved ? "common.chatApproved" : "common.draft")} ·{" "}
          {t("tickets.designRevisionOrdinal", { ordinal: props.revision.ordinal })} ·{" "}
          {t("tickets.designSourceLabel")} <code>{props.revision.sourceCommit.slice(0, 8)}</code> ·{" "}
          <span>{t("tickets.designDevAccess")}</span>
        </p>
        <Show when={stale()}>
          <div
            class="ticket-design-stale mt-0 mb-3 flex flex-wrap items-center justify-between gap-2.5 rounded-sm border border-line-accent bg-accent/55 px-3 py-2 text-xs text-ink"
            role="status"
          >
            <p class="m-0 min-w-0 flex-1">{t("tickets.designStaleNotice")}</p>
            <Show when={props.editable && !draft()}>
              <div class="flex flex-none flex-wrap items-center gap-1.5">
                <Show when={props.onSave}>
                  <Act
                    v="quiet"
                    k={saving() ? "tickets.designConfirmingCurrent" : "tickets.designKeepCurrent"}
                    onClick={() => void save(props.revision.id, props.revision.content, false)}
                  />
                </Show>
                <Show when={props.onPlan}>
                  <Act v="primary" k="tickets.designUpdate" onClick={props.onPlan} />
                </Show>
              </div>
            </Show>
          </div>
        </Show>
        <Show when={error()}>
          {(m) => (
            <p class="inline-error" role="alert">
              {m()}
            </p>
          )}
        </Show>
        <Show
          when={draft()?.content}
          fallback={
            <div class="ticket-design-sections grid gap-3">
              <For each={FIELDS}>
                {(f) => (
                  <Show when={!f.list || props.revision.content[f.key].length > 0}>
                    <div class={[CARD_CLASS, f.list ? "ticket-design-list" : ""]}>
                      <h3>{t(f.label)}</h3>
                      <Show
                        when={f.list}
                        fallback={
                          <Prose
                            value={props.revision.content[f.key] as string}
                            label={t(f.label)}
                            cite
                          />
                        }
                      >
                        <ul class="m-0 ps-5 [&>li+li]:mt-1.5">
                          <Repeat count={(props.revision.content[f.key] as string[]).length}>
                            {(i) => (
                              <li>
                                <Prose
                                  value={(props.revision.content[f.key] as string[])[i] ?? ""}
                                  label={t(f.label)}
                                  cite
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
              <Show when={props.revision.citations.length}>
                <Collapsible
                  ref={sourcesEl}
                  class="ticket-design-sources mt-1 text-xs text-ink-muted"
                  open={sourcesOpen()}
                  onOpenChange={setSourcesOpen}
                >
                  <CollapsibleTrigger class="w-fit cursor-pointer py-1.5 text-xs font-medium text-ink-muted">
                    {t("tickets.designInspectedSources", {
                      count: props.revision.citations.length,
                    })}
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <ul class="mt-2 mb-0 ps-4 [overflow-wrap:anywhere]">
                      <For each={props.revision.citations} keyed={(c) => c.id}>
                        {(c) => (
                          <li>
                            {c().source === "code" ? (
                              <code>
                                {c().path} · {c().commitSha?.slice(0, 8)}
                              </code>
                            ) : (
                              c().label
                            )}
                          </li>
                        )}
                      </For>
                    </ul>
                  </CollapsiblePanel>
                </Collapsible>
              </Show>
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
                if (cur) void save(cur.baseID, cur.content, true);
              }}
            >
              <fieldset class="m-0 grid gap-4 border-0 p-0" disabled={locked()}>
                <For each={FIELDS}>
                  {(f) => (
                    <Field
                      label={
                        f.list ? t("tickets.designOnePerLine", { label: t(f.label) }) : t(f.label)
                      }
                      rows={f.list ? 3 : 6}
                      value={
                        f.list
                          ? (active()[f.key] as string[]).join("\n")
                          : (active()[f.key] as string)
                      }
                      onChange={(v) =>
                        setContent({ ...active(), [f.key]: f.list ? v.split("\n") : v })
                      }
                    />
                  )}
                </For>
                <Repeat count={active().validation.length}>
                  {(i) => (
                    <Field
                      label={t("tickets.designValidationForCriterion", {
                        criterion: active().validation[i]?.criterion,
                      })}
                      rows={2}
                      value={active().validation[i]?.check ?? ""}
                      onChange={(check) =>
                        setContent({
                          ...active(),
                          validation: active().validation.map((v, idx) =>
                            idx === i ? { ...v, check } : v,
                          ),
                        })
                      }
                    />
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
          <For each={props.revision.content.validation} keyed={(item) => item.criterion}>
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
