import type { ClarificationActionCode } from "#domain/conversation";
import { ticketBoardStatusCode } from "#domain/interface";
import type { RequirementContent } from "#domain/requirement";
import type { AgentTodoItem } from "../../agents/agent/contracts";
import { type TranslationKey, t } from "../../app/i18n/client";
import type { DeliveryView, TicketDeliverySummary } from "../../coding/delivery/contracts";
import type { ReviewActions } from "../../coding/review/panel";
import { plainFailureMessage } from "../../shared/command-error";
import { forgejoSsoURL } from "../../shared/source-review";
import { requirementContent } from "../projects/contracts";
import type { Ticket } from "./contracts";

export type TicketView = Pick<
  Ticket,
  "id" | "title" | "description" | "state" | "version" | "currentContent"
> &
  Partial<
    Pick<Ticket, "projectId" | "epicId" | "updatedAt" | "trashedAt" | "requirementApprovedAt">
  >;
export type TicketActionId =
  | "restore"
  | "revision"
  | "deliver"
  | "dequeue"
  | "follow-up"
  | "implement"
  | "interview"
  | "preview"
  | "ide";
export type TicketHeaderAction = {
  id: TicketActionId;
  label: string;
  disabled?: boolean;
  title?: string | undefined;
  describedBy?: string | undefined;
  primary?: boolean;
  danger?: boolean;
};
export type TicketPhaseStage =
  | "trashed"
  | "cancelled"
  | "delivered"
  | "delivering"
  | "building"
  | "review"
  | "requirements"
  | "ideas";
export type TicketRecoveryAction = {
  kind: "resume-checks" | "retry-review" | "coding-failed" | "checks-failed" | "changes-requested";
  message: string;
  actionLabel?: string | undefined;
  actionKind?: "resume-checks" | "retry-review" | "ide" | undefined;
  href?: string | undefined;
  secondaryLabel?: string | undefined;
};
export type TicketBanner = {
  message: string;
  actionable: boolean;
  hasActionReasonId: boolean;
};
export type TicketPhaseInput = {
  ticket: TicketView;
  change?: TicketDeliverySummary | undefined;
  delivery?: DeliveryView | undefined;
  hasRequirement: boolean;
  buildInProgress?: boolean | undefined;
  canDevelop: boolean;
  openReviewThreads?: number | undefined;
};
export type TicketActionsInput = {
  ticket: TicketView;
  phase: TicketPhase;
  change?: TicketDeliverySummary | undefined;
  delivery?: DeliveryView | undefined;
  feedbackID?: string | undefined;
  hasChanges?: boolean | undefined;
  pending: boolean;
  planningBusy?: boolean | undefined;
  clarificationAction: {
    code: ClarificationActionCode;
    status: boolean;
    working?: boolean | undefined;
  };
  implementationAvailable: boolean;
  canDevelop: boolean;
  hasPreview?: boolean | undefined;
  openReviewThreads?: number | undefined;
  revisionAction?: ReviewActions["revision"] | undefined;
};

type Key = TranslationKey;
type BuildPhaseId = "workspace" | "code" | "checks" | "review";
const PRIMARY_PRIORITY: readonly TicketActionId[] = [
  "restore",
  "revision",
  "deliver",
  "follow-up",
  "implement",
];
const CLARIFICATION_KEYS: Readonly<Record<ClarificationActionCode, Key>> = {
  ask: "tickets.actionAskAiToClarify",
  further: "tickets.actionClarifyFurtherWithAi",
  continue: "tickets.actionContinueClarification",
  working: "tickets.actionClarificationInProgress",
};
const STAGE_LABELS: Readonly<Partial<Record<TicketPhaseStage, Key>>> = {
  ideas: "common.ideas",
  requirements: "common.specs",
  building: "common.building",
  review: "common.review",
  delivering: "common.published",
  delivered: "common.published",
};
const BUILD_PHASE_KEYS: Record<BuildPhaseId, readonly [Key, Key]> = {
  workspace: ["tickets.buildActivityStartingWorkspace", "tickets.buildActivityPreparingWorkspace"],
  code: ["tickets.buildActivityAddressingReview", "tickets.buildActivityWritingCode"],
  checks: ["tickets.buildActivityPreparingChecks", "tickets.buildActivityRunningChecks"],
  review: ["tickets.buildActivityPreparingReview", "tickets.buildActivityRunningReview"],
};

const hasIn = (v: string | undefined, ...xs: string[]) => Boolean(v && xs.includes(v));
const msgOr = (raw: string | null | undefined, key: Key) =>
  raw ? plainFailureMessage(raw) : t(key);
