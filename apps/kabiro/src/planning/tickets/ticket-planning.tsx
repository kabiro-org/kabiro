import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, Repeat, Show } from "solid-js";
import type { TechnicalDesignContent } from "#domain/requirement";
import { type TranslationKey, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Textarea } from "../../app/ui/input";
import type { TechnicalDesignRevision } from "../../coding/change/contracts";
import { plainErrorMessage } from "../../shared/command-error";
import { createVersionedDraft, removeLocalDraft } from "../document-draft";
import { MarkdownReader } from "../editor/markdown-reader";
import { readLocalDraft, scopedSignal, writeLocalDraft } from "../local-draft";
import {
  formatTechnicalDesignHTML,
  technicalDesignStale,
  technicalDraftInput,
  validateTechnicalDesignForSave,
} from "./ticket-section-state";

const CHAPTER_SECTION_CLASS =
  "ticket-chapter min-w-0 scroll-mt-6 outline-none max-[760px]:scroll-mt-[calc(var(--space-12)+var(--space-5))] [.ticket-chapter+&]:mt-6 [.ticket-chapter+&]:border-t [.ticket-chapter+&]:border-line-subtle [.ticket-chapter+&]:pt-5 [&_h3]:m-0 [&_h3]:font-sans [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:leading-[var(--leading-label)] [&_h3]:text-ink";
const DESIGN_CARD_CLASS =
  "ticket-design-card grid gap-2 border-t border-line-subtle pt-3 first:border-t-0 first:pt-0";
const FIELD_LABEL_CLASS = "grid gap-1.5 text-sm font-medium text-ink";
const TEXTAREA_CLASS = "min-h-0 resize-y font-normal leading-[var(--leading-body)]";
const TECHNICAL_PROSE_CLASS =
  "markdown-body ticket-technical-prose text-md leading-[var(--leading-body)] [overflow-wrap:anywhere] [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_.inline-citation]:ms-[0.15em] [&_.inline-citation]:inline [&_.inline-citation]:min-h-0 [&_.inline-citation]:min-w-0 [&_.inline-citation]:rounded-pill [&_.inline-citation]:border-0 [&_.inline-citation]:bg-metadata [&_.inline-citation]:px-[0.25em] [&_.inline-citation]:py-0 [&_.inline-citation]:align-super [&_.inline-citation]:font-mono [&_.inline-citation]:text-[0.72em] [&_.inline-citation]:font-medium [&_.inline-citation]:leading-[1.3] [&_.inline-citation]:text-river-deep [&_.ticket-citation-ref]:ms-[0.15em] [&_.ticket-citation-ref]:inline-block [&_.ticket-citation-ref]:rounded-pill [&_.ticket-citation-ref]:bg-metadata [&_.ticket-citation-ref]:px-[0.25em] [&_.ticket-citation-ref]:py-0 [&_.ticket-citation-ref]:align-super [&_.ticket-citation-ref]:font-mono [&_.ticket-citation-ref]:text-[0.72em] [&_.ticket-citation-ref]:font-medium [&_.ticket-citation-ref]:leading-[1.3] [&_.ticket-citation-ref]:text-ink-muted";

const PROSE_FIELDS: ReadonlyArray<
  readonly ["context" | "proposedChanges", TranslationKey, TranslationKey]
> = [
  ["context", "tickets.designCurrentSystem", "tickets.designCurrentSystem"],
  ["proposedChanges", "tickets.designProposedChanges", "tickets.designProposedChangesAria"],
];
const LIST_FIELDS: ReadonlyArray<readonly ["decisions" | "assumptions" | "risks", TranslationKey]> =
  [
    ["decisions", "tickets.designDecisions"],
    ["assumptions", "tickets.designAssumptions"],
    ["risks", "tickets.designRisks"],
  ];

const ChapterSection = (props: {
  id: string;
  title: string;
  actions?: JSX.Element;
  children: JSX.Element;
}) => (
  <section id={props.id} class={CHAPTER_SECTION_CLASS} aria-label={props.title} tabindex="-1">
    <div class="ticket-chapter-heading mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <h2 class="m-0 font-sans text-md font-semibold tracking-[-0.015em] text-ink">
        {props.title}
      </h2>
      {props.actions}
    </div>
    {props.children}
  </section>
);

