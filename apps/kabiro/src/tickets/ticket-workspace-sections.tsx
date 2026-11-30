import { type Accessor, createSignal, Match, Show, Switch } from "solid-js";
import type { TechnicalDesignRevision } from "../change/contracts";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { ChangeGuide } from "../review/change-guide";
import { type ReviewActions, ReviewPanel } from "../review/panel";
import { RequirementDocument } from "./requirement-document";
import { TicketDependencies } from "./ticket-dependencies";
import { TechnicalDesignSections } from "./ticket-planning";
import { resolveTicketSaveError } from "./ticket-section-state";
import type { TicketDraftController } from "./ticket-workspace-draft";
import { RichTextSurface } from "./ticket-workspace-slash";
import {
  parseRequirement,
  type RequirementRevisionView,
  type RichTextHandlerOptions,
  type RichTextHandlers,
  type TicketWorkspaceProps,
} from "./ticket-workspace-types";
import { VersionHistory } from "./version-history";

export { TicketDocumentHeader } from "./ticket-document-header";

export function TicketHistoricalDocument(props: {
  revision: RequirementRevisionView | undefined;
  fallbackTitle: string;
  versions: readonly RequirementRevisionView[];
}) {
  return (
    <Show when={props.revision}>
      {(revision) => (
        <RequirementDocument
          title={revision().title ?? props.fallbackTitle}
          description={revision().description}
          content={parseRequirement(revision())}
          ordinal={props.versions.length - props.versions.indexOf(revision())}
        />
      )}
    </Show>
  );
}

export function TicketSaveErrorBanner(props: { draft: TicketDraftController }) {
  const visibleError = () => {
    const state = resolveTicketSaveError({
      editorError: props.draft.editorError(),
      conflict: props.draft.conflict(),
      saving: props.draft.saving(),
      hasChanges: props.draft.hasChanges(),
      hasProposal: Boolean(props.draft.proposal()),
      title: props.draft.title(),
    });
    return state.kind === "hidden" ? undefined : state;
  };
  return (
    <Show when={visibleError()}>
      {(state) => (
        <div
          class="ticket-save-error my-3 grid gap-2 [&_p]:m-0 [&_.control-actions]:justify-start"
          role="alert"
        >
          <p class="inline-error">{state().message}</p>
          <div class="control-actions">
            <Switch>
              <Match when={state().kind === "conflict"}>
                <button
                  type="button"
                  class="quiet-button"
                  disabled={props.draft.saving()}
                  onClick={props.draft.useSavedVersion}
                >
                  {t("tickets.saveConflictDiscard")}
                </button>
                <button
                  type="button"
                  class="primary-button"
                  disabled={props.draft.saving()}
                  onClick={props.draft.keepMyDraft}
                >
                  {t("tickets.saveConflictSaveNew")}
                </button>
              </Match>
              <Match when={state().kind === "retryable"}>
                <button
                  type="button"
                  class="quiet-button"
                  disabled={props.draft.saving()}
                  onClick={() => void props.draft.saveChanges()}
                >
                  {t("tickets.retrySave")}
                </button>
              </Match>
            </Switch>
          </div>
        </div>
      )}
    </Show>
  );
}