const firstMatch = <T>(rules: readonly (readonly [boolean, T])[]): T | undefined =>
  rules.find(([ok]) => ok)?.[1];

export type TicketEditLock = "trashed" | "cancelled" | "done" | "publishing" | "review";

export function ticketEditLock(
  tk: TicketView,
  opts?: { changeState?: string | undefined; inReview?: boolean | undefined },
): TicketEditLock | undefined {
  if (tk.trashedAt) return "trashed";
  if (tk.state === "cancelled") return "cancelled";
  if (tk.state === "done" || opts?.changeState === "delivered") return "done";
  if (opts?.changeState === "queued" || opts?.changeState === "delivering") return "publishing";
  if (opts?.inReview) return "review";
  return undefined;
}

export const canEditTicketSpecification = (
  tk: TicketView,
  opts?: { changeState?: string | undefined; inReview?: boolean | undefined },
) => ticketEditLock(tk, opts) === undefined;
export const normalizedRequirement = (c: RequirementContent): RequirementContent => ({
  summary: c.summary.trim(),
  acceptanceCriteria: c.acceptanceCriteria.map((v) => v.trim()).filter(Boolean),
  nonGoals: c.nonGoals.map((v) => v.trim()).filter(Boolean),
});
export const sameRequirement = (a: RequirementContent, b: RequirementContent) => {
  const [na, nb] = [normalizedRequirement(a), normalizedRequirement(b)];
  return (
    na.summary === nb.summary &&
    na.acceptanceCriteria.length === nb.acceptanceCriteria.length &&
    na.nonGoals.length === nb.nonGoals.length &&
    na.acceptanceCriteria.every((v, i) => v === nb.acceptanceCriteria[i]) &&
    na.nonGoals.every((v, i) => v === nb.nonGoals[i])
  );
};
export const isActiveTurnState = (s?: string) => s === "running";
export const effectiveOpenReviewThreads = (live?: number, delivery?: number) => live ?? delivery;
export const resolveTicketStageLabelKey = (stage: TicketPhaseStage) => STAGE_LABELS[stage];

export function isSparseInterviewMode(o: {
  hasRequirement: boolean;
  hasChange: boolean;
  interviewActive: boolean;
  body: string;
}): boolean {
  if (o.hasRequirement || o.hasChange || !o.interviewActive) return false;
  const s = o.body.trim();
  return s.length < 120 && !/^#{1,6}\s/m.test(s) && !/^(?:[-*+]|\d+\.)\s/m.test(s);
}

export const canShowReviewFeedback = (o: {
  change: TicketDeliverySummary | undefined;
  delivery?: DeliveryView | undefined;
  feedbackID?: string | undefined;
  openReviewThreads?: number | undefined;
  hasRevisionThreads?: boolean | undefined;
}): boolean =>
  Boolean(
    o.change &&
      (o.change.headSha ||
        o.feedbackID ||
        o.hasRevisionThreads ||
        (effectiveOpenReviewThreads(o.openReviewThreads, o.delivery?.openReviewThreads) ?? 0) > 0 ||
        o.delivery?.reviewState),
  );

export function selectPrimaryHeaderActionId(
  actions: readonly Pick<TicketHeaderAction, "id">[],
): string | undefined {
  const ids = new Set(actions.map((a) => a.id));
  return PRIMARY_PRIORITY.find((id) => ids.has(id));
}

export function resolveTicketSaveError(o: {
  editorError: string | undefined;
  conflict: boolean;
  saving: boolean;
  hasChanges: boolean;
  title: string;
}) {
  if (!o.editorError) return undefined;
  const kind = o.conflict
    ? ("conflict" as const)
    : o.hasChanges && o.title.trim()
      ? ("retryable" as const)
      : ("error" as const);
  return { kind, message: o.editorError, saving: kind === "error" ? false : o.saving };
}

const resolveCodeTab = (d?: DeliveryView): { readonly alert?: boolean; readonly live?: boolean } =>
  !d
    ? {}
    : (d.reviewFindings ?? []).some((x) => x.severity === "blocking") ||
        d.verificationState === "failed" ||
        hasIn(d.reviewState, "failed", "changes-requested")
      ? { alert: true }
      : hasIn(d.verificationState, "running", "pending") ||
          hasIn(d.reviewState, "running", "pending")
        ? { live: true }
        : {};

