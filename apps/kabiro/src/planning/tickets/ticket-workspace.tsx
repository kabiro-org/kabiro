import { type Accessor, createMemo, createSignal, For, Show, untrack } from "solid-js";
import { formatDateTime, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Feedback, SaveFeedback } from "../../app/ui/feedback";
import { Icon, type IconName } from "../../app/ui/icon";
import { localizeTicketActionLabel } from "../../app/ui/ticket-action-bar";
import { useAttachmentPending } from "../../app/ui/workspace-actions";
import {
  WINDOW_HEADER_TAB_CLASS,
  WINDOW_HEADER_TAB_INDICATOR_CLASS,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import {
  CodeChecksDrawer,
  type CodeChecksDrawerTab,
  ReviewChecksDisclosure,
} from "../../coding/review/code-checks";
import { CodeReviewPanel } from "../../coding/review/code-review";
import { type ReviewActions, ReviewPanel } from "../../coding/review/panel";
import { sourceReviewURL } from "../../shared/source-review";
import { DocumentSaveAlert } from "../document-save-alert";
import { DocumentEditor } from "../editor/markdown-editor";
import { readSessionText, scopedSignal, writeSessionText } from "../local-draft";
import { localizeBoardStatus } from "./ticket-board";
import { TicketBuildStatusCard, TicketDocumentHeader } from "./ticket-document-header";
import { TechnicalDesignSections } from "./ticket-planning";
import { TicketSecondaryActions } from "./ticket-secondary-menu";
import {
  deriveTicketViewState,
  documentChangedSinceImplementation,
  effectiveOpenReviewThreads,
  resolveTicketSaveError,
  resolveTicketStageLabelKey,
} from "./ticket-section-state";
import { canShowReviewFeedback, createTicketWorkspaceActions } from "./ticket-workspace-actions";
import { createTicketDraft } from "./ticket-workspace-draft";
import { TicketHistoricalDocument, TicketSpecificationSection } from "./ticket-workspace-sections";
import { canEditTicketSpecification, type TicketWorkspaceProps } from "./ticket-workspace-types";

type TicketTabID = "review" | "code" | "spec" | "activity" | "technical";
type TicketTabItem = {
  readonly id: TicketTabID;
  readonly label: string;
  readonly badge?: string | undefined;
  readonly live?: boolean | undefined;
  readonly alert?: boolean | undefined;
};

const CHROME_GHOST_BTN =
  "workspace-action ticket-header-action inline-flex h-7 flex-none cursor-pointer items-center justify-center gap-1.5 rounded-xs border-0 bg-transparent px-2 font-sans text-xs font-medium leading-none text-ink-muted shadow-none hover:not-disabled:bg-row-hover hover:not-disabled:text-ink disabled:opacity-40 whitespace-nowrap [&_svg]:size-3.5";
const UTILITY_ICONS: Readonly<Partial<Record<string, IconName>>> = {
  ide: "ide",
  preview: "preview",
};

export const TicketWorkspace = (props: TicketWorkspaceProps) => (
  <Show when={props.current.ticket.id} keyed>
    {(_id) => <TicketDocument {...props} />}
  </Show>
);

function TicketDocument(props: TicketWorkspaceProps) {
  let documentElement: HTMLElement | undefined;
  let bodyEditorElement: HTMLElement | undefined;
  const uploading = useAttachmentPending();
  const [technicalDirty, setTechnicalDirty] = createSignal(false);
  const technical = createMemo(() => props.current.technicalDesigns?.[0]);
  const showTechnical = () => props.canDevelop && Boolean(technical());
  const reviewScope = () => `${props.current.ticket.id}:${props.change?.id ?? ""}`;

  const [openReviewThreads, setOpenReviewThreads] = scopedSignal<number | undefined>(
    reviewScope,
    () => undefined,
  );
  const [reviewActionsBox, setReviewActionsBox] = scopedSignal<{
    read?: Accessor<ReviewActions | undefined> | undefined;
  }>(reviewScope, () => ({}));
  const reviewActions = () => reviewActionsBox().read?.();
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
  const showCodeTab = () => Boolean(props.canDevelop && props.change && hasReviewView());

  const [historyOpen, setHistoryOpen] = createSignal(false);
  const [historyRevisionID, setHistoryRevisionID] = createSignal<string>();
  const [checksDrawer, setChecksDrawer] = scopedSignal<CodeChecksDrawerTab | null>(
    reviewScope,
    () => null,
  );
  const [dismissedDocumentID, setDismissedDocumentID] = createSignal<string | undefined>(
    readSessionText(`document-notice:${untrack(() => props.current.ticket.id)}`) ?? undefined,
  );

  const canEdit = () => canEditTicketSpecification(props.current.ticket);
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
    onConfirmProposal: async () => {
      await draft.confirmProposal();
    },
  });

  const viewState = createMemo(() =>
    deriveTicketViewState({
      workspace: props,
      phase: actions.phase(),
      hasProposal: Boolean(draft.proposal()),
      openReviewThreads: openReviewThreads(),
      editing: draft.editing(),
      hasChanges: draft.hasChanges(),
      saving: draft.saving(),
      editorError: draft.editorError(),
      savedDocument: draft.savedDocument(),
      technical: technical(),
      technicalDirty: technicalDirty(),
      incompleteReason: t("tickets.incompleteRequirementsReason"),
      visibleDisabledReason: actions.visibleDisabledReason(),
    }),
  );
  const status = () => viewState().status;
  const stageLabel = createMemo(() => {
    const key = resolveTicketStageLabelKey(viewState().phase.stage);
    return key ? t(key) : localizeBoardStatus(viewState().phase.effectiveStatus);
  });

  const tabs = createMemo<TicketTabItem[]>(() => {
    const list: TicketTabItem[] = [];
    if (hasReviewView()) {
      const threads =
        effectiveOpenReviewThreads(openReviewThreads(), props.delivery?.openReviewThreads) ?? 0;
      list.push({
        id: "review",
        label: t("common.review"),
        ...(threads > 0 ? { badge: String(threads) } : {}),
      });
    }
    if (showCodeTab()) list.push({ id: "code", label: t("common.code"), ...viewState().codeTab });
    list.push({ id: "spec", label: t("tickets.chapterProduct") });
    const bs = status().buildStatus;
    if (bs) {
      const todos = bs.todos;
      const done = todos?.filter((i) => i.status === "completed").length ?? 0;
      list.push({
        id: "activity",
        label: t("tickets.tabActivity"),
        live: true,
        ...(todos?.length ? { badge: `${done}/${todos.length}` } : {}),
      });
    }
    if (showTechnical()) list.push({ id: "technical", label: t("tickets.chapterTechnicalDesign") });
    return list;
  });

  const defaultTab = (): TicketTabID =>
    hasReviewView() ? "review" : status().buildStatus ? "activity" : "spec";
  const [selectedTab, setSelectedTab] = scopedSignal<TicketTabID>(
    () => `${props.current.ticket.id}:${props.change?.id ?? ""}:${props.feedbackID ?? ""}`,
    () =>
      hasReviewView()
        ? "review"
        : props.buildInProgress ||
            (props.change && ["starting", "working", "verifying"].includes(props.change.state))
          ? "activity"
          : "spec",
  );
  const activeTab = (): TicketTabID =>
    tabs().some((tab) => tab.id === selectedTab()) ? selectedTab() : defaultTab();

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

  const versions = () => props.current.documentRevisions;
  const currentRevisionID = () => draft.currentDocument()?.id ?? props.latestRevision?.id;
  const historicalRevision = () => versions().find((r) => r.id === historyRevisionID());
  const implRevision = () =>
    props.current.documentRevisions.find(
      (r) =>
        (r.kind === "requirement" || r.id === r.requirementRevisionId) &&
        r.id === props.change?.approvedRequirementRevisionId &&
        Boolean(r.approvedAt),
    );
  const documentNotice = () =>
    Boolean(props.change) &&
    documentChangedSinceImplementation(props.current.documentRevisions, implRevision()) &&
    draft.currentDocument()?.id !== dismissedDocumentID();
  const closeHistory = () => {
    setHistoryOpen(false);
    setHistoryRevisionID(undefined);
  };
  const activeChecksDrawer = () => (activeTab() === "code" ? checksDrawer() : null);
  const saveError = () =>
    resolveTicketSaveError({
      editorError: draft.editorError(),
      conflict: draft.conflict(),
      saving: draft.saving(),
      hasChanges: draft.hasChanges(),
      hasProposal: Boolean(draft.proposal()),
      title: draft.title(),
    });
  const statusPill = () =>
    actions.waitingForDeveloperPublish()
      ? t("tickets.reviewReadyForDeveloper")
      : status().clarificationStatus
        ? localizeTicketActionLabel(status().clarificationStatus ?? "")
        : undefined;
  const standardFeedback = () => {
    const f = status().saveFeedback;
    return f === "proposal-private" ? undefined : f;
  };
  const showMenu = () =>
    !props.current.ticket.convertedToEpicId ||
    versions().length > 1 ||
    Boolean(props.people) ||
    actions.secondaryMenuActions().length > 0;
  const widthClass = () =>
    activeTab() === "code"
      ? " has-review w-[min(82rem,100%)]"
      : activeTab() === "review"
        ? " has-review w-[min(68rem,100%)]"
        : " w-[min(var(--document-width),100%)]";

  return (
    <div class="col-span-full flex h-full min-h-0 min-w-0 flex-col">
      <WindowChromeBar
        draggable={props.windowChrome?.draggable}
        onDragStart={props.windowChrome?.onDragStart}
        onContextMenu={props.windowChrome?.onContextMenu}
        start={
          <span class="inline-flex min-w-0 items-center gap-1.5">
            <span
              class="desktop-pane-icon inline-grid size-4 flex-none place-items-center text-ink-muted [&_svg]:size-[15px]"
              aria-hidden="true"
            >
              <Icon name="ticket" />
            </span>
            <strong class="desktop-pane-title flex-none font-mono text-xs font-semibold text-ink">
              {props.ticketReference}
            </strong>
            <span class="hidden text-xs text-ink-faint md:inline" aria-hidden="true">
              ·
            </span>
            <span class="hidden truncate text-xs font-medium text-ink-muted md:inline">
              {stageLabel()}
            </span>
          </span>
        }
        center={
          tabs().length > 1 ? (
            <div
              role="tablist"
              aria-label={t("tickets.reviewTabsAria")}
              class={`flex h-[42px] min-w-0 items-stretch overflow-x-auto [scrollbar-width:none] ${props.chatSplitOpen ? "gap-3.5" : "gap-5"}`}
            >
              <For each={tabs()} keyed={(tab) => tab.id}>
                {(tab) => {
                  const selected = () => activeTab() === tab().id;
                  return (
                    <button
                      id={`ticket-tab-${tab().id}`}
                      type="button"
                      role="tab"
                      aria-selected={selected() ? "true" : "false"}
                      aria-current={selected() ? "page" : undefined}
                      class={WINDOW_HEADER_TAB_CLASS}
                      onClick={() => {
                        closeHistory();
                        if (tab().id !== "code") setChecksDrawer(null);
                        setSelectedTab(tab().id);
                      }}
                    >
                      <Show when={tab().alert || tab().live}>
                        <span
                          class={`size-1.5 flex-none rounded-full ${tab().alert ? "bg-danger" : "bg-river-deep animate-[activity-pulse_1.8s_ease-in-out_infinite]"}`}
                          aria-hidden="true"
                        />
                      </Show>
                      <span>{tab().label}</span>
                      <Show when={tab().badge}>
                        {(b) => (
                          <span class="font-mono text-[10.5px] tabular-nums text-ink-faint">
                            {b()}
                          </span>
                        )}
                      </Show>
                      <Show when={selected()}>
                        <span class={WINDOW_HEADER_TAB_INDICATOR_CLASS} />
                      </Show>
                    </button>
                  );
                }}
              </For>
            </div>
          ) : undefined
        }
        actions={
          <div class="ticket-chrome-actions flex min-w-0 items-center gap-1.5 [&_.save-feedback]:min-w-0 [&_.save-feedback]:bg-transparent [&_.save-feedback]:p-0 [&_.save-feedback]:text-[11px] [&_.save-feedback]:text-ink-faint [&>.save-feedback:has(>span:last-child:empty)]:hidden [&_.workspace-menu-trigger]:size-7 [&_.workspace-menu-trigger]:min-h-7 [&_.workspace-menu-trigger]:rounded-pill [&_.workspace-menu-trigger]:border-0 [&_.workspace-menu-trigger]:bg-transparent [&_.workspace-menu-trigger]:p-1 [&_.workspace-menu-trigger]:text-ink-muted [&_.workspace-menu-trigger:hover]:bg-row-hover [&_.workspace-menu-trigger:hover]:text-ink">
            <Show
              when={standardFeedback()}
              fallback={
                <Feedback
                  class="save-feedback"
                  state="idle"
                  message={t("tickets.proposalEditsPrivate")}
                />
              }
            >
              {(s) => <SaveFeedback state={s()} />}
            </Show>
            <For each={actions.chromeUtilityActions()} keyed={(a) => a.id}>
              {(action) => {
                const icon = () => UTILITY_ICONS[action().id];
                const label = () => localizeTicketActionLabel(action().label);
                return (
                  <button
                    type="button"
                    class={CHROME_GHOST_BTN}
                    data-persistent={action().persistent ? "true" : undefined}
                    disabled={action().disabled}
                    aria-label={label()}
                    title={action().title ?? label()}
                    onClick={() => action().run()}
                  >
                    <Show when={icon()}>{(name) => <Icon name={name()} />}</Show>
                    <span class={props.chatSplitOpen ? "hidden" : "hidden sm:inline"}>
                      {label()}
                    </span>
                  </button>
                );
              }}
            </For>
            <Show when={status().buildStatus}>
              <button
                type="button"
                class="inline-flex h-7 flex-none cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 text-xs font-medium text-ink-muted hover:bg-danger-surface hover:text-danger disabled:opacity-45 [&_svg]:size-3.5"
                disabled={props.pending}
                aria-label={t("tickets.stopImplementation")}
                data-tip={t("tickets.stopImplementation")}
                onClick={() => props.onStopImplementation()}
              >
                <Icon name="stop" />
                <span class={props.chatSplitOpen ? "hidden" : "hidden sm:inline"}>
                  {t("tickets.stopImplementation")}
                </span>
              </button>
            </Show>
            <Show when={showMenu()}>
              <TicketSecondaryActions
                people={props.people}
                canDevelop={props.canDevelop}
                compactActions={actions.secondaryMenuActions()}
                requestDetails={
                  draft.separateSummary() ? (
                    <DocumentEditor
                      variant="compact"
                      slashEnabled={false}
                      attachmentScopeKey={`ticket:${props.current.ticket.id}:description`}
                      value={draft.description()}
                      label={t("tickets.requestDetails")}
                      field="description"
                      editable={actions.canEditSpecification()}
                      placeholder={t("tickets.requestDetailsPlaceholder")}
                      surfaceClass="ticket-inline-description"
                      onChange={(value) => handleFieldEdit(draft.updateDescription, value)}
                      onKeyDown={handleEditorKeyDown}
                    />
                  ) : undefined
                }
                reviewSourceURL={
                  props.canDevelop ? sourceReviewURL(props.delivery?.pullRequestUrl) : undefined
                }
                converted={Boolean(props.current.ticket.convertedToEpicId)}
                epics={props.epics}
                epicID={props.current.ticket.epicId}
                pending={props.pending || Boolean(props.dependencies.pending)}
                pullRequestUrl={props.delivery?.pullRequestUrl}
                failure={props.change?.failure}
                cleanupError={props.delivery?.cleanupError}
                onAssignEpic={props.onAssignEpic}
                dependencies={{
                  candidates: props.dependencies.candidates,
                  admitted: props.dependencies.admitted,
                  onAdd: props.dependencies.onAdd,
                }}
                trashed={Boolean(props.current.ticket.trashedAt)}
                onTrash={props.onTrash}
                historyAvailable={versions().length > 1}
                historyOpen={historyOpen()}
                onHistory={() => {
                  if (historyOpen()) closeHistory();
                  else {
                    setChecksDrawer(null);
                    setHistoryOpen(true);
                  }
                }}
                onConnectLocalAgent={props.canDevelop ? props.onOpenLocalConnect : undefined}
              />
            </Show>
            <Show when={statusPill()}>
              {(pill) => (
                <span
                  class="inline-flex h-6 flex-none items-center rounded-pill border border-line-subtle bg-subpane px-2.5 text-[11px] font-medium text-ink-muted whitespace-nowrap"
                  role="status"
                >
                  {pill()}
                </span>
              )}
            </Show>
            <Show when={actions.chromePrimaryAction()}>
              {(action) => (
                <Button
                  variant={action().primary ? "primary" : action().danger ? "danger" : "quiet"}
                  size="xs"
                  class="ticket-header-action h-7 min-h-7 px-2.5 text-xs whitespace-nowrap"
                  data-primary={action().primary ? "true" : undefined}
                  data-danger={action().danger ? "true" : undefined}
                  disabled={action().disabled || uploading()}
                  title={uploading() ? t("tickets.waitFilePreparation") : action().title}
                  aria-describedby={action().describedBy}
                  onClick={() => action().run()}
                >
                  {localizeTicketActionLabel(action().label)}
                </Button>
              )}
            </Show>
          </div>
        }
        windowControls={
          <WindowControlCluster
            hasActions={Boolean(
              actions.chromeUtilityActions().length ||
                actions.chromePrimaryAction() ||
                status().buildStatus ||
                statusPill() ||
                showMenu(),
            )}
            onSwap={props.windowChrome?.onSwap}
            onClose={props.windowChrome?.onClose}
            closeLabel={props.windowChrome?.closeLabel}
          />
        }
      />
      <div
        class={`ticket-layout @container/ticket grid min-h-0 min-w-0 flex-1 ${
          historyOpen()
            ? "has-inspector grid-cols-[minmax(0,1fr)_var(--history-panel-width)] @max-[820px]/ticket:grid-cols-[minmax(0,1fr)] @max-[820px]/ticket:grid-rows-[minmax(0,1fr)_minmax(0,var(--history-narrow-height))]"
            : activeChecksDrawer()
              ? "has-inspector grid-cols-[minmax(0,1fr)_22rem] @max-[860px]/ticket:grid-cols-[minmax(0,1fr)] @max-[860px]/ticket:grid-rows-[minmax(0,1fr)_minmax(0,18rem)]"
              : "grid-cols-[minmax(0,1fr)]"
        }`}
      >
        <div class="ticket-editor-frame relative flex min-h-0 min-w-0 flex-col overflow-visible bg-transparent">
          <div class="ticket-workspace flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
            <TicketHistoricalDocument
              revision={historicalRevision()}
              fallbackTitle={props.current.ticket.title}
              versions={versions()}
              canRestore={
                canEdit() &&
                Boolean(historicalRevision()) &&
                historicalRevision()?.id !== currentRevisionID()
              }
              saving={draft.saving()}
              onBackToCurrent={() => setHistoryRevisionID(undefined)}
              onRestore={(rev) => {
                closeHistory();
                void draft.restoreRevision(rev);
              }}
            />
            <article
              class={`ticket-document ticket-planning-document relative mx-auto pt-4 pb-[var(--document-tail-space)] outline-none [&[hidden]]:hidden max-[760px]:px-4 [&_.markdown-body_a]:text-river-deep${widthClass()}`}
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
                status={status()}
                reviewActions={reviewActions()}
                openReviewThreads={openReviewThreads()}
                compact={activeTab() !== "spec"}
                documentNotice={documentNotice()}
                implementationRevision={implRevision()}
                onEditTitle={(value) => handleFieldEdit(draft.setTitle, value)}
                onFocusBody={() =>
                  queueMicrotask(() => bodyEditorElement?.isConnected && bodyEditorElement.focus())
                }
                onEditorKeyDown={handleEditorKeyDown}
                onOpenCurrentHistory={() => {
                  setHistoryOpen(true);
                  setHistoryRevisionID(draft.currentDocument()?.id);
                }}
                onDismissDocumentNotice={() => {
                  const id = draft.currentDocument()?.id;
                  setDismissedDocumentID(id);
                  if (id) writeSessionText(`document-notice:${props.current.ticket.id}`, id);
                }}
              />
              <Show when={saveError()}>
                {(err) => (
                  <DocumentSaveAlert
                    kind={
                      err().kind === "conflict"
                        ? "conflict"
                        : err().kind === "retryable"
                          ? "error"
                          : "validation"
                    }
                    class="ticket-save-error my-3 grid gap-2 [&_p]:m-0 [&_.control-actions]:justify-start"
                    message={err().message}
                    saving={draft.saving()}
                    discardLabel={t("tickets.saveConflictDiscard")}
                    keepLabel={t("tickets.saveConflictSaveNew")}
                    retryLabel={t("tickets.retrySave")}
                    onDiscard={draft.useSavedVersion}
                    onKeep={draft.keepMyDraft}
                    onRetry={() => void draft.saveChanges()}
                  />
                )}
              </Show>
              <div class="ticket-reading-layout mt-2 min-w-0">
                <Show when={activeTab() === "spec"}>
                  <TicketSpecificationSection
                    workspace={props}
                    draft={draft}
                    canEditSpecification={canEdit()}
                    onRegisterBody={(el) => {
                      bodyEditorElement = el;
                    }}
                    onEditBody={(value) => handleFieldEdit(draft.updateBody, value)}
                    onEditorKeyDown={handleEditorKeyDown}
                  />
                </Show>
                <Show when={hasReviewView() && props.change && props.userID}>
                  <section
                    id="ticket-review"
                    class="ticket-chapter min-w-0"
                    aria-label={t("tickets.implReviewHeading")}
                    hidden={activeTab() !== "review"}
                  >
                    <h2 class="sr-only">{t("tickets.implReviewHeading")}</h2>
                    <Show when={!showCodeTab()}>
                      <ReviewChecksDisclosure
                        delivery={props.delivery}
                        requirement={props.latestRequirement}
                        canDevelop={props.canDevelop}
                      />
                    </Show>
                    <ReviewPanel
                      projectID={props.projectID}
                      feedbackID={props.feedbackID}
                      changeID={props.change?.id ?? ""}
                      userID={props.userID ?? ""}
                      canDevelop={props.canDevelop}
                      hideRevisionAction
                      readOnly={["delivering", "delivered", "cancelled"].includes(
                        props.change?.state ?? "",
                      )}
                      active={props.active}
                      stageVisible={activeTab() === "review"}
                      onThreadCount={setOpenReviewThreads}
                      onActions={(read) => setReviewActionsBox({ read })}
                      onOpenPreview={props.onOpenPreview}
                      livePreview={props.livePreview}
                    />
                  </section>
                </Show>
                <Show when={showCodeTab() ? props.change : undefined}>
                  {(change) => (
                    <div hidden={activeTab() !== "code"}>
                      <CodeReviewPanel
                        projectID={props.projectID}
                        changeID={change().id}
                        headSha={change().headSha}
                        active={props.active && activeTab() === "code"}
                        chatSplitOpen={props.chatSplitOpen}
                        readOnly={["delivering", "delivered", "cancelled"].includes(change().state)}
                        delivery={props.delivery}
                        requirement={props.latestRequirement}
                        findings={props.delivery?.reviewFindings}
                        activeChecksDrawer={activeChecksDrawer()}
                        onToggleChecksDrawer={(tab) => {
                          closeHistory();
                          setChecksDrawer((cur) => (cur === tab ? null : tab));
                        }}
                        onOpenReview={() => setSelectedTab("review")}
                        onFeedbackCreated={() => reviewActions()?.reload()}
                      />
                    </div>
                  )}
                </Show>
                <Show when={activeTab() === "activity" ? status().buildStatus : undefined}>
                  {(bs) => <TicketBuildStatusCard status={bs()} />}
                </Show>
                <Show when={showTechnical()}>
                  <div hidden={activeTab() !== "technical"}>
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
                          onEditing={setTechnicalDirty}
                        />
                      )}
                    </Show>
                    <Show when={!props.planningBusy && props.current.technicalPlanningPending}>
                      <p role="status">{t("tickets.techPlanningIncomplete")}</p>
                    </Show>
                  </div>
                </Show>
              </div>
            </article>
          </div>
        </div>
        <Show when={activeChecksDrawer()}>
          {(drawerTab) => (
            <CodeChecksDrawer
              tab={drawerTab()}
              delivery={props.delivery}
              requirement={props.latestRequirement}
              onSelectTab={(next) => setChecksDrawer(next)}
              onClose={() => setChecksDrawer(null)}
            />
          )}
        </Show>
        <Show when={historyOpen()}>
          <aside
            class="version-history flex min-h-0 flex-col border-l border-line-subtle bg-subpane"
            aria-label={t("tickets.specHistoryAria")}
          >
            <header class="flex items-center justify-between gap-2 border-b border-line-subtle px-3 py-2">
              <h3 class="m-0 text-sm font-medium">{t("common.history")}</h3>
              <button
                type="button"
                class="bare-icon"
                aria-label={t("tickets.closeHistoryAria")}
                title={t("tickets.closeHistoryAria")}
                onClick={closeHistory}
              >
                <Icon name="close" />
              </button>
            </header>
            <div class="version-history-list min-h-0 overflow-auto p-2">
              <For each={versions()} keyed={(r) => r.id}>
                {(r, i) => (
                  <button
                    type="button"
                    class="version-history-item grid w-full gap-1 rounded-sm px-3 py-2 text-left text-xs text-ink-muted hover:bg-accent aria-pressed:bg-accent"
                    aria-pressed={
                      (historyRevisionID() ?? currentRevisionID()) === r().id ? "true" : "false"
                    }
                    onClick={() =>
                      setHistoryRevisionID(r().id === currentRevisionID() ? undefined : r().id)
                    }
                  >
                    <strong class="font-medium text-ink">
                      {t("common.versionNumber", { version: versions().length - i() })}
                    </strong>
                    <span>
                      {t("tickets.versionStateCombined", {
                        recency: t(
                          r().id === currentRevisionID()
                            ? "tickets.versionStateCurrent"
                            : "tickets.versionStateEarlier",
                        ),
                        kind: t(
                          r().approvedAt
                            ? "tickets.versionKindImplScope"
                            : r().authorKind === "ai"
                              ? "tickets.versionKindAiElaboration"
                              : "tickets.versionKindHumanEdit",
                        ),
                      })}
                    </span>
                    <small>{r().author ?? t("tickets.authorUnavailable")}</small>
                    <time datetime={r().createdAt}>
                      {r().createdAt
                        ? formatDateTime(r().createdAt ?? "")
                        : t("tickets.dateUnavailable")}
                    </time>
                  </button>
                )}
              </For>
            </div>
          </aside>
        </Show>
      </div>
    </div>
  );
}
