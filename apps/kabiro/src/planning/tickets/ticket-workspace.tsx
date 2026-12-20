import type { JSX } from "@solidjs/web";
import { bindLayer } from "@ui-sdk/core";
import { type Accessor, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import { formatDateTime, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Feedback, SaveFeedback } from "../../app/ui/feedback";
import { Icon, type IconName } from "../../app/ui/icon";
import { localizeTicketActionLabel, type TicketHeaderAction } from "../../app/ui/ticket-action-bar";
import { useAttachmentPending } from "../../app/ui/workspace-actions";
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
import { readSessionText, scopedSignal, writeSessionText } from "../local-draft";
import { localizeBoardStatus } from "./ticket-board";
import { TicketBuildStatusCard, TicketDocumentHeader } from "./ticket-document-header";
import { TechnicalDesignSections } from "./ticket-planning";
import { TicketSecondaryActions } from "./ticket-secondary-menu";
import {
  deriveTicketViewState,
  documentChangedSinceImplementation,
  effectiveOpenReviewThreads,
  resolveTicketStageLabelKey,
  type TicketStatusView,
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

type TicketTabID = "review" | "code" | "spec" | "activity" | "technical";
type TicketTabItem = {
  readonly id: TicketTabID;
  readonly label: string;
  readonly badge?: string | undefined;
  readonly live?: boolean | undefined;
  readonly alert?: boolean | undefined;
};

const CHROME_GHOST_BTN =
  "workspace-action ticket-header-action inline-flex h-7 flex-none cursor-pointer items-center justify-center gap-1.5 rounded-xs border-0 bg-transparent px-2 font-sans text-xs font-medium leading-none text-ink-muted shadow-none transition-colors hover:not-disabled:bg-row-hover hover:not-disabled:text-ink disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap [&_svg]:size-3.5";
const UTILITY_ICONS: Readonly<Partial<Record<string, IconName>>> = {
  ide: "ide",
  preview: "preview",
};

const TicketTabPanel = (props: {
  id: TicketTabID;
  tabbed: boolean;
  hidden?: boolean;
  children: JSX.Element;
}) => (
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

function VersionHistoryPanel(props: {
  versions: readonly {
    id: string;
    label: string;
    state: string;
    createdAt?: string | undefined;
    author?: string | undefined;
  }[];
  selectedID: string | undefined;
  opener?: HTMLElement | undefined;
  onSelect(id: string): void;
  onClose(): void;
}) {
  let panel: HTMLElement | undefined;
  const fallbackOrigin = typeof document !== "undefined" ? document.activeElement : null;
  const close = () => {
    const origin = props.opener ?? fallbackOrigin;
    props.onClose();
    if (origin instanceof HTMLElement && origin.isConnected)
      queueMicrotask(() => origin.focus({ preventScroll: true }));
  };
  onSettled(() => {
    const element = panel;
    if (!element?.isConnected) return;
    element.focus({ preventScroll: true });
    return bindLayer(element, {
      contains: () => true,
      onDismiss: (reason) => {
        if (
          reason === "escape-key" &&
          element.closest(".workspace-window")?.contains(document.activeElement)
        )
          close();
      },
    });
  });
  return (
    <aside
      ref={panel}
      tabindex="-1"
      class="version-history flex min-h-0 flex-col border-l border-line-subtle bg-subpane"
      aria-label={t("tickets.specHistoryAria")}
      aria-busy="false"
    >
      <header class="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-3 py-2">
        <h3 class="m-0 text-sm font-medium">{t("common.history")}</h3>
        <button
          type="button"
          class="bare-icon"
          aria-label={t("tickets.closeHistoryAria")}
          title={t("tickets.closeHistoryAria")}
          onClick={close}
        >
          <Icon name="close" />
        </button>
      </header>
      <div class="version-history-list min-h-0 overflow-auto p-2">
        <For each={props.versions} keyed={(v) => v.id}>
          {(version) => (
            <button
              type="button"
              class="version-history-item grid w-full gap-1 rounded-sm px-3 py-2 text-left text-xs text-ink-muted hover:bg-accent aria-pressed:bg-accent"
              aria-pressed={props.selectedID === version().id ? "true" : "false"}
              onClick={() => props.onSelect(version().id)}
            >
              <strong class="font-medium text-ink">{version().label}</strong>
              <span>{version().state}</span>
              <small>{version().author ?? t("tickets.authorUnavailable")}</small>
              <time datetime={version().createdAt}>
                {(() => {
                  const at = version().createdAt;
                  return at ? formatDateTime(at) : t("tickets.dateUnavailable");
                })()}
              </time>
            </button>
          )}
        </For>
      </div>
    </aside>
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
  primaryAction?: TicketHeaderAction | undefined;
  statusPill?: string | undefined;
  stopBuild?: { disabled: boolean; run(): void } | undefined;
  saveFeedback: TicketStatusView["saveFeedback"];
  secondaryMenu?: JSX.Element;
  onSelectTab(id: TicketTabID): void;
}) {
  let tablistRef: HTMLDivElement | undefined;
  const uploading = useAttachmentPending();
  const standardFeedback = () =>
    props.saveFeedback === "proposal-private" ? undefined : props.saveFeedback;
  const onKeyDown = (event: KeyboardEvent) => {
    const index = props.tabs.findIndex((tab) => tab.id === props.activeTab);
    if (index < 0) return;
    const nextIndex =
      event.key === "ArrowRight"
        ? (index + 1) % props.tabs.length
        : event.key === "ArrowLeft"
          ? (index - 1 + props.tabs.length) % props.tabs.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? props.tabs.length - 1
              : -1;
    const next = nextIndex >= 0 ? props.tabs[nextIndex] : undefined;
    if (!next) return;
    event.preventDefault();
    props.onSelectTab(next.id);
    queueMicrotask(() =>
      tablistRef?.querySelector<HTMLButtonElement>(`#ticket-tab-${next.id}`)?.focus(),
    );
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
        props.tabs.length > 1 ? (
          <div
            ref={tablistRef}
            role="tablist"
            aria-label={t("tickets.reviewTabsAria")}
            class={`flex h-[42px] min-w-0 items-stretch overflow-x-auto [scrollbar-width:none] ${props.chatSplitOpen ? "gap-3.5" : "gap-5"}`}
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
        <div class="ticket-chrome-actions flex min-w-0 items-center gap-1.5 [&_.save-feedback]:min-w-0 [&_.save-feedback]:bg-transparent [&_.save-feedback]:p-0 [&_.save-feedback]:text-[11px] [&_.save-feedback]:font-normal [&_.save-feedback]:text-ink-faint [&>.save-feedback:has(>span:last-child:empty)]:hidden [&_.workspace-menu-trigger]:size-7 [&_.workspace-menu-trigger]:min-h-7 [&_.workspace-menu-trigger]:rounded-pill [&_.workspace-menu-trigger]:border-0 [&_.workspace-menu-trigger]:bg-transparent [&_.workspace-menu-trigger]:p-1 [&_.workspace-menu-trigger]:text-ink-muted [&_.workspace-menu-trigger:hover]:bg-row-hover [&_.workspace-menu-trigger:hover]:text-ink">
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
            {(state) => <SaveFeedback state={state()} />}
          </Show>
          <For each={props.utilityActions} keyed={(a) => a.id}>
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
                  aria-describedby={action().describedBy}
                  onClick={() => action().run()}
                >
                  <Show when={icon()}>{(name) => <Icon name={name()} />}</Show>
                  <span class={props.chatSplitOpen ? "hidden xl:inline" : "hidden sm:inline"}>
                    {label()}
                  </span>
                </button>
              );
            }}
          </For>
          <Show when={props.stopBuild}>
            {(stop) => (
              <button
                type="button"
                class="inline-flex h-7 flex-none cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 font-sans text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-danger-surface hover:text-danger disabled:opacity-45 [&_svg]:size-3.5"
                disabled={stop().disabled}
                aria-label={t("tickets.stopImplementation")}
                title={t("tickets.stopImplementation")}
                onClick={() => stop().run()}
              >
                <Icon name="stop" />
                <span class={props.chatSplitOpen ? "hidden xl:inline" : "hidden sm:inline"}>
                  {t("tickets.stopImplementation")}
                </span>
              </button>
            )}
          </Show>
          {props.secondaryMenu}
          <Show when={props.statusPill}>
            {(pill) => (
              <span
                class="inline-flex h-6 flex-none items-center gap-1.5 rounded-pill border border-line-subtle bg-subpane px-2.5 text-[11px] font-medium text-ink-muted whitespace-nowrap"
                role="status"
              >
                {pill()}
              </span>
            )}
          </Show>
          <Show when={props.primaryAction}>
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
          hasActions={
            props.utilityActions.length > 0 ||
            Boolean(props.primaryAction) ||
            Boolean(props.stopBuild) ||
            Boolean(props.statusPill) ||
            Boolean(props.secondaryMenu)
          }
          onSwap={props.windowChrome?.onSwap}
          onClose={props.windowChrome?.onClose}
          closeLabel={props.windowChrome?.closeLabel}
        />
      }
    />
  );
}