export function deriveTicketPhase(o: TicketPhaseInput) {
  const { ticket: tk, change: c, delivery: d } = o;
  const trashed = Boolean(tk.trashedAt);
  const approved = Boolean(tk.requirementApprovedAt);
  const idle = !trashed && !c;
  const busy =
    Boolean(o.buildInProgress) ||
    isActiveTurnState(c?.buildTurnState) ||
    Boolean(c && !c.headSha && c.deliveryState === "building");
  const correction = isActiveTurnState(d?.correctionState);
  const committed = Boolean(
    c?.headSha && !(isActiveTurnState(c.buildTurnState) && c.buildTurnPurpose !== "review"),
  );
  const reviewReady =
    d?.reviewState === "passed" ||
    (d?.reviewState === "incomplete" &&
      !(d.reviewFindings ?? []).some((f) => f.severity === "blocking"));
  const openThreads = effectiveOpenReviewThreads(o.openReviewThreads, d?.openReviewThreads) ?? 0;
  const deliverable = Boolean(
    !trashed &&
      c?.state === "active" &&
      committed &&
      !busy &&
      d?.verificationState === "succeeded" &&
      reviewReady &&
      !openThreads &&
      !d.approvedAt,
  );
  const stage: TicketPhaseStage =
    firstMatch<TicketPhaseStage>([
      [trashed, "trashed"],
      [tk.state === "cancelled" || c?.state === "cancelled", "cancelled"],
      [c?.state === "delivered" || tk.state === "done", "delivered"],
      [c?.state === "delivering" || c?.state === "queued", "delivering"],
      [Boolean(c), busy || correction || !committed ? "building" : "review"],
      [tk.state === "in-progress", "building"],
      [tk.state === "ready" || o.hasRequirement, "requirements"],
    ]) ?? "ideas";
  return {
    stage,
    effectiveStatus: ticketBoardStatusCode({
      ticketState: tk.state,
      changeState: c?.state,
      verificationState: c?.verificationState,
      buildTurnState: o.buildInProgress ? "running" : c?.buildTurnState,
      buildTurnPurpose: c?.buildTurnPurpose,
    }),
    codeTab: resolveCodeTab(d),
    trashed,
    busy,
    correction,
    committed,
    terminal: hasIn(c?.state, "delivered", "delivering", "queued", "cancelled"),
    deliverable,
    canDeliver: deliverable && o.canDevelop,
    canImplement: Boolean(idle && tk.state !== "cancelled" && !approved && o.hasRequirement),
    reqIncomplete: Boolean(idle && tk.state === "ready" && !o.hasRequirement),
    canInterview: idle && tk.state !== "cancelled" && !approved,
  };
}
export type TicketPhase = ReturnType<typeof deriveTicketPhase>;

export function deriveTicketBuildStatus(o: {
  phase: TicketPhase;
  change?: TicketDeliverySummary | undefined;
  delivery?: DeliveryView | undefined;
  canDevelop: boolean;
  buildTodos?: readonly AgentTodoItem[] | undefined;
  buildActivity?: string | undefined;
}) {
  const { phase: f, change: c, delivery: d } = o;
  const ver = d?.verificationState ?? c?.verificationState;
  const rev = d?.reviewState;
  const verPending = hasIn(ver, "pending", "runner-starting");
  const checks = verPending || ver === "running";
  const review =
    hasIn(rev, "pending", "running") || (ver === "succeeded" && !rev && f.committed && !f.busy);
  if (f.trashed || f.terminal || !(f.busy || checks || review || f.correction)) return undefined;
  const activePhase: BuildPhaseId =
    firstMatch<BuildPhaseId>([
      [
        f.correction || (c?.buildTurnPurpose === "review" && isActiveTurnState(c.buildTurnState)),
        "code",
      ],
      [review && !f.busy, "review"],
      [checks && (!f.busy || f.committed), "checks"],
      [
        c?.buildTurnState !== "running" &&
          (!c || c.runtimeState === "starting" || (!c.headSha && c.deliveryState === "building")),
        "workspace",
      ],
    ]) ?? "code";
  const alt = {
    workspace: c?.runtimeState === "starting",
    code: c?.buildTurnPurpose === "review",
    checks: verPending,
    review: rev === "pending",
  }[activePhase];
  return {
    activePhase,
    activityKey: f.correction
      ? ("tickets.buildActivityFixingChecks" as Key)
      : BUILD_PHASE_KEYS[activePhase][alt ? 0 : 1],
    buildActivity: o.buildActivity?.trim() || undefined,
    todos: o.buildTodos?.length ? o.buildTodos : undefined,
    actionRunUrl:
      o.canDevelop && activePhase === "checks" ? forgejoSsoURL(d?.actionRunUrl) : undefined,
    verificationSummary: d?.verificationSummary?.trim() || undefined,
  };
}

