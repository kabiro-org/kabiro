import { z } from "zod";
import type { ClarificationActionCode } from "#domain/conversation";
import { ticketBoardStatusCode } from "#domain/interface";
import { type TechnicalDesignContent, technicalDesignContentInput } from "#domain/requirement";
import type { AgentTodoItem } from "../../agents/agent/contracts";
import { technicalDesignProblem } from "../../agents/conversations/client";
import { type TranslationKey, t } from "../../app/i18n/client";
import type { ReviewActions } from "../../coding/review/panel";
import { plainFailureMessage } from "../../shared/command-error";
import { forgejoSsoURL } from "../../shared/source-review";
import { requirementContent } from "../projects/contracts";
import type { RequirementProposal, TechnicalDesignRevision } from "./contracts";
import type {
  TicketDocumentRevisionView,
  TicketView,
  TicketWorkspaceProps,
} from "./ticket-workspace-types";

export type TicketHeaderAction = {
  id: string;
  label: string;
  disabled?: boolean;
  title?: string | undefined;
  describedBy?: string | undefined;
  primary?: boolean;
  persistent?: boolean;
  danger?: boolean;
  run(): void;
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
type BuildPhaseId = "workspace" | "code" | "checks" | "review";
export type BuildStatusView = {
  activePhase: BuildPhaseId;
  activityKey: TranslationKey;
  buildActivity: string | undefined;
  todos: readonly AgentTodoItem[] | undefined;
  actionRunUrl?: string | undefined;
  verificationSummary: string | undefined;
};
export type TicketRecoveryAction = {
  kind: "resume-checks" | "retry-review" | "coding-failed" | "checks-failed" | "changes-requested";
  message: string;
  actionLabel?: string | undefined;
  run?: (() => void) | undefined;
  href?: string | undefined;
  secondaryLabel?: string | undefined;
  secondaryRun?: (() => void) | undefined;
};
export type DeriveTicketModelInput = {
  workspace: TicketWorkspaceProps;
  proposal: RequirementProposal | undefined;
  currentDocument: TicketDocumentRevisionView | undefined;
  editing: boolean;
  hasChanges: boolean;
  saving: boolean;
  editorError: string | undefined;
  savedDocument: boolean;
  technical: TechnicalDesignRevision | undefined;
  technicalDirty: boolean;
  openReviewThreads: number | undefined;
  reviewActions: ReviewActions | undefined;
  onConfirmProposal: () => Promise<void>;
};

type WS = TicketWorkspaceProps;
type Input = DeriveTicketModelInput;
type Act = TicketHeaderAction;
type Rec = TicketRecoveryAction;
type Key = TranslationKey;

const PRIMARY_PRIORITY = ["restore", "confirm", "revision", "deliver", "follow-up", "implement"];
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
const compact = <T>(xs: readonly (T | false | "" | null | undefined)[]): T[] =>
  xs.filter((x): x is T => Boolean(x));
const act = (id: string, key: Key, run: () => void, opt?: Partial<Act>): Act => ({
  id,
  label: t(key),
  run,
  ...opt,
});
const rec = (kind: Rec["kind"], message: string, opt?: Partial<Rec>): Rec => ({
  kind,
  message,
  ...opt,
});

export const isActiveTurnState = (s?: string) => hasIn(s, "pending", "dispatching", "running");
export const effectiveOpenReviewThreads = (live?: number, delivery?: number) => live ?? delivery;
export const technicalDesignStale = (
  tech: Pick<TechnicalDesignRevision, "requirementRevisionId"> | undefined,
  latestId?: string,
) => Boolean(tech && tech.requirementRevisionId !== latestId);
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
  state: { kind: "editing"; baseID: string; draft: TechnicalDesignContent; error?: string },
  currentRevisionID: string,
): { ok: true; data: TechnicalDesignContent } | { ok: false; error: string } {
  const clean = (xs: readonly string[]) => xs.map((l) => l.trim()).filter(Boolean);
  const { draft: d } = state;
  const res = technicalDesignContentInput.safeParse({
    ...d,
    decisions: clean(d.decisions),
    assumptions: clean(d.assumptions),
    risks: clean(d.risks),
  });
  if (!res.success) {
    const [issue] = res.error.issues;
    return {
      ok: false,
      error: issue ? technicalDesignProblem(issue) : "Complete the technical design before saving.",
    };
  }
  return state.baseID !== currentRevisionID
    ? { ok: false, error: "The technical design changed elsewhere. Your draft is retained." }
    : { ok: true, data: res.data };
}

