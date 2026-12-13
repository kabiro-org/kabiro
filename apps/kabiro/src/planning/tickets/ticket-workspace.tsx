import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import type { ReviewActions } from "../../coding/review/panel";
import { TicketDocumentHeader } from "./ticket-document-header";
import { documentChangedSinceImplementation } from "./ticket-section-state";
import { canShowReviewFeedback, createTicketWorkspaceActions } from "./ticket-workspace-actions";
import { createTicketDraft } from "./ticket-workspace-draft";
import {
  TicketHistoricalDocument,
  TicketReviewSection,
  TicketSaveErrorBanner,
  TicketSpecificationSection,
  TicketTechnicalNotesDrawer,
  TicketTechnicalSection,
  TicketVersionHistoryDrawer,
} from "./ticket-workspace-sections";
import { canEditTicketSpecification, type TicketWorkspaceProps } from "./ticket-workspace-types";

export function TicketWorkspace(props: TicketWorkspaceProps) {
  // A Ticket owns its editor and draft lifetime. Keying the item preserves the
  // same editor for server revisions, but never rebinds an old editor to another
  // Ticket. The item accessor also fences late work to its original Ticket.
  return (
    <For each={[props.current]} keyed={(current) => current.ticket.id}>
      {(current) => <TicketDocument {...props} current={current()} />}
    </For>
  );
}

function TicketDocument(props: TicketWorkspaceProps) {
  let documentElement: HTMLElement | undefined;
  const [technicalEditing, setTechnicalEditing] = createSignal<() => boolean>();
  const technicalDirty = () => technicalEditing()?.() ?? false;
  const technical = createMemo(() => props.current.technicalDesigns?.[0]);
  const showTechnical = () => props.canDevelop && Boolean(technical());

  const [openReviewThreads, setOpenReviewThreads] = createSignal<number>();
  const [reviewActionSource, setReviewActionSource] =
    createSignal<() => ReviewActions | undefined>();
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
  createChangeEffect(
    () => [props.current.ticket.id, props.change?.id] as const,
    () => {
      setOpenReviewThreads(undefined);
      setReviewActionSource(undefined);
    },
  );

  const [historyOpen, setHistoryOpen] = createSignal(false);
  const [technicalOpen, setTechnicalOpen] = createSignal(false);
  const [historyRevisionID, setHistoryRevisionID] = createSignal<string>();
  const [dismissedDocumentID, setDismissedDocumentID] = createSignal<string>();
  let bodyEditorElement: HTMLElement | undefined;

  const canEditSpecification = () => canEditTicketSpecification(props.current.ticket);
  const draft = createTicketDraft({ props });

  const hasMultipleChapters = () => Boolean(showTechnical() || props.change || props.delivery);

  function focusBodyEditor() {
    queueMicrotask(() => {
      if (!bodyEditorElement?.isConnected) return;
      bodyEditorElement.focus();
    });
  }

  function cancelEditing() {
    draft.retainDraft();
    queueMicrotask(() => documentElement?.focus());
  }

  function handleFieldEdit(update: (value: string) => void, value: string) {
    if (!draft.ownsEditor()) return;
    // Autosave can acknowledge the previous draft while the field stays focused.
    // Every new edit must regain draft protection before a server revision arrives.
    draft.beginEditing();
    update(value);
    // Solid 2 commits signal writes at the microtask boundary. Persist the new
    // draft after that commit rather than reading the previous keystroke.
    onSettled(() => {
      if (!draft.ownsEditor()) return;
      draft.scheduleAutosave();
    });
  }

  function handleEditorKeyDown(event: KeyboardEvent) {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && draft.hasChanges()) {
      event.preventDefault();
      void draft.saveChanges();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      cancelEditing();
    }
  }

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

  const versions = () => [
    ...props.current.documentRevisions,
    ...props.current.revisions.filter(
      (revision) =>
        !props.current.documentRevisions.some(
          (document) =>
            document.requirementRevisionId === revision.id &&
            document.canonicalContent === revision.canonicalContent,
        ),
    ),
  ];
  const historicalRevision = () =>
    versions().find((revision) => revision.id === historyRevisionID());
  const implementationRevision = () =>
    props.current.revisions.find(
      (revision) =>
        revision.id === props.change?.approvedRequirementRevisionId && Boolean(revision.approvedAt),
    );
  const documentNotice = () =>
    Boolean(props.change) &&
    documentChangedSinceImplementation(props.current.documentRevisions, implementationRevision()) &&
    draft.currentDocument()?.id !== dismissedDocumentID();

  function dismissDocumentNotice() {
    const id = draft.currentDocument()?.id;
    setDismissedDocumentID(id);
    try {
      if (id) sessionStorage.setItem(`document-notice:${props.current.ticket.id}`, id);
    } catch {
      // Dismissal still works for this view when browser storage is unavailable.
    }
  }

  createEffect(
    () => props.current.ticket.id,
    (ticketID, previousID) => {
      if (ticketID === previousID) return;
      setHistoryOpen(false);
      setTechnicalOpen(false);
      setHistoryRevisionID(undefined);
      setDismissedDocumentID(undefined);
      try {
        setDismissedDocumentID(sessionStorage.getItem(`document-notice:${ticketID}`) ?? undefined);
      } catch {
        // Storage availability does not govern document access.
      }
    },
  );

  function closeHistory() {
    setHistoryOpen(false);
    setHistoryRevisionID(undefined);
  }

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
              historicalRevision()?.id !== (draft.currentDocument()?.id ?? props.latestRevision?.id)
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
            ref={(element) => {
              documentElement = element;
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
              onFocusBody={focusBodyEditor}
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
              onDismissDocumentNotice={dismissDocumentNotice}
            />

            <TicketSaveErrorBanner draft={draft} />

            <div class="ticket-reading-layout mt-3 min-w-0">
              <div class="ticket-chapter-body min-w-0">
                <TicketSpecificationSection
                  workspace={props}
                  draft={draft}
                  canEditSpecification={canEditSpecification()}
                  showChapterHeading={!hasReviewView() && hasMultipleChapters()}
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
                <Show when={!hasReviewView()}>
                  <TicketTechnicalSection
                    workspace={props}
                    show={showTechnical()}
                    technical={technical()}
                    onEditing={(read) => setTechnicalEditing(() => read)}
                  />
                </Show>
              </div>
            </div>
          </article>
        </div>
      </div>
      <TicketVersionHistoryDrawer
        open={historyOpen()}
        documentElement={() => documentElement}
        selectedID={historyRevisionID() ?? draft.currentDocument()?.id ?? props.latestRevision?.id}
        versions={versions()}
        currentRevisionID={draft.currentDocument()?.id ?? props.latestRevision?.id}
        onSelect={(id) => {
          const currentID = draft.currentDocument()?.id ?? props.latestRevision?.id;
          setHistoryRevisionID(id === currentID ? undefined : id);
        }}
        onClose={closeHistory}
      />
      <TicketTechnicalNotesDrawer
        open={technicalOpen()}
        workspace={props}
        technical={technical()}
        onEditing={(read) => setTechnicalEditing(() => read)}
        onClose={() => setTechnicalOpen(false)}
      />
    </div>
  );
}
