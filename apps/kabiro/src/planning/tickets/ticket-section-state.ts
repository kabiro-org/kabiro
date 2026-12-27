import { z } from "zod";
import type { ClarificationActionCode } from "#domain/conversation";
import { type TicketBoardInput, ticketBoardStatusCode } from "#domain/interface";
import {
  type RequirementContent,
  type TechnicalDesignContent,
  technicalDesignContentInput,
} from "#domain/requirement";
import type { AgentTodoItem } from "../../agents/agent/contracts";
import { technicalDesignProblem } from "../../agents/conversations/client";
import { type TranslationKey, t } from "../../app/i18n/client";
import type { DeliveryView, TicketDeliverySummary } from "../../coding/delivery/contracts";
import type { ReviewActions } from "../../coding/review/panel";
import { plainFailureMessage } from "../../shared/command-error";
import { forgejoSsoURL } from "../../shared/source-review";
import { requirementContent } from "../projects/contracts";

export type TicketView = {
  id: string;
  projectId?: string | undefined;
  title: string;
  description: string;
  currentContent?: string | null | undefined;
  state: TicketBoardInput["ticketState"];
  version: number;
  epicId?: string | null | undefined;
  convertedToEpicId?: string | null | undefined;
  updatedAt?: string | undefined;
  trashedAt?: string | number | null | undefined;
  requirementApprovedAt?: string | number | null | undefined;
};
export type TicketActionId =
  | "restore"
  | "revision"
  | "deliver"
  | "follow-up"
  | "implement"
  | "interview"
  | "technical-planning"
  | "epic"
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
  | "converted"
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
export type DeriveTicketModelInput = {
  ticket: TicketView;
  change?: TicketDeliverySummary | undefined;
  delivery?: DeliveryView | undefined;
  feedbackID?: string | undefined;
  hasRequirement: boolean;
  technicalDesignPresent?: boolean | undefined;
  technicalPlanningRunning?: boolean | undefined;
  technicalDirty?: boolean | undefined;
  editing?: boolean | undefined;
  hasChanges?: boolean | undefined;
  saving?: boolean | undefined;
  editorError?: string | undefined;
  savedDocument?: boolean | undefined;
  pending: boolean;
  planningBusy?: boolean | undefined;
  buildInProgress?: boolean | undefined;
  buildTodos?: readonly AgentTodoItem[] | undefined;
  buildActivity?: string | undefined;
  interviewActive?: boolean | undefined;
  awaitingAnswer?: boolean | undefined;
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

export const canEditTicketSpecification = (tk: TicketView) =>
  !tk.trashedAt && !tk.convertedToEpicId && tk.state !== "cancelled" && !tk.requirementApprovedAt;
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
export const isActiveTurnState = (s?: string) => hasIn(s, "pending", "dispatching", "running");
export const effectiveOpenReviewThreads = (live?: number, delivery?: number) => live ?? delivery;
export const resolveTicketStageLabelKey = (stage: TicketPhaseStage) => STAGE_LABELS[stage];

export const technicalDraftInput = technicalDesignContentInput.extend({
  context: z.string().max(12_000),
  proposedChanges: z.string().max(12_000),
  validation: z
    .array(
      z.strictObject({ criterion: z.number().int().min(1).max(100), check: z.string().max(2_000) }),
    )
    .max(100),
});

export function validateTechnicalDesignForSave(
  draft: TechnicalDesignContent,
): { ok: true; data: TechnicalDesignContent } | { ok: false; error: string } {
  const clean = (xs: readonly string[]) => xs.map((l) => l.trim()).filter(Boolean);
  const res = technicalDesignContentInput.safeParse({
    ...draft,
    decisions: clean(draft.decisions),
    assumptions: clean(draft.assumptions),
    risks: clean(draft.risks),
  });
  return res.success
    ? { ok: true, data: res.data }
    : {
        ok: false,
        error: res.error.issues[0]
          ? technicalDesignProblem(res.error.issues[0])
          : "Complete the technical design before saving.",
      };
}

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
  return PRIMARY_PRIORITY.find((id) => ids.has(id)) ?? (ids.has("epic") ? "epic" : undefined);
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

type PhaseFlags = ReturnType<typeof computePhaseFlags>;

function computePhaseFlags(o: DeriveTicketModelInput) {
  const { ticket: tk, change: c, delivery: d } = o;
  const trashed = Boolean(tk.trashedAt);
  const approved = Boolean(tk.requirementApprovedAt);
  const idle = !trashed && !tk.convertedToEpicId && !c;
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
      [Boolean(tk.convertedToEpicId), "converted"],
      [tk.state === "cancelled" || c?.state === "cancelled", "cancelled"],
      [c?.state === "delivered" || tk.state === "done", "delivered"],
      [c?.state === "delivering", "delivering"],
      [Boolean(c), busy || correction || !committed ? "building" : "review"],
      [tk.state === "in-progress", "building"],
      [tk.state === "ready" || o.hasRequirement, "requirements"],
    ]) ?? "ideas";
  return {
    stage,
    trashed,
    busy,
    correction,
    committed,
    terminal: hasIn(c?.state, "delivered", "delivering", "cancelled"),
    deliverable,
    canDeliver: deliverable && o.canDevelop,
    canImplement: Boolean(idle && tk.state !== "cancelled" && !approved && o.hasRequirement),
    reqIncomplete: Boolean(idle && tk.state === "ready" && !o.hasRequirement),
    canInterview: idle && tk.state !== "cancelled" && !approved,
  };
}

