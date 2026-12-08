import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from "solid-js";
import { documentationLanguage } from "#domain/knowledge/language";
import type { TechnicalDesignContent } from "#domain/requirement/technical-design";
import type { TechnicalDesignRevision } from "../../coding/change/contracts";
import { plainErrorMessage } from "../../shared/command-error";
import { type TranslationKey, t } from "../../app/i18n/client";
import { createClipboardFeedback, setCopyButtonState } from "../../app/ui/client";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../app/ui/collapsible";
import { Input, Textarea } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { formatTechnicalDesignHTML } from "./ticket-planning-markdown";
import {
  activeTechnicalDesignState,
  appendEmptyDiagram,
  beginTechnicalDesignEdit,
  buildTicketChapters,
  clearTechnicalDesignDraft,
  initialTechnicalDesignEditorState,
  isTechnicalDesignEditing,
  isTechnicalDesignSaving,
  persistTechnicalDesignDraft,
  removeDiagramAt,
  type TechnicalDesignEditorState,
  technicalDesignError,
  updateDiagramAt,
  updateValidationCheck,
  validateTechnicalDesignForSave,
} from "./ticket-planning-state";
import { technicalDesignStale } from "./ticket-state-helpers";

const CHAPTER_SECTION_CLASS =
  "ticket-chapter min-w-0 scroll-mt-6 outline-none max-[760px]:scroll-mt-[calc(var(--space-12)+var(--space-5))] [.ticket-chapter+&]:mt-6 [.ticket-chapter+&]:border-t [.ticket-chapter+&]:border-line-subtle [.ticket-chapter+&]:pt-5 [&_h3]:m-0 [&_h3]:font-sans [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:leading-[var(--leading-label)] [&_h3]:text-ink";
const CHAPTER_HEADING_CLASS =
  "ticket-chapter-heading mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2";
const CHAPTER_TITLE_CLASS = "m-0 font-display text-2xl font-normal italic leading-[1.2] text-ink";
const DESIGN_CARD_CLASS =
  "ticket-design-card grid gap-2 border-t border-line-subtle pt-3 first:border-t-0 first:pt-0";
const FIELD_LABEL_CLASS = "grid gap-1.5 text-sm font-medium text-ink";
const TEXTAREA_CLASS = "min-h-0 resize-y font-normal leading-[var(--leading-body)]";
const COLLAPSIBLE_TRIGGER_CLASS =
  "w-fit cursor-pointer py-1.5 text-xs font-medium text-ink-muted pointer-coarse:box-border pointer-coarse:min-h-[44px] pointer-coarse:py-3";

const CHAPTER_LABEL_KEYS: Readonly<Record<string, TranslationKey>> = {
  "ticket-review": "tickets.chapterReview",
  "ticket-product": "tickets.chapterProduct",
  "ticket-technical": "tickets.chapterTechnicalDesign",
  "ticket-architecture": "tickets.chapterArchitecture",
  "ticket-validation": "tickets.chapterValidation",
};

const proseFields = [
  { key: "context", labelKey: "tickets.designCurrentSystem" },
  { key: "proposedChanges", labelKey: "tickets.designProposedChanges" },
] as const satisfies ReadonlyArray<{
  key: "context" | "proposedChanges";
  labelKey: TranslationKey;
}>;

const listFields = [
  { key: "decisions", labelKey: "tickets.designDecisions" },
  { key: "assumptions", labelKey: "tickets.designAssumptions" },
  { key: "risks", labelKey: "tickets.designRisks" },
] as const satisfies ReadonlyArray<{
  key: "decisions" | "assumptions" | "risks";
  labelKey: TranslationKey;
}>;

function chapterLabel(chapter: { id: string; label: string }) {
  const key = CHAPTER_LABEL_KEYS[chapter.id];
  return key ? t(key) : chapter.label;
}