const TechnicalProse = (props: {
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
      class={TECHNICAL_PROSE_CLASS}
      html={html()}
      onCitation={props.onCitation}
    />
  );
};

function TechnicalDesignReadView(props: { revision: TechnicalDesignRevision }) {
  const [sourcesOpen, setSourcesOpen] = createSignal(false);
  let sourcesContainer: HTMLDivElement | undefined;
  const revealSources = () => {
    setSourcesOpen(true);
    sourcesContainer?.scrollIntoView({ block: "nearest" });
  };
  return (
    <div class="ticket-design-sections grid gap-3">
      <For each={PROSE_FIELDS}>
        {([key, labelKey, ariaKey]) => (
          <div class={DESIGN_CARD_CLASS}>
            <div class="specification-block-heading flex items-center justify-between gap-2">
              <h3>{t(labelKey)}</h3>
            </div>
            <TechnicalProse
              value={props.revision.content[key]}
              label={t(ariaKey)}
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
        keyed={(group) => group.key}
      >
        {(group) => (
          <div class={[DESIGN_CARD_CLASS, "ticket-design-list"]}>
            <div class="specification-block-heading flex items-center justify-between gap-2">
              <h3>{group().label}</h3>
              <span
                class="specification-block-count inline-flex min-w-5 items-center justify-center rounded-pill bg-code px-1.5 py-0.5 font-mono text-xs font-medium leading-[1.2] tabular-nums text-ink-muted"
                aria-hidden="true"
              >
                {group().values.length}
              </span>
            </div>
            <ul class="m-0 ps-5 [&>li+li]:mt-1.5">
              <Repeat count={group().values.length}>
                {(index) => (
                  <li>
                    <TechnicalProse
                      value={group().values[index] ?? ""}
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
          ref={sourcesContainer}
          class="ticket-design-sources mt-1 text-xs text-ink-muted"
          open={sourcesOpen()}
          onOpenChange={setSourcesOpen}
        >
          <CollapsibleTrigger class="w-fit cursor-pointer py-1.5 text-xs font-medium text-ink-muted pointer-coarse:box-border pointer-coarse:min-h-[44px] pointer-coarse:py-3">
            {t("tickets.designInspectedSources", { count: props.revision.citations.length })}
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
  );
}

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
  const [confirmingCurrent, setConfirmingCurrent] = createSignal(false);
  const [staleError, setStaleError] = scopedSignal(
    () => `${props.revision.id}:${props.productRevisionID ?? ""}`,
    () => "",
  );
  const saveErrorMessage = (cause: unknown) =>
    cause instanceof Error ? plainErrorMessage(cause.message) : t("tickets.designSaveError");

  const designDraft = createVersionedDraft<TechnicalDesignContent | undefined, string, boolean>({
    activeKey: () => props.storageKey,
    initialValue: undefined,
    initialBase: props.revision.id,
    persistLocal: (key, val, baseID) =>
      val ? writeLocalDraft(key, { id: baseID, content: val }) : removeLocalDraft(key),
    validate: (val, baseID) => {
      if (!val || props.busy) return "__skip__";
      const checked = validateTechnicalDesignForSave(
        { kind: "editing", baseID, draft: val },
        props.revision.id,
      );
      return checked.ok ? undefined : checked.error;
    },
    save: async (val, baseID) => {
      if (!val || !props.onSave) return false;
      const checked = validateTechnicalDesignForSave(
        { kind: "editing", baseID, draft: val },
        props.revision.id,
      );
      if (!checked.ok) throw new Error(checked.error);
      return props.onSave(baseID, checked.data);
    },
    onSaved: (ok, _sub, isActive) => {
      if (!isActive) return;
      if (ok) {
        removeLocalDraft(props.storageKey);
        props.onEditing?.(false);
        return { base: props.revision.id, value: undefined, phase: "idle" };
      }
      return { error: t("tickets.designSaveError"), phase: "dirty" };
    },
    onError: (cause, _sub, isActive) =>
      isActive ? { error: saveErrorMessage(cause), phase: "dirty" } : undefined,
    onDispose: () => props.onEditing?.(false),
  });

  const activeDraft = designDraft.value;
  const editing = () => activeDraft() !== undefined;
  const saving = designDraft.saving;
  const errorMessage = () =>
    (designDraft.error() === "__skip__" ? "" : designDraft.error()) || staleError();
  const stale = () => technicalDesignStale(props.revision, props.productRevisionID);

  async function confirmStillFits() {
    if (confirmingCurrent() || props.busy || !props.onSave) return;
    setConfirmingCurrent(true);
    setStaleError("");
    try {
      if (!(await props.onSave(props.revision.id, props.revision.content)))
        setStaleError(t("tickets.designSaveError"));
    } catch (cause) {
      setStaleError(saveErrorMessage(cause));
    } finally {
      setConfirmingCurrent(false);
    }
  }

  return (
    <>
      <ChapterSection
        id="ticket-technical"
        title={t("tickets.chapterTechnicalDesign")}
        actions={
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
                  designDraft.replace(undefined, props.revision.id, "idle");
                  props.onEditing?.(false);
                }}
              >
                {t("tickets.designDiscardEdits")}
              </Button>
            </Show>
            <Show when={props.editable && !editing()}>
              <Button
                variant="ghost"
                size="xs"
                disabled={props.busy || confirmingCurrent()}
                onClick={() => {
                  const saved = readLocalDraft(props.storageKey, (raw) => {
                    const rec =
                      raw && typeof raw === "object"
                        ? (raw as { id?: unknown; content?: unknown })
                        : undefined;
                    if (rec?.id !== props.revision.id) return undefined;
                    const parsed = technicalDraftInput.safeParse(rec.content);
                    return parsed.success ? parsed.data : undefined;
                  });
                  designDraft.replace(saved ?? props.revision.content, props.revision.id, "dirty");
                  props.onEditing?.(true);
                }}
              >
                {t("tickets.designEdit")}
              </Button>
            </Show>
            <Show when={props.editable && !editing() && props.onPlan}>
              <Button
                variant="quiet"
                size="xs"
                disabled={props.busy || confirmingCurrent()}
                onClick={() => props.onPlan?.()}
              >
                {t(stale() ? "tickets.designUpdate" : "tickets.designReplan")}
              </Button>
            </Show>
          </div>
        }
      >
        <p class="ticket-design-provenance mt-0 mb-3 flex flex-wrap items-center gap-1.5 rounded-xs border border-line-subtle bg-subpane px-2.5 py-1.5 text-xs leading-[var(--leading-body)] text-ink-muted [&_code]:font-mono [&_code]:text-ink [&>span]:text-ink-faint">
          {t(props.revision.approved ? "common.chatApproved" : "common.draft")} ·{" "}
          {t("tickets.designRevisionOrdinal", { ordinal: props.revision.ordinal })} ·{" "}
          {t("tickets.designSourceLabel")} <code>{props.revision.sourceCommit.slice(0, 8)}</code> ·{" "}
          <span>{t("tickets.designDevAccess")}</span>
        </p>
        <Show when={stale()}>
          <div
            class="ticket-design-stale mt-0 mb-3 flex flex-wrap items-center justify-between gap-2.5 rounded-sm border border-line-accent bg-accent/55 px-3 py-2 text-xs leading-[var(--leading-body)] text-ink"
            role="status"
          >
            <p class="m-0 min-w-0 flex-1">{t("tickets.designStaleNotice")}</p>
            <Show when={props.editable && !editing()}>
              <div class="flex flex-none flex-wrap items-center gap-1.5">
                <Show when={props.onSave}>
                  <button
                    type="button"
                    class="workspace-action"
                    disabled={props.busy || confirmingCurrent()}
                    onClick={() => void confirmStillFits()}
                  >
                    {t(
                      confirmingCurrent()
                        ? "tickets.designConfirmingCurrent"
                        : "tickets.designKeepCurrent",
                    )}
                  </button>
                </Show>
                <Show when={props.onPlan}>
                  <button
                    type="button"
                    class="workspace-action"
                    data-primary="true"
                    disabled={props.busy || confirmingCurrent()}
                    onClick={() => props.onPlan?.()}
                  >
                    {t("tickets.designUpdate")}
                  </button>
                </Show>
              </div>
            </Show>
          </div>
        </Show>
        <Show when={errorMessage()}>
          {(message) => (
            <p class="inline-error" role="alert">
              {message()}
            </p>
          )}
        </Show>
        <Show when={activeDraft()} fallback={<TechnicalDesignReadView revision={props.revision} />}>
          {(active) => (
            <form
              id={formID}
              class="ticket-design-editor"
              onSubmit={(e) => {
                e.preventDefault();
                void designDraft.save();
              }}
            >
              <fieldset class="m-0 grid gap-4 border-0 p-0" disabled={saving() || props.busy}>
                <div class={DESIGN_CARD_CLASS}>
                  <For each={PROSE_FIELDS}>
                    {([key, labelKey]) => (
                      <label class={FIELD_LABEL_CLASS}>
                        {t(labelKey)}
                        <Textarea
                          class={TEXTAREA_CLASS}
                          rows={6}
                          value={active()[key]}
                          onValueChange={(value) =>
                            designDraft.setValue({ ...active(), [key]: value })
                          }
                        />
                      </label>
                    )}
                  </For>
                </div>
                <div class={DESIGN_CARD_CLASS}>
                  <For each={LIST_FIELDS}>
                    {([key, labelKey]) => (
                      <label class={FIELD_LABEL_CLASS}>
                        {t("tickets.designOnePerLine", { label: t(labelKey) })}
                        <Textarea
                          class={TEXTAREA_CLASS}
                          rows={3}
                          value={active()[key].join("\n")}
                          onValueChange={(value) =>
                            designDraft.setValue({ ...active(), [key]: value.split("\n") })
                          }
                        />
                      </label>
                    )}
                  </For>
                </div>
                <Show when={active().validation.length}>
                  <div class={DESIGN_CARD_CLASS}>
                    <Repeat count={active().validation.length}>
                      {(index) => (
                        <label class={FIELD_LABEL_CLASS}>
                          {t("tickets.designValidationForCriterion", {
                            criterion: active().validation[index]?.criterion,
                          })}
                          <Textarea
                            class={TEXTAREA_CLASS}
                            rows={2}
                            value={active().validation[index]?.check ?? ""}
                            onValueChange={(check) =>
                              designDraft.setValue({
                                ...active(),
                                validation: active().validation.map((v, i) =>
                                  i === index ? { ...v, check } : v,
                                ),
                              })
                            }
                          />
                        </label>
                      )}
                    </Repeat>
                  </div>
                </Show>
              </fieldset>
            </form>
          )}
        </Show>
      </ChapterSection>
      <ChapterSection id="ticket-validation" title={t("tickets.chapterValidation")}>
        <p class="ticket-chapter-description mt-0 mb-3 text-sm leading-[var(--leading-body)] text-ink-muted">
          {t("tickets.designValidationDescription")}
        </p>
        <ol class="ticket-validation-list m-0 grid list-none gap-2 p-0">
          <For each={props.revision.content.validation} keyed={(item) => item.criterion}>
            {(item) => (
              <li class="grid gap-1.5 [&+li]:border-t [&+li]:border-line-subtle [&+li]:pt-2">
                <span class="ticket-validation-reference inline-flex w-fit items-center rounded-pill bg-metadata px-2 py-0.5 font-mono text-xs font-medium leading-[var(--leading-label)] text-ink-muted">
                  {t("tickets.designCriterionBadge", { criterion: item().criterion })}
                </span>
                <TechnicalProse
                  value={item().check}
                  label={t("tickets.designValidationForCriterion", { criterion: item().criterion })}
                  citations={props.revision.citations}
                />
              </li>
            )}
          </For>
        </ol>
      </ChapterSection>
    </>
  );
}