export function deriveTicketRecovery(o: {
  phase: TicketPhase;
  change?: TicketDeliverySummary | undefined;
  delivery?: DeliveryView | undefined;
  canDevelop: boolean;
}): TicketRecoveryAction | undefined {
  const { phase: f, change: c, delivery: d } = o;
  if (f.trashed || !c || f.busy) return undefined;
  if (o.canDevelop && d?.checksRetryAttemptId)
    return {
      kind: "resume-checks",
      message: t("tickets.checksEnvFailed"),
      actionLabel: t("tickets.actionRetryChecks"),
      actionKind: "resume-checks",
    };
  const canRetry =
    c.state === "active" || (c.state === "failed" && hasIn(c.runtimeState, "stopped", "failed"));
  const rev = d?.reviewState;
  if (!f.canDeliver && canRetry && hasIn(rev, "incomplete", "failed", "stopped"))
    return {
      kind: "retry-review",
      message: t(
        rev === "incomplete"
          ? "common.autoReviewIncomplete"
          : "tickets.checksAutoReviewInterrupted",
      ),
      actionLabel: t("tickets.actionRetryReview"),
      actionKind: "retry-review",
    };
  if (f.terminal || f.correction) return undefined;
  const ide = o.canDevelop
    ? { actionLabel: t("tickets.actionOpenIDE"), actionKind: "ide" as const }
    : {};
  if (c.state === "failed")
    return {
      kind: "coding-failed",
      message: msgOr(c.failure, "tickets.recoveryBuildFailed"),
      ...ide,
    };
  if (d?.verificationState === "failed") {
    const href = o.canDevelop ? forgejoSsoURL(d.actionRunUrl) : undefined;
    return {
      kind: "checks-failed",
      message: msgOr(d.verificationSummary, "tickets.recoveryChecksFailed"),
      ...(href
        ? { actionLabel: t("common.viewCiLogs"), href, secondaryLabel: ide.actionLabel }
        : ide),
    };
  }
  return !f.canDeliver && rev === "changes-requested"
    ? {
        kind: "changes-requested",
        message: msgOr(d?.reviewSummary, "tickets.recoveryReviewChangesRequested"),
        ...ide,
      }
    : undefined;
}

const resolveImplementReasonKey = (o: TicketActionsInput): Key | undefined =>
  firstMatch<Key>([
    [o.pending, "tickets.actionReasonFinishing"],
    [Boolean(o.planningBusy), "tickets.actionReasonPlanningBusy"],
    [Boolean(o.hasChanges), "tickets.actionReasonSavingReqs"],
    [
      Boolean(o.ticket.currentContent != null && !requirementContent(o.ticket.currentContent)),
      "tickets.actionReasonCompleteReqs",
    ],
    [!o.implementationAvailable, "tickets.actionReasonNoCodingModel"],
  ]);

function revisionHeaderAction(
  pending: boolean,
  rev?: ReviewActions["revision"],
): TicketHeaderAction | undefined {
  if (!rev) return undefined;
  const tip: Key =
    rev.count === 1 ? "common.requestChangesTipOne" : "common.requestChangesTipOther";
  const label: Key = rev.sending ? "common.requestingChangesCount" : "common.requestChangesCount";
  return {
    id: "revision",
    label: t(label, { count: rev.count }),
    disabled: pending || rev.disabled,
    title:
      rev.disabledReason ??
      (rev.disabled && !rev.sending
        ? t("tickets.actionTipRevisionBusy")
        : pending
          ? t("tickets.actionReasonFinishing")
          : t(tip, { count: rev.count })),
  };
}