function TechnicalProse(props: {
  value: string;
  label: string;
  citations?: readonly TechnicalDesignRevision["citations"][number][] | undefined;
  onCitation?: ((reference: number) => void) | undefined;
}) {
  const scope = createMemo(() => props.value);
  const language = createMemo(() => documentationLanguage([props.value]));
  const rendered = createMemo(() => formatTechnicalDesignHTML(props.value, props.citations));
  const clipboard = createClipboardFeedback(scope);
  const [copyButton, setCopyButton] = createSignal<HTMLButtonElement>();
  createEffect(
    () => ({ button: copyButton(), state: clipboard.state() }),
    (current, previous) => {
      if (previous?.button && previous.button !== current.button)
        setCopyButtonState(previous.button, "idle");
      if (current.button) setCopyButtonState(current.button, current.state);
    },
  );
  onCleanup(() => {
    const button = copyButton();
    if (button) setCopyButtonState(button, "idle");
  });
  return (
    <>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: Parsed copy-code and citation buttons handle keyboard activation; this container only delegates clicks. */}
      <article
        class="markdown-body ticket-technical-prose text-md leading-[var(--leading-body)] [overflow-wrap:anywhere] [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_.inline-citation]:ms-[0.15em] [&_.inline-citation]:inline [&_.inline-citation]:min-h-0 [&_.inline-citation]:min-w-0 [&_.inline-citation]:rounded-pill [&_.inline-citation]:border-0 [&_.inline-citation]:bg-metadata [&_.inline-citation]:px-[0.25em] [&_.inline-citation]:py-0 [&_.inline-citation]:align-super [&_.inline-citation]:font-mono [&_.inline-citation]:text-[0.72em] [&_.inline-citation]:font-medium [&_.inline-citation]:leading-[1.3] [&_.inline-citation]:text-river-deep [&_.ticket-citation-ref]:ms-[0.15em] [&_.ticket-citation-ref]:inline-block [&_.ticket-citation-ref]:rounded-pill [&_.ticket-citation-ref]:bg-metadata [&_.ticket-citation-ref]:px-[0.25em] [&_.ticket-citation-ref]:py-0 [&_.ticket-citation-ref]:align-super [&_.ticket-citation-ref]:font-mono [&_.ticket-citation-ref]:text-[0.72em] [&_.ticket-citation-ref]:font-medium [&_.ticket-citation-ref]:leading-[1.3] [&_.ticket-citation-ref]:text-ink-muted"
        aria-label={props.label}
        lang={language()}
        innerHTML={rendered()}
        onClick={async (event) => {
          const target = event.target;
          if (!(target instanceof HTMLElement)) return;
          const citation = target.closest<HTMLButtonElement>("button[data-citation]");
          if (citation && event.currentTarget.contains(citation)) {
            const reference = Number(citation.dataset["citation"]);
            if (Number.isFinite(reference)) props.onCitation?.(reference);
            return;
          }
          const button = target.closest<HTMLButtonElement>('button[aria-label="Copy code"]');
          if (button) {
            if (clipboard.state() === "pending") return;
            setCopyButton(button);
            await clipboard.copy(button.closest("pre")?.querySelector("code")?.textContent ?? "");
          }
        }}
      />
      <span class="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {clipboard.state() === "success" ? t("tickets.editorCodeCopied") : ""}
      </span>
      <Show when={clipboard.state() === "error"}>
        <small class="copy-feedback-error" role="alert">
          {t("tickets.editorCopyCodeError")}
        </small>
      </Show>
    </>
  );
}

