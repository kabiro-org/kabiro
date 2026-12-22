import { createMemo, createSignal, For, Show, untrack } from "solid-js";
import { pendingReviewThreads } from "#domain/review";
import {
  selectOpenTicketPills,
  useDesktopShell,
  useStudioWindowChrome,
} from "../../app/desktop/desktop-space-state";
import { writeDockDragPayload } from "../../app/desktop/top-dock";
import { formatDateTime, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Feedback, SaveFeedback } from "../../app/ui/feedback";
import { Icon, type IconName } from "../../app/ui/icon";
import { HEADER_SWITCHER_TRIGGER_CLASS, HEADER_TRIGGER_CHEVRON_CLASS } from "../../app/ui/menu";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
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
import { useReviewFeedback } from "../../coding/review/feedback-item";
import { type ReviewActions, ReviewPanel } from "../../coding/review/panel";
import { buildCriteriaMatrix } from "../../coding/review/panel-state";
import { DocumentSaveAlert } from "../document-save-alert";
import { DocumentEditor } from "../editor/markdown-editor";
import { TicketAttentionControls } from "../inbox/ticket-people";
import { readSessionText, scopedSignal, writeSessionText } from "../local-draft";
import { ticketReference } from "../projects/contracts";
import { localizeBoardStatus } from "./ticket-board";
import { TicketBuildStatusCard, TicketDocumentHeader } from "./ticket-document-header";
import { TechnicalDesignSections } from "./ticket-planning";
import { TicketSecondaryActions } from "./ticket-secondary-menu";
import {
  canShowReviewFeedback,
  deriveTicketModel,
  documentChangedSinceImplementation,
  effectiveOpenReviewThreads,
  resolveTicketSaveError,
  resolveTicketStageLabelKey,
} from "./ticket-section-state";
import { createTicketDraft } from "./ticket-workspace-draft";
import { TicketHistoricalDocument, TicketSpecificationSection } from "./ticket-workspace-sections";
import { canEditTicketSpecification, type TicketWorkspaceProps } from "./ticket-workspace-types";

type TicketTabID = "review" | "code" | "spec" | "activity" | "technical";
type TicketTabItem = {
  readonly id: TicketTabID;
  readonly icon: IconName;
  readonly label: string;
  readonly badge?: string | undefined;
  readonly live?: boolean | undefined;
  readonly alert?: boolean | undefined;
};

export const TicketWorkspace = (props: TicketWorkspaceProps) => (
  <Show when={props.current.ticket.id} keyed>
    {(_id) => <TicketDocument {...props} />}
  </Show>
);

