import { z } from "zod";
import {
  deliveryCleanupProgress,
  type TicketBoardStatusCode,
  ticketBoardStatusCode,
} from "#domain/interface";
import { type TechnicalDesignContent, technicalDesignContentInput } from "#domain/requirement";
import type { AgentTodoItem } from "../../agents/agent/contracts";
import { technicalDesignProblem } from "../../agents/conversations/client";
import { type TranslationKey, t } from "../../app/i18n/client";
import type { TechnicalDesignRevision } from "../../coding/change/contracts";
import { plainFailureMessage } from "../../shared/command-error";
import { forgejoSsoURL } from "../../shared/source-review";
import { markdownHTML } from "../editor/client";
import type { TicketWorkspaceProps } from "./ticket-workspace-types";

const PROTECTED_OR_FOOTNOTE =
  /(<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>|<[^>]+>)|\[\^(\d{1,2})\]/gi;
const PENDING_VER = new Set(["pending", "runner-starting"]);
const ACTIVE_VER = new Set(["pending", "runner-starting", "running"]);
const TERMINAL_CHANGE = new Set(["delivered", "delivering", "cancelled", "cancelling"]);
const ACTIVE_CHANGE = new Set(["starting", "working", "verifying"]);
const RETRY_REVIEW = new Set(["incomplete", "failed", "stopped"]);
const msgOr = (raw: string | null | undefined, key: TranslationKey) =>
  raw ? plainFailureMessage(raw) : t(key);

export const isActiveTurnState = (s?: string) =>
  s === "pending" || s === "dispatching" || s === "running";
export const effectiveOpenReviewThreads = (live?: number, delivery?: number) => live ?? delivery;
export const technicalDesignStale = (
  tech: Pick<TechnicalDesignRevision, "requirementRevisionId"> | undefined,
  latestId?: string,
) => Boolean(tech && tech.requirementRevisionId !== latestId);

export function formatTechnicalDesignHTML(
  markdown: string,
  citations: readonly TechnicalDesignRevision["citations"][number][] = [],
): string {
  const refs = citations.map((c, i) => ({
    reference: c.reference ?? i + 1,
    label:
      c.source === "code" && c.path
        ? `${c.path}${c.commitSha ? ` · ${c.commitSha.slice(0, 8)}` : ""}`
        : c.label,
  }));
  return markdownHTML(markdown, true, refs).replace(
    PROTECTED_OR_FOOTNOTE,
    (match, prot: string | undefined, ref: string | undefined) =>
      prot || !ref
        ? match
        : `&#8288;<sup class="ticket-citation-ref" aria-label="Reference ${ref}">${ref}</sup>`,
  );
}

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

export const technicalDraftInput = technicalDesignContentInput.extend({
  context: z.string().max(12_000),
  proposedChanges: z.string().max(12_000),
  validation: z
    .array(
      z.strictObject({ criterion: z.number().int().min(1).max(100), check: z.string().max(2_000) }),
    )
    .max(100),
});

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

const STAGE_LABELS: Readonly<Partial<Record<TicketPhaseStage, TranslationKey>>> = {
  ideas: "common.ideas",
  requirements: "common.specs",
  building: "common.building",
  review: "common.review",
  delivering: "common.published",
  delivered: "common.published",
};
export const resolveTicketStageLabelKey = (stage: TicketPhaseStage) => STAGE_LABELS[stage];

export type TicketPhaseModel = {
  readonly stage: TicketPhaseStage;
  readonly effectiveStatus: TicketBoardStatusCode;
  readonly trashed: boolean;
  readonly converted: boolean;
  readonly cancelled: boolean;
  readonly terminal: boolean;
  readonly implementationBusy: boolean;
  readonly correctionActive: boolean;
  readonly verificationState: string | undefined;
  readonly checksActive: boolean;
  readonly reviewActive: boolean;
  readonly reviewReady: boolean;
  readonly canDeliver: boolean;
  readonly canImplement: boolean;
  readonly requirementsIncomplete: boolean;
  readonly canInterview: boolean;
};

type DocFields = {
  id: string;
  ordinal: number;
  createdAt?: string | undefined;
  title: string;
  description: string;
  canonicalContent: string;
  requirementRevisionId: string | null;
};