export function TicketReviewSection(props: {
  workspace: TicketWorkspaceProps;
  onThreadCount: (count: number) => void;
  onActions: (read: Accessor<ReviewActions | undefined> | undefined) => void;
}) {
  return (
    <Show
      when={
        props.workspace.change && props.workspace.userID
          ? { change: props.workspace.change, userID: props.workspace.userID }
          : undefined
      }
    >
      {(context) => (
        <section
          id="ticket-review"
          class="ticket-chapter min-w-0 scroll-mt-6 outline-none max-[760px]:scroll-mt-[calc(var(--space-12)+var(--space-5))] [.ticket-chapter+&]:mt-6 [.ticket-chapter+&]:border-t [.ticket-chapter+&]:border-line-subtle [.ticket-chapter+&]:pt-5 [&_h3]:m-0 [&_h3]:font-sans [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:leading-[var(--leading-label)] [&_h3]:text-ink"
          aria-label={t("tickets.implReviewHeading")}
          tabindex="-1"
        >
          <h2 class="sr-only">{t("tickets.implReviewHeading")}</h2>
          <ChangeGuide
            delivery={props.workspace.delivery}
            requirement={props.workspace.latestRequirement}
          />
          <ReviewPanel
            projectID={props.workspace.projectID}
            feedbackID={props.workspace.feedbackID}
            changeID={context().change.id}
            userID={context().userID}
            canDevelop={props.workspace.canDevelop}
            readOnly={["delivering", "delivered", "cancelled"].includes(context().change.state)}
            active={props.workspace.active}
            onThreadCount={props.onThreadCount}
            onActions={props.onActions}
            onOpenPreview={props.workspace.onOpenPreview}
            livePreview={props.workspace.livePreview}
          />
        </section>
      )}
    </Show>
  );
}

