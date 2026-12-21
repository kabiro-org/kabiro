import { z } from "zod";
import { ticketBoardStatusCode } from "#domain/interface";
import { type TechnicalDesignContent, technicalDesignContentInput } from "#domain/requirement";
import type { AgentTodoItem } from "../../agents/agent/contracts";
import { technicalDesignProblem } from "../../agents/conversations/client";
import { type TranslationKey, t } from "../../app/i18n/client";
import type { ReviewActions } from "../../coding/review/panel";
import { plainFailureMessage } from "../../shared/command-error";
import { forgejoSsoURL } from "../../shared/source-review";
import type { RequirementProposal, TechnicalDesignRevision } from "./contracts";
import type {
  TicketDocumentRevisionView,
  TicketView,
  TicketWorkspaceProps,
} from "./ticket-workspace-types";

const PENDING_VER = new Set(["pending", "runner-starting"]);
const ACTIVE_VER = new Set(["pending", "runner-starting", "running"]);
const TERMINAL_CHANGE = new Set(["delivered", "delivering", "cancelled", "cancelling"]);
const ACTIVE_CHANGE = new Set(["starting", "working", "verifying"]);
const RETRY_REVIEW = new Set(["incomplete", "failed", "stopped"]);
const PRIMARY_PRIORITY = [
  "restore",
  "confirm",
  "revision",
  "deliver",
  "follow-up",
  "implement",
] as const;
const CLARIFICATION_KEYS: Readonly<Record<string, TranslationKey>> = {
  "Ask AI to clarify": "tickets.actionAskAiToClarify",
  "Clarify further with AI": "tickets.actionClarifyFurtherWithAi",
  "Continue clarification": "tickets.actionContinueClarification",
  "Clarification in progress": "tickets.actionClarificationInProgress",
};
const STAGE_LABELS: Readonly<Partial<Record<TicketPhaseStage, TranslationKey>>> = {
  ideas: "common.ideas",
  requirements: "common.specs",
  building: "common.building",
  review: "common.review",
  delivering: "common.published",
  delivered: "common.published",
};

const localizeClarification = (label: string) =>
  CLARIFICATION_KEYS[label] ? t(CLARIFICATION_KEYS[label]) : label;
const msgOr = (raw: string | null | undefined, key: TranslationKey) =>
  raw ? plainFailureMessage(raw) : t(key);
const hasCommittedCandidate = (c: TicketWorkspaceProps["change"]) =>
  Boolean(c?.headSha && !(isActiveTurnState(c.buildTurnState) && c.buildTurnPurpose !== "review"));

export const isActiveTurnState = (s?: string) =>
  s === "pending" || s === "dispatching" || s === "running";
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
  const clean = (lines: readonly string[]) => lines.map((l) => l.trim()).filter(Boolean);
  const parsed = technicalDesignContentInput.safeParse({
    ...state.draft,
    decisions: clean(state.draft.decisions),
    assumptions: clean(state.draft.assumptions),
    risks: clean(state.draft.risks),
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      error: issue ? technicalDesignProblem(issue) : "Complete the technical design before saving.",
    };
  }
  return state.baseID !== currentRevisionID
    ? { ok: false, error: "The technical design changed elsewhere. Your draft is retained." }
    : { ok: true, data: parsed.data };
}

export function documentChangedSinceImplementation(
  docs: readonly {
    id: string;
    ordinal: number;
    createdAt?: string | undefined;
    title: string;
    description: string;
    canonicalContent: string;
    requirementRevisionId: string | null;
  }[],
  impl: { id: string; approvedAt?: string | null | undefined } | undefined,
) {
  const [cur, at] = [docs[0], Date.parse(impl?.approvedAt ?? "")];
  if (!cur || !impl || Number.isNaN(at) || !(Date.parse(cur.createdAt ?? "") > at)) return false;
  const before = docs
    .filter((d) => Date.parse(d.createdAt ?? "") <= at)
    .sort(
      (a, b) =>
        Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? "") || b.ordinal - a.ordinal,
    );
  const b = before.find((d) => d.requirementRevisionId === impl.id) ?? before[0];
  return (
    !b ||
    (b.id !== cur.id &&
      (b.title !== cur.title ||
        b.description !== cur.description ||
        b.canonicalContent !== cur.canonicalContent))
  );
}