export function documentChangedSinceImplementation(
  docs: readonly DocFields[],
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
  kind:
    | "retry-promotion"
    | "resume-checks"
    | "retry-review"
    | "coding-failed"
    | "checks-failed"
    | "changes-requested"
    | "checks-alert";
  message: string;
  actionLabel?: string | undefined;
  run?: (() => void) | undefined;
  href?: string | undefined;
  secondaryLabel?: string | undefined;
  secondaryRun?: (() => void) | undefined;
};
export type TicketStatusView = {
  readonly saveFeedback: "proposal-private" | "saving" | "error" | "dirty" | "saved" | "idle";
  readonly technicalBadge?: { readonly labelKey: TranslationKey; readonly live: boolean };
  readonly clarificationStatus?: string;
  readonly banner?: {
    readonly message: string;
    readonly actionable: boolean;
    readonly hasActionReasonId: boolean;
  };
  readonly buildStatus?: BuildStatusView;
  readonly recovery?: TicketRecoveryAction;
};
export type TicketViewState = {
  readonly phase: TicketPhaseModel;
  readonly status: TicketStatusView;
  readonly codeTab: { readonly alert?: boolean; readonly live?: boolean };
};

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

type TicketPhaseInput = Pick<
  TicketWorkspaceProps,
  "current" | "change" | "delivery" | "buildInProgress" | "canDevelop" | "latestRevision"
>;

function pickTicketStage(
  ws: TicketPhaseInput,
  hasProposal: boolean,
  busy: boolean,
): TicketPhaseStage {
  const { ticket } = ws.current;
  const c = ws.change;
  if (ticket.trashedAt) return "trashed";
  if (ticket.convertedToEpicId) return "converted";
  if (ticket.state === "cancelled" || c?.state === "cancelled") return "cancelled";
  if (c?.state === "delivered" || ticket.state === "done") return "delivered";
  if (c?.state === "delivering") return "delivering";
  if (c) return busy || c.implementationState !== "committed" ? "building" : "review";
  if (ticket.state === "in-progress") return "building";
  return ticket.state === "ready" || ws.latestRevision || hasProposal ? "requirements" : "ideas";
}

export function resolveTicketPhase(
  ws: TicketPhaseInput,
  options?: { hasProposal?: boolean | undefined; openReviewThreads?: number | undefined },
): TicketPhaseModel {
  const { ticket } = ws.current;
  const { change: c, delivery: d } = ws;
  const hasProposal = options?.hasProposal ?? Boolean(ws.current.proposal);
  const [trashed, converted] = [Boolean(ticket.trashedAt), Boolean(ticket.convertedToEpicId)];
  const cancelled = ticket.state === "cancelled" || c?.state === "cancelled";
  const implementationBusy =
    Boolean(ws.buildInProgress) ||
    isActiveTurnState(c?.buildTurnState) ||
    c?.implementationState === "starting" ||
    c?.implementationState === "working";
  const correctionActive = isActiveTurnState(d?.correctionState);
  const verificationState = d?.verificationState ?? c?.verificationState;
  const paused = Boolean(d?.checksStopId);
  const checksActive =
    !paused && (ACTIVE_VER.has(verificationState ?? "") || c?.state === "verifying");
  const reviewState = d?.reviewState;
  const reviewActive =
    !paused &&
    (reviewState === "pending" ||
      reviewState === "running" ||
      (verificationState === "succeeded" &&
        !reviewState &&
        c?.implementationState === "committed" &&
        !implementationBusy));
  const openThreads = effectiveOpenReviewThreads(options?.openReviewThreads, d?.openReviewThreads);
  const readyIdle = !trashed && !converted && ticket.state === "ready" && !c && !hasProposal;
  const reviewReady =
    reviewState === "passed" ||
    (reviewState === "incomplete" &&
      !(d?.reviewFindings ?? []).some((f) => f.severity === "blocking"));
  return {
    stage: pickTicketStage(ws, hasProposal, implementationBusy || correctionActive),
    effectiveStatus: ticketBoardStatusCode({
      ticketState: ticket.state,
      changeState: c?.state,
      verificationState: c?.verificationState,
      buildTurnState: ws.buildInProgress ? "running" : c?.buildTurnState,
      buildTurnPurpose: c?.buildTurnPurpose,
      implementationState: c?.implementationState,
    }),
    trashed,
    converted,
    cancelled,
    terminal: Boolean(c?.state && TERMINAL_CHANGE.has(c.state)),
    implementationBusy,
    correctionActive,
    verificationState,
    checksActive,
    reviewActive,
    reviewReady,
    canDeliver: Boolean(
      !trashed &&
        ws.canDevelop &&
        c?.state === "active" &&
        c.implementationState === "committed" &&
        !implementationBusy &&
        d?.verificationState === "succeeded" &&
        reviewReady &&
        !(openThreads ?? 0) &&
        !d.approvedAt,
    ),
    canImplement: Boolean(readyIdle && ws.latestRevision),
    requirementsIncomplete: Boolean(readyIdle && !ws.latestRevision),
    canInterview:
      !trashed &&
      !converted &&
      ticket.state !== "cancelled" &&
      !ws.latestRevision?.approvedAt &&
      !c &&
      !hasProposal,
  };
}

