import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { isSafetyProofUnproven, pendingReviewThreads } from "#domain/review";
import { LazyRuntimePreviewPane as RuntimePreviewPane } from "../../app/desktop/desktop-runtime-panes";
import {
  selectOpenTicketPills,
  type TicketDetail,
  useDesktopShell,
  useStudioWindowChrome,
} from "../../app/desktop/desktop-space-state";
import { latestAgentToolActivity } from "../../app/desktop/kabiro-agent-state";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { SaveFeedback } from "../../app/ui/feedback";
import { Icon, type IconName } from "../../app/ui/icon";
import {
  HEADER_SWITCHER_TRIGGER_CLASS,
  HEADER_TRIGGER_CHEVRON_CLASS,
  SplitButton,
} from "../../app/ui/menu";
import { navigatePopoverList, Popover, PopoverContent, PopoverTrigger } from "../../app/ui/popover";
import { notify } from "../../app/ui/toast";
import { useAttachmentPending } from "../../app/ui/workspace-actions";
import {
  WINDOW_HEADER_TAB_CLASS,
  WINDOW_HEADER_TAB_INDICATOR_CLASS,
  WindowChromeBar,
  WindowControlCluster,
} from "../../app/ui/workspace-chrome";
import { type CodeChecksDrawerTab, CodeChecksPanel } from "../../coding/review/code-checks";
import { CodeReviewPanel } from "../../coding/review/code-review";
import { useReviewFeedback } from "../../coding/review/feedback-item";
import { type ReviewActions, ReviewPanel } from "../../coding/review/panel";
import { buildCriteriaMatrix } from "../../coding/review/panel-state";
import { rpc } from "../../platform/rpc/client";
import { plainErrorMessage } from "../../shared/command-error";
import { DocumentSaveAlert } from "../document-save-alert";
import { DocumentEditor } from "../editor/markdown-editor";
import { TicketAttentionControls } from "../inbox/ticket-people";
import { scopedSignal } from "../local-draft";
import { ticketReference } from "../projects/contracts";
import { localizeBoardStatus } from "./ticket-board";
import { TicketBuildStatusCard, TicketDocumentHeader } from "./ticket-document-header";
import { TicketSecondaryActions } from "./ticket-secondary-menu";
import {
  canEditTicketSpecification,
  canShowReviewFeedback,
  deriveTicketActions,
  deriveTicketBuildStatus,
  deriveTicketPhase,
  deriveTicketPlanningStatus,
  deriveTicketRecovery,
  deriveTicketSaveFeedback,
  effectiveOpenReviewThreads,
  resolveDefaultTicketTab,
  resolveTicketSaveError,
  resolveTicketStageLabelKey,
  type TicketActionId,
  type TicketRecoveryAction,
} from "./ticket-section-state";
import { createTicketDraft } from "./ticket-workspace-draft";
import { TicketSpecificationSection } from "./ticket-workspace-sections";

type TicketTabID = "review" | "code" | "spec" | "activity";
type TicketTabItem = {
  readonly id: TicketTabID;
  readonly icon: IconName;
  readonly label: string;
  readonly badge?: string | undefined;
  readonly live?: boolean | undefined;
  readonly alert?: boolean | undefined;
};