export const isSparseInterviewMode = (o: {
  hasRevision: boolean;
  hasProposal: boolean;
  hasChange: boolean;
  interviewActive: boolean;
  body: string;
}): boolean => {
  if (o.hasRevision || o.hasProposal || o.hasChange || !o.interviewActive) return false;
  const trimmed = o.body.trim();
  return (
    trimmed.length < 120 && !/^#{1,6}\s/m.test(trimmed) && !/^(?:[-*+]|\d+\.)\s/m.test(trimmed)
  );
};

export const canShowReviewFeedback = (o: {
  change: TicketWorkspaceProps["change"];
  delivery?: TicketWorkspaceProps["delivery"];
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
  context: { ticketState: TicketView["state"]; continueTechnical: boolean },
): string | undefined {
  const ids = new Set(actions.map((a) => a.id));
  const hit = PRIMARY_PRIORITY.find((id) => ids.has(id));
  if (hit) return hit;
  if (
    (context.continueTechnical ||
      context.ticketState === "inbox" ||
      context.ticketState === "backlog") &&
    ids.has("interview")
  )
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

function resolveStage(
  ws: TicketWorkspaceProps,
  hasProposal: boolean,
  building: boolean,
): TicketPhaseStage {
  const { ticket: tk } = ws.current;
  const c = ws.change;
  if (tk.trashedAt) return "trashed";
  if (tk.convertedToEpicId) return "converted";
  if (tk.state === "cancelled" || c?.state === "cancelled") return "cancelled";
  if (c?.state === "delivered" || tk.state === "done") return "delivered";
  if (c?.state === "delivering") return "delivering";
  if (c) return building ? "building" : "review";
  if (tk.state === "in-progress") return "building";
  if (tk.state === "ready" || ws.latestRevision || hasProposal) return "requirements";
  return "ideas";
}

function computePhase(ws: TicketWorkspaceProps, hasProposal: boolean, liveThreads?: number) {
  const { ticket: tk } = ws.current;
  const { change: c, delivery: d } = ws;
  const [trashed, converted] = [Boolean(tk.trashedAt), Boolean(tk.convertedToEpicId)];
  const implementationBusy =
    Boolean(ws.buildInProgress) ||
    isActiveTurnState(c?.buildTurnState) ||
    Boolean(c && !c.headSha && c.deliveryState === "building");
  const correctionActive = isActiveTurnState(d?.correctionState);
  const verificationState = d?.verificationState ?? c?.verificationState;
  const reviewState = d?.reviewState;
  const reviewReady =
    reviewState === "passed" ||
    (reviewState === "incomplete" &&
      !(d?.reviewFindings ?? []).some((f) => f.severity === "blocking"));
  const openThreads = effectiveOpenReviewThreads(liveThreads, d?.openReviewThreads) ?? 0;
  const readyIdle = !trashed && !converted && tk.state === "ready" && !c && !hasProposal;
  const committed = hasCommittedCandidate(c);
  const deliverable = Boolean(
    !trashed &&
      c?.state === "active" &&
      committed &&
      !implementationBusy &&
      d?.verificationState === "succeeded" &&
      reviewReady &&
      !openThreads &&
      !d.approvedAt,
  );
  return {
    stage: resolveStage(ws, hasProposal, implementationBusy || correctionActive || !committed),
    trashed,
    converted,
    terminal: Boolean(c?.state && TERMINAL_CHANGE.has(c.state)),
    implementationBusy,
    correctionActive,
    verificationState,
    checksActive: ACTIVE_VER.has(verificationState ?? ""),
    reviewActive:
      reviewState === "pending" ||
      reviewState === "running" ||
      (verificationState === "succeeded" && !reviewState && committed && !implementationBusy),
    deliverable,
    canDeliver: deliverable && ws.canDevelop,
    canImplement: Boolean(readyIdle && ws.latestRevision),
    requirementsIncomplete: Boolean(readyIdle && !ws.latestRevision),
    canInterview:
      !trashed &&
      !converted &&
      tk.state !== "cancelled" &&
      !ws.latestRevision?.approvedAt &&
      !c &&
      !hasProposal,
  };
}
type Phase = ReturnType<typeof computePhase>;

function resolveBuildPhase(ws: TicketWorkspaceProps, p: Phase): BuildPhaseId {
  const c = ws.change;
  if (
    p.correctionActive ||
    (c?.buildTurnPurpose === "review" && isActiveTurnState(c.buildTurnState))
  )
    return "code";
  if (p.reviewActive && !p.implementationBusy) return "review";
  if (p.checksActive && (!p.implementationBusy || hasCommittedCandidate(c))) return "checks";
  const starting =
    !c ||
    c.runtimeState === "starting" ||
    (!c.headSha && c.deliveryState === "building" && c.buildTurnState !== "running");
  return starting && c?.buildTurnState !== "running" ? "workspace" : "code";
}

function resolveBuildActivityKey(
  ws: TicketWorkspaceProps,
  p: Phase,
  activePhase: BuildPhaseId,
): TranslationKey {
  if (p.correctionActive) return "tickets.buildActivityFixingChecks";
  if (activePhase === "workspace")
    return ws.change?.runtimeState === "starting"
      ? "tickets.buildActivityStartingWorkspace"
      : "tickets.buildActivityPreparingWorkspace";
  if (activePhase === "code")
    return ws.change?.buildTurnPurpose === "review"
      ? "tickets.buildActivityAddressingReview"
      : "tickets.buildActivityWritingCode";
  if (activePhase === "checks")
    return PENDING_VER.has(p.verificationState ?? "")
      ? "tickets.buildActivityPreparingChecks"
      : "tickets.buildActivityRunningChecks";
  return ws.delivery?.reviewState === "pending"
    ? "tickets.buildActivityPreparingReview"
    : "tickets.buildActivityRunningReview";
}

function resolveBuildStatus(ws: TicketWorkspaceProps, p: Phase): BuildStatusView | undefined {
  const { change: c, delivery: d } = ws;
  if (
    p.trashed ||
    p.terminal ||
    !(
      p.implementationBusy ||
      ACTIVE_CHANGE.has(c?.state ?? "") ||
      p.checksActive ||
      p.reviewActive ||
      p.correctionActive
    )
  )
    return undefined;
  const activePhase = resolveBuildPhase(ws, p);
  const actionRunUrl =
    ws.canDevelop && activePhase === "checks" ? forgejoSsoURL(d?.actionRunUrl) : undefined;
  return {
    activePhase,
    activityKey: resolveBuildActivityKey(ws, p, activePhase),
    buildActivity: ws.buildActivity?.trim() || undefined,
    todos: ws.buildTodos?.length ? ws.buildTodos : undefined,
    ...(actionRunUrl ? { actionRunUrl } : {}),
    verificationSummary: d?.verificationSummary?.trim() || undefined,
  };
}

function resolveFailedRecovery(
  ws: TicketWorkspaceProps,
  p: Phase,
): TicketRecoveryAction | undefined {
  const { change: c, delivery: d } = ws;
  if (!c || p.terminal || p.correctionActive) return undefined;
  const ide =
    ws.canDevelop && ws.onOpenIDE
      ? { actionLabel: t("tickets.actionOpenIDE"), run: () => ws.onOpenIDE() }
      : {};
  if (c.state === "failed")
    return {
      kind: "coding-failed",
      message: msgOr(c.failure, "tickets.recoveryBuildFailed"),
      ...ide,
    };
  if (d?.verificationState === "failed") {
    const href = ws.canDevelop ? forgejoSsoURL(d.actionRunUrl) : undefined;
    return {
      kind: "checks-failed",
      message: msgOr(d.verificationSummary, "tickets.recoveryChecksFailed"),
      ...(href
        ? {
            actionLabel: t("common.viewCiLogs"),
            href,
            ...(ide.run ? { secondaryLabel: ide.actionLabel, secondaryRun: ide.run } : {}),
          }
        : ide),
    };
  }
  return !p.canDeliver && d?.reviewState === "changes-requested"
    ? {
        kind: "changes-requested",
        message: msgOr(d.reviewSummary, "tickets.recoveryReviewChangesRequested"),
        ...ide,
      }
    : undefined;
}

function resolveRecovery(ws: TicketWorkspaceProps, p: Phase): TicketRecoveryAction | undefined {
  const { change: c, delivery: d } = ws;
  if (p.trashed || !c || p.implementationBusy) return undefined;
  if (ws.canDevelop && ws.onResumeChecks && d?.checksRetryAttemptId)
    return {
      kind: "resume-checks",
      message: t("tickets.checksEnvFailed"),
      actionLabel: t("tickets.actionRetryChecks"),
      run: () => ws.onResumeChecks?.(c.id),
    };
  const canRetryRev =
    c.state === "active" ||
    (c.state === "failed" && ["stopped", "failed"].includes(c.runtimeState ?? ""));
  if (!p.canDeliver && ws.onRetryReview && canRetryRev && RETRY_REVIEW.has(d?.reviewState ?? ""))
    return {
      kind: "retry-review",
      message: t(
        d?.reviewState === "incomplete"
          ? "common.autoReviewIncomplete"
          : "tickets.checksAutoReviewInterrupted",
      ),
      actionLabel: t("tickets.actionRetryReview"),
      run: () => ws.onRetryReview?.(c.id),
    };
  return resolveFailedRecovery(ws, p);
}

function buildConfirmAction(o: DeriveTicketModelInput): TicketHeaderAction | undefined {
  const prop = o.proposal;
  if (!prop) return undefined;
  const stale = prop.base.version !== o.workspace.current.ticket.version;
  const isFull = Boolean(prop.fullPlanning);
  return {
    id: "confirm",
    label: t(isFull ? "tickets.actionConfirmProductSpec" : "tickets.actionConfirmAnswers"),
    title: stale
      ? t("tickets.proposalStaleNotice")
      : t(isFull ? "tickets.actionTipConfirmProductSpec" : "tickets.actionTipConfirmAnswers"),
    disabled: o.workspace.pending || o.saving || stale,
    run: () => void o.onConfirmProposal(),
  };
}

function buildInterviewAction(
  o: DeriveTicketModelInput,
  p: Phase,
  continueTechnical: (() => void) | undefined,
): TicketHeaderAction | undefined {
  const ws = o.workspace;
  if (!p.canInterview || ws.clarificationAction.status) return undefined;
  const dirty = o.hasChanges || o.technicalDirty;
  const fullPlanning = ws.canDevelop ? ws.onFullPlanning : undefined;
  return {
    id: "interview",
    label: continueTechnical
      ? t("tickets.actionContinueTechnicalPlanning")
      : localizeClarification(ws.clarificationAction.label),
    title: dirty
      ? t("tickets.saveBeforeAction")
      : continueTechnical
        ? t("tickets.actionTipContinueTechnical")
        : fullPlanning
          ? t("tickets.actionTipClarifyAndDesign")
          : undefined,
    disabled: dirty || ws.planningBusy || ws.pending,
    run: continueTechnical ?? fullPlanning ?? ws.onInterview,
  };
}

function buildStepActions(
  o: DeriveTicketModelInput,
  p: Phase,
  continueTechnical: (() => void) | undefined,
  implReason: string | undefined,
  visibleDisabledReason: string | undefined,
  revAction: TicketHeaderAction | undefined,
): TicketHeaderAction[] {
  const ws = o.workspace;
  const { ticket: tk } = ws.current;
  return [
    buildInterviewAction(o, p, continueTechnical),
    tk.convertedToEpicId
      ? {
          id: "epic",
          label: t("tickets.actionOpenEpic"),
          run: () => tk.convertedToEpicId && ws.onOpenEpic(tk.convertedToEpicId),
        }
      : undefined,
    p.trashed
      ? { id: "restore", label: t("common.restore"), disabled: ws.pending, run: ws.onRestore }
      : undefined,
    buildConfirmAction(o),
    !p.trashed && p.canDeliver
      ? {
          id: "deliver",
          label: t("tickets.actionDeliver"),
          disabled: ws.pending,
          run: () => ws.change && ws.onApproveDelivery(ws.change.id),
        }
      : undefined,
    p.canImplement
      ? {
          id: "implement",
          label: t("tickets.actionImplement"),
          disabled: Boolean(implReason),
          title: implReason,
          describedBy: visibleDisabledReason ? "ticket-action-reason" : undefined,
          run: () => ws.latestRevision && ws.onImplement(ws.latestRevision.id),
        }
      : undefined,
    !p.trashed && ws.change?.state === "delivered"
      ? {
          id: "follow-up",
          label: t("tickets.actionCreateFollowUp"),
          title: o.hasChanges ? t("tickets.saveBeforeAction") : undefined,
          disabled: ws.pending || o.hasChanges,
          run: ws.onFollowUp,
        }
      : undefined,
    revAction,
  ].filter((a): a is TicketHeaderAction => Boolean(a));
}

function buildActions(
  o: DeriveTicketModelInput,
  p: Phase,
  implReason: string | undefined,
  visibleDisabledReason: string | undefined,
) {
  const ws = o.workspace;
  const continueTechnical =
    ws.canDevelop && ws.current.technicalPlanningPending ? ws.onTechnicalPlanning : undefined;
  const rev = p.trashed ? undefined : o.reviewActions?.revision;
  const revAction: TicketHeaderAction | undefined = rev && {
    id: "revision",
    label: t(rev.sending ? "common.requestingChangesCount" : "common.requestChangesCount", {
      count: rev.count,
    }),
    disabled: Boolean(ws.pending) || rev.disabled,
    title:
      rev.disabledReason ??
      (rev.disabled && !rev.sending
        ? t("tickets.actionTipRevisionBusy")
        : ws.pending
          ? t("tickets.actionReasonFinishing")
          : t(rev.count === 1 ? "common.requestChangesTipOne" : "common.requestChangesTipOther", {
              count: rev.count,
            })),
    run: rev.request,
  };
  const showFeedback = canShowReviewFeedback({
    change: ws.change,
    delivery: ws.delivery,
    feedbackID: ws.feedbackID,
    openReviewThreads: o.openReviewThreads,
    hasRevisionThreads: Boolean(revAction),
  });
  const utilities: TicketHeaderAction[] = [];
  if (!p.trashed && ws.change) {
    if (ws.onOpenPreview && !showFeedback)
      utilities.push({
        id: "preview",
        label: t("tickets.actionOpenLivePreview"),
        persistent: true,
        run: ws.onOpenPreview,
      });
    if (ws.canDevelop && !p.terminal)
      utilities.push({
        id: "ide",
        label: t("tickets.actionOpenIDE"),
        persistent: true,
        run: ws.onOpenIDE,
      });
  }
  const steps = buildStepActions(
    o,
    p,
    continueTechnical,
    implReason,
    visibleDisabledReason,
    revAction,
  );
  const primaryId = selectPrimaryHeaderActionId([...utilities, ...steps], {
    ticketState: ws.current.ticket.state,
    continueTechnical: Boolean(continueTechnical),
  });
  const marked = steps.map((a) => (a.id === primaryId ? { ...a, primary: true } : a));
  const chromePrimaryAction = marked.find((a) => a.primary) ?? marked[0];
  return {
    chromePrimaryAction,
    secondaryMenuActions: [...marked.filter((a) => a.id !== chromePrimaryAction?.id), ...utilities],
    waitingForDeveloperPublish: Boolean(!ws.canDevelop && !revAction && p.deliverable),
  };
}

function resolveTechnicalBadge(o: DeriveTicketModelInput, planningActive: boolean) {
  const ws = o.workspace;
  if (ws.change || o.proposal || ws.current.ticket.state !== "ready" || !ws.latestRevision)
    return undefined;
  if (o.technicalDirty)
    return { labelKey: "tickets.badgeEditingDesign" as TranslationKey, live: false };
  if (ws.current.technicalPlanningPending)
    return {
      labelKey: (planningActive
        ? "tickets.badgeTechPlanningInProgress"
        : "tickets.badgeDesignPending") as TranslationKey,
      live: planningActive,
    };
  if (technicalDesignStale(o.technical, ws.latestRevision.id))
    return { labelKey: "tickets.badgeDesignStale" as TranslationKey, live: false };
  if (ws.current.technicalDesignPresent && !ws.canDevelop)
    return { labelKey: "tickets.badgeDevReviewRequired" as TranslationKey, live: false };
  return undefined;
}

function resolveBanner(
  o: DeriveTicketModelInput,
  p: Phase,
  hasProposal: boolean,
  interviewing: boolean,
  visibleDisabledReason: string | undefined,
) {
  const ws = o.workspace;
  if (p.trashed || p.converted) return undefined;
  if (o.technicalDirty)
    return {
      message: t("tickets.bannerTechnicalDirty"),
      actionable: true,
      hasActionReasonId: true,
    };
  if (hasProposal && !ws.planningBusy)
    return {
      message: t("tickets.bannerProposalReview"),
      actionable: true,
      hasActionReasonId: p.requirementsIncomplete,
    };
  if (p.requirementsIncomplete && !ws.planningBusy && !interviewing)
    return {
      message: t("tickets.incompleteRequirementsReason"),
      actionable: true,
      hasActionReasonId: true,
    };
  const noChangeOrReason = !ws.change && !visibleDisabledReason;
  if (noChangeOrReason && ws.planningBusy && !interviewing)
    return {
      message: t("tickets.actionReasonPlanningBusy"),
      actionable: false,
      hasActionReasonId: true,
    };
  if (noChangeOrReason && ws.current.technicalPlanningPending && p.requirementsIncomplete)
    return {
      message: t("tickets.bannerTechPlanningUnfinished"),
      actionable: false,
      hasActionReasonId: true,
    };
  return undefined;
}

function resolveSaveFeedback(
  o: DeriveTicketModelInput,
  hasProposal: boolean,
): "proposal-private" | "saving" | "error" | "dirty" | "saved" | "idle" {
  if (o.saving) return "saving";
  if (o.editorError) return "error";
  if (o.editing && o.hasChanges) return hasProposal ? "proposal-private" : "dirty";
  return o.savedDocument ? "saved" : "idle";
}

function resolveStatus(
  o: DeriveTicketModelInput,
  p: Phase,
  visibleDisabledReason: string | undefined,
) {
  const ws = o.workspace;
  const hasProposal = Boolean(o.proposal);
  const planningActive = Boolean(
    !ws.change &&
      !hasProposal &&
      ws.current.technicalPlanningPending &&
      (ws.planningBusy ||
        (ws.clarificationAction.status && Boolean(ws.clarificationAction.working))),
  );
  const interviewing = Boolean(ws.interviewActive || ws.awaitingAnswer);
  const technicalBadge = resolveTechnicalBadge(o, planningActive);
  const banner = resolveBanner(o, p, hasProposal, interviewing, visibleDisabledReason);
  const sparse = isSparseInterviewMode({
    hasRevision: Boolean(ws.latestRevision),
    hasProposal,
    hasChange: Boolean(ws.change),
    interviewActive: interviewing,
    body: ws.current.ticket.description,
  });
  const clarificationStatus =
    p.canInterview && ws.clarificationAction.status && !planningActive && !sparse
      ? localizeClarification(ws.clarificationAction.label)
      : undefined;
  const buildStatus = resolveBuildStatus(ws, p);
  const recovery = buildStatus ? undefined : resolveRecovery(ws, p);
  return {
    saveFeedback: resolveSaveFeedback(o, hasProposal),
    ...(technicalBadge ? { technicalBadge } : {}),
    ...(clarificationStatus ? { clarificationStatus } : {}),
    ...(banner ? { banner } : {}),
    ...(buildStatus ? { buildStatus } : {}),
    ...(recovery ? { recovery } : {}),
  };
}

function resolveImplementReasonKey(o: DeriveTicketModelInput): TranslationKey | undefined {
  const ws = o.workspace;
  if (ws.pending) return "tickets.actionReasonFinishing";
  if (ws.planningBusy) return "tickets.actionReasonPlanningBusy";
  if (o.technicalDirty) return "tickets.actionReasonTechnicalDirty";
  if (ws.current.technicalDesignPresent && !ws.canDevelop)
    return "tickets.actionReasonTechnicalDevReview";
  if (technicalDesignStale(o.technical, ws.latestRevision?.id))
    return "tickets.actionReasonTechnicalStale";
  if (o.hasChanges) return "tickets.actionReasonSavingReqs";
  if (o.currentDocument && o.currentDocument.requirementRevisionId !== ws.latestRevision?.id)
    return "tickets.actionReasonCompleteReqs";
  if (!ws.implementationAvailable) return "tickets.actionReasonNoCodingModel";
  return undefined;
}

function resolveCodeTab(d: TicketWorkspaceProps["delivery"]): {
  readonly alert?: boolean;
  readonly live?: boolean;
} {
  if (!d) return {};
  if (
    (d.reviewFindings ?? []).some((f) => f.severity === "blocking") ||
    d.verificationState === "failed" ||
    d.reviewState === "failed" ||
    d.reviewState === "changes-requested"
  )
    return { alert: true };
  if (
    ["running", "pending"].includes(d.verificationState ?? "") ||
    ["running", "pending"].includes(d.reviewState ?? "")
  )
    return { live: true };
  return {};
}

export function deriveTicketModel(o: DeriveTicketModelInput) {
  const ws = o.workspace;
  const p = computePhase(ws, Boolean(o.proposal), o.openReviewThreads);
  const implReasonKey = resolveImplementReasonKey(o);
  const implReason = implReasonKey ? t(implReasonKey) : undefined;
  const visibleDisabledReason =
    p.canImplement &&
    implReasonKey !== "tickets.actionReasonFinishing" &&
    implReasonKey !== "tickets.actionReasonSavingReqs"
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
