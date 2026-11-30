import {
  createEffect,
  createSignal,
  createUniqueId,
  For,
  onSettled,
  Show,
  untrack,
} from "solid-js";
import type { TechnicalDesignContent } from "#requirement-domain/technical-design";
import type { TechnicalDesignRevision } from "../change/contracts";
import { plainErrorMessage } from "../command-error";
import { type TranslationKey, t } from "../i18n/client";
import { TechnicalDesignEditorForm } from "./ticket-planning-editor";
import {
  activeTechnicalDesignState,
  beginTechnicalDesignEdit,
  buildTicketChapters,
  clearTechnicalDesignDraft,
  initialTechnicalDesignEditorState,
  isTechnicalDesignEditing,
  isTechnicalDesignSaving,
  persistTechnicalDesignDraft,
  type TechnicalDesignEditorState,
  technicalDesignError,
  validateTechnicalDesignForSave,
} from "./ticket-planning-state";
import {
  TechnicalArchitectureSection,
  TechnicalDesignReadView,
  TechnicalValidationSection,
} from "./ticket-planning-views";
import { technicalDesignStale } from "./ticket-state-helpers";

const CHAPTER_LABEL_KEYS: Readonly<Record<string, TranslationKey>> = {
  "ticket-review": "tickets.chapterReview",
  "ticket-product": "tickets.chapterProduct",
  "ticket-technical": "tickets.chapterTechnicalDesign",
  "ticket-architecture": "tickets.chapterArchitecture",
  "ticket-validation": "tickets.chapterValidation",
};

function chapterLabel(chapter: { id: string; label: string }) {
  const key = CHAPTER_LABEL_KEYS[chapter.id];
  return key ? t(key) : chapter.label;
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
        <label class="ticket-chapter-select hidden max-[760px]:block">
          <span class="sr-only">{t("tickets.chapterSelectAria")}</span>
          <select
            class="w-full"
            value={active()}
            onChange={(event) => go(event.currentTarget.value)}
          >
            <For each={chapters()} keyed={(chapter) => chapter.id}>
              {(chapter) => <option value={chapter().id}>{chapterLabel(chapter())}</option>}
            </For>
          </select>
        </label>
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
        class="ticket-chapter min-w-0 scroll-mt-6 outline-none max-[760px]:scroll-mt-[calc(var(--space-12)+var(--space-5))] [.ticket-chapter+&]:mt-6 [.ticket-chapter+&]:border-t [.ticket-chapter+&]:border-line-subtle [.ticket-chapter+&]:pt-5 [&_h3]:m-0 [&_h3]:font-sans [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:leading-[var(--leading-label)] [&_h3]:text-ink"
        aria-label={t("tickets.chapterTechnicalDesign")}
        tabindex="-1"
      >
        <div class="ticket-chapter-heading mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
          <h2 class="m-0 font-display text-2xl font-normal italic leading-[1.2] text-ink">
            {t("tickets.chapterTechnicalDesign")}
          </h2>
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
