import { createMemo, createSignal, createUniqueId, For, onCleanup, Repeat, Show } from "solid-js";
import type { TechnicalDesignContent } from "#domain/requirement";
import { type TranslationKey, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Textarea } from "../../app/ui/input";
import type { TechnicalDesignRevision } from "../../coding/change/contracts";
import { plainErrorMessage } from "../../shared/command-error";
import { MarkdownReader } from "../editor/markdown-reader";
import { readLocalDraft, removeLocalDraft, scopedSignal, writeLocalDraft } from "../local-draft";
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
const LABEL_CLASS = "grid gap-1.5 text-sm font-medium text-ink";
const TEXTAREA_CLASS = "min-h-0 resize-y font-normal leading-[var(--leading-body)]";
const PROSE_CLASS =
  "markdown-body ticket-technical-prose text-md leading-[var(--leading-body)] [overflow-wrap:anywhere] [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_.inline-citation]:ms-[0.15em] [&_.inline-citation]:inline [&_.inline-citation]:rounded-pill [&_.inline-citation]:border-0 [&_.inline-citation]:bg-metadata [&_.inline-citation]:px-[0.25em] [&_.inline-citation]:align-super [&_.inline-citation]:font-mono [&_.inline-citation]:text-[0.72em] [&_.inline-citation]:text-river-deep [&_.ticket-citation-ref]:ms-[0.15em] [&_.ticket-citation-ref]:inline-block [&_.ticket-citation-ref]:rounded-pill [&_.ticket-citation-ref]:bg-metadata [&_.ticket-citation-ref]:px-[0.25em] [&_.ticket-citation-ref]:align-super [&_.ticket-citation-ref]:font-mono [&_.ticket-citation-ref]:text-[0.72em] [&_.ticket-citation-ref]:text-ink-muted";

const PROSE_FIELDS: ReadonlyArray<readonly ["context" | "proposedChanges", TranslationKey]> = [
  ["context", "tickets.designCurrentSystem"],
  ["proposedChanges", "tickets.designProposedChanges"],
];
const LIST_FIELDS: ReadonlyArray<readonly ["decisions" | "assumptions" | "risks", TranslationKey]> =
  [
    ["decisions", "tickets.designDecisions"],
    ["assumptions", "tickets.designAssumptions"],
    ["risks", "tickets.designRisks"],
  ];

const Prose = (props: {
  value: string;
  label: string;
  citations?: readonly TechnicalDesignRevision["citations"][number][] | undefined;
  onCitation?: ((reference: number) => void) | undefined;
}) => {
  const html = createMemo(() => formatTechnicalDesignHTML(props.value, props.citations));
  return (
    <MarkdownReader
      value={props.value}
      label={props.label}
      class={PROSE_CLASS}
      html={html()}
      onCitation={props.onCitation}
    />
  );
};

type TechnicalDesignSectionProps = {
  revision: TechnicalDesignRevision;
  productRevisionID: string | undefined;
  editable: boolean;
  storageKey: string;
  busy: boolean;
  onPlan?: (() => void) | undefined;
  onSave?: ((revisionID: string, content: TechnicalDesignContent) => Promise<boolean>) | undefined;
  onEditing?(editing: boolean): void;
};

export const TechnicalDesignSections = (props: TechnicalDesignSectionProps) => (
  <Show when={props.storageKey} keyed>
    {(storageKey) => <TechnicalDesignDocument {...props} storageKey={storageKey} />}
  </Show>
);

