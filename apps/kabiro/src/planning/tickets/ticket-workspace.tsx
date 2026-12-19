import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import { TicketActionBar, type TicketHeaderAction } from "../../app/ui/ticket-action-bar";
import { type ReviewActions, ReviewThreadStatus } from "../../coding/review/panel";
import { TicketDocumentHeader } from "./ticket-document-header";
import { TechnicalDesignSections } from "./ticket-planning";
import {
  documentChangedSinceImplementation,
  effectiveOpenReviewThreads,
} from "./ticket-section-state";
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

type ReviewTabID = "review" | "spec" | "technical";

function TicketReviewTabPanel(props: {
  id: ReviewTabID;
  tabbed: boolean;
  hidden?: boolean | undefined;
  children: JSX.Element;
}) {
  return (
    <Show when={props.tabbed} fallback={props.children}>
      <div
        id={`ticket-panel-${props.id}`}
        role="tabpanel"
        aria-labelledby={`ticket-tab-${props.id}`}
        hidden={props.hidden}
      >
        {props.children}
      </div>
    </Show>
  );
}

function TicketReviewStickyBar(props: {
  tabs: readonly { id: ReviewTabID; label: string; count: number }[];
  activeTab: ReviewTabID;
  openThreads: number;
  actions: readonly TicketHeaderAction[];
  collapsible: boolean;
  onSelect(id: ReviewTabID): void;
}) {
  let tablistRef: HTMLDivElement | undefined;
  const onKeyDown = (event: KeyboardEvent) => {
    const index = props.tabs.findIndex((tab) => tab.id === props.activeTab);
    if (index < 0) return;
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % props.tabs.length;
    else if (event.key === "ArrowLeft")
      nextIndex = (index - 1 + props.tabs.length) % props.tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = props.tabs.length - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    const next = props.tabs[nextIndex];
    if (!next) return;
    props.onSelect(next.id);
    queueMicrotask(() => {
      tablistRef?.querySelector<HTMLButtonElement>(`#ticket-tab-${next.id}`)?.focus();
    });
  };

  return (
    <div class="ticket-review-sticky-bar sticky top-0 z-20 mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_72%,transparent)] pt-1 backdrop-blur-md">
      <div
        ref={tablistRef}
        class="flex min-w-0 items-center gap-1"
        role="tablist"
        aria-label={t("tickets.reviewTabsAria")}
        onKeyDown={onKeyDown}
      >
        <For each={props.tabs} keyed={(tab) => tab.id}>
          {(tab) => {
            const selected = () => props.activeTab === tab().id;
            return (
              <button
                id={`ticket-tab-${tab().id}`}
                type="button"
                role="tab"
                aria-selected={selected() ? "true" : "false"}
                aria-controls={`ticket-panel-${tab().id}`}
                tabindex={selected() ? 0 : -1}
                class={`relative -mb-px inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-none border-0 border-b-2 bg-transparent px-2.5 py-1.5 font-sans text-xs font-medium shadow-none transition-colors duration-[var(--duration-fast)] focus-visible:outline-2 focus-visible:outline-focus ${
                  selected()
                    ? "border-b-river-deep text-ink"
                    : "border-b-transparent text-ink-muted hover:text-ink"
                }`}
                onClick={() => props.onSelect(tab().id)}
              >
                <span>{tab().label}</span>
                <Show when={tab().count > 0}>
                  <span class="inline-flex min-w-4 items-center justify-center rounded-pill bg-accent px-1.5 py-0 font-mono text-[10.5px] font-medium leading-[1.4] tabular-nums text-river-deep">
                    {tab().count}
                  </span>
                </Show>
              </button>
            );
          }}
        </For>
      </div>
      <div class="flex min-w-0 flex-wrap items-center gap-2 pb-1.5 [&>.ticket-header-actions]:w-auto [&>.ticket-header-actions]:flex-[0_1_auto] [&>.ticket-header-actions]:justify-end [&>.ticket-header-actions]:gap-2 [&>.ticket-header-actions]:p-0">
        <Show when={props.openThreads > 0}>
          <ReviewThreadStatus count={props.openThreads} />
        </Show>
        <Show when={props.actions.length > 0}>
          <TicketActionBar actions={props.actions} collapsible={props.collapsible} />
        </Show>
      </div>
    </div>
  );
}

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
  const [reviewTab, setReviewTab] = createSignal<"review" | "spec" | "technical">(() => {
    props.current.ticket.id;
    props.change?.id;
    props.feedbackID;
    return "review" as const;
  });
  const activeReviewTab = () =>
    reviewTab() === "technical" && !showTechnical() ? "review" : reviewTab();
  const effectiveOpenThreads = () =>
    effectiveOpenReviewThreads(openReviewThreads(), props.delivery?.openReviewThreads);
  const reviewTabs = createMemo(() => [
    {
      id: "review" as const,
      label: t("common.review"),
      count: effectiveOpenThreads() ?? 0,
    },
    { id: "spec" as const, label: t("tickets.chapterProduct"), count: 0 },
    ...(showTechnical()
      ? [{ id: "technical" as const, label: t("tickets.chapterTechnicalDesign"), count: 0 }]
      : []),
  ]);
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

  const hasSecondaryMenu = () =>
    Boolean(!props.current.ticket.convertedToEpicId || versions().length > 1 || props.people);
  const showTechnicalDrawer = () => !hasReviewView() && technicalOpen() && Boolean(technical());

  return (
    <div
      class={`ticket-layout col-span-full grid min-h-0 min-w-0 ${historyOpen() || showTechnicalDrawer() ? "has-inspector grid-cols-[minmax(0,1fr)_var(--history-panel-width)] max-[760px]:grid-cols-[minmax(0,1fr)] max-[760px]:grid-rows-[minmax(0,1fr)_minmax(0,var(--history-narrow-height))] max-[760px]:[&>.version-history]:max-h-none" : "grid-cols-[minmax(0,1fr)]"}`}
    >
      <div class="ticket-editor-frame relative flex min-h-0 min-w-0 flex-col overflow-visible bg-transparent">
        <div
          class={`ticket-workspace flex min-h-0 min-w-0 flex-1 flex-col overflow-auto${hasReviewView() ? " scroll-pt-16" : ""}`}
        >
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
              hideActionBar={hasReviewView()}
              technical={technical()}
              technicalDirty={technicalDirty()}
              historyAvailable={versions().length > 1}
              historyOpen={historyOpen()}
              technicalOpen={hasReviewView() ? activeReviewTab() === "technical" : technicalOpen()}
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
                if (hasReviewView()) {
                  setTechnicalOpen(false);
                  setReviewTab((cur) => (cur === "technical" ? "review" : "technical"));
                  return;
                }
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

            <Show when={hasReviewView()}>
              <TicketReviewStickyBar
                tabs={reviewTabs()}
                activeTab={activeReviewTab()}
                openThreads={effectiveOpenThreads() ?? 0}
                actions={actions.headerActions()}
                collapsible={hasSecondaryMenu()}
                onSelect={setReviewTab}
              />
            </Show>

            <TicketSaveErrorBanner draft={draft} />

            <div class="ticket-reading-layout mt-3 min-w-0">
              <div class="ticket-chapter-body min-w-0">
                <Show when={!hasReviewView() || activeReviewTab() === "spec"}>
                  <TicketReviewTabPanel id="spec" tabbed={hasReviewView()}>
                    <TicketSpecificationSection
                      workspace={props}
                      draft={draft}
                      canEditSpecification={canEditSpecification()}
                      showChapterHeading={
                        !hasReviewView() &&
                        Boolean(showTechnical() || props.change || props.delivery)
                      }
                      onRegisterBody={(el) => {
                        bodyEditorElement = el;
                      }}
                      onEditBody={(value) => handleFieldEdit(draft.updateBody, value)}
                      onEditorKeyDown={handleEditorKeyDown}
                    />
                  </TicketReviewTabPanel>
                </Show>
                <TicketReviewTabPanel
                  id="review"
                  tabbed={hasReviewView()}
                  hidden={hasReviewView() && activeReviewTab() !== "review"}
                >
                  <TicketReviewSection
                    workspace={props}
                    show={hasReviewView()}
                    stageVisible={activeReviewTab() === "review"}
                    onThreadCount={setOpenReviewThreads}
                    onActions={(read) => setReviewActionSource(() => read)}
                  />
                </TicketReviewTabPanel>
                <Show
                  when={showTechnical() && (!hasReviewView() || activeReviewTab() === "technical")}
                >
                  <TicketReviewTabPanel id="technical" tabbed={hasReviewView()}>
                    {renderTechnical()}
                  </TicketReviewTabPanel>
                </Show>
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
      <Show when={showTechnicalDrawer()}>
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