function resolveChecksAlert(
  c: NonNullable<TicketWorkspaceProps["change"]>,
  d: NonNullable<TicketWorkspaceProps["delivery"]>,
  phase: TicketPhaseModel,
): string | undefined {
  if (d.checksStopId) return t("tickets.checksDetailPaused");
  if (d.promotionFailure) return plainFailureMessage(d.promotionFailure);
  if (d.cleanupError)
    return (
      (d.promotionState === "succeeded" ? deliveryCleanupProgress(d.cleanupError) : undefined) ??
      t("tickets.checksMainPreviewNotReady")
    );
  const unsub =
    c.state === "active" &&
    !d.reviewCurrent &&
    Boolean(d.verificationState) &&
    ((c.implementationState !== undefined && c.implementationState !== "committed") ||
      ["failed", "stopped"].includes(c.buildTurnState ?? ""));
  if (unsub || !PENDING_VER.has(d.verificationState ?? "")) return undefined;
  if (d.verificationPreparationFailure)
    return t("tickets.checksLastPrepIssue", { issue: d.verificationPreparationFailure });
  if (
    d.verificationComputeWait &&
    c.state === "active" &&
    !phase.cancelled &&
    !d.checksRetryAttemptId &&
    !d.reviewState &&
    !phase.correctionActive
  )
    return t("tickets.checksCapacityMessage");
  return undefined;
}