export function TicketSpecificationSection(props: {
  workspace: TicketWorkspaceProps;
  draft: TicketDraftController;
  canEditSpecification: boolean;
  specificationVisible: boolean;
  showChapterHeading: boolean;
  clampedUnderReview?: boolean | undefined;
  canClarify: boolean;
  clarifyDisabled: boolean;
  onInsertAcceptance: () => void;
  onInsertNonGoal: () => void;
  onClarify: () => void;
  onRegisterBody?: ((element: HTMLElement) => void) | undefined;
  richTextHandlers: (options: RichTextHandlerOptions) => RichTextHandlers;
}) {
  const [expandedInReview, setExpandedInReview] = createSignal(false);
  const bodyText = () => props.draft.bodyMarkdown();
  const isLongBody = () => {
    const text = bodyText().trim();
    if (!text) return false;
    return text.length > 320 || text.split("\n").length > 6;
  };
  const showClamped = () =>
    Boolean(props.clampedUnderReview && !expandedInReview() && isLongBody());
  const showCanvasSuggestions = () =>
    props.canEditSpecification &&
    !bodyText().trim() &&
    !props.workspace.change &&
    !props.workspace.delivery &&
    !props.draft.proposal() &&
    !props.workspace.current.technicalDesigns?.length;
  const isOpenCanvas = () => !props.showChapterHeading;

  return (
    <section
      id="ticket-product"
      tabindex="-1"
      class={`ticket-requirements ticket-chapter mt-0 min-w-0 scroll-mt-6 outline-none max-[760px]:scroll-mt-[calc(var(--space-12)+var(--space-5))] [.ticket-chapter+&]:mt-6 [.ticket-chapter+&]:border-t [.ticket-chapter+&]:border-line-subtle [.ticket-chapter+&]:pt-5 [&_h3]:m-0 [&_h3]:font-sans [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:leading-[var(--leading-label)] [&_h3]:text-ink${props.workspace.change ? " is-review-context" : ""}${isOpenCanvas() ? " is-open-canvas pt-1" : ""}${showClamped() ? " is-clamped" : ""}`}
      aria-label={t("tickets.ticketRequirementsAria")}
    >
      <Show when={props.showChapterHeading}>
        <div class="ticket-chapter-heading mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
          <h2 class="m-0 font-display text-2xl font-normal italic leading-[1.2] text-ink">
            {t("tickets.chapterProduct")}
          </h2>
        </div>
      </Show>
      <div class="ticket-requirements-intro grid grid-cols-[minmax(0,1fr)] gap-2">
        <div
          class={`ticket-body-clamp-wrap relative${showClamped() ? " is-clamped max-h-[9.25rem] overflow-hidden [-webkit-mask-image:linear-gradient(to_bottom,#000_58%,transparent_100%)] [mask-image:linear-gradient(to_bottom,#000_58%,transparent_100%)]" : ""}`}
        >
          <RichTextSurface
            attachmentScopeKey={`ticket:${props.workspace.current.ticket.id}:summary`}
            value={bodyText()}
            label={
              props.draft.separateSummary()
                ? t("tickets.specSummaryLabel")
                : t("tickets.ticketDescriptionLabel")
            }
            field="summary"
            editable={props.canEditSpecification}
            placeholder={t("tickets.specBodyPlaceholder")}
            class={`ticket-inline-description ticket-specification-summary markdown-body -mx-1.5 min-h-6 px-1.5 py-2 text-md leading-[var(--leading-body)] text-ink [&>:first-child]:mt-0 [&>:last-child]:mb-0${isOpenCanvas() ? " min-h-10" : ""}`}
            {...(props.onRegisterBody ? { onElement: props.onRegisterBody } : {})}
            {...props.richTextHandlers({
              slash: true,
              update: (value) => props.draft.updateUnifiedMarkdown(value),
            })}
          />
          <Show when={showClamped()}>
            <div class="ticket-body-clamp-fade hidden" aria-hidden="true" />
          </Show>
        </div>
        <Show when={props.clampedUnderReview && isLongBody()}>
          <button
            type="button"
            class="ticket-body-clamp-toggle mt-1 inline-flex cursor-pointer items-center border-0 bg-transparent p-0 font-sans text-xs font-medium leading-[1.4] text-ink-muted hover:text-ink"
            aria-expanded={expandedInReview() ? "true" : "false"}
            onClick={() => setExpandedInReview((open) => !open)}
          >
            {expandedInReview() ? t("tickets.showLess") : t("tickets.showMore")}
          </button>
        </Show>
        <Show when={showCanvasSuggestions()}>
          <div class="ticket-canvas-suggestions mt-1 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              class="workspace-action ticket-canvas-suggestion min-h-[28px] gap-1 rounded-pill border border-line-subtle px-2 py-1 text-xs font-normal text-ink-faint transition-[color,border-color,background] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-line-default hover:not-disabled:bg-chrome-hover hover:not-disabled:text-ink focus-visible:border-line-default focus-visible:bg-chrome-hover focus-visible:text-ink pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:px-3 [&_svg]:size-3 [&_svg]:flex-none [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:1.6] [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-linejoin:round]"
              onClick={props.onInsertAcceptance}
            >
              <Icon name="plus" />
              <span>{t("tickets.acceptanceCriteria")}</span>
            </button>
            <button
              type="button"
              class="workspace-action ticket-canvas-suggestion min-h-[28px] gap-1 rounded-pill border border-line-subtle px-2 py-1 text-xs font-normal text-ink-faint transition-[color,border-color,background] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-line-default hover:not-disabled:bg-chrome-hover hover:not-disabled:text-ink focus-visible:border-line-default focus-visible:bg-chrome-hover focus-visible:text-ink pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:px-3 [&_svg]:size-3 [&_svg]:flex-none [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:1.6] [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-linejoin:round]"
              onClick={props.onInsertNonGoal}
            >
              <Icon name="plus" />
              <span>{t("tickets.outOfScope")}</span>
            </button>
            <Show when={props.canClarify}>
              <button
                type="button"
                class="workspace-action ticket-canvas-suggestion min-h-[28px] gap-1 rounded-pill border border-line-subtle px-2 py-1 text-xs font-normal text-ink-faint transition-[color,border-color,background] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-line-default hover:not-disabled:bg-chrome-hover hover:not-disabled:text-ink focus-visible:border-line-default focus-visible:bg-chrome-hover focus-visible:text-ink pointer-coarse:min-h-[var(--touch-target)] pointer-coarse:px-3 [&_svg]:size-3 [&_svg]:flex-none [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:1.6] [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-linejoin:round]"
                disabled={props.clarifyDisabled}
                onClick={props.onClarify}
              >
                <Icon name="agent" />
                <span>{t("tickets.clarifyWithFactory")}</span>
              </button>
            </Show>
          </div>
        </Show>
      </div>

      <TicketDependencies
        prerequisites={props.workspace.dependencies.prerequisites}
        pending={props.workspace.pending || Boolean(props.workspace.dependencies.pending)}
        onOpen={props.workspace.dependencies.onOpen}
        onRemove={props.workspace.dependencies.onRemove}
      />
    </section>
  );
}