function TechnicalDesignDocument(props: TechnicalDesignSectionProps) {
  const formID = createUniqueId();
  const [draft, setDraft] = createSignal<
    { baseID: string; content: TechnicalDesignContent } | undefined
  >();
  const [saving, setSaving] = createSignal(false);
  const [sourcesOpen, setSourcesOpen] = createSignal(false);
  const [error, setError] = scopedSignal(
    () => `${props.revision.id}:${props.productRevisionID ?? ""}`,
    () => "",
  );
  let sourcesEl: HTMLDivElement | undefined;
  onCleanup(() => props.onEditing?.(false));

  const errText = (c: unknown) =>
    c instanceof Error ? plainErrorMessage(c.message) : t("tickets.designSaveError");
  const stale = () => technicalDesignStale(props.revision, props.productRevisionID);
  const activeDraft = () => draft()?.content;
  const setContent = (content: TechnicalDesignContent) => {
    const baseID = draft()?.baseID ?? props.revision.id;
    setDraft({ baseID, content });
    setError("");
    writeLocalDraft(props.storageKey, { id: baseID, content });
  };
  const revealSources = () => {
    setSourcesOpen(true);
    sourcesEl?.scrollIntoView({ block: "nearest" });
  };

  async function save(baseID: string, content: TechnicalDesignContent, isDraft: boolean) {
    if (saving() || props.busy || !props.onSave) return;
    if (isDraft) {
      const checked = validateTechnicalDesignForSave(
        { kind: "editing", baseID, draft: content },
        props.revision.id,
      );
      if (!checked.ok) return setError(checked.error);
      content = checked.data;
    }
    setSaving(true);
    setError("");
    try {
      if (await props.onSave(baseID, content)) {
        if (isDraft) {
          removeLocalDraft(props.storageKey);
          setDraft(undefined);
          props.onEditing?.(false);
        }
      } else setError(t("tickets.designSaveError"));
    } catch (cause) {
      setError(errText(cause));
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
            <Show when={activeDraft()}>
              <Button
                type="submit"
                form={formID}
                variant="primary"
                size="xs"
                disabled={saving() || props.busy}
              >
                {saving() ? t("tickets.designSaving") : t("tickets.designSave")}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={saving() || props.busy}
                onClick={() => {
                  removeLocalDraft(props.storageKey);
                  setDraft(undefined);
                  setError("");
                  props.onEditing?.(false);
                }}
              >
                {t("tickets.designDiscardEdits")}
              </Button>
            </Show>
            <Show when={props.editable && !activeDraft()}>
              <Button
                variant="ghost"
                size="xs"
                disabled={props.busy || saving()}
                onClick={() => {
                  const saved = readLocalDraft(props.storageKey, (raw) => {
                    const rec =
                      raw && typeof raw === "object"
                        ? (raw as { id?: unknown; content?: unknown })
                        : undefined;
                    const parsed =
                      rec?.id === props.revision.id
                        ? technicalDraftInput.safeParse(rec.content)
                        : undefined;
                    return parsed?.success ? parsed.data : undefined;
                  });
                  setDraft({ baseID: props.revision.id, content: saved ?? props.revision.content });
                  setError("");
                  props.onEditing?.(true);
                }}
              >
                {t("tickets.designEdit")}
              </Button>
              <Show when={props.onPlan && !stale()}>
                <Button
                  variant="quiet"
                  size="xs"
                  disabled={props.busy || saving()}
                  onClick={() => props.onPlan?.()}
                >
                  {t("tickets.designReplan")}
                </Button>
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
            <Show when={props.editable && !activeDraft()}>
              <div class="flex flex-none flex-wrap items-center gap-1.5">
                <Show when={props.onSave}>
                  <Button
                    variant="quiet"
                    size="xs"
                    disabled={props.busy || saving()}
                    onClick={() => void save(props.revision.id, props.revision.content, false)}
                  >
                    {t(saving() ? "tickets.designConfirmingCurrent" : "tickets.designKeepCurrent")}
                  </Button>
                </Show>
                <Show when={props.onPlan}>
                  <Button
                    variant="primary"
                    size="xs"
                    disabled={props.busy || saving()}
                    onClick={() => props.onPlan?.()}
                  >
                    {t("tickets.designUpdate")}
                  </Button>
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
          when={activeDraft()}
          fallback={
            <div class="ticket-design-sections grid gap-3">
              <For each={PROSE_FIELDS}>
                {([key, labelKey]) => (
                  <div class={CARD_CLASS}>
                    <h3>{t(labelKey)}</h3>
                    <Prose
                      value={props.revision.content[key]}
                      label={t(labelKey)}
                      citations={props.revision.citations}
                      onCitation={revealSources}
                    />
                  </div>
                )}
              </For>
              <For
                each={LIST_FIELDS.map(([key, labelKey]) => ({
                  key,
                  label: t(labelKey),
                  values: props.revision.content[key],
                })).filter((g) => g.values.length)}
                keyed={(g) => g.key}
              >
                {(group) => (
                  <div class={[CARD_CLASS, "ticket-design-list"]}>
                    <h3>{group().label}</h3>
                    <ul class="m-0 ps-5 [&>li+li]:mt-1.5">
                      <Repeat count={group().values.length}>
                        {(i) => (
                          <li>
                            <Prose
                              value={group().values[i] ?? ""}
                              label={group().label}
                              citations={props.revision.citations}
                              onCitation={revealSources}
                            />
                          </li>
                        )}
                      </Repeat>
                    </ul>
                  </div>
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
              <fieldset class="m-0 grid gap-4 border-0 p-0" disabled={saving() || props.busy}>
                <For each={PROSE_FIELDS}>
                  {([key, labelKey]) => (
                    <label class={LABEL_CLASS}>
                      {t(labelKey)}
                      <Textarea
                        class={TEXTAREA_CLASS}
                        rows={6}
                        value={active()[key]}
                        onValueChange={(v) => setContent({ ...active(), [key]: v })}
                      />
                    </label>
                  )}
                </For>
                <For each={LIST_FIELDS}>
                  {([key, labelKey]) => (
                    <label class={LABEL_CLASS}>
                      {t("tickets.designOnePerLine", { label: t(labelKey) })}
                      <Textarea
                        class={TEXTAREA_CLASS}
                        rows={3}
                        value={active()[key].join("\n")}
                        onValueChange={(v) => setContent({ ...active(), [key]: v.split("\n") })}
                      />
                    </label>
                  )}
                </For>
                <Repeat count={active().validation.length}>
                  {(i) => (
                    <label class={LABEL_CLASS}>
                      {t("tickets.designValidationForCriterion", {
                        criterion: active().validation[i]?.criterion,
                      })}
                      <Textarea
                        class={TEXTAREA_CLASS}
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
          <For each={props.revision.content.validation} keyed={(item) => item.criterion}>
            {(item) => (
              <li class="grid gap-1.5 [&+li]:border-t [&+li]:border-line-subtle [&+li]:pt-2">
                <span class="inline-flex w-fit items-center rounded-pill bg-metadata px-2 py-0.5 font-mono text-xs text-ink-muted">
                  {t("tickets.designCriterionBadge", { criterion: item().criterion })}
                </span>
                <Prose
                  value={item().check}
                  label={t("tickets.designValidationForCriterion", { criterion: item().criterion })}
                  citations={props.revision.citations}
                />
              </li>
            )}
          </For>
        </ol>
      </section>
    </>
  );
}
