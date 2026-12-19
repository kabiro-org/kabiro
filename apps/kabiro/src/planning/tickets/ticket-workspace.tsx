import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Match, Show, Switch, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { Feedback, SaveFeedback } from "../../app/ui/feedback";
import { Icon } from "../../app/ui/icon";
import { localizeTicketActionLabel, type TicketHeaderAction } from "../../app/ui/ticket-action-bar";
import {
  WINDOW_HEADER_TAB_CLASS,
  WINDOW_HEADER_TAB_INDICATOR_CLASS,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import { CodeChecksDrawer, type CodeChecksDrawerTab } from "../../coding/review/code-checks";
import { CodeReviewPanel } from "../../coding/review/code-review";
import type { ReviewActions } from "../../coding/review/panel";
import { sourceReviewURL } from "../../shared/source-review";
import { DocumentEditor } from "../editor/markdown-editor";
import { formatLocalizedBoardStatus } from "./ticket-board-cards";
import { TicketBuildStatusCard } from "./ticket-build-status";
import { TicketDocumentHeader } from "./ticket-document-header";
import { TechnicalDesignSections } from "./ticket-planning";
import { TicketSecondaryActions } from "./ticket-secondary-menu";
import {
  documentChangedSinceImplementation,
  effectiveOpenReviewThreads,
  resolveTicketStatusView,
  type TicketStatusView,
} from "./ticket-section-state";
import { canShowReviewFeedback, createTicketWorkspaceActions } from "./ticket-workspace-actions";
import { createTicketDraft, resolveTicketWorkflowSteps } from "./ticket-workspace-draft";
import {
  TicketHistoricalDocument,
  TicketReviewSection,
  TicketSaveErrorBanner,
  TicketSpecificationSection,
} from "./ticket-workspace-sections";
import { canEditTicketSpecification, type TicketWorkspaceProps } from "./ticket-workspace-types";
import { VersionHistory } from "./version-history";

type TicketTabID = "review" | "code" | "spec" | "activity" | "technical";
type TicketTabItem = {
  readonly id: TicketTabID;
  readonly label: string;
  readonly badge?: string | undefined;
  readonly live?: boolean | undefined;
  readonly alert?: boolean | undefined;
};

function TicketTabPanel(props: {
  id: TicketTabID;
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

const CHROME_GHOST_BTN =
  "workspace-action ticket-header-action inline-flex h-7 flex-none cursor-pointer items-center justify-center gap-1.5 rounded-xs border-0 bg-transparent px-2 font-sans text-xs font-medium leading-none text-ink-muted shadow-none transition-colors hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:not-disabled:text-ink disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap";

function TicketChromeUtilities(props: {
  actions: readonly TicketHeaderAction[];
  saveFeedback: TicketStatusView["saveFeedback"];
  secondaryMenu?: JSX.Element;
}) {
  return (
    <div class="ticket-chrome-actions flex min-w-0 items-center gap-1 [&_.save-feedback]:min-w-0 [&_.save-feedback]:bg-transparent [&_.save-feedback]:p-0 [&_.save-feedback]:text-[11px] [&_.save-feedback]:font-normal [&_.save-feedback]:text-ink-faint [&>.save-feedback:has(>span:last-child:empty)]:hidden [&_.workspace-menu-trigger]:size-7 [&_.workspace-menu-trigger]:min-h-7 [&_.workspace-menu-trigger]:rounded-pill [&_.workspace-menu-trigger]:border-0 [&_.workspace-menu-trigger]:bg-transparent [&_.workspace-menu-trigger]:p-1 [&_.workspace-menu-trigger]:text-ink-muted [&_.workspace-menu-trigger:hover]:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] [&_.workspace-menu-trigger:hover]:text-ink">
      <Switch>
        <Match when={props.saveFeedback === "proposal-private"}>
          <Feedback
            class="save-feedback"
            state="idle"
            message={t("tickets.proposalEditsPrivate")}
          />
        </Match>
        <Match
          when={(() => {
            const fb = props.saveFeedback;
            return fb !== "proposal-private" ? fb : undefined;
          })()}
        >
          {(state) => <SaveFeedback state={state()} />}
        </Match>
      </Switch>
      <For each={props.actions} keyed={(a) => a.id}>
        {(action) => (
          <button
            type="button"
            class={CHROME_GHOST_BTN}
            data-persistent={action().persistent ? "true" : undefined}
            disabled={action().disabled}
            title={action().title}
            aria-describedby={action().describedBy}
            onClick={() => action().run()}
          >
            {localizeTicketActionLabel(action().label)}
          </button>
        )}
      </For>
      {props.secondaryMenu}
    </div>
  );
}

function TicketWindowChrome(props: {
  ticketReference: string;
  stageLabel: string;
  windowChrome: TicketWorkspaceProps["windowChrome"];
  chatSplitOpen?: boolean | undefined;
  tabs: readonly TicketTabItem[];
  activeTab: TicketTabID;
  utilityActions: readonly TicketHeaderAction[];
  saveFeedback: TicketStatusView["saveFeedback"];
  secondaryMenu?: JSX.Element;
  onSelectTab(id: TicketTabID): void;
}) {
  let tablistRef: HTMLDivElement | undefined;
  const showTabs = () => props.tabs.length > 1;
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
    props.onSelectTab(next.id);
    queueMicrotask(() => {
      tablistRef?.querySelector<HTMLButtonElement>(`#ticket-tab-${next.id}`)?.focus();
    });
  };

  return (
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
            {props.stageLabel}
          </span>
        </span>
      }
      center={
        showTabs() ? (
          <div
            ref={tablistRef}
            role="tablist"
            aria-label={t("tickets.reviewTabsAria")}
            class={`flex h-[42px] min-w-0 items-stretch overflow-x-auto [scrollbar-width:none] ${
              props.chatSplitOpen ? "gap-3.5" : "gap-5"
            }`}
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
                    aria-current={selected() ? "page" : undefined}
                    aria-controls={`ticket-panel-${tab().id}`}
                    tabindex={selected() ? 0 : -1}
                    class={WINDOW_HEADER_TAB_CLASS}
                    onClick={() => props.onSelectTab(tab().id)}
                  >
                    <Show when={tab().alert}>
                      <span class="size-1.5 flex-none rounded-full bg-danger" aria-hidden="true" />
                    </Show>
                    <Show when={!tab().alert && tab().live}>
                      <span
                        class="size-1.5 flex-none rounded-full bg-river-deep animate-[activity-pulse_1.8s_ease-in-out_infinite] motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    </Show>
                    <span>{tab().label}</span>
                    <Show when={tab().badge}>
                      {(badge) => (
                        <span class="font-mono text-[10.5px] tabular-nums text-ink-faint">
                          {badge()}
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
        <TicketChromeUtilities
          actions={props.utilityActions}
          saveFeedback={props.saveFeedback}
          secondaryMenu={props.secondaryMenu}
        />
      }
      windowControls={
        <WindowControlCluster
          hasActions={props.utilityActions.length > 0 || Boolean(props.secondaryMenu)}
          onSwap={props.windowChrome?.onSwap}
          onClose={props.windowChrome?.onClose}
          closeLabel={props.windowChrome?.closeLabel}
        />
      }
    />
  );
}

function codeTabStatus(
  delivery: TicketWorkspaceProps["delivery"],
): Pick<TicketTabItem, "alert" | "live"> {
  if (!delivery) return {};
  const blocking = (delivery.reviewFindings ?? []).some((f) => f.severity === "blocking");
  if (
    blocking ||
    delivery.verificationState === "failed" ||
    delivery.reviewState === "failed" ||
    delivery.reviewState === "changes-requested"
  ) {
    return { alert: true };
  }
  if (
    delivery.verificationState === "running" ||
    delivery.verificationState === "pending" ||
    delivery.reviewState === "running" ||
    delivery.reviewState === "pending"
  ) {
    return { live: true };
  }
  return {};
}

export function TicketWorkspace(props: TicketWorkspaceProps) {
  return (
    <For each={[props.current]} keyed={(current) => current.ticket.id}>
      {(current) => <TicketDocument {...props} current={current()} />}
    </For>
  );
}

function TicketDocument(props: TicketWorkspaceProps) {
  let rootElement: HTMLDivElement | undefined;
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
  const showCodeTab = () => Boolean(props.canDevelop && props.change && hasReviewView());

  const [historyOpen, setHistoryOpen] = createSignal(false);
  const [historyRevisionID, setHistoryRevisionID] = createSignal<string>();
  const [checksDrawer, setChecksDrawer] = createSignal<CodeChecksDrawerTab | null>(() => {
    props.current.ticket.id;
    props.change?.id;
    return null;
  });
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

  const status = createMemo(() =>
    resolveTicketStatusView({
      workspace: props,
      hasProposal: Boolean(draft.proposal()),
      editing: draft.editing(),
      hasChanges: draft.hasChanges(),
      saving: draft.saving(),
      editorError: draft.editorError(),
      savedDocument: draft.savedDocument(),
      technical: technical(),
      technicalDirty: technicalDirty(),
      canInterview: actions.canInterview(),
      implementationBusy: actions.implementationBusy(),
      canDeliver: actions.canDeliver(),
      requirementsIncomplete: actions.requirementsIncomplete(),
      incompleteReason: actions.incompleteReason,
      visibleDisabledReason: actions.visibleDisabledReason(),
    }),
  );

  const stageLabel = createMemo(() => {
    const steps = resolveTicketWorkflowSteps({
      workspace: props,
      implementationBusy: actions.implementationBusy(),
    });
    const current = steps?.find((step) => step.state === "current");
    return current ? t(current.labelKey) : formatLocalizedBoardStatus(actions.effectiveStatus());
  });

  const effectiveOpenThreads = () =>
    effectiveOpenReviewThreads(openReviewThreads(), props.delivery?.openReviewThreads);

  const tabs = createMemo<TicketTabItem[]>(() => {
    const list: TicketTabItem[] = [];
    if (hasReviewView()) {
      const threads = effectiveOpenThreads() ?? 0;
      list.push({
        id: "review",
        label: t("common.review"),
        ...(threads > 0 ? { badge: String(threads) } : {}),
      });
    }
    if (showCodeTab()) {
      list.push({
        id: "code",
        label: t("common.code"),
        ...codeTabStatus(props.delivery),
      });
    }
    list.push({ id: "spec", label: t("tickets.chapterProduct") });
    const bs = status().buildStatus;
    if (bs) {
      const todos = bs.todos;
      const done = todos?.filter((item) => item.status === "completed").length ?? 0;
      list.push({
        id: "activity",
        label: t("tickets.tabActivity"),
        live: true,
        ...(todos?.length ? { badge: `${done}/${todos.length}` } : {}),
      });
    }
    if (showTechnical()) {
      list.push({ id: "technical", label: t("tickets.chapterTechnicalDesign") });
    }
    return list;
  });

  const defaultTab = (): TicketTabID => (hasReviewView() ? "review" : "spec");
  const [selectedTab, setSelectedTab] = createSignal<TicketTabID>(() => {
    props.current.ticket.id;
    props.change?.id;
    props.feedbackID;
    return hasReviewView() ? "review" : "spec";
  });
  const activeTab = (): TicketTabID => {
    const cur = selectedTab();
    return tabs().some((tab) => tab.id === cur) ? cur : defaultTab();
  };
  const tabbed = () => tabs().length > 1;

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
  const activeChecksDrawer = () => (activeTab() === "code" ? checksDrawer() : null);
  const toggleChecksDrawer = (tab: CodeChecksDrawerTab) => {
    closeHistory();
    setChecksDrawer((cur) => (cur === tab ? null : tab));
  };

  const hasSecondaryMenu = () =>
    Boolean(!props.current.ticket.convertedToEpicId || versions().length > 1 || props.people);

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

  const articleWidthClass = () =>
    activeTab() === "code"
      ? " has-review w-[min(82rem,100%)]"
      : activeTab() === "review"
        ? " has-review w-[min(68rem,100%)]"
        : " w-[min(var(--document-width),100%)]";

  return (
    <div ref={rootElement} class="col-span-full flex h-full min-h-0 min-w-0 flex-col">
      <TicketWindowChrome
        ticketReference={props.ticketReference}
        stageLabel={stageLabel()}
        windowChrome={props.windowChrome}
        chatSplitOpen={props.chatSplitOpen}
        tabs={tabs()}
        activeTab={activeTab()}
        utilityActions={actions.chromeUtilityActions()}
        saveFeedback={status().saveFeedback}
        onSelectTab={(id) => {
          closeHistory();
          if (id !== "code") setChecksDrawer(null);
          setSelectedTab(id);
        }}
        secondaryMenu={
          <Show when={hasSecondaryMenu()}>
            <TicketSecondaryActions
              people={props.people}
              canDevelop={props.canDevelop}
              compactActions={actions.compactActions()}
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
              technicalAvailable={showTechnical()}
              technicalOpen={activeTab() === "technical"}
              onTechnicalNotes={() =>
                setSelectedTab((cur) => (cur === "technical" ? defaultTab() : "technical"))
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
        }
      />
      <div
        class={`ticket-layout grid min-h-0 min-w-0 flex-1 ${
          historyOpen()
            ? "has-inspector grid-cols-[minmax(0,1fr)_var(--history-panel-width)] max-[760px]:grid-cols-[minmax(0,1fr)] max-[760px]:grid-rows-[minmax(0,1fr)_minmax(0,var(--history-narrow-height))] max-[760px]:[&>.version-history]:max-h-none"
            : activeChecksDrawer()
              ? "has-inspector grid-cols-[minmax(0,1fr)_22rem] max-[760px]:grid-cols-[minmax(0,1fr)] max-[760px]:grid-rows-[minmax(0,1fr)_minmax(0,18rem)]"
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
              class={`ticket-document ticket-planning-document relative mx-auto px-[var(--document-padding-inline)] pt-4 pb-[var(--document-tail-space)] outline-none [&[hidden]]:hidden max-[760px]:px-4 max-[760px]:pt-4 max-[760px]:pb-8 [&_.markdown-body_a]:text-river-deep [&_.markdown-body_a]:underline-offset-4${articleWidthClass()}`}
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
                implementationRevision={implementationRevision()}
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
                  try {
                    if (id)
                      sessionStorage.setItem(`document-notice:${props.current.ticket.id}`, id);
                  } catch {}
                }}
              />

              <TicketSaveErrorBanner draft={draft} />

              <div class="ticket-reading-layout mt-2 min-w-0">
                <div class="ticket-chapter-body min-w-0">
                  <Show when={activeTab() === "spec"}>
                    <TicketTabPanel id="spec" tabbed={tabbed()}>
                      <TicketSpecificationSection
                        workspace={props}
                        draft={draft}
                        canEditSpecification={canEditSpecification()}
                        showChapterHeading={false}
                        onRegisterBody={(el) => {
                          bodyEditorElement = el;
                        }}
                        onEditBody={(value) => handleFieldEdit(draft.updateBody, value)}
                        onEditorKeyDown={handleEditorKeyDown}
                      />
                    </TicketTabPanel>
                  </Show>
                  <Show when={hasReviewView()}>
                    <TicketTabPanel id="review" tabbed={tabbed()} hidden={activeTab() !== "review"}>
                      <TicketReviewSection
                        workspace={props}
                        show={hasReviewView()}
                        hasCodeTab={showCodeTab()}
                        stageVisible={activeTab() === "review"}
                        onThreadCount={setOpenReviewThreads}
                        onActions={(read) => setReviewActionSource(() => read)}
                      />
                    </TicketTabPanel>
                  </Show>
                  <Show when={showCodeTab() && activeTab() === "code" ? props.change : undefined}>
                    {(change) => (
                      <TicketTabPanel id="code" tabbed={tabbed()}>
                        <CodeReviewPanel
                          projectID={props.projectID}
                          changeID={change().id}
                          active={props.active}
                          chatSplitOpen={props.chatSplitOpen}
                          readOnly={["delivering", "delivered", "cancelled"].includes(
                            change().state,
                          )}
                          delivery={props.delivery}
                          requirement={props.latestRequirement}
                          findings={props.delivery?.reviewFindings}
                          activeChecksDrawer={activeChecksDrawer()}
                          onToggleChecksDrawer={toggleChecksDrawer}
                          onOpenReview={() => setSelectedTab("review")}
                          onFeedbackCreated={() => reviewActions()?.reload()}
                        />
                      </TicketTabPanel>
                    )}
                  </Show>
                  <Show when={activeTab() === "activity" ? status().buildStatus : undefined}>
                    {(bs) => (
                      <TicketTabPanel id="activity" tabbed={tabbed()}>
                        <TicketBuildStatusCard
                          status={bs()}
                          pending={props.pending}
                          onStop={props.onStopImplementation}
                        />
                      </TicketTabPanel>
                    )}
                  </Show>
                  <Show when={showTechnical() && activeTab() === "technical"}>
                    <TicketTabPanel id="technical" tabbed={tabbed()}>
                      {renderTechnical()}
                    </TicketTabPanel>
                  </Show>
                </div>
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
          <VersionHistory
            opener={
              rootElement?.querySelector<HTMLButtonElement>("button.workspace-menu-trigger") ??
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
      </div>
    </div>
  );
}
