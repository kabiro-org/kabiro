import type { JSX } from "@solidjs/web";
import {
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onSettled,
  Repeat,
  Show,
  untrack,
} from "solid-js";
import type { TechnicalDesignContent } from "#domain/requirement";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Input, Textarea } from "../../app/ui/input";
import type { TechnicalDesignRevision } from "../../coding/change/contracts";
import { plainErrorMessage } from "../../shared/command-error";
import { MarkdownReader } from "../editor/markdown-reader";
import { removeLocalDraft, writeLocalDraft } from "../local-draft";
import {
  beginTechnicalDesignEdit,
  formatTechnicalDesignHTML,
  type TechnicalDesignEditorState,
  validateTechnicalDesignForSave,
} from "./ticket-planning-state";
import { technicalDesignStale } from "./ticket-section-state";

const CHAPTER_SECTION_CLASS =
  "ticket-chapter min-w-0 scroll-mt-6 outline-none max-[760px]:scroll-mt-[calc(var(--space-12)+var(--space-5))] [.ticket-chapter+&]:mt-6 [.ticket-chapter+&]:border-t [.ticket-chapter+&]:border-line-subtle [.ticket-chapter+&]:pt-5 [&_h3]:m-0 [&_h3]:font-sans [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:leading-[var(--leading-label)] [&_h3]:text-ink";
const DESIGN_CARD_CLASS =
  "ticket-design-card grid gap-2 border-t border-line-subtle pt-3 first:border-t-0 first:pt-0";
const FIELD_LABEL_CLASS = "grid gap-1.5 text-sm font-medium text-ink";
const TEXTAREA_CLASS = "min-h-0 resize-y font-normal leading-[var(--leading-body)]";
const COLLAPSIBLE_TRIGGER_CLASS =
  "w-fit cursor-pointer py-1.5 text-xs font-medium text-ink-muted pointer-coarse:box-border pointer-coarse:min-h-[44px] pointer-coarse:py-3";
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

function ChapterSection(props: {
  id: string;
  title: string;
  actions?: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <section id={props.id} class={CHAPTER_SECTION_CLASS} aria-label={props.title} tabindex="-1">
      <div class="ticket-chapter-heading mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
        <h2 class="m-0 font-display text-2xl font-normal italic leading-[1.2] text-ink">
          {props.title}
        </h2>
        {props.actions}
      </div>
      {props.children}
    </section>
  );
}

function TechnicalProse(props: {
  value: string;
  label: string;
  citations?: readonly TechnicalDesignRevision["citations"][number][] | undefined;
  onCitation?: ((reference: number) => void) | undefined;
}) {
  const rendered = createMemo(() => formatTechnicalDesignHTML(props.value, props.citations));
  return (
    <MarkdownReader
      value={props.value}
      label={props.label}
      class={TECHNICAL_PROSE_CLASS}
      html={rendered()}
      onCitation={props.onCitation}
    />
  );
}

function ArchitectureFigure(props: {
  diagram: TechnicalDesignContent["diagrams"][number];
  svg: string | null;
}) {
  const [url, setURL] = createSignal("");
  createChangeEffect(
    () => props.svg,
    (svg) => {
      if (!svg) return setURL("");
      const value = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
      setURL(value);
      return () => URL.revokeObjectURL(value);
    },
  );
  return (
    <figure class="ticket-architecture-figure m-0 grid min-w-0 gap-2 [.ticket-architecture-figure+&]:mt-5 [.ticket-architecture-figure+&]:border-t [.ticket-architecture-figure+&]:border-line-subtle [.ticket-architecture-figure+&]:pt-4">
      <figcaption class="grid gap-1">
        <div class="ticket-architecture-heading flex flex-wrap items-baseline justify-between gap-3">
          <h3>{props.diagram.title}</h3>
          <Show when={url()}>
            <a
              class="workspace-action text-xs no-underline"
              href={url()}
              target="_blank"
              rel="noopener noreferrer"
            >
              {t("tickets.designOpenDiagram")}
            </a>
          </Show>
        </div>
        <p class="m-0 text-sm leading-[var(--leading-body)] text-ink-muted">
          {props.diagram.description}
        </p>
      </figcaption>
      <Show when={url()}>
        <a
          class="block overflow-auto rounded-sm border border-line-subtle bg-document p-3 max-[760px]:p-2"
          href={url()}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={t("tickets.designOpenNamedDiagramAria", { title: props.diagram.title })}
        >
          <img class="block h-auto w-full" src={url()} alt={props.diagram.description} />
        </a>
      </Show>
      <Show when={!props.svg}>
        <p
          class="ticket-diagram-status m-0 text-sm leading-[var(--leading-body)] text-ink-muted"
          role="status"
        >
          {t("tickets.designDiagramNotRendered")}
        </p>
      </Show>
      <Collapsible
        class="ticket-diagram-source mt-1 text-xs text-ink-muted"
        defaultOpen={!props.svg}
      >
        <CollapsibleTrigger class={COLLAPSIBLE_TRIGGER_CLASS}>
          {t("tickets.designPlantUmlSource")}
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <pre class="mt-2 mb-0 max-h-80 overflow-auto rounded-sm bg-code p-3 font-mono text-xs leading-[1.6]">
            <code>{props.diagram.source}</code>
          </pre>
        </CollapsiblePanel>
      </Collapsible>
    </figure>
  );
}