export function documentChangedSinceImplementation(
  cur: Pick<TicketView, "title" | "description" | "currentContent" | "updatedAt">,
  impl?: {
    title?: string | undefined;
    description?: string | undefined;
    canonicalContent: string;
    approvedAt?: string | null | undefined;
  },
) {
  const at = Date.parse(impl?.approvedAt ?? "");
  if (!impl || Number.isNaN(at) || !(Date.parse(cur.updatedAt ?? "") > at)) return false;
  return (
    (Boolean(impl.title) && (cur.title !== impl.title || cur.description !== impl.description)) ||
    (cur.currentContent != null && cur.currentContent !== impl.canonicalContent)
  );
}

export function isSparseInterviewMode(o: {
  hasRevision: boolean;
  hasProposal: boolean;
  hasChange: boolean;
  interviewActive: boolean;
  body: string;
}): boolean {
  if (o.hasRevision || o.hasProposal || o.hasChange || !o.interviewActive) return false;
  const s = o.body.trim();
  return s.length < 120 && !/^#{1,6}\s/m.test(s) && !/^(?:[-*+]|\d+\.)\s/m.test(s);
}

export const canShowReviewFeedback = (o: {
  change: WS["change"];
  delivery?: WS["delivery"];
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
  actions: readonly Pick<Act, "id">[],
  ctx: { ticketState: TicketView["state"]; continueTechnical: boolean },
): string | undefined {
  const ids = new Set(actions.map((a) => a.id));
  const hit = PRIMARY_PRIORITY.find((id) => ids.has(id));
  if (hit) return hit;
  if (ids.has("interview") && (ctx.continueTechnical || hasIn(ctx.ticketState, "inbox", "backlog")))
    return "interview";
  return ids.has("epic") ? "epic" : undefined;
}

export function resolveTicketSaveError(o: {
  editorError: string | undefined;
  conflict: boolean;
  saving: boolean;
  hasChanges: boolean;
  hasProposal: boolean;
  title: string;
}): { kind: "conflict" | "retryable" | "error"; message: string; saving: boolean } | undefined {
  if (!o.editorError) return undefined;
  const kind = o.conflict
    ? "conflict"
    : o.hasChanges && !o.hasProposal && o.title.trim()
      ? "retryable"
      : "error";
  return { kind, message: o.editorError, saving: kind === "error" ? false : o.saving };
}

function resolveStage(ws: WS, hasProp: boolean, building: boolean): TicketPhaseStage {
  const tk = ws.current.ticket;
  const c = ws.change;
  if (tk.trashedAt) return "trashed";
  if (tk.convertedToEpicId) return "converted";
  if (tk.state === "cancelled" || c?.state === "cancelled") return "cancelled";
  if (c?.state === "delivered" || tk.state === "done") return "delivered";
  if (c?.state === "delivering") return "delivering";
  if (c) return building ? "building" : "review";
  if (tk.state === "in-progress") return "building";
  return tk.state === "ready" || ws.latestRevision || hasProp ? "requirements" : "ideas";
}

function computePhase(ws: WS, hasProp: boolean, liveThreads?: number) {
  const { change: c, delivery: d } = ws;
  const tk = ws.current.ticket;
  const trashed = Boolean(tk.trashedAt);
  const idle = !trashed && !tk.convertedToEpicId && !c && !hasProp;
  const readyIdle = idle && tk.state === "ready";
  const busy =
    Boolean(ws.buildInProgress) ||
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
  const openThreads = effectiveOpenReviewThreads(liveThreads, d?.openReviewThreads) ?? 0;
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
  return {
    stage: resolveStage(ws, hasProp, busy || correction || !committed),
    trashed,
    committed,
    terminal: hasIn(c?.state, "delivered", "delivering", "cancelled", "cancelling"),
    busy,
    correction,
    deliverable,
    canDeliver: deliverable && ws.canDevelop,
    canImplement: Boolean(readyIdle && ws.latestRevision),
    reqIncomplete: Boolean(readyIdle && !ws.latestRevision),
    canInterview: idle && tk.state !== "cancelled" && !ws.latestRevision?.approvedAt,
  };
}
type Phase = ReturnType<typeof computePhase>;

function buildPhase(c: WS["change"], p: Phase, checks: boolean, review: boolean): BuildPhaseId {
  if (p.correction || (c?.buildTurnPurpose === "review" && isActiveTurnState(c.buildTurnState)))
    return "code";
  if (review && !p.busy) return "review";
  if (checks && (!p.busy || p.committed)) return "checks";
  const starting =
    c?.buildTurnState !== "running" &&
    (!c || c.runtimeState === "starting" || (!c.headSha && c.deliveryState === "building"));
  return starting ? "workspace" : "code";
}

function resolveBuildStatus(ws: WS, p: Phase): BuildStatusView | undefined {
  const { change: c, delivery: d } = ws;
  const ver = d?.verificationState ?? c?.verificationState;
  const rev = d?.reviewState;
  const verPending = hasIn(ver, "pending", "runner-starting");
  const checks = verPending || ver === "running";
  const review =
    hasIn(rev, "pending", "running") || (ver === "succeeded" && !rev && p.committed && !p.busy);
  const active =
    p.busy ||
    checks ||
    review ||
    p.correction ||
    hasIn(c?.state, "starting", "working", "verifying");
  if (p.trashed || p.terminal || !active) return undefined;
  const activePhase = buildPhase(c, p, checks, review);
  const alt = {
    workspace: c?.runtimeState === "starting",
    code: c?.buildTurnPurpose === "review",
    checks: verPending,
    review: rev === "pending",
  }[activePhase];
  return {
    activePhase,
    activityKey: p.correction
      ? "tickets.buildActivityFixingChecks"
      : BUILD_PHASE_KEYS[activePhase][alt ? 0 : 1],
    buildActivity: ws.buildActivity?.trim() || undefined,
    todos: ws.buildTodos?.length ? ws.buildTodos : undefined,
    actionRunUrl:
      ws.canDevelop && activePhase === "checks" ? forgejoSsoURL(d?.actionRunUrl) : undefined,
    verificationSummary: d?.verificationSummary?.trim() || undefined,
  };
}

function resolveRecovery(ws: WS, p: Phase): Rec | undefined {
  const { change: c, delivery: d } = ws;
  if (p.trashed || !c || p.busy) return undefined;
  const btn = (key: Key, run: () => void) => ({ actionLabel: t(key), run });
  if (ws.canDevelop && ws.onResumeChecks && d?.checksRetryAttemptId)
    return rec(
      "resume-checks",
      t("tickets.checksEnvFailed"),
      btn("tickets.actionRetryChecks", () => ws.onResumeChecks?.(c.id)),
    );
  const canRetry =
    c.state === "active" || (c.state === "failed" && hasIn(c.runtimeState, "stopped", "failed"));
  const revState = d?.reviewState;
  if (
    !p.canDeliver &&
    ws.onRetryReview &&
    canRetry &&
    hasIn(revState, "incomplete", "failed", "stopped")
  ) {
    const msg: Key =
      revState === "incomplete"
        ? "common.autoReviewIncomplete"
        : "tickets.checksAutoReviewInterrupted";
    return rec(
      "retry-review",
      t(msg),
      btn("tickets.actionRetryReview", () => ws.onRetryReview?.(c.id)),
    );
  }
  if (p.terminal || p.correction) return undefined;
  const ide: Partial<Rec> =
    ws.canDevelop && ws.onOpenIDE ? btn("tickets.actionOpenIDE", ws.onOpenIDE) : {};
  if (c.state === "failed")
    return rec("coding-failed", msgOr(c.failure, "tickets.recoveryBuildFailed"), ide);
  if (d?.verificationState === "failed") {
    const href = ws.canDevelop ? forgejoSsoURL(d.actionRunUrl) : undefined;
    const opt = href
      ? {
          actionLabel: t("common.viewCiLogs"),
          href,
          secondaryLabel: ide.actionLabel,
          secondaryRun: ide.run,
        }
      : ide;
    return rec("checks-failed", msgOr(d.verificationSummary, "tickets.recoveryChecksFailed"), opt);
  }
  return !p.canDeliver && revState === "changes-requested"
    ? rec(
        "changes-requested",
        msgOr(d?.reviewSummary, "tickets.recoveryReviewChangesRequested"),
        ide,
      )
    : undefined;
}

function revisionAction(ws: WS, rev?: NonNullable<ReviewActions["revision"]>): Act | undefined {
  if (!rev) return undefined;
  const { count, disabled, sending, request } = rev;
  const tip: Key = count === 1 ? "common.requestChangesTipOne" : "common.requestChangesTipOther";
  const key: Key = sending ? "common.requestingChangesCount" : "common.requestChangesCount";
  const title =
    rev.disabledReason ??
    (disabled && !sending
      ? t("tickets.actionTipRevisionBusy")
      : ws.pending
        ? t("tickets.actionReasonFinishing")
        : t(tip, { count }));
  return {
    id: "revision",
    label: t(key, { count }),
    disabled: Boolean(ws.pending) || disabled,
    title,
    run: request,
  };
}

function interviewAction(o: Input, p: Phase, continueTech?: () => void) {
  const ws = o.workspace;
  if (!p.canInterview || ws.clarificationAction.status) return undefined;
  const dirty = o.hasChanges || o.technicalDirty;
  const full = ws.canDevelop ? ws.onFullPlanning : undefined;
  const tip: Key | undefined = dirty
    ? "tickets.saveBeforeAction"
    : continueTech
      ? "tickets.actionTipContinueTechnical"
      : full
        ? "tickets.actionTipClarifyAndDesign"
        : undefined;
  const key = continueTech
    ? "tickets.actionContinueTechnicalPlanning"
    : CLARIFICATION_KEYS[ws.clarificationAction.code];
  return act("interview", key, continueTech ?? full ?? ws.onInterview, {
    title: tip ? t(tip) : undefined,
    disabled: dirty || ws.planningBusy || ws.pending,
  });
}

function confirmAction(o: Input) {
  const prop = o.proposal;
  if (!prop) return undefined;
  const stale = prop.base.version !== o.workspace.current.ticket.version;
  const full = Boolean(prop.fullPlanning);
  const label: Key = full ? "tickets.actionConfirmProductSpec" : "tickets.actionConfirmAnswers";
  const tip: Key = stale
    ? "tickets.proposalStaleNotice"
    : full
      ? "tickets.actionTipConfirmProductSpec"
      : "tickets.actionTipConfirmAnswers";
  return act("confirm", label, () => void o.onConfirmProposal(), {
    title: t(tip),
    disabled: o.workspace.pending || o.saving || stale,
  });
}

function buildActions(o: Input, p: Phase, implReason?: string, visibleDisabledReason?: string) {
  const ws = o.workspace;
  const { latestRevision: rev } = ws;
  const tk = ws.current.ticket;
  const live = p.trashed ? undefined : ws.change;
  const continueTech =
    ws.canDevelop && ws.current.technicalPlanningPending ? ws.onTechnicalPlanning : undefined;
  const revAction = revisionAction(ws, p.trashed ? undefined : o.reviewActions?.revision);
  const showFeedback = canShowReviewFeedback({
    change: ws.change,
    delivery: ws.delivery,
    feedbackID: ws.feedbackID,
    openReviewThreads: o.openReviewThreads,
    hasRevisionThreads: Boolean(revAction),
  });
  const utilities = compact<Act>([
    live &&
      ws.onOpenPreview &&
      !showFeedback &&
      act("preview", "tickets.actionOpenLivePreview", ws.onOpenPreview, { persistent: true }),
    live &&
      ws.canDevelop &&
      !p.terminal &&
      act("ide", "tickets.actionOpenIDE", ws.onOpenIDE, { persistent: true }),
  ]);
  const epicId = tk.convertedToEpicId;
  const steps = compact<Act>([
    interviewAction(o, p, continueTech),
    epicId && act("epic", "tickets.actionOpenEpic", () => ws.onOpenEpic(epicId)),
    p.trashed && act("restore", "common.restore", ws.onRestore, { disabled: ws.pending }),
    confirmAction(o),
    live &&
      p.canDeliver &&
      act("deliver", "tickets.actionDeliver", () => ws.onApproveDelivery(live.id), {
        disabled: ws.pending,
      }),
    p.canImplement &&
      rev &&
      act("implement", "tickets.actionImplement", () => ws.onImplement(rev.id), {
        disabled: Boolean(implReason),
        title: implReason,
        describedBy: visibleDisabledReason ? "ticket-action-reason" : undefined,
      }),
    live?.state === "delivered" &&
      act("follow-up", "tickets.actionCreateFollowUp", ws.onFollowUp, {
        title: o.hasChanges ? t("tickets.saveBeforeAction") : undefined,
        disabled: ws.pending || o.hasChanges,
      }),
    revAction,
  ]);
  const primaryId = selectPrimaryHeaderActionId(steps, {
    ticketState: tk.state,
    continueTechnical: Boolean(continueTech),
  });
  const primary = steps.find((a) => a.id === primaryId) ?? steps[0];
  return {
    chromePrimaryAction:
      primary && primary.id === primaryId ? { ...primary, primary: true } : primary,
    secondaryMenuActions: [...steps.filter((a) => a !== primary), ...utilities],
    waitingForDeveloperPublish: Boolean(!ws.canDevelop && !revAction && p.deliverable),
  };
}

function resolveStatusBanner(o: Input, p: Phase, interviewing: boolean, reason?: string) {
  const ws = o.workspace;
  if (p.trashed || ws.current.ticket.convertedToEpicId) return undefined;
  const noCh = !ws.change && !reason;
  const mk = (key: Key, actionable: boolean, hasActionReasonId = true) => ({
    message: t(key),
    actionable,
    hasActionReasonId,
  });
  if (o.technicalDirty) return mk("tickets.bannerTechnicalDirty", true);
  if (o.proposal && !ws.planningBusy)
    return mk("tickets.bannerProposalReview", true, p.reqIncomplete);
  if (p.reqIncomplete && !ws.planningBusy && !interviewing)
    return mk("tickets.incompleteRequirementsReason", true);
  if (noCh && ws.planningBusy && !interviewing)
    return mk("tickets.actionReasonPlanningBusy", false);
  if (noCh && ws.current.technicalPlanningPending && p.reqIncomplete)
    return mk("tickets.bannerTechPlanningUnfinished", false);
  return undefined;
}

function resolveTechnicalBadge(o: Input, live: boolean) {
  const ws = o.workspace;
  if (ws.change || o.proposal || ws.current.ticket.state !== "ready" || !ws.latestRevision)
    return undefined;
  const mk = (labelKey: Key, isLive = false) => ({ labelKey, live: isLive });
  if (o.technicalDirty) return mk("tickets.badgeEditingDesign");
  if (ws.current.technicalPlanningPending)
    return mk(live ? "tickets.badgeTechPlanningInProgress" : "tickets.badgeDesignPending", live);
  if (technicalDesignStale(o.technical, ws.latestRevision.id))
    return mk("tickets.badgeDesignStale");
  return ws.current.technicalDesignPresent && !ws.canDevelop
    ? mk("tickets.badgeDevReviewRequired")
    : undefined;
}

function resolveSaveFeedback(o: Input) {
  if (o.saving) return "saving" as const;
  if (o.editorError) return "error" as const;
  if (o.editing && o.hasChanges)
    return o.proposal ? ("proposal-private" as const) : ("dirty" as const);
  return o.savedDocument ? ("saved" as const) : ("idle" as const);
}

function resolveStatus(o: Input, p: Phase, reason?: string) {
  const ws = o.workspace;
  const hasProposal = Boolean(o.proposal);
  const planningActive = Boolean(
    !ws.change &&
      !hasProposal &&
      ws.current.technicalPlanningPending &&
      (ws.planningBusy || (ws.clarificationAction.status && ws.clarificationAction.working)),
  );
  const interviewing = Boolean(ws.interviewActive || ws.awaitingAnswer);
  const sparse = isSparseInterviewMode({
    hasRevision: Boolean(ws.latestRevision),
    hasProposal,
    hasChange: Boolean(ws.change),
    interviewActive: interviewing,
    body: ws.current.ticket.description,
  });
  const buildStatus = resolveBuildStatus(ws, p);
  return {
    saveFeedback: resolveSaveFeedback(o),
    technicalBadge: resolveTechnicalBadge(o, planningActive),
    clarificationStatus:
      p.canInterview && ws.clarificationAction.status && !planningActive && !sparse
        ? t(CLARIFICATION_KEYS[ws.clarificationAction.code])
        : undefined,
    banner: resolveStatusBanner(o, p, interviewing, reason),
    buildStatus,
    recovery: buildStatus ? undefined : resolveRecovery(ws, p),
  };
}

function resolveImplementReasonKey(o: Input): Key | undefined {
  const ws = o.workspace;
  const raw = ws.current.ticket.currentContent;
  const revId = ws.latestRevision?.id;
  if (ws.pending) return "tickets.actionReasonFinishing";
  if (ws.planningBusy) return "tickets.actionReasonPlanningBusy";
  if (o.technicalDirty) return "tickets.actionReasonTechnicalDirty";
  if (ws.current.technicalDesignPresent && !ws.canDevelop)
    return "tickets.actionReasonTechnicalDevReview";
  if (technicalDesignStale(o.technical, revId)) return "tickets.actionReasonTechnicalStale";
  if (o.hasChanges) return "tickets.actionReasonSavingReqs";
  if (
    (raw != null && !requirementContent({ canonicalContent: raw })) ||
    (o.currentDocument && o.currentDocument.requirementRevisionId !== revId)
  )
    return "tickets.actionReasonCompleteReqs";
  return ws.implementationAvailable ? undefined : "tickets.actionReasonNoCodingModel";
}

function resolveCodeTab(d: WS["delivery"]): { readonly alert?: boolean; readonly live?: boolean } {
  if (!d) return {};
  if (
    (d.reviewFindings ?? []).some((f) => f.severity === "blocking") ||
    d.verificationState === "failed" ||
    hasIn(d.reviewState, "failed", "changes-requested")
  )
    return { alert: true };
  return hasIn(d.verificationState, "running", "pending") ||
    hasIn(d.reviewState, "running", "pending")
    ? { live: true }
    : {};
}

export function deriveTicketModel(o: Input) {
  const ws = o.workspace;
  const p = computePhase(ws, Boolean(o.proposal), o.openReviewThreads);
  const implReasonKey = resolveImplementReasonKey(o);
  const implReason = implReasonKey ? t(implReasonKey) : undefined;
  const visibleDisabledReason =
    p.canImplement &&
    !hasIn(implReasonKey, "tickets.actionReasonFinishing", "tickets.actionReasonSavingReqs")
      ? implReason
      : undefined;
  return {
    stage: p.stage,
    effectiveStatus: ticketBoardStatusCode({
      ticketState: ws.current.ticket.state,
      changeState: ws.change?.state,
      verificationState: ws.change?.verificationState,
      buildTurnState: ws.buildInProgress ? "running" : ws.change?.buildTurnState,
      buildTurnPurpose: ws.change?.buildTurnPurpose,
    }),
    canDeliver: p.canDeliver,
    canImplement: p.canImplement,
    visibleDisabledReason,
    ...buildActions(o, p, implReason, visibleDisabledReason),
    codeTab: resolveCodeTab(ws.delivery),
    status: resolveStatus(o, p, visibleDisabledReason),
  };
}

export type TicketModel = ReturnType<typeof deriveTicketModel>;