function resolveBuildStatus(o: DeriveTicketModelInput, f: PhaseFlags) {
  const { change: c, delivery: d } = o;
  const ver = d?.verificationState ?? c?.verificationState;
  const rev = d?.reviewState;
  const verPending = hasIn(ver, "pending", "runner-starting");
  const checks = verPending || ver === "running";
  const review =
    hasIn(rev, "pending", "running") || (ver === "succeeded" && !rev && f.committed && !f.busy);
  if (
    f.trashed ||
    f.terminal ||
    !(
      f.busy ||
      checks ||
      review ||
      f.correction ||
      hasIn(c?.state, "starting", "working", "verifying")
    )
  )
    return undefined;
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

function resolveRecovery(
  o: DeriveTicketModelInput,
  f: PhaseFlags,
): TicketRecoveryAction | undefined {
  const { change: c, delivery: d } = o;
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

const resolveImplementReasonKey = (o: DeriveTicketModelInput): Key | undefined =>
  firstMatch<Key>([
    [o.pending, "tickets.actionReasonFinishing"],
    [Boolean(o.planningBusy), "tickets.actionReasonPlanningBusy"],
    [Boolean(o.technicalDirty), "tickets.actionReasonTechnicalDirty"],
    [Boolean(o.technicalDesignPresent && !o.canDevelop), "tickets.actionReasonTechnicalDevReview"],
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

function resolveHeaderActions(
  o: DeriveTicketModelInput,
  f: PhaseFlags,
  implReason?: string,
  visibleReason?: string,
) {
  const revAction = revisionHeaderAction(o.pending, f.trashed ? undefined : o.revisionAction);
  const live = f.trashed ? undefined : o.change;
  const dirty = Boolean(o.hasChanges || o.technicalDirty);
  const steps = (
    [
      f.canInterview &&
        !o.clarificationAction.status && {
          id: "interview",
          label: t(CLARIFICATION_KEYS[o.clarificationAction.code]),
          title: dirty ? t("tickets.saveBeforeAction") : undefined,
          disabled: dirty || Boolean(o.planningBusy) || o.pending,
        },
      o.ticket.convertedToEpicId && { id: "epic", label: t("tickets.actionOpenEpic") },
      f.trashed && { id: "restore", label: t("common.restore"), disabled: o.pending },
      live &&
        f.canDeliver && { id: "deliver", label: t("tickets.actionDeliver"), disabled: o.pending },
      f.canImplement && {
        id: "implement",
        label: t("tickets.actionImplement"),
        disabled: Boolean(implReason),
        title: implReason,
        describedBy: visibleReason ? "ticket-action-reason" : undefined,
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
    chromePrimaryAction: primary ? { ...primary, primary: true } : undefined,
    secondaryMenuActions: [...steps.filter((a) => a !== primary), ...utilities],
    waitingForDeveloperPublish: Boolean(!o.canDevelop && !revAction && f.deliverable),
  };
}

function resolveStatusIndicators(o: DeriveTicketModelInput, f: PhaseFlags, visibleReason?: string) {
  const interviewing = Boolean(o.interviewActive || o.awaitingAnswer);
  const sparse = isSparseInterviewMode({
    hasRequirement: o.hasRequirement,
    hasChange: Boolean(o.change),
    interviewActive: interviewing,
    body: o.ticket.description,
  });
  const buildStatus = resolveBuildStatus(o, f);
  const banner =
    f.trashed || o.ticket.convertedToEpicId
      ? undefined
      : firstMatch<{ message: string; actionable: boolean; hasActionReasonId: boolean }>([
          [
            Boolean(o.technicalDirty),
            {
              message: t("tickets.bannerTechnicalDirty"),
              actionable: true,
              hasActionReasonId: true,
            },
          ],
          [
            Boolean(f.reqIncomplete && !o.planningBusy && !interviewing),
            {
              message: t("tickets.incompleteRequirementsReason"),
              actionable: true,
              hasActionReasonId: true,
            },
          ],
          [
            Boolean(!o.change && !visibleReason && o.planningBusy && !interviewing),
            {
              message: t("tickets.actionReasonPlanningBusy"),
              actionable: false,
              hasActionReasonId: true,
            },
          ],
        ]);
  const technicalBadge =
    o.change || o.ticket.state !== "ready" || !o.hasRequirement
      ? undefined
      : firstMatch<{ labelKey: Key; live: boolean }>([
          [Boolean(o.technicalDirty), { labelKey: "tickets.badgeEditingDesign", live: false }],
          [
            Boolean(o.technicalPlanningRunning),
            { labelKey: "tickets.badgeTechPlanningInProgress", live: true },
          ],
          [
            Boolean(o.technicalDesignPresent && !o.canDevelop),
            { labelKey: "tickets.badgeDevReviewRequired", live: false },
          ],
        ]);
  return {
    saveFeedback:
      firstMatch<"saving" | "error" | "dirty" | "saved">([
        [Boolean(o.saving), "saving"],
        [Boolean(o.editorError), "error"],
        [Boolean(o.editing && o.hasChanges), "dirty"],
        [Boolean(o.savedDocument), "saved"],
      ]) ?? ("idle" as const),
    technicalBadge,
    clarificationStatus:
      f.canInterview && o.clarificationAction.status && !o.technicalPlanningRunning && !sparse
        ? t(CLARIFICATION_KEYS[o.clarificationAction.code])
        : undefined,
    banner,
    buildStatus,
    recovery: buildStatus ? undefined : resolveRecovery(o, f),
  };
}

export function deriveTicketModel(o: DeriveTicketModelInput) {
  const f = computePhaseFlags(o);
  const implReasonKey = resolveImplementReasonKey(o);
  const implReason = implReasonKey ? t(implReasonKey) : undefined;
  const visibleDisabledReason =
    f.canImplement &&
    !hasIn(implReasonKey, "tickets.actionReasonFinishing", "tickets.actionReasonSavingReqs")
      ? implReason
      : undefined;
  const d = o.delivery;
  const codeTab: { readonly alert?: boolean; readonly live?: boolean } = !d
    ? {}
    : (d.reviewFindings ?? []).some((x) => x.severity === "blocking") ||
        d.verificationState === "failed" ||
        hasIn(d.reviewState, "failed", "changes-requested")
      ? { alert: true }
      : hasIn(d.verificationState, "running", "pending") ||
          hasIn(d.reviewState, "running", "pending")
        ? { live: true }
        : {};
  return {
    stage: f.stage,
    effectiveStatus: ticketBoardStatusCode({
      ticketState: o.ticket.state,
      changeState: o.change?.state,
      verificationState: o.change?.verificationState,
      buildTurnState: o.buildInProgress ? "running" : o.change?.buildTurnState,
      buildTurnPurpose: o.change?.buildTurnPurpose,
    }),
    canDeliver: f.canDeliver,
    canImplement: f.canImplement,
    visibleDisabledReason,
    ...resolveHeaderActions(o, f, implReason, visibleDisabledReason),
    codeTab,
    status: resolveStatusIndicators(o, f, visibleDisabledReason),
  };
}

export type BuildStatusView = NonNullable<ReturnType<typeof resolveBuildStatus>>;
export type TicketModel = ReturnType<typeof deriveTicketModel>;