function TicketHeaderSwitcher(props: {
  ticketID: string;
  stageLabel: string;
  compactStage: boolean;
}) {
  const shell = useDesktopShell();
  const [open, setOpen] = createSignal(false);
  const openPills = createMemo(() => {
    const pid = shell.selectedProjectID();
    const active = shell.windowState.activeEphemeral();
    return selectOpenTicketPills({
      drafts: shell.panes.drafts(),
      recentTickets: pid ? shell.recentTickets().filter((r) => r.projectID === pid) : [],
      desktopSpace: shell.windowState.desktopSpace(),
      activeDraftID: active?.view === "ticket-draft" ? active.id : undefined,
      selectedTicketID: props.ticketID,
    });
  });

  return (
    <Popover open={open()} onOpenChange={setOpen}>
      <PopoverTrigger
        class={`${HEADER_SWITCHER_TRIGGER_CLASS} gap-1.5 font-semibold`}
        aria-label={t("desktop.railOpenTicketsAria")}
      >
        <strong class="desktop-pane-title flex-none font-mono text-xs font-semibold text-ink">
          {ticketReference(props.ticketID)}
        </strong>
        <Show when={!props.compactStage}>
          <span class="hidden text-xs text-ink-faint md:inline" aria-hidden="true">
            ·
          </span>
          <span class="hidden truncate text-xs font-medium text-ink-muted md:inline">
            {props.stageLabel}
          </span>
        </Show>
        <span class={HEADER_TRIGGER_CHEVRON_CLASS} aria-hidden="true">
          <Icon name="chevron" />
        </span>
      </PopoverTrigger>
      <PopoverContent
        class="floating-menu glass-menu grid w-[min(20rem,calc(100vw-24px))] gap-1.5 shadow-float"
        side="bottom"
        align="start"
        sideOffset={6}
        aria-label={t("desktop.railOpenTicketsAria")}
        onKeyDown={(e) =>
          navigatePopoverList(e.currentTarget as HTMLElement, "button[data-popover-option]", e)
        }
      >
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle px-2 pb-1.5">
          <span class="font-mono text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-faint">
            {t("desktop.railOpenTicketsTitle")}
          </span>
          <Button
            variant="ghost"
            size="xs"
            class="h-6 min-h-6 px-1.5 text-xs text-river-deep"
            onClick={() => {
              setOpen(false);
              shell.commands.project.openTicketDraft();
            }}
          >
            <Icon name="plus" />
            <span>{t("common.newTicket")}</span>
          </Button>
        </div>
        <div class="grid max-h-[min(50vh,320px)] gap-0.5 overflow-y-auto">
          <Show
            when={openPills().length > 0}
            fallback={
              <p class="m-0 px-2 py-2 text-xs text-ink-muted">{t("desktop.noOpenTickets")}</p>
            }
          >
            <For each={openPills()} keyed={(p) => p.id}>
              {(pill) => {
                const isDraft = () => pill().kind === "draft";
                return (
                  <button
                    type="button"
                    data-popover-option
                    class="flex w-full cursor-pointer items-center gap-2 rounded-menu-item border-0 bg-transparent px-2 py-1.5 text-left text-sm text-ink transition-colors hover:bg-row-hover data-[active=true]:bg-accent"
                    data-active={pill().active ? "true" : "false"}
                    draggable="true"
                    onDragStart={(e) => {
                      writeDockDragPayload(
                        e,
                        isDraft()
                          ? { kind: "draft", tabID: pill().id }
                          : { kind: "ticket", ticketID: pill().ticketID },
                      );
                      setOpen(false);
                    }}
                    onClick={(e) => {
                      setOpen(false);
                      const beside = e.altKey;
                      if (isDraft())
                        shell.windowState.openDocumentPane(
                          () =>
                            shell.nav.openEphemeral({
                              view: "ticket-draft",
                              id: pill().id,
                              label: pill().title,
                            }),
                          { beside },
                        );
                      else if (beside)
                        shell.windowState.openDocumentPane(
                          () => shell.nav.selectTicket(pill().ticketID),
                          { beside: true },
                        );
                      else shell.nav.selectTicket(pill().ticketID);
                    }}
                  >
                    <Show
                      when={isDraft()}
                      fallback={
                        <span class="flex-none font-mono text-xs font-semibold text-river-deep">
                          {pill().ref}
                        </span>
                      }
                    >
                      <span class="inline-flex flex-none items-center gap-1 font-mono text-xs font-semibold text-warning">
                        <span class="size-1.5 rounded-full bg-warning" aria-hidden="true" />
                        {t("common.draft")}
                      </span>
                    </Show>
                    <span class="min-w-0 flex-1 truncate">{pill().title}</span>
                  </button>
                );
              }}
            </For>
          </Show>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function TicketDocument(props: TicketWorkspaceProps) {
  const windowChrome = useStudioWindowChrome();
  let documentElement: HTMLElement | undefined;
  let bodyEditorElement: HTMLElement | undefined;
  const uploading = useAttachmentPending();
  const [technicalDirty, setTechnicalDirty] = createSignal(false);
  const technical = createMemo(() => props.current.technicalDesigns?.[0]);
  const showTechnical = () => props.canDevelop && Boolean(technical());
  const reviewScope = () => `${props.current.ticket.id}:${props.change?.id ?? ""}`;

  const reviewReadOnly = () =>
    ["delivering", "delivered", "cancelled"].includes(props.change?.state ?? "");
  const reviewEligible = createMemo(() =>
    Boolean(
      props.userID &&
        canShowReviewFeedback({
          change: props.change,
          delivery: props.delivery,
          feedbackID: props.feedbackID,
        }),
    ),
  );
  const review = useReviewFeedback({
    changeID: () => (reviewEligible() ? (props.change?.id ?? "") : ""),
    projectID: () => props.current.ticket.projectId,
    active: () => Boolean(props.active && reviewEligible()),
    readOnly: reviewReadOnly,
    scope: () => `${props.userID ?? ""}:${props.change?.id ?? ""}`,
  });
  const openReviewThreads = createMemo(() => {
    const res = review.query.data();
    return res
      ? res.feedback.filter((i) => i.kind === "thread" && i.state !== "resolved").length
      : undefined;
  });
  const reviewActions = createMemo<ReviewActions | undefined>(() => {
    if (!reviewEligible()) return undefined;
    const pending = pendingReviewThreads(review.feedback());
    return {
      revision:
        review.readOnly() || !pending.length
          ? undefined
          : {
              count: pending.length,
              disabled: review.action.busy() || review.view()?.canSendCorrections === false,
              disabledReason:
                review.view()?.canSendCorrections === false
                  ? t("tickets.actionTipRevisionBusy")
                  : undefined,
              sending: review.sendingRevision(),
              request: () => void review.sendRevision(pending),
            },
      reload: () => void review.forceReload(),
    };
  });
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
  const reviewCriteria = createMemo(() =>
    buildCriteriaMatrix(
      props.latestRequirement?.acceptanceCriteria ?? [],
      props.delivery?.reviewCriteria,
    ),
  );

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
  const model = createMemo(() =>
    deriveTicketModel({
      workspace: props,
      proposal: draft.proposal(),
      currentDocument: draft.currentDocument(),
      editing: draft.editing(),
      hasChanges: draft.hasChanges(),
      saving: draft.saving(),
      editorError: draft.editorError(),
      savedDocument: draft.savedDocument(),
      technical: technical(),
      technicalDirty: technicalDirty(),
      openReviewThreads: openReviewThreads(),
      reviewActions: reviewActions(),
      onConfirmProposal: async () => {
        await draft.confirmProposal();
      },
    }),
  );
  const status = () => model().status;
  const stageLabel = () => {
    const key = resolveTicketStageLabelKey(model().stage);
    return key ? t(key) : localizeBoardStatus(model().effectiveStatus);
  };

  const tabs = createMemo<TicketTabItem[]>(() => {
    const list: TicketTabItem[] = [];
    if (hasReviewView()) {
      const threads =
        effectiveOpenReviewThreads(openReviewThreads(), props.delivery?.openReviewThreads) ?? 0;
      list.push({
        id: "review",
        icon: "comment",
        label: t("common.review"),
        ...(threads > 0 ? { badge: String(threads) } : {}),
      });
    }
    if (showCodeTab())
      list.push({ id: "code", icon: "ide", label: t("common.code"), ...model().codeTab });
    list.push({ id: "spec", icon: "ticket", label: t("tickets.chapterProduct") });
    const bs = status().buildStatus;
    if (bs) {
      const done = bs.todos?.filter((i) => i.status === "completed").length ?? 0;
      list.push({
        id: "activity",
        icon: "signal",
        label: t("tickets.tabActivity"),
        live: true,
        ...(bs.todos?.length ? { badge: `${done}/${bs.todos.length}` } : {}),
      });
    }
    if (showTechnical())
      list.push({ id: "technical", icon: "epic", label: t("tickets.chapterTechnicalDesign") });
    return list;
  });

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
    tabs().some((tab) => tab.id === selectedTab())
      ? selectedTab()
      : hasReviewView()
        ? "review"
        : status().buildStatus
          ? "activity"
          : "spec";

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
  const currentRevisionID = () => {
    const rev = draft.currentDocument() ?? props.latestRevision;
    if (!rev) return undefined;
    const tk = props.current.ticket;
    const sameContent = !tk.currentContent || tk.currentContent === rev.canonicalContent;
    const sameMeta =
      (rev.title === undefined || rev.title === tk.title) &&
      (rev.description === undefined || rev.description === tk.description);
    return sameContent && sameMeta ? rev.id : undefined;
  };
  const historicalRevision = () => versions().find((r) => r.id === historyRevisionID());
  const implRevision = () =>
    versions().find(
      (r) =>
        (r.kind === "requirement" || r.id === r.requirementRevisionId) &&
        r.id === props.change?.approvedRequirementRevisionId &&
        Boolean(r.approvedAt),
    );
  const documentNotice = () =>
    Boolean(props.change) &&
    documentChangedSinceImplementation(props.current.ticket, implRevision()) &&
    String(props.current.ticket.version) !== dismissedDocumentID();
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
    model().waitingForDeveloperPublish
      ? t("tickets.reviewReadyForDeveloper")
      : status().clarificationStatus;
  const hasPeople = () =>
    Boolean(
      props.current.ticket.projectId &&
        !props.current.ticket.trashedAt &&
        !props.current.ticket.convertedToEpicId,
    );
  const showMenu = () =>
    !props.current.ticket.convertedToEpicId ||
    versions().length > 1 ||
    model().secondaryMenuActions.length > 0;
  const widthClass = () =>
    activeTab() === "code"
      ? " has-review w-[min(82rem,100%)]"
      : activeTab() === "review"
        ? " has-review w-[min(68rem,100%)]"
        : " w-[min(var(--document-width),100%)]";

  return (
    <div class="col-span-full flex h-full min-h-0 min-w-0 flex-col">
      <WindowChromeBar
        draggable={windowChrome()?.draggable}
        onDragStart={windowChrome()?.onDragStart}
        onContextMenu={windowChrome()?.onContextMenu}
        start={
          <TicketHeaderSwitcher
            ticketID={props.current.ticket.id}
            stageLabel={stageLabel()}
            compactStage={tabs().length > 1}
          />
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
                      <Icon name={tab().icon} weight={selected() ? "duotone" : "regular"} />
                      <span>{tab().label}</span>
                      <Show when={tab().alert || tab().live}>
                        <span
                          class={`size-1.5 flex-none rounded-full ${tab().alert ? "bg-danger" : "bg-river-deep animate-[activity-pulse_1.8s_ease-in-out_infinite]"}`}
                          aria-hidden="true"
                        />
                      </Show>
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
              when={
                status().saveFeedback !== "proposal-private" ? status().saveFeedback : undefined
              }
              fallback={
                <Feedback
                  class="save-feedback"
                  state="idle"
                  message={t("tickets.proposalEditsPrivate")}
                />
              }
            >
              {(s) => (
                <SaveFeedback
                  state={
                    s() as Exclude<typeof s extends () => infer U ? U : never, "proposal-private">
                  }
                />
              )}
            </Show>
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
              <Show when={hasPeople() ? props.current.ticket.projectId : undefined}>
                {(projectID) => (
                  <TicketAttentionControls
                    ticketID={props.current.ticket.id}
                    projectID={projectID()}
                  />
                )}
              </Show>
              <TicketSecondaryActions
                workspace={props}
                compactActions={model().secondaryMenuActions}
                requestDetails={
                  draft.separateSummary() ? (
                    <DocumentEditor
                      variant="compact"
                      slashEnabled={false}
                      attachmentScopeKey={`ticket:${props.current.ticket.id}:description`}
                      value={draft.description()}
                      label={t("tickets.requestDetails")}
                      field="description"
                      editable={canEdit()}
                      placeholder={t("tickets.requestDetailsPlaceholder")}
                      surfaceClass="ticket-inline-description"
                      onChange={(value) => handleFieldEdit(draft.updateDescription, value)}
                      onKeyDown={handleEditorKeyDown}
                    />
                  ) : undefined
                }
                historyAvailable={versions().length > 1}
                historyOpen={historyOpen()}
                onHistory={() => {
                  if (historyOpen()) closeHistory();
                  else {
                    setChecksDrawer(null);
                    setHistoryOpen(true);
                  }
                }}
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
            <Show when={model().chromePrimaryAction}>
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
                  {action().label}
                </Button>
              )}
            </Show>
          </div>
        }
        windowControls={
          <WindowControlCluster
            hasActions={Boolean(
              model().chromePrimaryAction || status().buildStatus || statusPill() || showMenu(),
            )}
            onSwap={windowChrome()?.onSwap}
            onClose={windowChrome()?.onClose}
            closeLabel={windowChrome()?.closeLabel}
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
                model={model()}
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
                  setHistoryRevisionID(implRevision()?.id ?? draft.currentDocument()?.id);
                }}
                onDismissDocumentNotice={() => {
                  const id = String(props.current.ticket.version);
                  setDismissedDocumentID(id);
                  writeSessionText(`document-notice:${props.current.ticket.id}`, id);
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
                        criteria={reviewCriteria()}
                        canDevelop={props.canDevelop}
                      />
                    </Show>
                    <ReviewPanel
                      review={review}
                      feedbackID={props.feedbackID}
                      changeID={props.change?.id ?? ""}
                      userID={props.userID ?? ""}
                      canDevelop={props.canDevelop}
                      active={props.active}
                      stageVisible={activeTab() === "review"}
                      onOpenPreview={props.onOpenPreview}
                      livePreview={props.livePreview}
                    />
                  </section>
                </Show>
                <Show when={showCodeTab() ? props.change : undefined}>
                  {(change) => (
                    <div hidden={activeTab() !== "code"}>
                      <CodeReviewPanel
                        review={review}
                        changeID={change().id}
                        headSha={change().headSha}
                        chatSplitOpen={props.chatSplitOpen}
                        readOnly={reviewReadOnly()}
                        delivery={props.delivery}
                        requirement={props.latestRequirement}
                        criteria={reviewCriteria()}
                        findings={props.delivery?.reviewFindings}
                        activeChecksDrawer={activeChecksDrawer()}
                        onToggleChecksDrawer={(tab) => {
                          closeHistory();
                          setChecksDrawer((cur) => (cur === tab ? null : tab));
                        }}
                        onOpenReview={() => setSelectedTab("review")}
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
              criteria={reviewCriteria()}
              onSelectTab={setChecksDrawer}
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