export function deriveTicketActions(o: TicketActionsInput) {
  const f = o.phase;
  const implReasonKey = resolveImplementReasonKey(o);
  const implReason = implReasonKey ? t(implReasonKey) : undefined;
  const visibleDisabledReason =
    f.canImplement &&
    !hasIn(implReasonKey, "tickets.actionReasonFinishing", "tickets.actionReasonSavingReqs")
      ? implReason
      : undefined;
  const revAction = revisionHeaderAction(o.pending, f.trashed ? undefined : o.revisionAction);
  const live = f.trashed ? undefined : o.change;
  const dirty = Boolean(o.hasChanges);
  const steps = (
    [
      f.canInterview &&
        !o.clarificationAction.status && {
          id: "interview",
          label: t(CLARIFICATION_KEYS[o.clarificationAction.code]),
          title: dirty ? t("tickets.saveBeforeAction") : undefined,
          disabled: dirty || Boolean(o.planningBusy) || o.pending,
        },
      f.trashed && { id: "restore", label: t("common.restore"), disabled: o.pending },
      live &&
        f.canDeliver && { id: "deliver", label: t("tickets.actionDeliver"), disabled: o.pending },
      live &&
        o.canDevelop &&
        (live.state === "queued" || live.state === "delivering") && {
          id: "dequeue",
          label: t("tickets.actionDequeue"),
          disabled: o.pending,
        },
      f.canImplement && {
        id: "implement",
        label: t("tickets.actionImplement"),
        disabled: Boolean(implReason),
        title: implReason,
        describedBy: visibleDisabledReason ? "ticket-action-reason" : undefined,
      },
      live?.state === "delivered" && {
        id: "follow-up",
        label: t("tickets.actionCreateFollowUp"),
        title: o.hasChanges ? t("tickets.saveBeforeAction") : undefined,
        disabled: o.pending || Boolean(o.hasChanges),
      },
      revAction,
    ] as Array<TicketHeaderAction | false | null | undefined>
  ).filter((a): a is TicketHeaderAction => Boolean(a));
  const showFeedback = canShowReviewFeedback({
    change: o.change,
    delivery: o.delivery,
    feedbackID: o.feedbackID,
    openReviewThreads: o.openReviewThreads,
    hasRevisionThreads: Boolean(revAction),
  });
  const utilities: TicketHeaderAction[] = [
    ...(live && o.hasPreview && !showFeedback
      ? [{ id: "preview" as const, label: t("tickets.actionOpenLivePreview") }]
      : []),
    ...(live && o.canDevelop && !f.terminal
      ? [{ id: "ide" as const, label: t("tickets.actionOpenIDE") }]
      : []),
  ];
  const primaryId = selectPrimaryHeaderActionId(steps);
  const primary = primaryId ? steps.find((a) => a.id === primaryId) : undefined;
  return {
    visibleDisabledReason,
    chromePrimaryAction: primary ? { ...primary, primary: true } : undefined,
    secondaryMenuActions: [...steps.filter((a) => a !== primary), ...utilities],
    waitingForDeveloperPublish: Boolean(!o.canDevelop && !revAction && f.deliverable),
  };
}

export const deriveTicketSaveFeedback = (o: {
  saving?: boolean | undefined;
  editorError?: string | undefined;
  editing?: boolean | undefined;
  hasChanges?: boolean | undefined;
  savedDocument?: boolean | undefined;
}) =>
  firstMatch<"saving" | "error" | "dirty" | "saved">([
    [Boolean(o.saving), "saving"],
    [Boolean(o.editorError), "error"],
    [Boolean(o.editing && o.hasChanges), "dirty"],
    [Boolean(o.savedDocument), "saved"],
  ]) ?? ("idle" as const);

export function deriveTicketPlanningStatus(o: {
  phase: TicketPhase;
  description: string;
  hasRequirement: boolean;
  hasChange: boolean;
  planningBusy?: boolean | undefined;
  interviewActive?: boolean | undefined;
  awaitingAnswer?: boolean | undefined;
  clarificationAction: { code: ClarificationActionCode; status: boolean };
  visibleDisabledReason?: string | undefined;
}) {
  const f = o.phase;
  const interviewing = Boolean(o.interviewActive || o.awaitingAnswer);
  const sparse = isSparseInterviewMode({
    hasRequirement: o.hasRequirement,
    hasChange: o.hasChange,
    interviewActive: interviewing,
    body: o.description,
  });
  const banner = f.trashed
    ? undefined
    : firstMatch<TicketBanner>([
        [
          Boolean(f.reqIncomplete && !o.planningBusy && !interviewing),
          {
            message: t("tickets.incompleteRequirementsReason"),
            actionable: true,
            hasActionReasonId: true,
          },
        ],
        [
          Boolean(!o.hasChange && !o.visibleDisabledReason && o.planningBusy && !interviewing),
          {
            message: t("tickets.actionReasonPlanningBusy"),
            actionable: false,
            hasActionReasonId: true,
          },
        ],
      ]);
  return {
    clarificationStatus:
      f.canInterview && o.clarificationAction.status && !sparse
        ? t(CLARIFICATION_KEYS[o.clarificationAction.code])
        : undefined,
    banner,
  };
}

export type BuildStatusView = NonNullable<ReturnType<typeof deriveTicketBuildStatus>>;

export function resolveDefaultTicketTab(o: {
  hasReviewView: boolean;
  buildStatus: Pick<BuildStatusView, "activePhase"> | undefined;
}): "review" | "activity" | "spec" {
  if (o.buildStatus && o.buildStatus.activePhase !== "review") return "activity";
  if (o.hasReviewView) return "review";
  return o.buildStatus ? "activity" : "spec";
}
