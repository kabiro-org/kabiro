import { createMemo, createSignal, For, flush, Show, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import type { ReviewActions } from "../../coding/review/panel";
import { TicketDocumentHeader } from "./ticket-document-header";
import { TechnicalDesignSections } from "./ticket-planning";
import { documentChangedSinceImplementation } from "./ticket-section-state";
import { canShowReviewFeedback, createTicketWorkspaceActions } from "./ticket-workspace-actions";
import { createTicketDraft } from "./ticket-workspace-draft";
import {
  TicketHistoricalDocument,
  TicketReviewSection,
  TicketSaveErrorBanner,
  TicketSpecificationSection,
} from "./ticket-workspace-sections";
import { canEditTicketSpecification, type TicketWorkspaceProps } from "./ticket-workspace-types";
import { VersionHistory } from "./version-history";

export function TicketWorkspace(props: TicketWorkspaceProps) {
  return (
    <For each={[props.current]} keyed={(current) => current.ticket.id}>
      {(current) => <TicketDocument {...props} current={current()} />}
    </For>
  );
}

function TicketDocument(props: TicketWorkspaceProps) {
  let documentElement: HTMLElement | undefined;
  let bodyEditorElement: HTMLElement | undefined;
  const [technicalEditing, setTechnicalEditing] = createSignal<() => boolean>();
  const technicalDirty = () => technicalEditing()?.() ?? false;
  const technical = createMemo(() => props.current.technicalDesigns?.[0]);
  const showTechnical = () => props.canDevelop && Boolean(technical());

  const [openReviewThreads, setOpenReviewThreads] = createSignal<number | undefined>(() => {
    props.current.ticket.id;
    props.change?.id;
    return undefined;
  });
  const [reviewActionSource, setReviewActionSource] = createSignal<
    (() => ReviewActions | undefined) | undefined
  >(() => {
    props.current.ticket.id;
    props.change?.id;
    return undefined;
  });
  const reviewActions = () => reviewActionSource()?.();
  const hasReviewView = createMemo(() =>
    Boolean(
      props.userID &&
        canShowReviewFeedback({
          change: props.change,
          delivery: props.delivery,
          feedbackID: props.feedbackID,
          openReviewThreads: openReviewThreads(),
          hasRevisionThreads: Boolean(reviewActions()?.revision),
        }),
    ),
  );

  const [historyOpen, setHistoryOpen] = createSignal(false);
  const [technicalOpen, setTechnicalOpen] = createSignal(false);
  const [historyRevisionID, setHistoryRevisionID] = createSignal<string>();
  const [dismissedDocumentID, setDismissedDocumentID] = createSignal<string | undefined>(
    (() => {
      try {
        return (
          sessionStorage.getItem(`document-notice:${untrack(() => props.current.ticket.id)}`) ??
          undefined
        );
      } catch {
        return undefined;
      }
    })(),
  );

  const canEditSpecification = () => canEditTicketSpecification(props.current.ticket);
  const draft = createTicketDraft({ props });
  const actions = createTicketWorkspaceActions({
    props,
    proposal: draft.proposal,
    currentDocument: draft.currentDocument,
    hasChanges: draft.hasChanges,
    saving: draft.saving,
    technical,
    technicalDirty,
    openReviewThreads,
    reviewActions,
    onConfirmProposal: draft.confirmProposal,
  });

  const handleFieldEdit = (update: (value: string) => void, value: string) => {
    if (!draft.ownsEditor()) return;
    draft.beginEditing();
    update(value);
    flush();
    if (draft.ownsEditor()) draft.scheduleAutosave();
  };

  const handleEditorKeyDown = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && draft.hasChanges()) {
      event.preventDefault();
      void draft.saveChanges();
    } else if (event.key === "Escape") {
      event.preventDefault();
      draft.retainDraft();
      queueMicrotask(() => documentElement?.focus());
    }
  };

  const versions = () => [
    ...props.current.documentRevisions,
    ...props.current.revisions.filter(
      (r) =>
        !props.current.documentRevisions.some(
          (d) => d.requirementRevisionId === r.id && d.canonicalContent === r.canonicalContent,
        ),
    ),
  ];
  const currentRevisionID = () => draft.currentDocument()?.id ?? props.latestRevision?.id;
  const historicalRevision = () => versions().find((r) => r.id === historyRevisionID());
  const implementationRevision = () =>
    props.current.revisions.find(
      (r) => r.id === props.change?.approvedRequirementRevisionId && Boolean(r.approvedAt),
    );
  const documentNotice = () =>
    Boolean(props.change) &&
    documentChangedSinceImplementation(props.current.documentRevisions, implementationRevision()) &&
    draft.currentDocument()?.id !== dismissedDocumentID();

  const closeHistory = () => {
    setHistoryOpen(false);
    setHistoryRevisionID(undefined);
  };

  const renderTechnical = () => (
    <>
      <Show when={technical()}>
        {(rev) => (
          <TechnicalDesignSections
            revision={rev()}
            productRevisionID={props.latestRevision?.id}
            editable={!props.change && !props.latestRevision?.approvedAt}
            storageKey={`ticket-edit:${props.userID ?? "anonymous"}:${props.current.ticket.id}:technical`}
            busy={props.pending || Boolean(props.planningBusy)}
            onPlan={props.onTechnicalPlanning}
            onSave={props.onSaveTechnicalDesign}
            onEditing={(read) => setTechnicalEditing(() => read)}
          />
        )}
      </Show>
      <Show when={!props.planningBusy && props.current.technicalPlanningPending}>
        <p role="status">{t("tickets.techPlanningIncomplete")}</p>
      </Show>
    </>
  );

  return (
    <div
      class={`ticket-layout col-span-full grid min-h-0 min-w-0 ${historyOpen() || technicalOpen() ? "has-inspector grid-cols-[minmax(0,1fr)_var(--history-panel-width)] max-[760px]:grid-cols-[minmax(0,1fr)] max-[760px]:grid-rows-[minmax(0,1fr)_minmax(0,var(--history-narrow-height))] max-[760px]:[&>.version-history]:max-h-none" : "grid-cols-[minmax(0,1fr)]"}`}
    >
      <div class="ticket-editor-frame relative flex min-h-0 min-w-0 flex-col overflow-visible bg-transparent">
        <div class="ticket-workspace flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
          <TicketHistoricalDocument
            revision={historicalRevision()}
            fallbackTitle={props.current.ticket.title}
            versions={versions()}
            canRestore={
              canEditSpecification() &&
              Boolean(historicalRevision()) &&
              historicalRevision()?.id !== currentRevisionID()
            }
            saving={draft.saving()}
            onBackToCurrent={() => setHistoryRevisionID(undefined)}
            onRestore={(revision) => {
              closeHistory();
              void draft.restoreRevision(revision);
            }}
          />
          <article
            class={`ticket-document ticket-planning-document relative mx-auto px-[var(--document-padding-inline)] pt-4 pb-[var(--document-tail-space)] outline-none [&[hidden]]:hidden max-[760px]:px-4 max-[760px]:pt-4 max-[760px]:pb-8 [&_.markdown-body_a]:text-river-deep [&_.markdown-body_a]:underline-offset-4${hasReviewView() ? " has-review w-[min(68rem,100%)]" : " w-[min(var(--document-width),100%)]"}`}
            hidden={Boolean(historicalRevision())}
            aria-label={
              draft.proposal()
                ? t("tickets.elaboratedRequirementsAria")
                : t("common.ticketDocument")
            }
            ref={(el) => {
              documentElement = el;
            }}
            tabindex="-1"
          >
            <TicketDocumentHeader
              workspace={props}
              draft={draft}
              actions={actions}
              reviewActions={reviewActions()}
              openReviewThreads={openReviewThreads()}
              technical={technical()}
              technicalDirty={technicalDirty()}
              historyAvailable={versions().length > 1}
              historyOpen={historyOpen()}
              technicalOpen={technicalOpen()}
              documentNotice={documentNotice()}
              implementationRevision={implementationRevision()}
              onEditTitle={(value) => handleFieldEdit(draft.setTitle, value)}
              onEditDescription={(value) => handleFieldEdit(draft.updateDescription, value)}
              onFocusBody={() =>
                queueMicrotask(() => bodyEditorElement?.isConnected && bodyEditorElement.focus())
              }
              onEditorKeyDown={handleEditorKeyDown}
              onToggleHistory={() => {
                if (historyOpen()) closeHistory();
                else {
                  setTechnicalOpen(false);
                  setHistoryOpen(true);
                }
              }}
              onToggleTechnical={() => {
                if (technicalOpen()) setTechnicalOpen(false);
                else {
                  closeHistory();
                  setTechnicalOpen(true);
                }
              }}
              onOpenCurrentHistory={() => {
                setTechnicalOpen(false);
                setHistoryOpen(true);
                setHistoryRevisionID(draft.currentDocument()?.id);
              }}
              onDismissDocumentNotice={() => {
                const id = draft.currentDocument()?.id;
                setDismissedDocumentID(id);
                try {
                  if (id) sessionStorage.setItem(`document-notice:${props.current.ticket.id}`, id);
                } catch {}
              }}
            />

            <TicketSaveErrorBanner draft={draft} />

            <div class="ticket-reading-layout mt-3 min-w-0">
              <div class="ticket-chapter-body min-w-0">
                <TicketSpecificationSection
                  workspace={props}
                  draft={draft}
                  canEditSpecification={canEditSpecification()}
                  showChapterHeading={
                    !hasReviewView() && Boolean(showTechnical() || props.change || props.delivery)
                  }
                  clampedUnderReview={hasReviewView()}
                  onRegisterBody={(el) => {
                    bodyEditorElement = el;
                  }}
                  onEditBody={(value) => handleFieldEdit(draft.updateBody, value)}
                  onEditorKeyDown={handleEditorKeyDown}
                />
                <TicketReviewSection
                  workspace={props}
                  show={hasReviewView()}
                  onThreadCount={setOpenReviewThreads}
                  onActions={(read) => setReviewActionSource(() => read)}
                />
                <Show when={!hasReviewView() && showTechnical()}>{renderTechnical()}</Show>
              </div>
            </div>
          </article>
        </div>
      </div>
      <Show when={historyOpen()}>
        <VersionHistory
          opener={
            documentElement?.querySelector<HTMLButtonElement>("button.workspace-menu-trigger") ??
            undefined
          }
          label={t("tickets.specHistoryAria")}
          selectedID={historyRevisionID() ?? currentRevisionID()}
          versions={versions().map((r, i) => ({
            id: r.id,
            label: t("common.versionNumber", { version: versions().length - i }),
            author: r.author ?? undefined,
            createdAt: r.createdAt,
            state: t("tickets.versionStateCombined", {
              recency: t(
                r.id === currentRevisionID()
                  ? "tickets.versionStateCurrent"
                  : "tickets.versionStateEarlier",
              ),
              kind: t(
                r.approvedAt
                  ? "tickets.versionKindImplScope"
                  : r.authorKind === "ai"
                    ? "tickets.versionKindAiElaboration"
                    : "tickets.versionKindHumanEdit",
              ),
            }),
          }))}
          onSelect={(id) => setHistoryRevisionID(id === currentRevisionID() ? undefined : id)}
          onClose={closeHistory}
        />
      </Show>
      <Show when={technicalOpen() && technical()}>
        <aside
          class="ticket-technical-drawer flex min-h-0 min-w-0 flex-col border-l border-line-subtle bg-panel"
          aria-label={t("tickets.chapterTechnicalDesign")}
        >
          <header class="ticket-technical-drawer-header flex items-center justify-between gap-2 border-b border-line-subtle px-4 py-3 font-sans text-sm font-semibold leading-[1.3] text-ink">
            <strong>{t("tickets.chapterTechnicalDesign")}</strong>
            <button
              type="button"
              class="bare-icon"
              aria-label={t("tickets.closeTechnicalNotesAria")}
              onClick={() => setTechnicalOpen(false)}
            >
              <Icon name="close" />
            </button>
          </header>
          <div class="ticket-technical-drawer-body min-h-0 flex-auto overflow-auto p-4">
            {renderTechnical()}
          </div>
        </aside>
      </Show>
    </div>
  );
}