export const TicketWorkspace = (props: { current: TicketDetail }) => (
  <Show when={props.current.ticket.id} keyed>
    {(_id) => <TicketDocument current={props.current} />}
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
    return selectOpenTicketPills({
      drafts: shell.panes.drafts(),
      recentTickets: pid ? shell.recentTickets().filter((r) => r.projectID === pid) : [],
      desktopSpace: shell.windowState.desktopSpace(),
      activeDraftID: shell.windowState.activeDraftID(),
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
                    onClick={() => {
                      setOpen(false);
                      if (isDraft()) void shell.nav.openDraft(pill().id, pill().title);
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

function TicketDocument(props: { current: TicketDetail }) {
  const s = useDesktopShell();
  const { ticket: ticketCmd, coding, conversation, runtime, space } = s.commands;
  const windowChrome = useStudioWindowChrome();
  const uploading = useAttachmentPending();
  let documentElement: HTMLElement | undefined;
  let bodyEditorElement: HTMLElement | undefined;

  const tk = () => props.current.ticket;
  const change = () => s.presentation.selectedChange();
  const canDevelop = () => s.permissions.canDevelopProject();
  const userID = () => s.bootstrap.session.user.id;
  const active = () =>
    s.windowState.workspaceVisible() && s.windowState.desktopSpace() === "ticket";
  const chatSplitOpen = () => s.windowState.agentOpen() && !s.windowState.chatExpanded();
  const sameChat = () => s.assistantTicketID() === tk().id;
  const previewTarget = () => (change() ? runtime.ticketPreviewTarget(change()?.id) : undefined);
  const canPreview = () =>
    Boolean(change() && (previewTarget() || (canDevelop() && change()?.state === "active")));

  const reviewReadOnly = () =>
    ["queued", "delivering", "delivered", "cancelled"].includes(change()?.state ?? "");
  const reviewEligible = createMemo(() =>
    Boolean(
      userID() &&
        canShowReviewFeedback({
          change: change(),
          delivery: s.delivery(),
          feedbackID: s.inbox.feedbackID(),
        }),
    ),
  );
  const review = useReviewFeedback({
    changeID: () => (reviewEligible() ? (change()?.id ?? "") : ""),
    projectID: () => tk().projectId,
    active: () => Boolean(active() && reviewEligible()),
    readOnly: reviewReadOnly,
    scope: () => `${userID()}:${change()?.id ?? ""}`,
  });
  const openReviewThreads = createMemo(() => {
    const res = review.query.data();
    return res ? res.feedback.filter((i) => i.state !== "resolved").length : undefined;
  });
  const reviewActions = createMemo<ReviewActions | undefined>(() => {
    if (!reviewEligible()) return undefined;
    const pending = pendingReviewThreads(review.feedback());
    const humanRequired =
      s.delivery()?.blastRadius === "high" || s.delivery()?.reviewDelivery === "human-required";
    const canCarryApproval = Boolean(canDevelop() && !humanRequired);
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
              canCarryApproval,
              carryDisabledReason: humanRequired
                ? t("tickets.carryApprovalBlockedHumanRequired")
                : !canDevelop()
                  ? t("tickets.reviewReadyForDeveloper")
                  : undefined,
              request: (carryApproval?: boolean) =>
                void review.sendRevision(pending, Boolean(carryApproval)),
            },
      reload: () => void review.forceReload(),
    };
  });
  const hasReviewView = createMemo(() =>
    Boolean(
      userID() &&
        canShowReviewFeedback({
          change: change(),
          delivery: s.delivery(),
          feedbackID: s.inbox.feedbackID(),
          openReviewThreads: openReviewThreads(),
          hasRevisionThreads: Boolean(reviewActions()?.revision),
        }),
    ),
  );
  const showCodeTab = () => Boolean(canDevelop() && change() && hasReviewView());
  const reviewCriteria = createMemo(() =>
    buildCriteriaMatrix(
      props.current.requirement?.acceptanceCriteria ?? [],
      s.delivery()?.reviewCriteria,
    ),
  );

  const [checksDrawer, setChecksDrawer] = scopedSignal<CodeChecksDrawerTab | null>(
    () => `${tk().id}:${change()?.id ?? ""}`,
    () => null,
  );

  const editOpts = () => ({
    changeState: change()?.state,
    inReview: s.board.lane(tk()) === "review",
  });
  const canEdit = () => canEditTicketSpecification(tk(), editOpts());
  const [specUpdatedForBuild, setSpecUpdatedForBuild] = scopedSignal(
    () => tk().id,
    () => false,
  );
  const [sendingSpecToAgent, setSendingSpecToAgent] = createSignal(false);
  const draft = createTicketDraft({
    ticket: tk,
    editOpts,
    requirement: () => props.current.requirement,
    drafts: s.ticketDrafts,
    onSaveDocument: async (input, ticketID) => {
      const saved = await ticketCmd.saveTicketDocument(input, ticketID);
      if (saved && change() && canEdit() && canDevelop()) setSpecUpdatedForBuild(true);
      return saved;
    },
  });
  const sendUpdatedSpecToAgent = async () => {
    const ch = change();
    if (!ch || sendingSpecToAgent()) return;
    const f = draft.fields();
    const specBody = f.body.trim() || f.description.trim();
    const text = [
      "Updated Ticket specification — please align the implementation with these latest requirements:",
      f.title.trim() ? `# ${f.title.trim()}` : "",
      specBody,
    ]
      .filter(Boolean)
      .join("\n\n");
    setSendingSpecToAgent(true);
    try {
      await rpc.sendCodingPrompt({
        id: ch.id,
        input: { commandId: crypto.randomUUID(), text },
      });
      setSpecUpdatedForBuild(false);
      notify.info(t("tickets.specSentToAgent"));
    } catch (err) {
      notify.error(plainErrorMessage(err instanceof Error ? err.message : String(err)));
    } finally {
      setSendingSpecToAgent(false);
    }
  };

  const phase = createMemo(() =>
    deriveTicketPhase({
      ticket: tk(),
      change: change(),
      delivery: s.delivery(),
      hasRequirement: Boolean(props.current.requirement),
      buildInProgress: s.presentation.agentTurnBusy(change()?.id),
      canDevelop: canDevelop(),
      openReviewThreads: openReviewThreads(),
    }),
  );
  const buildStatus = createMemo(() =>
    deriveTicketBuildStatus({
      phase: phase(),
      change: change(),
      delivery: s.delivery(),
      canDevelop: canDevelop(),
      buildTodos: change() ? s.agentState.agent(change()?.id).todos : undefined,
      buildActivity: s.presentation.agentTurnBusy(change()?.id)
        ? latestAgentToolActivity(s.agentState.agent(change()?.id).messages)
        : undefined,
    }),
  );
  const recovery = createMemo(() =>
    buildStatus()
      ? undefined
      : deriveTicketRecovery({
          phase: phase(),
          change: change(),
          delivery: s.delivery(),
          canDevelop: canDevelop(),
        }),
  );
  const headerActions = createMemo(() =>
    deriveTicketActions({
      ticket: tk(),
      phase: phase(),
      change: change(),
      delivery: s.delivery(),
      feedbackID: s.inbox.feedbackID(),
      hasChanges: draft.hasChanges(),
      pending: s.pending(),
      planningBusy: s.assistantPending() && sameChat(),
      clarificationAction: s.presentation.ticketClarificationAction(),
      implementationAvailable: s.modelRelayConfigured(),
      canDevelop: canDevelop(),
      hasPreview: canPreview(),
      openReviewThreads: openReviewThreads(),
      revisionAction: reviewActions()?.revision,
    }),
  );
  const planningStatus = createMemo(() => {
    const clarification = s.presentation.ticketClarificationAction();
    return deriveTicketPlanningStatus({
      phase: phase(),
      description: tk().description,
      hasRequirement: Boolean(props.current.requirement),
      hasChange: Boolean(change()),
      planningBusy: s.assistantPending() && sameChat(),
      interviewActive: s.presentation.isInterviewActive(tk().id),
      awaitingAnswer: clarification.question && sameChat(),
      clarificationAction: clarification,
      visibleDisabledReason: headerActions().visibleDisabledReason,
    });
  });
  const saveFeedback = () =>
    deriveTicketSaveFeedback({
      saving: draft.sync.saving(),
      editorError: draft.sync.error(),
      editing: draft.sync.editing(),
      hasChanges: draft.hasChanges(),
      savedDocument: draft.sync.saved(),
    });

  const [deliverArmed, setDeliverArmed] = scopedSignal<boolean>(
    () => `${tk().id}:${change()?.id ?? ""}:${change()?.headSha ?? ""}`,
    () => false,
  );
  const needsDeliveryGuard = createMemo(() => {
    const d = s.delivery();
    return Boolean(
      d && (d.reviewDelivery === "human-required" || isSafetyProofUnproven(d.reviewSafetyProof)),
    );
  });

  const triggerDeliver = () => {
    const ch = change();
    if (!ch) return;
    if (needsDeliveryGuard() && !deliverArmed()) {
      setDeliverArmed(true);
      return;
    }
    setDeliverArmed(false);
    void ticketCmd.approveDelivery(ch.id);
  };

  const runAction = (id: TicketActionId) => {
    const actions: Record<TicketActionId, () => void> = {
      restore: () => void ticketCmd.ticketTrashCommand(tk().id, "restore"),
      revision: () => reviewActions()?.revision?.request(false),
      deliver: triggerDeliver,
      dequeue: () => {
        const ch = change();
        if (ch) void ticketCmd.dequeueDelivery(ch.id);
      },
      implement: () => void ticketCmd.implementTicket(),
      "follow-up": () => void ticketCmd.createFollowUp(),
      interview: () => void conversation.beginRequirementsInterview(),
      preview: () => void space.openTicketPreview(),
      ide: () => void space.openTicketIDE(),
    };
    actions[id]();
  };

  const isShortcutBlocked = (target: EventTarget | null) => {
    const el = target as HTMLElement | null;
    return Boolean(
      el &&
        (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) ||
          el.isContentEditable ||
          el.closest("[role='dialog'], [role='menu']")),
    );
  };

  const handleReviewShortcut = (e: KeyboardEvent) => {
    const primary = headerActions().chromePrimaryAction;
    if (e.key === "Escape" && deliverArmed()) {
      e.preventDefault();
      setDeliverArmed(false);
    } else if ((e.key === "a" || e.key === "A") && primary?.id === "deliver" && !primary.disabled) {
      e.preventDefault();
      triggerDeliver();
    } else if ((e.key === "r" || e.key === "R") && !uploading()) {
      if (primary?.id === "revision" && !primary.disabled) {
        e.preventDefault();
        reviewActions()?.revision?.request(false);
      } else if (activeTab() === "review") {
        e.preventDefault();
        documentElement
          ?.querySelector<HTMLTextAreaElement>(".review-general-composer textarea")
          ?.focus();
      }
    }
  };

  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!active() || e.metaKey || e.ctrlKey || e.altKey || isShortcutBlocked(e.target)) return;
      if (activeTab() !== "review" && activeTab() !== "code") return;
      handleReviewShortcut(e);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const runRecovery = (kind: NonNullable<TicketRecoveryAction["actionKind"]>) => {
    const cid = change()?.id;
    if (kind === "ide") return void space.openTicketIDE();
    if (!cid) return;
    if (kind === "resume-checks") void ticketCmd.resumeChecks(cid);
    else void ticketCmd.retryReview(cid);
  };

  const stageLabel = () => {
    const key = resolveTicketStageLabelKey(phase().stage);
    return key ? t(key) : localizeBoardStatus(phase().effectiveStatus);
  };

  const tabs = createMemo<TicketTabItem[]>(() => {
    const list: TicketTabItem[] = [];
    if (hasReviewView()) {
      const threads =
        effectiveOpenReviewThreads(openReviewThreads(), s.delivery()?.openReviewThreads) ?? 0;
      list.push({
        id: "review",
        icon: "comment",
        label: t("common.review"),
        ...(threads > 0 ? { badge: String(threads) } : {}),
      });
    }
    if (showCodeTab())
      list.push({ id: "code", icon: "ide", label: t("common.code"), ...phase().codeTab });
    list.push({ id: "spec", icon: "ticket", label: t("tickets.chapterProduct") });
    const bs = buildStatus();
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
    return list;
  });

  const defaultTab = () =>
    resolveDefaultTicketTab({ hasReviewView: hasReviewView(), buildStatus: buildStatus() });
  const [selectedTab, setSelectedTab] = scopedSignal<TicketTabID>(
    () => `${tk().id}:${change()?.id ?? ""}:${s.inbox.feedbackID() ?? ""}`,
    defaultTab,
  );
  const activeTab = (): TicketTabID =>
    tabs().some((tab) => tab.id === selectedTab()) ? selectedTab() : defaultTab();

  const handleEditorKeyDown = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && draft.hasChanges()) {
      event.preventDefault();
      void draft.sync.flush();
    } else if (event.key === "Escape") {
      event.preventDefault();
      draft.sync.retain();
      queueMicrotask(() => documentElement?.focus());
    }
  };

  const activeChecksDrawer = () => (activeTab() === "code" ? checksDrawer() : null);
  const saveError = () =>
    resolveTicketSaveError({
      editorError: draft.sync.error(),
      conflict: draft.sync.conflict(),
      saving: draft.sync.saving(),
      hasChanges: draft.hasChanges(),
      title: draft.fields().title,
    });
  const statusPill = () =>
    headerActions().waitingForDeveloperPublish
      ? t("tickets.reviewReadyForDeveloper")
      : planningStatus().clarificationStatus;
  const renderPrimaryChromeAction = (
    action: () => NonNullable<ReturnType<typeof headerActions>["chromePrimaryAction"]>,
  ) => {
    const isReviewTab = () => activeTab() === "review" || activeTab() === "code";
    const rev = () => reviewActions()?.revision;
    const isGuardedDeliver = () => action().id === "deliver" && needsDeliveryGuard();
    const deliverLabel = () =>
      !isGuardedDeliver()
        ? action().label
        : deliverArmed()
          ? t("tickets.actionConfirmDeliver")
          : t("tickets.actionReviewAndDeliver");
    const buttonVariant = () =>
      isGuardedDeliver()
        ? ("quiet" as const)
        : action().primary
          ? ("primary" as const)
          : action().danger
            ? ("danger" as const)
            : ("quiet" as const);
    return (
      <Show
        when={action().id === "revision" && Boolean(rev())}
        fallback={
          <Button
            variant={buttonVariant()}
            size="xs"
            class={[
              "ticket-header-action h-7 min-h-7 px-2.5 text-xs whitespace-nowrap",
              isGuardedDeliver() &&
                "border border-warning/60 bg-warning-soft text-warning hover:bg-warning-soft",
            ]}
            data-primary={action().primary ? "true" : undefined}
            data-danger={action().danger ? "true" : undefined}
            disabled={action().disabled || uploading()}
            title={uploading() ? t("tickets.waitFilePreparation") : action().title}
            aria-describedby={action().describedBy}
            onClick={() => runAction(action().id)}
          >
            <Show when={isGuardedDeliver()}>
              <span class="size-1.5 rounded-full bg-warning" aria-hidden="true" />
            </Show>
            <span>{deliverLabel()}</span>
            <Show when={isReviewTab() && action().id === "deliver"}>
              <kbd class="rounded-[3px] border border-current/35 px-1 font-mono text-[10px] leading-none opacity-75">
                A
              </kbd>
            </Show>
          </Button>
        }
      >
        <SplitButton
          variant="primary"
          size="xs"
          class="ticket-header-action h-7"
          label={action().label}
          shortcut={isReviewTab() ? "R" : undefined}
          disabled={action().disabled || uploading()}
          title={uploading() ? t("tickets.waitFilePreparation") : action().title}
          describedBy={action().describedBy}
          menuLabel={t("tickets.revisionOptionsAria")}
          onClick={() => rev()?.request(false)}
          options={[
            {
              id: "request-changes",
              label: t("tickets.revisionOptionStandard"),
              description: t("tickets.revisionOptionStandardDesc"),
              shortcut: "R",
              onSelect: () => rev()?.request(false),
            },
            {
              id: "fix-auto-deliver",
              label: t("tickets.revisionOptionCarry"),
              description: t("tickets.revisionOptionCarryDesc"),
              disabled: !rev()?.canCarryApproval,
              title: rev()?.carryDisabledReason,
              onSelect: () => rev()?.request(true),
            },
          ]}
        />
      </Show>
    );
  };

  const hasPeople = () => Boolean(tk().projectId && !tk().trashedAt);
  const widthClass = () =>
    activeTab() === "code"
      ? " has-review w-[min(82rem,100%)]"
      : activeTab() === "review"
        ? " has-review w-[min(58rem,100%)]"
        : " w-[min(var(--document-width),100%)]";

  return (
    <div class="col-span-full flex h-full min-h-0 min-w-0 flex-col">
      <WindowChromeBar
        start={
          <TicketHeaderSwitcher
            ticketID={tk().id}
            stageLabel={stageLabel()}
            compactStage={tabs().length > 1}
          />
        }
        center={
          tabs().length > 1 ? (
            <div
              role="tablist"
              aria-label={t("tickets.reviewTabsAria")}
              class={`flex h-[42px] min-w-0 items-stretch overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${chatSplitOpen() ? "gap-3.5" : "gap-5"}`}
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
            <SaveFeedback state={saveFeedback()} />
            <Show when={buildStatus()}>
              <button
                type="button"
                class="inline-flex h-7 flex-none cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 text-xs font-medium text-ink-muted hover:bg-danger-surface hover:text-danger disabled:opacity-45 [&_svg]:size-3.5"
                disabled={s.pending()}
                aria-label={t("tickets.stopImplementation")}
                data-tip={t("tickets.stopImplementation")}
                onClick={() => void coding.stopAgent(tk().id)}
              >
                <Icon name="stop" />
                <span class={chatSplitOpen() ? "hidden" : "hidden sm:inline"}>
                  {t("tickets.stopImplementation")}
                </span>
              </button>
            </Show>
            <Show when={hasPeople() ? tk().projectId : undefined}>
              {(projectID) => (
                <TicketAttentionControls ticketID={tk().id} projectID={projectID()} />
              )}
            </Show>
            <TicketSecondaryActions
              current={props.current}
              compactActions={headerActions().secondaryMenuActions}
              onAction={runAction}
              requestDetails={
                draft.separateSummary() ? (
                  <DocumentEditor
                    variant="compact"
                    slashEnabled={false}
                    attachmentScopeKey={`ticket:${tk().id}:description`}
                    value={draft.fields().description}
                    label={t("tickets.requestDetails")}
                    field="description"
                    editable={canEdit()}
                    placeholder={t("tickets.requestDetailsPlaceholder")}
                    surfaceClass="ticket-inline-description"
                    onChange={(value) => draft.editField("description", value)}
                    onKeyDown={handleEditorKeyDown}
                  />
                ) : undefined
              }
            />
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
            <Show when={headerActions().chromePrimaryAction}>
              {(action) => renderPrimaryChromeAction(action)}
            </Show>
          </div>
        }
        windowControls={
          <WindowControlCluster
            hasActions
            onClose={windowChrome()?.onClose}
            closeLabel={windowChrome()?.closeLabel}
          />
        }
      />
      <div
        class={`ticket-layout @container/ticket grid min-h-0 min-w-0 flex-1 ${
          activeChecksDrawer()
            ? "has-inspector grid-cols-[minmax(0,1fr)_22rem] @max-[860px]/ticket:grid-cols-[minmax(0,1fr)] @max-[860px]/ticket:grid-rows-[minmax(0,1fr)_minmax(0,18rem)]"
            : "grid-cols-[minmax(0,1fr)]"
        }`}
      >
        <div class="ticket-editor-frame relative flex min-h-0 min-w-0 flex-col overflow-visible bg-transparent">
          <div class="ticket-workspace flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
            <article
              class={`ticket-document ticket-planning-document relative mx-auto pt-4 pb-[var(--document-tail-space)] outline-none [&[hidden]]:hidden max-[760px]:px-4 [&_.markdown-body_a]:text-river-deep${widthClass()}`}
              aria-label={t("common.ticketDocument")}
              ref={(el) => {
                documentElement = el;
              }}
              tabindex="-1"
            >
              <TicketDocumentHeader
                current={props.current}
                draft={draft}
                canImplement={phase().canImplement}
                visibleDisabledReason={headerActions().visibleDisabledReason}
                banner={planningStatus().banner}
                recovery={recovery()}
                specSyncNotice={
                  specUpdatedForBuild() && change() && canEdit() && canDevelop()
                    ? {
                        sending: sendingSpecToAgent(),
                        onSend: () => void sendUpdatedSpecToAgent(),
                        onDismiss: () => setSpecUpdatedForBuild(false),
                      }
                    : undefined
                }
                reviewActions={reviewActions()}
                openReviewThreads={openReviewThreads()}
                runReceipt={s.delivery()?.runReceipt}
                carriedApprovalActive={Boolean(s.delivery()?.carriedApproval)}
                compact={activeTab() !== "spec"}
                onEditTitle={(value) => draft.editField("title", value)}
                onFocusBody={() =>
                  queueMicrotask(() => bodyEditorElement?.isConnected && bodyEditorElement.focus())
                }
                onEditorKeyDown={handleEditorKeyDown}
                onRecoveryAction={runRecovery}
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
                    saving={draft.sync.saving()}
                    discardLabel={t("tickets.saveConflictDiscard")}
                    keepLabel={t("tickets.saveConflictSaveNew")}
                    retryLabel={t("tickets.retrySave")}
                    onDiscard={draft.sync.useServer}
                    onKeep={draft.sync.keepMine}
                    onRetry={() => void draft.sync.flush()}
                  />
                )}
              </Show>
              <div class="ticket-reading-layout mt-2 min-w-0">
                <Show when={activeTab() === "spec"}>
                  <TicketSpecificationSection
                    ticketID={tk().id}
                    draft={draft}
                    canEditSpecification={canEdit()}
                    onRegisterBody={(el) => {
                      bodyEditorElement = el;
                    }}
                    onEditBody={(value) => draft.editField("body", value)}
                    onEditorKeyDown={handleEditorKeyDown}
                  />
                </Show>
                <Show when={hasReviewView() && change() && userID()}>
                  <section
                    id="ticket-review"
                    class="ticket-chapter min-w-0"
                    aria-label={t("tickets.implReviewHeading")}
                    hidden={activeTab() !== "review"}
                  >
                    <h2 class="sr-only">{t("tickets.implReviewHeading")}</h2>
                    <CodeChecksPanel
                      variant="inline"
                      delivery={s.delivery()}
                      criteria={reviewCriteria()}
                      canDevelop={canDevelop()}
                      onOpenSpec={() => setSelectedTab("spec")}
                    />
                    <ReviewPanel
                      review={review}
                      feedbackID={s.inbox.feedbackID()}
                      changeID={change()?.id ?? ""}
                      userID={userID()}
                      canDevelop={canDevelop()}
                      active={active()}
                      stageVisible={activeTab() === "review"}
                      onOpenPreview={
                        canPreview() ? () => void space.openTicketPreview() : undefined
                      }
                      livePreview={
                        previewTarget()?.attemptId
                          ? () => {
                              const target = previewTarget();
                              return target?.attemptId ? (
                                <RuntimePreviewPane
                                  projectID={s.selectedProjectID() ?? ""}
                                  preview={{
                                    id: `qa-stage-preview:${target.id}`,
                                    attemptID: target.attemptId,
                                    appChannel: target.appChannel ?? "app",
                                  }}
                                  active={active() && activeTab() === "review"}
                                  attempts={s.attempts()}
                                  previews={s.appPreviews()}
                                  pending={s.pending()}
                                  userID={userID()}
                                  canDevelop={canDevelop()}
                                  onRetryMainPreview={runtime.retryMainPreview}
                                />
                              ) : null;
                            }
                          : undefined
                      }
                    />
                  </section>
                </Show>
                <Show when={showCodeTab() ? change() : undefined}>
                  {(ch) => (
                    <div hidden={activeTab() !== "code"}>
                      <CodeReviewPanel
                        review={review}
                        changeID={ch().id}
                        headSha={ch().headSha}
                        readOnly={reviewReadOnly()}
                        active={active() && activeTab() === "code"}
                        delivery={s.delivery()}
                        criteria={reviewCriteria()}
                        findings={s.delivery()?.reviewFindings}
                        activeChecksDrawer={activeChecksDrawer()}
                        onToggleChecksDrawer={(tab) =>
                          setChecksDrawer((cur) => (cur === tab ? null : tab))
                        }
                        onOpenReview={() => setSelectedTab("review")}
                      />
                    </div>
                  )}
                </Show>
                <Show when={activeTab() === "activity" ? buildStatus() : undefined}>
                  {(bs) => <TicketBuildStatusCard status={bs()} />}
                </Show>
              </div>
            </article>
          </div>
        </div>
        <Show when={activeChecksDrawer()}>
          {(drawerTab) => (
            <CodeChecksPanel
              variant="drawer"
              tab={drawerTab()}
              delivery={s.delivery()}
              criteria={reviewCriteria()}
              onSelectTab={setChecksDrawer}
              onClose={() => setChecksDrawer(null)}
            />
          )}
        </Show>
      </div>
    </div>
  );
}