export function TicketWorkspace(props: TicketWorkspaceProps) {
  return (
    <Show when={props.current.ticket.id} keyed>
      {(_id) => <TicketDocument {...props} />}
    </Show>
  );
}

function TicketDocument(props: TicketWorkspaceProps) {
  let rootElement: HTMLDivElement | undefined;
  let documentElement: HTMLElement | undefined;
  let bodyEditorElement: HTMLElement | undefined;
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
    const labelKey = resolveTicketStageLabelKey(viewState().phase.stage);
    return labelKey ? t(labelKey) : localizeBoardStatus(viewState().phase.effectiveStatus);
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
      const done = todos?.filter((item) => item.status === "completed").length ?? 0;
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

  const versions = () => props.current.documentRevisions;
  const currentRevisionID = () => draft.currentDocument()?.id ?? props.latestRevision?.id;
  const historicalRevision = () => versions().find((r) => r.id === historyRevisionID());
  const implementationRevision = () =>
    props.current.documentRevisions.find(
      (r) =>
        (r.kind === "requirement" || r.id === r.requirementRevisionId) &&
        r.id === props.change?.approvedRequirementRevisionId &&
        Boolean(r.approvedAt),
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
        primaryAction={actions.chromePrimaryAction()}
        statusPill={
          actions.waitingForDeveloperPublish()
            ? t("tickets.reviewReadyForDeveloper")
            : status().clarificationStatus
              ? localizeTicketActionLabel(status().clarificationStatus ?? "")
              : undefined
        }
        stopBuild={
          status().buildStatus
            ? { disabled: props.pending, run: props.onStopImplementation }
            : undefined
        }
        saveFeedback={status().saveFeedback}
        onSelectTab={(id) => {
          closeHistory();
          if (id !== "code") setChecksDrawer(null);
          setSelectedTab(id);
        }}
        secondaryMenu={
          <Show
            when={
              !props.current.ticket.convertedToEpicId ||
              versions().length > 1 ||
              props.people ||
              actions.secondaryMenuActions().length > 0
            }
          >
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
              class={`ticket-document ticket-planning-document relative mx-auto pt-4 pb-[var(--document-tail-space)] outline-none [&[hidden]]:hidden max-[760px]:px-4 max-[760px]:pt-4 max-[760px]:pb-8 [&_.markdown-body_a]:text-river-deep [&_.markdown-body_a]:underline-offset-4${articleWidthClass()}`}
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
                  if (id) writeSessionText(`document-notice:${props.current.ticket.id}`, id);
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
                        hasCodeTab={showCodeTab()}
                        stageVisible={activeTab() === "review"}
                        onThreadCount={setOpenReviewThreads}
                        onActions={(read) => setReviewActionsBox({ read })}
                      />
                    </TicketTabPanel>
                  </Show>
                  <Show when={showCodeTab() && activeTab() === "code" ? props.change : undefined}>
                    {(change) => (
                      <TicketTabPanel id="code" tabbed={tabbed()}>
                        <CodeReviewPanel
                          projectID={props.projectID}
                          changeID={change().id}
                          headSha={change().headSha}
                          active={props.active}
                          chatSplitOpen={props.chatSplitOpen}
                          readOnly={["delivering", "delivered", "cancelled"].includes(
                            change().state,
                          )}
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
          <VersionHistoryPanel
            opener={
              rootElement?.querySelector<HTMLButtonElement>("button.workspace-menu-trigger") ??
              undefined
            }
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
