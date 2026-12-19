import { type Accessor, createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { ChangeGuide } from "../../coding/review/change-guide";
import { type ReviewActions, ReviewPanel } from "../../coding/review/panel";
import { localizedDocumentBlocks, markdownHTML } from "../editor/client";
import { DocumentEditor } from "../editor/markdown-editor";
import { isSparseInterviewMode, resolveTicketSaveError } from "./ticket-section-state";
import { canShowReviewFeedback } from "./ticket-workspace-actions";
import { formatRequirementMarkdown, type TicketDraftController } from "./ticket-workspace-draft";
import {
  parseRequirement,
  type RequirementRevisionView,
  type TicketWorkspaceProps,
} from "./ticket-workspace-types";

export function TicketHistoricalDocument(props: {
  revision: RequirementRevisionView | undefined;
  fallbackTitle: string;
  versions: readonly RequirementRevisionView[];
  canRestore?: boolean | undefined;
  saving?: boolean | undefined;
  onBackToCurrent?: (() => void) | undefined;
  onRestore?: ((revision: RequirementRevisionView) => void) | undefined;
}) {
  return (
    <Show when={props.revision}>
      {(rev) => {
        const content = () => parseRequirement(rev());
        return (
          <article
            class="ticket-document historical-document relative mx-auto w-[min(var(--document-width),100%)] px-[var(--document-padding-inline)] pt-4 pb-[var(--document-tail-space)] outline-none max-[760px]:px-4 max-[760px]:pt-4 max-[760px]:pb-8 [&_li_p]:m-0 [&_.markdown-body_a]:text-river-deep [&_.markdown-body_a]:underline-offset-4"
            aria-label={t("tickets.revisionDocAria")}
          >
            <header class="ticket-document-heading mb-3 grid gap-2 border-b border-line-subtle pb-4">
              <h2 class="my-0 -mx-1 min-h-8 p-1 font-sans text-xl font-medium leading-[1.3] tracking-[var(--tracking-tight)] text-ink [overflow-wrap:anywhere]">
                {rev().title ?? props.fallbackTitle}
              </h2>
              <div class="ticket-status-context mt-1.5 flex min-w-0 flex-wrap items-center justify-between gap-2 text-xs leading-[var(--leading-label)] text-ink-muted">
                <small class="inline-flex items-center gap-1.5 whitespace-nowrap rounded-none bg-transparent p-0 text-xs font-normal leading-[var(--leading-label)] text-ink-muted">
                  {t("tickets.revisionReadOnly", {
                    version: props.versions.length - props.versions.indexOf(rev()),
                  })}
                </small>
                <Show when={props.onBackToCurrent || (props.canRestore && props.onRestore)}>
                  <div class="flex flex-wrap items-center gap-2">
                    <Show when={props.onBackToCurrent}>
                      {(onBack) => (
                        <Button variant="quiet" size="xs" onClick={() => onBack()()}>
                          {t("tickets.backToCurrentVersion")}
                        </Button>
                      )}
                    </Show>
                    <Show when={props.canRestore && props.onRestore}>
                      <Button
                        variant="primary"
                        size="xs"
                        disabled={Boolean(props.saving)}
                        onClick={() => props.onRestore?.(rev())}
                      >
                        {t("common.restoreVersion")}
                      </Button>
                    </Show>
                  </div>
                </Show>
              </div>
            </header>
            <Show
              when={content()}
              fallback={
                rev().description ? (
                  <div class="markdown-body" innerHTML={markdownHTML(rev().description ?? "")} />
                ) : (
                  <p>{t("tickets.revisionContentUnavailable")}</p>
                )
              }
            >
              {(c) => (
                <>
                  <Show when={rev().description && c().summary !== rev().description}>
                    <div class="markdown-body" innerHTML={markdownHTML(rev().description ?? "")} />
                  </Show>
                  <div
                    class="markdown-body"
                    innerHTML={markdownHTML(formatRequirementMarkdown(c()))}
                  />
                </>
              )}
            </Show>
          </article>
        );
      }}
    </Show>
  );
}

export function TicketSaveErrorBanner(props: { draft: TicketDraftController }) {
  const visibleError = () =>
    resolveTicketSaveError({
      editorError: props.draft.editorError(),
      conflict: props.draft.conflict(),
      saving: props.draft.saving(),
      hasChanges: props.draft.hasChanges(),
      hasProposal: Boolean(props.draft.proposal()),
      title: props.draft.title(),
    });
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
                <Button
                  variant="quiet"
                  size="sm"
                  disabled={props.draft.saving()}
                  onClick={props.draft.useSavedVersion}
                >
                  {t("tickets.saveConflictDiscard")}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={props.draft.saving()}
                  onClick={props.draft.keepMyDraft}
                >
                  {t("tickets.saveConflictSaveNew")}
                </Button>
              </Match>
              <Match when={state().kind === "retryable"}>
                <Button
                  variant="quiet"
                  size="sm"
                  disabled={props.draft.saving()}
                  onClick={() => void props.draft.saveChanges()}
                >
                  {t("tickets.retrySave")}
                </Button>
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
  show?: boolean | undefined;
  hasCodeTab?: boolean | undefined;
  stageVisible?: boolean | undefined;
  onThreadCount: (count: number) => void;
  onActions: (read: Accessor<ReviewActions | undefined> | undefined) => void;
}) {
  const showSection = createMemo(() => {
    const allowed =
      props.show ??
      canShowReviewFeedback({
        change: props.workspace.change,
        delivery: props.workspace.delivery,
        feedbackID: props.workspace.feedbackID,
      });
    return Boolean(allowed && props.workspace.change && props.workspace.userID);
  });
  return (
    <Show when={showSection()}>
      <section
        id="ticket-review"
        class="ticket-chapter min-w-0 scroll-mt-16 outline-none [&_h3]:m-0 [&_h3]:font-sans [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:leading-[var(--leading-label)] [&_h3]:text-ink"
        aria-label={t("tickets.implReviewHeading")}
        tabindex="-1"
      >
        <h2 class="sr-only">{t("tickets.implReviewHeading")}</h2>
        <Show when={!props.hasCodeTab}>
          <ChangeGuide
            delivery={props.workspace.delivery}
            requirement={props.workspace.latestRequirement}
          />
        </Show>
        <ReviewPanel
          projectID={props.workspace.projectID}
          feedbackID={props.workspace.feedbackID}
          changeID={props.workspace.change?.id ?? ""}
          userID={props.workspace.userID ?? ""}
          canDevelop={props.workspace.canDevelop}
          readOnly={["delivering", "delivered", "cancelled"].includes(
            props.workspace.change?.state ?? "",
          )}
          active={props.workspace.active}
          stageVisible={props.stageVisible}
          onThreadCount={props.onThreadCount}
          onActions={props.onActions}
          onOpenPreview={props.workspace.onOpenPreview}
          livePreview={props.workspace.livePreview}
        />
      </section>
    </Show>
  );
}