function resolveFailureRecovery(
  ws: TicketWorkspaceProps,
  phase: TicketPhaseModel,
  c: NonNullable<TicketWorkspaceProps["change"]>,
): TicketRecoveryAction | undefined {
  const d = ws.delivery;
  const ide =
    ws.canDevelop && ws.onOpenIDE
      ? { actionLabel: t("tickets.actionOpenIDE"), run: () => ws.onOpenIDE() }
      : {};
  const stopped = c.buildTurnState === "stopped" || c.implementationState === "stopped";
  if (
    stopped ||
    c.state === "failed" ||
    c.buildTurnState === "failed" ||
    c.implementationState === "failed"
  )
    return {
      kind: "coding-failed",
      message: msgOr(
        c.failure,
        stopped ? "tickets.recoveryBuildStopped" : "tickets.recoveryBuildFailed",
      ),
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
  if (!phase.canDeliver && d?.reviewState === "changes-requested")
    return {
      kind: "changes-requested",
      message: msgOr(d.reviewSummary, "tickets.recoveryReviewChangesRequested"),
      ...ide,
    };
  return undefined;
}

function resolveRecovery(
  ws: TicketWorkspaceProps,
  phase: TicketPhaseModel,
): TicketRecoveryAction | undefined {
  const { change: c, delivery: d } = ws;
  if (phase.trashed || !c) return undefined;
  if (
    ws.canDevelop &&
    ws.onRetryPromotion &&
    c.state === "delivering" &&
    d?.mergeState === "succeeded" &&
    d.promotionState === "failed" &&
    d.promotionId
  )
    return {
      kind: "retry-promotion",
      message: msgOr(d.promotionFailure, "tickets.checksMainPreviewNeedsAttention"),
      actionLabel: t("tickets.actionRetryMainPreview"),
      run: () => ws.onRetryPromotion?.(c.id),
    };
  if (phase.implementationBusy) return undefined;
  if (ws.canDevelop && ws.onResumeChecks && (d?.checksStopId || d?.checksRetryAttemptId))
    return {
      kind: "resume-checks",
      message: d.checksStopId
        ? t("tickets.checksDetailPaused")
        : msgOr(d.verificationPreparationFailure, "tickets.checksEnvFailed"),
      actionLabel: t(d.checksStopId ? "tickets.actionResumeChecks" : "tickets.actionRetryChecks"),
      run: () => ws.onResumeChecks?.(c.id),
    };
  const canRetryRev =
    c.state === "active" ||
    (["starting", "failed"].includes(c.state) &&
      ["stopped", "failed"].includes(c.runtimeState ?? ""));
  if (
    !phase.canDeliver &&
    ws.onRetryReview &&
    canRetryRev &&
    RETRY_REVIEW.has(d?.reviewState ?? "")
  )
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
  const failure =
    !phase.terminal && !phase.correctionActive ? resolveFailureRecovery(ws, phase, c) : undefined;
  if (failure) return failure;
  const alertMsg = d ? resolveChecksAlert(c, d, phase) : undefined;
  return alertMsg ? { kind: "checks-alert", message: alertMsg } : undefined;
}

export type DeriveTicketViewInput = {
  workspace: TicketWorkspaceProps;
  phase?: TicketPhaseModel | undefined;
  hasProposal: boolean;
  openReviewThreads?: number | undefined;
  editing: boolean;
  hasChanges: boolean;
  saving: boolean;
  editorError: string | undefined;
  savedDocument: boolean;
  technical: TechnicalDesignRevision | undefined;
  technicalDirty: boolean;
  incompleteReason: string;
  visibleDisabledReason: string | undefined;
};

function buildPhaseFor(ws: TicketWorkspaceProps, phase: TicketPhaseModel): BuildPhaseId {
  const c = ws.change;
  if (
    phase.correctionActive ||
    (c?.buildTurnPurpose === "review" && isActiveTurnState(c.buildTurnState))
  )
    return "code";
  if (phase.reviewActive && !phase.implementationBusy) return "review";
  if (phase.checksActive && (!phase.implementationBusy || c?.implementationState === "committed"))
    return "checks";
  const coding =
    c?.implementationState === "working" ||
    c?.buildTurnState === "running" ||
    c?.state === "working";
  const starting =
    Boolean(ws.computeWait) ||
    !c ||
    c.state === "starting" ||
    c.runtimeState === "starting" ||
    (c.implementationState === "starting" && c.buildTurnState !== "running");
  return starting && !coding ? "workspace" : "code";
}

function buildActivityKey(
  ws: TicketWorkspaceProps,
  phase: TicketPhaseModel,
  activePhase: BuildPhaseId,
): TranslationKey {
  const { change: c, delivery: d } = ws;
  if (ws.computeWait) return "tickets.buildActivityComputeWait";
  if (phase.correctionActive) return "tickets.buildActivityFixingChecks";
  if (activePhase === "workspace")
    return c?.runtimeState === "starting"
      ? "tickets.buildActivityStartingWorkspace"
      : "tickets.buildActivityPreparingWorkspace";
  if (activePhase === "code")
    return c?.buildTurnPurpose === "review"
      ? "tickets.buildActivityAddressingReview"
      : c?.buildTurnState === "pending" || c?.buildTurnState === "dispatching"
        ? "tickets.buildActivityDispatchingAgent"
        : "tickets.buildActivityWritingCode";
  if (activePhase === "checks")
    return d?.verificationComputeWait
      ? "tickets.buildActivityChecksCapacity"
      : PENDING_VER.has(phase.verificationState ?? "")
        ? "tickets.buildActivityPreparingChecks"
        : "tickets.buildActivityRunningChecks";
  return d?.reviewState === "pending"
    ? "tickets.buildActivityPreparingReview"
    : "tickets.buildActivityRunningReview";
}

function resolveBuildStatusView(
  ws: TicketWorkspaceProps,
  phase: TicketPhaseModel,
): BuildStatusView | undefined {
  const active =
    phase.implementationBusy ||
    ACTIVE_CHANGE.has(ws.change?.state ?? "") ||
    phase.checksActive ||
    phase.reviewActive ||
    phase.correctionActive;
  if (phase.trashed || phase.terminal || !active) return undefined;
  const activePhase = buildPhaseFor(ws, phase);
  const actionRunUrl =
    ws.canDevelop && activePhase === "checks"
      ? forgejoSsoURL(ws.delivery?.actionRunUrl)
      : undefined;
  return {
    activePhase,
    activityKey: buildActivityKey(ws, phase, activePhase),
    buildActivity: ws.buildActivity?.trim() || undefined,
    todos: ws.buildTodos?.length ? ws.buildTodos : undefined,
    ...(actionRunUrl ? { actionRunUrl } : {}),
    verificationSummary: ws.delivery?.verificationSummary?.trim() || undefined,
  };
}

function resolveTechnicalBadge(
  o: DeriveTicketViewInput,
  planningActive: boolean,
): TicketStatusView["technicalBadge"] {
  const { workspace: ws, hasProposal, technical, technicalDirty } = o;
  if (ws.change || hasProposal || ws.current.ticket.state !== "ready" || !ws.latestRevision)
    return undefined;
  if (technicalDirty) return { labelKey: "tickets.badgeEditingDesign", live: false };
  if (ws.current.technicalPlanningPending)
    return planningActive
      ? { labelKey: "tickets.badgeTechPlanningInProgress", live: true }
      : { labelKey: "tickets.badgeDesignPending", live: false };
  if (technicalDesignStale(technical, ws.latestRevision.id))
    return { labelKey: "tickets.badgeDesignStale", live: false };
  if (ws.current.technicalDesignPresent && !ws.canDevelop)
    return { labelKey: "tickets.badgeDevReviewRequired", live: false };
  return undefined;
}

function resolveBanner(
  o: DeriveTicketViewInput,
  phase: TicketPhaseModel,
  interviewing: boolean,
): TicketStatusView["banner"] {
  const { workspace: ws, hasProposal, technicalDirty } = o;
  if (ws.computeWait || phase.trashed || phase.converted) return undefined;
  if (technicalDirty)
    return {
      message: t("tickets.bannerTechnicalDirty"),
      actionable: true,
      hasActionReasonId: true,
    };
  if (hasProposal && !ws.planningBusy)
    return {
      message: t("tickets.bannerProposalReview"),
      actionable: true,
      hasActionReasonId: phase.requirementsIncomplete,
    };
  if (phase.requirementsIncomplete && !ws.planningBusy && !interviewing)
    return { message: o.incompleteReason, actionable: true, hasActionReasonId: true };
  if (ws.change || o.visibleDisabledReason) return undefined;
  if (ws.planningBusy && !interviewing)
    return {
      message: t("tickets.actionReasonPlanningBusy"),
      actionable: false,
      hasActionReasonId: true,
    };
  if (ws.current.technicalPlanningPending && phase.requirementsIncomplete)
    return {
      message: t("tickets.bannerTechPlanningUnfinished"),
      actionable: false,
      hasActionReasonId: true,
    };
  return undefined;
}

function resolveCodeTab(d: TicketWorkspaceProps["delivery"]): TicketViewState["codeTab"] {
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

function saveFeedbackOf(o: DeriveTicketViewInput): TicketStatusView["saveFeedback"] {
  if (o.saving) return "saving";
  if (o.editorError) return "error";
  if (o.editing && o.hasChanges) return o.hasProposal ? "proposal-private" : "dirty";
  return o.savedDocument ? "saved" : "idle";
}

export function deriveTicketViewState(o: DeriveTicketViewInput): TicketViewState {
  const { workspace: ws, hasProposal } = o;
  const phase =
    o.phase ?? resolveTicketPhase(ws, { hasProposal, openReviewThreads: o.openReviewThreads });
  const planningActive = Boolean(
    !ws.change &&
      !hasProposal &&
      ws.current.technicalPlanningPending &&
      (ws.planningBusy ||
        (ws.clarificationAction.status && Boolean(ws.clarificationAction.working))),
  );
  const interviewing = Boolean(ws.interviewActive || ws.awaitingAnswer);
  const technicalBadge = resolveTechnicalBadge(o, planningActive);
  const banner = resolveBanner(o, phase, interviewing);
  const sparse = isSparseInterviewMode({
    hasRevision: Boolean(ws.latestRevision),
    hasProposal,
    hasChange: Boolean(ws.change),
    interviewActive: interviewing,
    body: ws.current.ticket.description,
  });
  const clarificationStatus =
    phase.canInterview && ws.clarificationAction.status && !planningActive && !sparse
      ? ws.clarificationAction.label
      : undefined;
  const buildStatus = resolveBuildStatusView(ws, phase);
  const rawRec = resolveRecovery(ws, phase);
  const recovery =
    rawRec &&
    (!buildStatus ||
      (rawRec.kind === "checks-alert" && Boolean(ws.delivery?.verificationPreparationFailure)))
      ? rawRec
      : undefined;
  return {
    phase,
    codeTab: resolveCodeTab(ws.delivery),
    status: {
      saveFeedback: saveFeedbackOf(o),
      ...(technicalBadge ? { technicalBadge } : {}),
      ...(clarificationStatus ? { clarificationStatus } : {}),
      ...(banner ? { banner } : {}),
      ...(buildStatus ? { buildStatus } : {}),
      ...(recovery ? { recovery } : {}),
    },
  };
}