function TechnicalDesignReadView(props: { revision: TechnicalDesignRevision }) {
  const [sourcesOpen, setSourcesOpen] = createSignal(false);
  let sourcesContainer: HTMLDivElement | undefined;
  const revealSources = () => {
    setSourcesOpen(true);
    sourcesContainer?.scrollIntoView({ block: "nearest" });
  };
  const groups = () =>
    LIST_FIELDS.map(([key, labelKey]) => ({
      label: t(labelKey),
      values: props.revision.content[key],
    })).filter((g) => g.values.length);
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
      <For each={groups()}>
        {(group) => (
          <div class={`${DESIGN_CARD_CLASS} ticket-design-list`}>
            <div class="specification-block-heading flex items-center justify-between gap-2">
              <h3>{group.label}</h3>
              <span
                class="specification-block-count inline-flex min-w-5 items-center justify-center rounded-pill bg-code px-1.5 py-0.5 font-mono text-xs font-medium leading-[1.2] tabular-nums text-ink-muted"
                aria-hidden="true"
              >
                {group.values.length}
              </span>
            </div>
            <ul class="m-0 ps-5 [&>li+li]:mt-1.5">
              <For each={group.values}>
                {(value) => (
                  <li>
                    <TechnicalProse
                      value={value}
                      label={group.label}
                      citations={props.revision.citations}
                      onCitation={revealSources}
                    />
                  </li>
                )}
              </For>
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
          <CollapsibleTrigger class={COLLAPSIBLE_TRIGGER_CLASS}>
            {t("tickets.designInspectedSources", { count: props.revision.citations.length })}
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <ul class="mt-2 mb-0 ps-4 [overflow-wrap:anywhere]">
              <For each={props.revision.citations}>
                {(c) => (
                  <li>
                    {c.source === "code" ? (
                      <code>
                        {c.path} · {c.commitSha?.slice(0, 8)}
                      </code>
                    ) : (
                      c.label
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

function TechnicalDesignEditorForm(props: {
  formID: string;
  draft: TechnicalDesignContent;
  disabled: boolean;
  onChange: (content: TechnicalDesignContent) => void;
  onSubmit: () => void;
}) {
  const patchDiagram = (
    index: number,
    patch: Partial<TechnicalDesignContent["diagrams"][number]>,
  ) =>
    props.onChange({
      ...props.draft,
      diagrams: props.draft.diagrams.map((v, i) => (i === index ? { ...v, ...patch } : v)),
    });

  return (
    <form
      id={props.formID}
      class="ticket-design-editor"
      onSubmit={(e) => {
        e.preventDefault();
        props.onSubmit();
      }}
    >
      <fieldset class="m-0 grid gap-4 border-0 p-0" disabled={props.disabled}>
        <div class={DESIGN_CARD_CLASS}>
          <For each={PROSE_FIELDS}>
            {([key, labelKey]) => (
              <label class={FIELD_LABEL_CLASS}>
                {t(labelKey)}
                <Textarea
                  class={TEXTAREA_CLASS}
                  rows={6}
                  value={props.draft[key]}
                  onValueChange={(value) => props.onChange({ ...props.draft, [key]: value })}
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
                  value={props.draft[key].join("\n")}
                  onValueChange={(value) =>
                    props.onChange({ ...props.draft, [key]: value.split("\n") })
                  }
                />
              </label>
            )}
          </For>
        </div>
        <Show when={props.draft.validation.length}>
          <div class={DESIGN_CARD_CLASS}>
            <Repeat count={props.draft.validation.length}>
              {(index) => (
                <label class={FIELD_LABEL_CLASS}>
                  {t("tickets.designValidationForCriterion", {
                    criterion: props.draft.validation[index]?.criterion,
                  })}
                  <Textarea
                    class={TEXTAREA_CLASS}
                    rows={2}
                    value={props.draft.validation[index]?.check ?? ""}
                    onValueChange={(check) =>
                      props.onChange({
                        ...props.draft,
                        validation: props.draft.validation.map((v, i) =>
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
        <Repeat count={props.draft.diagrams.length}>
          {(index) => (
            <div class={`${DESIGN_CARD_CLASS} ticket-diagram-editor gap-3`}>
              <label class={FIELD_LABEL_CLASS}>
                {t("tickets.designDiagramTitleLabel", { number: index + 1 })}
                <Input
                  class="font-normal"
                  value={props.draft.diagrams[index]?.title ?? ""}
                  onValueChange={(title) => patchDiagram(index, { title })}
                />
              </label>
              <label class={FIELD_LABEL_CLASS}>
                {t("tickets.designDiagramExplanation")}
                <Textarea
                  class={TEXTAREA_CLASS}
                  rows={2}
                  value={props.draft.diagrams[index]?.description ?? ""}
                  onValueChange={(description) => patchDiagram(index, { description })}
                />
              </label>
              <label class={FIELD_LABEL_CLASS}>
                {t("tickets.designPlantUmlSource")}
                <Textarea
                  class={`ticket-plantuml-editor ${TEXTAREA_CLASS} font-mono text-xs`}
                  rows={8}
                  spellcheck={false}
                  value={props.draft.diagrams[index]?.source ?? ""}
                  onValueChange={(source) => patchDiagram(index, { source })}
                />
              </label>
              <button
                type="button"
                class="workspace-action"
                onClick={() =>
                  props.onChange({
                    ...props.draft,
                    diagrams: props.draft.diagrams.filter((_, i) => i !== index),
                  })
                }
              >
                {t("tickets.designRemoveDiagram")}
              </button>
            </div>
          )}
        </Repeat>
        <Show when={props.draft.diagrams.length < 2}>
          <button
            type="button"
            class="workspace-action"
            onClick={() =>
              props.onChange({
                ...props.draft,
                diagrams: [
                  ...props.draft.diagrams,
                  { title: "", description: "", source: "@startuml\n\n@enduml" },
                ],
              })
            }
          >
            {t("tickets.designAddDiagram")}
          </button>
        </Show>
      </fieldset>
    </form>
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
  onEditing?(read: (() => boolean) | undefined): void;
};

export function TechnicalDesignSections(props: TechnicalDesignSectionProps) {
  return (
    <For each={[props.storageKey]}>
      {(storageKey) => <TechnicalDesignDocument {...props} storageKey={storageKey} />}
    </For>
  );
}

function TechnicalDesignDocument(props: TechnicalDesignSectionProps) {
  const formID = createUniqueId();
  const [editorState, setEditorState] = createSignal<TechnicalDesignEditorState>({
    kind: "viewing",
  });
  const [confirmingCurrent, setConfirmingCurrent] = createSignal(false);
  const [staleError, setStaleError] = createSignal("");
  const editing = () => editorState().kind !== "viewing";
  const saving = () => editorState().kind === "saving";
  const activeState = () => {
    const s = editorState();
    return s.kind === "viewing" ? undefined : s;
  };
  const errorMessage = () => {
    const s = editorState();
    return (s.kind === "editing" ? s.error : undefined) || staleError();
  };
  const stale = () => technicalDesignStale(props.revision, props.productRevisionID);

  createChangeEffect(
    () => [props.revision.id, props.productRevisionID] as const,
    () => setStaleError(""),
  );

  onSettled(() => {
    const publish = untrack(() => props.onEditing);
    publish?.(editing);
    return () => publish?.(undefined);
  });

  const saveErrorMessage = (cause: unknown) =>
    cause instanceof Error ? plainErrorMessage(cause.message) : t("tickets.designSaveError");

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

  function change(content: TechnicalDesignContent) {
    const current = editorState();
    if (current.kind !== "editing") return;
    setEditorState({ ...current, draft: content });
    writeLocalDraft(props.storageKey, { id: current.baseID, content });
  }

  async function save() {
    const current = editorState();
    if (current.kind !== "editing" || props.busy) return;
    const scopeKey = props.storageKey;
    const revisionID = current.baseID;
    const validated = validateTechnicalDesignForSave(current, props.revision.id);
    if (!validated.ok) return setEditorState({ ...current, error: validated.error });
    setEditorState({ kind: "saving", baseID: revisionID, draft: current.draft });
    let error: string | undefined;
    try {
      if (await props.onSave?.(revisionID, validated.data)) {
        const latest = editorState();
        if (
          props.storageKey === scopeKey &&
          latest.kind === "saving" &&
          latest.baseID === revisionID
        ) {
          localStorage.removeItem(scopeKey);
          setEditorState({ kind: "viewing" });
        }
        return;
      }
      error = t("tickets.designSaveError");
    } catch (cause) {
      error = saveErrorMessage(cause);
    }
    const latest = editorState();
    if (props.storageKey === scopeKey && latest.kind === "saving" && latest.baseID === revisionID) {
      setEditorState({ kind: "editing", baseID: latest.baseID, draft: latest.draft, error });
    }
  }

  return (
    <>
      <ChapterSection
        id="ticket-technical"
        title={t("tickets.chapterTechnicalDesign")}
        actions={
          <div class="ticket-chapter-actions flex flex-wrap gap-2">
            <Show when={activeState()}>
              <button
                type="submit"
                form={formID}
                class="workspace-action"
                data-primary="true"
                disabled={saving() || props.busy}
              >
                {saving() ? t("tickets.designSaving") : t("tickets.designSave")}
              </button>
              <button
                type="button"
                class="workspace-action"
                disabled={saving() || props.busy}
                onClick={() => {
                  setEditorState({ kind: "viewing" });
                  removeLocalDraft(props.storageKey);
                }}
              >
                {t("tickets.designDiscardEdits")}
              </button>
            </Show>
            <Show when={props.editable && !editing()}>
              <button
                type="button"
                class="workspace-action"
                disabled={props.busy || confirmingCurrent()}
                onClick={() =>
                  setEditorState(beginTechnicalDesignEdit(props.storageKey, props.revision))
                }
              >
                {t("tickets.designEdit")}
              </button>
            </Show>
            <Show when={props.editable && !editing() && props.onPlan}>
              <button
                type="button"
                class="workspace-action"
                disabled={props.busy || confirmingCurrent()}
                onClick={props.onPlan}
              >
                {stale() ? t("tickets.designUpdate") : t("tickets.designReplan")}
              </button>
            </Show>
          </div>
        }
      >
        <p class="ticket-design-provenance mt-0 mb-3 flex flex-wrap items-center gap-1.5 rounded-xs bg-metadata px-2 py-1.5 text-xs leading-[var(--leading-body)] text-ink-muted [&_code]:font-mono [&_code]:text-ink [&>span]:text-ink-faint">
          {props.revision.approved ? t("common.chatApproved") : t("common.draft")} ·{" "}
          {t("tickets.designRevisionOrdinal", { ordinal: props.revision.ordinal })} ·{" "}
          {t("tickets.designSourceLabel")} <code>{props.revision.sourceCommit.slice(0, 8)}</code> ·{" "}
          <span>{t("tickets.designDevAccess")}</span>
        </p>
        <Show when={stale()}>
          <div
            class="ticket-design-stale mt-0 mb-3 flex flex-wrap items-center justify-between gap-2.5 rounded-e-xs border-0 border-s-2 border-s-river-deep bg-accent px-3 py-2 text-sm leading-[var(--leading-body)] text-ink"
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
                    {confirmingCurrent()
                      ? t("tickets.designConfirmingCurrent")
                      : t("tickets.designKeepCurrent")}
                  </button>
                </Show>
                <Show when={props.onPlan}>
                  <button
                    type="button"
                    class="workspace-action"
                    data-primary="true"
                    disabled={props.busy || confirmingCurrent()}
                    onClick={props.onPlan}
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
        <Show when={activeState()} fallback={<TechnicalDesignReadView revision={props.revision} />}>
          {(active) => (
            <TechnicalDesignEditorForm
              formID={formID}
              draft={active().draft}
              disabled={saving() || props.busy}
              onChange={change}
              onSubmit={() => void save()}
            />
          )}
        </Show>
      </ChapterSection>
      <Show when={props.revision.content.diagrams.length}>
        <ChapterSection id="ticket-architecture" title={t("tickets.chapterArchitecture")}>
          <For each={props.revision.content.diagrams}>
            {(diagram, index) => (
              <ArchitectureFigure
                diagram={diagram}
                svg={props.revision.diagramRenders[index()] ?? null}
              />
            )}
          </For>
        </ChapterSection>
      </Show>
      <ChapterSection id="ticket-validation" title={t("tickets.chapterValidation")}>
        <p class="ticket-chapter-description mt-0 mb-3 text-sm leading-[var(--leading-body)] text-ink-muted">
          {t("tickets.designValidationDescription")}
        </p>
        <ol class="ticket-validation-list m-0 grid list-none gap-2 p-0">
          <For each={props.revision.content.validation}>
            {(item) => (
              <li class="grid gap-1.5 [&+li]:border-t [&+li]:border-line-subtle [&+li]:pt-2">
                <span class="ticket-validation-reference inline-flex w-fit items-center rounded-pill bg-metadata px-2 py-0.5 font-mono text-xs font-medium leading-[var(--leading-label)] text-ink-muted">
                  {t("tickets.designCriterionBadge", { criterion: item.criterion })}
                </span>
                <TechnicalProse
                  value={item.check}
                  label={t("tickets.designValidationForCriterion", { criterion: item.criterion })}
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