function TicketInterviewPreview(props: {
  working: boolean;
  decisions: readonly { readonly id: string; readonly question: string; readonly answer: string }[];
  canEdit: boolean;
  onEditManually: () => void;
}) {
  return (
    <section
      class="ticket-interview-preview mt-1 grid gap-5 border-t border-line-subtle pt-4"
      aria-label={t("tickets.interviewPreviewAria")}
    >
      <header class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-2 text-xs font-medium text-ink-muted">
          <span
            class="size-1.5 flex-none rounded-full bg-ink animate-[activity-pulse_1.8s_ease-in-out_infinite] motion-reduce:animate-none"
            aria-hidden="true"
          />
          <span class={props.working ? "text-shimmer" : undefined}>
            {t(
              props.working
                ? "tickets.interviewPreviewWorking"
                : props.decisions.length > 0
                  ? "tickets.interviewPreviewShaping"
                  : "tickets.interviewPreviewListening",
            )}
          </span>
        </div>
        <Show when={props.canEdit}>
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent p-0 font-sans text-xs font-medium text-ink-faint transition-colors hover:text-ink"
            onClick={() => props.onEditManually()}
          >
            {t("tickets.interviewEditManually")}
          </button>
        </Show>
      </header>

      <Show when={props.decisions.length > 0}>
        <div class="grid gap-2">
          <span class="font-mono text-[10.5px] font-medium uppercase tracking-[0.05em] text-ink-faint">
            {t("tickets.interviewDecisionsHeading", { count: props.decisions.length })}
          </span>
          <ol class="m-0 grid list-none divide-y divide-line-subtle/65 p-0">
            <For each={props.decisions} keyed={(item) => item.id}>
              {(item) => (
                <li class="grid gap-0.5 py-2.5 first:pt-0 last:pb-0 animate-[window-in_var(--duration-fast)_var(--ease-enter)] motion-reduce:animate-none">
                  <span class="text-xs leading-[1.4] text-ink-muted [overflow-wrap:anywhere]">
                    {item().question}
                  </span>
                  <span class="text-sm font-medium leading-[1.45] text-ink [overflow-wrap:anywhere]">
                    {item().answer}
                  </span>
                </li>
              )}
            </For>
          </ol>
        </div>
      </Show>

      <div class="grid gap-3.5 border-t border-line-subtle/70 pt-4" aria-hidden="true">
        <For
          each={[
            { label: t("tickets.interviewOutlineSummary"), widths: ["w-4/5", "w-3/5"] },
            { label: t("common.chatAcceptanceCriteria"), widths: ["w-3/4", "w-2/3"] },
            { label: t("tickets.outOfScope"), widths: ["w-1/2"] },
          ]}
        >
          {(section) => (
            <div class="grid gap-1.5">
              <span class="font-mono text-[10.5px] font-medium text-ink-faint">
                {section.label}
              </span>
              <For each={section.widths}>
                {(width) => (
                  <span
                    class={`block h-1.5 rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] ${width}`}
                  />
                )}
              </For>
            </div>
          )}
        </For>
      </div>
    </section>
  );
}