function ArchitectureFigure(props: {
  diagram: TechnicalDesignContent["diagrams"][number];
  svg: string | null;
}) {
  const [url, setURL] = createSignal("");
  createEffect(
    () => props.svg,
    (svg) => {
      if (!svg) {
        setURL("");
        return;
      }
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
    [
      { label: t("tickets.designDecisions"), values: props.revision.content.decisions },
      { label: t("tickets.designAssumptions"), values: props.revision.content.assumptions },
      { label: t("tickets.designRisks"), values: props.revision.content.risks },
    ].filter((group) => group.values.length);
  return (
    <div class="ticket-design-sections grid gap-3">
      <div class={DESIGN_CARD_CLASS}>
        <div class="specification-block-heading flex items-center justify-between gap-2">
          <h3>{t("tickets.designCurrentSystem")}</h3>
        </div>
        <TechnicalProse
          value={props.revision.content.context}
          label={t("tickets.designCurrentSystem")}
          citations={props.revision.citations}
          onCitation={revealSources}
        />
      </div>
      <div class={DESIGN_CARD_CLASS}>
        <div class="specification-block-heading flex items-center justify-between gap-2">
          <h3>{t("tickets.designProposedChanges")}</h3>
        </div>
        <TechnicalProse
          value={props.revision.content.proposedChanges}
          label={t("tickets.designProposedChangesAria")}
          citations={props.revision.citations}
          onCitation={revealSources}
        />
      </div>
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
                {(citation) => (
                  <li>
                    {citation.source === "code" ? (
                      <code>
                        {citation.path} · {citation.commitSha?.slice(0, 8)}
                      </code>
                    ) : (
                      citation.label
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

function TechnicalArchitectureSection(props: { revision: TechnicalDesignRevision }) {
  return (
    <Show when={props.revision.content.diagrams.length}>
      <section
        id="ticket-architecture"
        class={CHAPTER_SECTION_CLASS}
        aria-label={t("tickets.chapterArchitecture")}
        tabindex="-1"
      >
        <div class={CHAPTER_HEADING_CLASS}>
          <h2 class={CHAPTER_TITLE_CLASS}>{t("tickets.chapterArchitecture")}</h2>
        </div>
        <For each={props.revision.content.diagrams} keyed={false}>
          {(diagram, index) => (
            <ArchitectureFigure
              diagram={diagram()}
              svg={props.revision.diagramRenders[index] ?? null}
            />
          )}
        </For>
      </section>
    </Show>
  );
}

function TechnicalValidationSection(props: { revision: TechnicalDesignRevision }) {
  return (
    <section
      id="ticket-validation"
      class={CHAPTER_SECTION_CLASS}
      aria-label={t("tickets.chapterValidation")}
      tabindex="-1"
    >
      <div class={CHAPTER_HEADING_CLASS}>
        <h2 class={CHAPTER_TITLE_CLASS}>{t("tickets.chapterValidation")}</h2>
      </div>
      <p class="ticket-chapter-description mt-0 mb-3 text-sm leading-[var(--leading-body)] text-ink-muted">
        {t("tickets.designValidationDescription")}
      </p>
      <ol class="ticket-validation-list m-0 grid list-none gap-2 p-0">
        <For each={props.revision.content.validation} keyed={false}>
          {(item) => (
            <li class="grid gap-1.5 [&+li]:border-t [&+li]:border-line-subtle [&+li]:pt-2">
              <span class="ticket-validation-reference inline-flex w-fit items-center rounded-pill bg-metadata px-2 py-0.5 font-mono text-xs font-medium leading-[var(--leading-label)] text-ink-muted">
                {t("tickets.designCriterionBadge", { criterion: item().criterion })}
              </span>
              <TechnicalProse
                value={item().check}
                label={t("tickets.designValidationForCriterion", {
                  criterion: item().criterion,
                })}
                citations={props.revision.citations}
              />
            </li>
          )}
        </For>
      </ol>
    </section>
  );
}

function TechnicalDesignEditorForm(props: {
  formID: string;
  draft: TechnicalDesignContent;
  disabled: boolean;
  onChange: (content: TechnicalDesignContent) => void;
  onSubmit: () => void;
}) {
  return (
    <form
      id={props.formID}
      class="ticket-design-editor"
      onSubmit={(event) => {
        event.preventDefault();
        props.onSubmit();
      }}
    >
      <fieldset class="m-0 grid gap-4 border-0 p-0" disabled={props.disabled}>
        <div class={DESIGN_CARD_CLASS}>
          <For each={proseFields}>
            {(field) => (
              <label class={FIELD_LABEL_CLASS}>
                {t(field.labelKey)}
                <Textarea
                  class={TEXTAREA_CLASS}
                  rows={6}
                  value={props.draft[field.key]}
                  onValueChange={(value) => props.onChange({ ...props.draft, [field.key]: value })}
                />
              </label>
            )}
          </For>
        </div>
        <div class={DESIGN_CARD_CLASS}>
          <For each={listFields}>
            {(field) => (
              <label class={FIELD_LABEL_CLASS}>
                {t("tickets.designOnePerLine", { label: t(field.labelKey) })}
                <Textarea
                  class={TEXTAREA_CLASS}
                  rows={3}
                  value={props.draft[field.key].join("\n")}
                  onValueChange={(value) =>
                    props.onChange({
                      ...props.draft,
                      [field.key]: value.split("\n"),
                    })
                  }
                />
              </label>
            )}
          </For>
        </div>
        <Show when={props.draft.validation.length}>
          <div class={DESIGN_CARD_CLASS}>
            <For each={props.draft.validation.map((_, index) => index)}>
              {(index) => (
                <label class={FIELD_LABEL_CLASS}>
                  {t("tickets.designValidationForCriterion", {
                    criterion: props.draft.validation[index]?.criterion,
                  })}
                  <Textarea
                    class={TEXTAREA_CLASS}
                    rows={2}
                    value={props.draft.validation[index]?.check ?? ""}
                    onValueChange={(value) =>
                      props.onChange(updateValidationCheck(props.draft, index, value))
                    }
                  />
                </label>
              )}
            </For>
          </div>
        </Show>
        <For each={props.draft.diagrams.map((_, index) => index)}>
          {(index) => (
            <div class={`${DESIGN_CARD_CLASS} ticket-diagram-editor gap-3`}>
              <label class={FIELD_LABEL_CLASS}>
                {t("tickets.designDiagramTitleLabel", { number: index + 1 })}
                <Input
                  class="font-normal"
                  value={props.draft.diagrams[index]?.title ?? ""}
                  onValueChange={(title) =>
                    props.onChange(updateDiagramAt(props.draft, index, { title }))
                  }
                />
              </label>
              <label class={FIELD_LABEL_CLASS}>
                {t("tickets.designDiagramExplanation")}
                <Textarea
                  class={TEXTAREA_CLASS}
                  rows={2}
                  value={props.draft.diagrams[index]?.description ?? ""}
                  onValueChange={(description) =>
                    props.onChange(updateDiagramAt(props.draft, index, { description }))
                  }
                />
              </label>
              <label class={FIELD_LABEL_CLASS}>
                {t("tickets.designPlantUmlSource")}
                <Textarea
                  class={`ticket-plantuml-editor ${TEXTAREA_CLASS} font-mono text-xs`}
                  rows={8}
                  spellcheck={false}
                  value={props.draft.diagrams[index]?.source ?? ""}
                  onValueChange={(source) =>
                    props.onChange(updateDiagramAt(props.draft, index, { source }))
                  }
                />
              </label>
              <button
                type="button"
                class="workspace-action"
                onClick={() => props.onChange(removeDiagramAt(props.draft, index))}
              >
                {t("tickets.designRemoveDiagram")}
              </button>
            </div>
          )}
        </For>
        <Show when={props.draft.diagrams.length < 2}>
          <button
            type="button"
            class="workspace-action"
            onClick={() => props.onChange(appendEmptyDiagram(props.draft))}
          >
            {t("tickets.designAddDiagram")}
          </button>
        </Show>
      </fieldset>
    </form>
  );
}

export function TicketChapterNavigation(props: {
  root: HTMLElement | undefined;
  technical: boolean;
  validation: boolean;
  architecture: boolean;
  review: boolean;
}) {
  const [active, setActive] = createSignal("ticket-product");
  const chapters = () =>
    buildTicketChapters({
      review: props.review,
      technical: props.technical,
      architecture: props.architecture,
      validation: props.validation,
    });
  function go(id: string) {
    const target = props.root?.querySelector<HTMLElement>(`#${id}`);
    if (!target) return;
    target.scrollIntoView({
      block: "start",
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
    target.focus({ preventScroll: true });
    setActive(id);
  }
  createEffect(
    () => ({
      root: props.root,
      ids: chapters()
        .map((chapter) => chapter.id)
        .join(","),
    }),
    ({ root, ids }) => {
      const scroller = root?.closest(".ticket-workspace");
      if (!root || !scroller) return;
      const sections = ids.split(",").flatMap((id) => {
        const section = root.querySelector<HTMLElement>(`#${id}`);
        return section ? [section] : [];
      });
      const observe = () => {
        const top = scroller.getBoundingClientRect().top + 80;
        const atEnd =
          scroller.scrollTop > 0 &&
          scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1;
        const selected = atEnd
          ? sections.at(-1)
          : (sections.findLast((section) => section.getBoundingClientRect().top <= top) ??
            sections[0]);
        if (selected) setActive(selected.id);
      };
      scroller.addEventListener("scroll", observe, { passive: true });
      window.addEventListener("resize", observe);
      observe();
      return () => {
        scroller.removeEventListener("scroll", observe);
        window.removeEventListener("resize", observe);
      };
    },
  );
  return (
    <Show when={chapters().length > 1}>
      <nav
        class="ticket-chapter-navigation sticky top-4 z-3 py-1 max-[760px]:top-0 max-[760px]:z-2 max-[760px]:mb-3 max-[760px]:rounded-sm max-[760px]:bg-popover max-[760px]:py-2"
        aria-label={t("tickets.chaptersAria")}
      >
        <div class="ticket-chapter-links grid opacity-45 transition-opacity duration-[var(--duration-fast)] ease-standard hover:opacity-100 focus-within:opacity-100 max-[760px]:hidden">
          <For each={chapters()} keyed={(chapter) => chapter.id}>
            {(chapter) => (
              <button
                type="button"
                class={`group relative flex min-h-[36px] w-full items-center justify-center rounded-xs border-0 bg-transparent p-1 font-[inherit] text-xs font-normal leading-[var(--leading-label)] transition-colors duration-[var(--duration-fast)] ease-standard hover:text-river-deep focus-visible:text-river-deep focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-[44px] ${active() === chapter().id ? "is-current text-river-deep" : "text-ink-faint"}`}
                aria-label={chapterLabel(chapter())}
                aria-current={active() === chapter().id ? "location" : "false"}
                onClick={() => go(chapter().id)}
              >
                <span
                  class={`ticket-chapter-mark h-[1.5px] rounded-pill bg-current transition-[width] duration-[var(--duration-fast)] ease-standard group-hover:w-3 group-focus-visible:w-3 ${active() === chapter().id ? "w-3" : "w-2"}`}
                  aria-hidden="true"
                />
                <span
                  class="ticket-chapter-label pointer-events-none invisible absolute top-1/2 left-[calc(100%+var(--space-1))] w-max -translate-y-1/2 rounded-xs border border-line-subtle bg-popover px-3 py-1.5 font-medium text-ink shadow-float group-hover:visible group-focus-visible:visible"
                  aria-hidden="true"
                >
                  {chapterLabel(chapter())}
                </span>
              </button>
            )}
          </For>
        </div>
        <div class="ticket-chapter-select hidden max-[760px]:block">
          <ChoiceSelect
            class="w-full"
            aria-label={t("tickets.chapterSelectAria")}
            value={active()}
            options={chapters().map((chapter) => ({
              value: chapter.id,
              label: chapterLabel(chapter),
            }))}
            onChange={go}
          />
        </div>
      </nav>
    </Show>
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
  const [editorState, setEditorState] = createSignal<TechnicalDesignEditorState>(
    initialTechnicalDesignEditorState(),
  );
  const editing = () => isTechnicalDesignEditing(editorState());
  const saving = () => isTechnicalDesignSaving(editorState());
  const activeState = () => activeTechnicalDesignState(editorState());
  const errorMessage = () => technicalDesignError(editorState());
  const stale = () => technicalDesignStale(props.revision, props.productRevisionID);

  function change(content: TechnicalDesignContent) {
    const current = editorState();
    if (current.kind !== "editing") return;
    setEditorState({ ...current, draft: content });
    persistTechnicalDesignDraft(props.storageKey, current.baseID, content);
  }

  function beginEdit() {
    setEditorState(beginTechnicalDesignEdit(props.storageKey, props.revision));
  }

  function discardEdits() {
    setEditorState(initialTechnicalDesignEditorState());
    clearTechnicalDesignDraft(props.storageKey);
  }

  onSettled(() => {
    const publish = untrack(() => props.onEditing);
    publish?.(editing);
    return () => publish?.(undefined);
  });

  async function save() {
    const current = editorState();
    if (current.kind !== "editing" || props.busy) return;
    const scopeKey = props.storageKey;
    const revisionID = current.baseID;
    const validated = validateTechnicalDesignForSave(current, props.revision.id);
    if (!validated.ok) {
      setEditorState({ ...current, error: validated.error });
      return;
    }
    setEditorState({ kind: "saving", baseID: revisionID, draft: current.draft });
    try {
      const saved = await props.onSave?.(revisionID, validated.data);
      const latest = editorState();
      if (props.storageKey !== scopeKey || latest.kind !== "saving" || latest.baseID !== revisionID)
        return;
      if (saved) {
        clearTechnicalDesignDraft(scopeKey);
        setEditorState(initialTechnicalDesignEditorState());
      } else {
        setEditorState({
          kind: "editing",
          baseID: latest.baseID,
          draft: latest.draft,
          error: t("tickets.designSaveError"),
        });
      }
    } catch (cause) {
      const latest = editorState();
      if (props.storageKey !== scopeKey || latest.kind !== "saving" || latest.baseID !== revisionID)
        return;
      setEditorState({
        kind: "editing",
        baseID: latest.baseID,
        draft: latest.draft,
        error:
          cause instanceof Error ? plainErrorMessage(cause.message) : t("tickets.designSaveError"),
      });
    }
  }

  return (
    <>
      <section
        id="ticket-technical"
        class={CHAPTER_SECTION_CLASS}
        aria-label={t("tickets.chapterTechnicalDesign")}
        tabindex="-1"
      >
        <div class={CHAPTER_HEADING_CLASS}>
          <h2 class={CHAPTER_TITLE_CLASS}>{t("tickets.chapterTechnicalDesign")}</h2>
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
                onClick={discardEdits}
              >
                {t("tickets.designDiscardEdits")}
              </button>
            </Show>
            <Show when={props.editable && !editing() && !stale()}>
              <button
                type="button"
                class="workspace-action"
                disabled={props.busy}
                onClick={beginEdit}
              >
                {t("tickets.designEdit")}
              </button>
            </Show>
            <Show when={props.editable && !editing() && props.onPlan}>
              <button
                type="button"
                class="workspace-action"
                disabled={props.busy}
                onClick={props.onPlan}
              >
                {stale() ? t("tickets.designUpdate") : t("tickets.designReplan")}
              </button>
            </Show>
          </div>
        </div>
        <p class="ticket-design-provenance mt-0 mb-3 flex flex-wrap items-center gap-1.5 rounded-xs bg-metadata px-2 py-1.5 text-xs leading-[var(--leading-body)] text-ink-muted [&_code]:font-mono [&_code]:text-ink [&>span]:text-ink-faint">
          {props.revision.approved
            ? t("tickets.designStatusApproved")
            : t("tickets.designStatusProposed")}{" "}
          · {t("tickets.designRevisionOrdinal", { ordinal: props.revision.ordinal })} ·{" "}
          {t("tickets.designSourceLabel")} <code>{props.revision.sourceCommit.slice(0, 8)}</code> ·{" "}
          <span>{t("tickets.designDevAccess")}</span>
        </p>
        <Show when={stale()}>
          <p
            class="ticket-design-stale mt-0 mb-3 rounded-e-xs border-0 border-s-2 border-s-river-deep bg-accent px-3 py-2 text-sm leading-[var(--leading-body)] text-ink"
            role="status"
          >
            {t("tickets.designStaleNotice")}
          </p>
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
      </section>
      <TechnicalArchitectureSection revision={props.revision} />
      <TechnicalValidationSection revision={props.revision} />
    </>
  );
}