export function TicketTechnicalSection(props: {
  workspace: TicketWorkspaceProps;
  show: boolean;
  technical: TechnicalDesignRevision | undefined;
  onEditing: (read: () => boolean) => void;
}) {
  return (
    <Show when={props.show}>
      <Show when={props.technical}>
        {(revision) => (
          <TechnicalDesignSections
            revision={revision()}
            productRevisionID={props.workspace.latestRevision?.id}
            editable={!props.workspace.change && !props.workspace.latestRevision?.approvalId}
            storageKey={`${props.workspace.storageKey}:technical`}
            busy={props.workspace.pending || Boolean(props.workspace.planningBusy)}
            onPlan={props.workspace.onTechnicalPlanning}
            onSave={props.workspace.onSaveTechnicalDesign}
            onEditing={props.onEditing}
          />
        )}
      </Show>
      <Show
        when={!props.workspace.planningBusy && props.workspace.current.technicalPlanningPending}
      >
        <p role="status">{t("tickets.techPlanningIncomplete")}</p>
      </Show>
    </Show>
  );
}

export function TicketVersionHistoryDrawer(props: {
  open: boolean;
  documentElement: () => HTMLElement | undefined;
  selectedID: string | undefined;
  versions: readonly RequirementRevisionView[];
  currentRevisionID: string | undefined;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  return (
    <Show when={props.open}>
      <VersionHistory
        opener={
          props
            .documentElement()
            ?.querySelector<HTMLButtonElement>("button.workspace-menu-trigger") ?? undefined
        }
        label={t("tickets.specHistoryAria")}
        selectedID={props.selectedID}
        versions={props.versions.map((revision) => ({
          id: revision.id,
          label: t("tickets.versionNumber", {
            version: props.versions.length - props.versions.indexOf(revision),
          }),
          author: revision.author ?? undefined,
          createdAt: revision.createdAt,
          state: t("tickets.versionStateCombined", {
            recency:
              revision.id === props.currentRevisionID
                ? t("tickets.versionStateCurrent")
                : t("tickets.versionStateEarlier"),
            kind: revision.approvalId
              ? t("tickets.versionKindImplScope")
              : revision.authorKind === "ai"
                ? t("tickets.versionKindAiElaboration")
                : t("tickets.versionKindHumanEdit"),
          }),
        }))}
        onSelect={props.onSelect}
        onClose={props.onClose}
      />
    </Show>
  );
}

export function TicketTechnicalNotesDrawer(props: {
  open: boolean;
  workspace: TicketWorkspaceProps;
  technical: TechnicalDesignRevision | undefined;
  onEditing: (read: () => boolean) => void;
  onClose: () => void;
}) {
  return (
    <Show when={props.open && props.technical}>
      <aside
        class="ticket-technical-drawer flex min-h-0 min-w-0 flex-col border-l border-line-subtle bg-panel"
        aria-label={t("tickets.technicalNotes")}
      >
        <header class="ticket-technical-drawer-header flex items-center justify-between gap-2 border-b border-line-subtle px-4 py-3 font-sans text-sm font-semibold leading-[1.3] text-ink">
          <strong>{t("tickets.technicalNotes")}</strong>
          <button
            type="button"
            class="bare-icon"
            aria-label={t("tickets.closeTechnicalNotesAria")}
            onClick={props.onClose}
          >
            <Icon name="close" />
          </button>
        </header>
        <div class="ticket-technical-drawer-body min-h-0 flex-auto overflow-auto p-4">
          <TicketTechnicalSection
            workspace={props.workspace}
            show={true}
            technical={props.technical}
            onEditing={props.onEditing}
          />
        </div>
      </aside>
    </Show>
  );
}