export function TicketSpecificationSection(props: {
  workspace: TicketWorkspaceProps;
  draft: TicketDraftController;
  canEditSpecification: boolean;
  showChapterHeading: boolean;
  onRegisterBody?: ((element: HTMLElement) => void) | undefined;
  onEditBody: (value: string) => void;
  onEditorKeyDown: (event: KeyboardEvent) => void;
}) {
  let editorElement: HTMLElement | undefined;
  const [manualOverride, setManualOverride] = createSignal(() => {
    props.workspace.current.ticket.id;
    return false;
  });
  const body = () => props.draft.bodyMarkdown();
  const deps = () => props.workspace.dependencies;
  const showInterviewPreview = createMemo(
    () =>
      !manualOverride() &&
      isSparseInterviewMode({
        hasRevision: Boolean(props.workspace.latestRevision),
        hasProposal: Boolean(props.draft.proposal()),
        hasChange: Boolean(props.workspace.change),
        interviewActive: Boolean(props.workspace.interviewActive || props.workspace.awaitingAnswer),
        body: body(),
      }),
  );
  const showEditor = () =>
    !showInterviewPreview() || body().trim().length > 0 || props.draft.editing();

  return (
    <section
      id="ticket-product"
      tabindex="-1"
      class={`ticket-requirements ticket-chapter mt-0 min-w-0 scroll-mt-6 outline-none max-[760px]:scroll-mt-[calc(var(--space-12)+var(--space-5))] [.ticket-chapter+&]:mt-6 [.ticket-chapter+&]:border-t [.ticket-chapter+&]:border-line-subtle [.ticket-chapter+&]:pt-5${props.workspace.change ? " is-review-context" : ""}${!props.showChapterHeading ? " is-open-canvas pt-1" : ""}`}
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
        <Show when={showEditor()}>
          <DocumentEditor
            attachmentScopeKey={`ticket:${props.workspace.current.ticket.id}:summary`}
            value={body()}
            label={t(
              props.draft.separateSummary()
                ? "tickets.specSummaryLabel"
                : "tickets.ticketDescriptionLabel",
            )}
            field="summary"
            editable={props.canEditSpecification}
            placeholder={t("tickets.specBodyPlaceholder")}
            surfaceClass={`ticket-inline-description ticket-specification-summary -mx-1.5 min-h-6 px-1.5 py-2${!props.showChapterHeading && !showInterviewPreview() ? " min-h-10" : ""}`}
            extraSlashItems={localizedDocumentBlocks("ticket")}
            slashMenuAriaLabel={t("tickets.specBlocksAria")}
            onHandle={(h) => {
              editorElement = h.element;
              props.onRegisterBody?.(h.element);
            }}
            onChange={props.onEditBody}
            onKeyDown={props.onEditorKeyDown}
          />
        </Show>
        <Show when={showInterviewPreview()}>
          <TicketInterviewPreview
            working={Boolean(props.workspace.planningBusy)}
            decisions={props.workspace.interviewDecisions ?? []}
            canEdit={props.canEditSpecification}
            onEditManually={() => {
              setManualOverride(true);
              queueMicrotask(() => editorElement?.isConnected && editorElement.focus());
            }}
          />
        </Show>
      </div>
      <Show when={deps().prerequisites.length}>
        <section
          class="ticket-dependencies mt-4 grid gap-1.5 border-t border-line-subtle py-3 text-sm"
          aria-label={t("tickets.blockedBy")}
        >
          <header class="flex flex-wrap justify-between gap-2">
            <span>{t("tickets.blockedBy")}</span>
            <Show when={deps().prerequisites.some((p) => !p.delivered)}>
              <small class="text-xs text-ink-muted" role="status">
                {t("tickets.depsAwaitingLinked")}
              </small>
            </Show>
          </header>
          <ul class="m-0 grid list-none gap-1.5 p-0">
            <For each={deps().prerequisites} keyed={(p) => p.id}>
              {(p) => (
                <li class="flex items-center justify-between gap-2">
                  <div class="grid min-w-0 gap-1">
                    <button
                      type="button"
                      class="dependency-link min-h-0 min-w-0 border-0 bg-transparent p-0 text-left text-ink [overflow-wrap:anywhere] hover:bg-transparent hover:underline"
                      onClick={() => deps().onOpen(p().id)}
                    >
                      {p().title}
                    </button>
                    <small class="text-xs text-ink-muted">
                      {t(
                        p().delivered
                          ? "common.published"
                          : p().state === "cancelled"
                            ? "tickets.depsCancelledBlocking"
                            : "tickets.depsAwaitingDelivery",
                      )}
                    </small>
                  </div>
                  <button
                    type="button"
                    class="bare-icon"
                    aria-label={t("tickets.depsRemoveAria", { title: p().title })}
                    disabled={props.workspace.pending || Boolean(deps().pending)}
                    onClick={() => deps().onRemove(p().id)}
                  >
                    <Icon name="close" />
                  </button>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>
    </section>
  );
}
