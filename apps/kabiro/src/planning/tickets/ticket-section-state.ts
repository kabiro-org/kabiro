import { deliveryCleanupProgress } from "#domain/interface";
import type { AgentTodoItem } from "../../agents/agent/contracts";
import { type TranslationKey, t } from "../../app/i18n/client";
import type { TechnicalDesignRevision } from "../../coding/change/contracts";
import { plainFailureMessage } from "../../shared/command-error";
import { forgejoSsoURL } from "../../shared/source-review";
import type { TicketWorkspaceProps } from "./ticket-workspace-types";

const PENDING_VER = new Set(["pending", "runner-starting"]);
const ACTIVE_VER = new Set(["pending", "runner-starting", "running"]);
const TERMINAL_CHANGE = new Set(["delivered", "delivering", "cancelled", "cancelling"]);
const ACTIVE_CHANGE = new Set(["starting", "working", "verifying"]);
const RETRY_REVIEW = new Set(["incomplete", "failed", "stopped"]);
const pick = <T>(rules: ReadonlyArray<readonly [unknown, T]>): T | undefined =>
  rules.find(([ok]) => ok)?.[1];
const msgOr = (raw: string | null | undefined, key: TranslationKey) =>
  raw ? plainFailureMessage(raw) : t(key);

export const isActiveTurnState = (s?: string) =>
  s === "pending" || s === "dispatching" || s === "running";
export const isTerminalChangeState = (s?: string) => Boolean(s && TERMINAL_CHANGE.has(s));
export const isImplementationBusy = (c: TicketWorkspaceProps["change"], busy?: boolean) =>
  Boolean(busy) ||
  isActiveTurnState(c?.buildTurnState) ||
  c?.implementationState === "starting" ||
  c?.implementationState === "working";
export const isImplementationPreparing = (c: TicketWorkspaceProps["change"]) =>
  c?.buildTurnPurpose !== "review" &&
  c?.buildTurnState !== "running" &&
  c?.implementationState !== "working" &&
  (c?.state === "starting" ||
    c?.buildTurnState === "pending" ||
    c?.implementationState === "starting");
export const effectiveOpenReviewThreads = (live?: number, delivery?: number) => live ?? delivery;
export const technicalDesignStale = (
  tech: Pick<TechnicalDesignRevision, "requirementRevisionId"> | undefined,
  latestId?: string,
) => Boolean(tech && tech.requirementRevisionId !== latestId);

export function ticketLifecycleSnapshot(
  ws: Pick<TicketWorkspaceProps, "current" | "change" | "delivery" | "buildInProgress">,
) {
  const { ticket } = ws.current;
  const { change: c } = ws;
  return {
    trashed: Boolean(ticket.trashedAt),
    converted: Boolean(ticket.convertedToEpicId),
    cancelled: ticket.state === "cancelled" || c?.state === "cancelled",
    delivered: c?.state === "delivered" || ticket.state === "done",
    terminalChange: isTerminalChangeState(c?.state),
    implementationBusy: isImplementationBusy(c, ws.buildInProgress),
    implementationPreparing: isImplementationPreparing(c),
    correctionActive: isActiveTurnState(ws.delivery?.correctionState),
  } as const;
}

type DocFields = {
  id: string;
  ordinal: number;
  createdAt?: string | undefined;
  title: string;
  description: string;
  canonicalContent: string;
  requirementRevisionId: string | null;
};

function approvedDocument(
  docs: readonly DocFields[],
  impl: { id: string; approvedAt?: string | null | undefined },
) {
  const at = Date.parse(impl.approvedAt ?? "");
  if (Number.isNaN(at)) return undefined;
  const before = docs
    .filter((d) => Date.parse(d.createdAt ?? "") <= at)
    .sort(
      (a, b) =>
        Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? "") || b.ordinal - a.ordinal,
    );
  return before.find((d) => d.requirementRevisionId === impl.id) ?? before[0];
}

export function documentChangedSinceImplementation(
  docs: readonly DocFields[],
  impl: { id: string; approvedAt?: string | null | undefined } | undefined,
) {
  const cur = docs[0];
  const at = Date.parse(impl?.approvedAt ?? "");
  if (!cur || !impl || Number.isNaN(at) || !(Date.parse(cur.createdAt ?? "") > at)) return false;
  const b = approvedDocument(docs, impl);
  return (
    !b ||
    (b.id !== cur.id &&
      (b.title !== cur.title ||
        b.description !== cur.description ||
        b.canonicalContent !== cur.canonicalContent))
  );
}

type BuildPhaseId = "workspace" | "code" | "checks" | "review";
export type BuildStatusView = {
  phases: ReadonlyArray<{
    id: BuildPhaseId;
    labelKey: TranslationKey;
    state: "done" | "active" | "upcoming";
  }>;
  activePhase: BuildPhaseId;
  activityKey: TranslationKey;
  buildActivity: string | undefined;
  todos: readonly AgentTodoItem[] | undefined;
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

const BUILD_PHASES: ReadonlyArray<readonly [BuildPhaseId, TranslationKey]> = [
  ["workspace", "tickets.buildPhaseWorkspace"],
  ["code", "common.code"],
  ["checks", "tickets.buildPhaseChecks"],
  ["review", "common.review"],
];

const phaseActivityKey = (
  phase: BuildPhaseId,
  c: TicketWorkspaceProps["change"],
  d: TicketWorkspaceProps["delivery"],
  vs: string | undefined,
  wait: string | null | undefined,
  corr: boolean,
): TranslationKey =>
  pick<TranslationKey>([
    [wait, "tickets.buildActivityComputeWait"],
    [corr, "tickets.buildActivityFixingChecks"],
    [
      phase === "workspace" && c?.runtimeState === "starting",
      "tickets.buildActivityStartingWorkspace",
    ],
    [phase === "workspace", "tickets.buildActivityPreparingWorkspace"],
    [phase === "code" && c?.buildTurnPurpose === "review", "tickets.buildActivityAddressingReview"],
    [
      phase === "code" && (c?.buildTurnState === "pending" || c?.buildTurnState === "dispatching"),
      "tickets.buildActivityDispatchingAgent",
    ],
    [phase === "code", "tickets.buildActivityWritingCode"],
    [phase === "checks" && d?.verificationComputeWait, "tickets.buildActivityChecksCapacity"],
    [phase === "checks" && PENDING_VER.has(vs ?? ""), "tickets.buildActivityPreparingChecks"],
    [phase === "checks", "tickets.buildActivityRunningChecks"],
    [d?.reviewState === "pending", "tickets.buildActivityPreparingReview"],
  ]) ?? "tickets.buildActivityRunningReview";

const isWsStarting = (c: TicketWorkspaceProps["change"], wait: string | null | undefined) =>
  Boolean(wait) ||
  !c ||
  c.state === "starting" ||
  c.runtimeState === "starting" ||
  (c.implementationState === "starting" && c.buildTurnState !== "running");

function resolveBuildStatus(o: {
  change?: TicketWorkspaceProps["change"];
  delivery?: TicketWorkspaceProps["delivery"];
  implementationBusy: boolean;
  computeWait?: string | null | undefined;
  trashed?: boolean | undefined;
  buildTodos?: readonly AgentTodoItem[] | undefined;
  buildActivity?: string | undefined;
}): BuildStatusView | undefined {
  const { change: c, delivery: d, implementationBusy: busy, computeWait: wait } = o;
  if (o.trashed || (c && TERMINAL_CHANGE.has(c.state))) return undefined;
  const vs = d?.verificationState ?? c?.verificationState;
  const paused = Boolean(d?.checksStopId);
  const corr = isActiveTurnState(d?.correctionState);
  const checks = !paused && (ACTIVE_VER.has(vs ?? "") || c?.state === "verifying");
  const review =
    !paused &&
    (d?.reviewState === "pending" ||
      d?.reviewState === "running" ||
      (vs === "succeeded" && !d?.reviewState && c?.implementationState === "committed" && !busy));
  if (!busy && !ACTIVE_CHANGE.has(c?.state ?? "") && !checks && !review && !corr) return undefined;
  const coding =
    c?.implementationState === "working" ||
    c?.buildTurnState === "running" ||
    c?.state === "working";
  const activePhase =
    pick<BuildPhaseId>([
      [corr || (c?.buildTurnPurpose === "review" && isActiveTurnState(c.buildTurnState)), "code"],
      [review && !busy, "review"],
      [checks && (!busy || c?.implementationState === "committed"), "checks"],
      [isWsStarting(c, wait) && !coding, "workspace"],
    ]) ?? "code";
  const idx = BUILD_PHASES.findIndex(([id]) => id === activePhase);
  return {
    phases: BUILD_PHASES.map(([id, labelKey], i) => ({
      id,
      labelKey,
      state: i < idx ? "done" : i === idx ? "active" : "upcoming",
    })),
    activePhase,
    activityKey: phaseActivityKey(activePhase, c, d, vs, wait, corr),
    buildActivity: o.buildActivity?.trim() || undefined,
    todos: o.buildTodos?.length ? o.buildTodos : undefined,
    verificationSummary: d?.verificationSummary?.trim() || undefined,
  };
}

const rec = (
  kind: TicketRecoveryAction["kind"],
  message: string,
  extra: Partial<TicketRecoveryAction> = {},
): TicketRecoveryAction => ({ kind, message, ...extra });
const act = (
  kind: TicketRecoveryAction["kind"],
  message: string,
  labelKey: TranslationKey,
  run: () => void,
) => rec(kind, message, { actionLabel: t(labelKey), run });

function resolveAlert(
  ws: TicketWorkspaceProps,
  c: NonNullable<TicketWorkspaceProps["change"]>,
  d: NonNullable<TicketWorkspaceProps["delivery"]>,
): TicketRecoveryAction | undefined {
  const unsub =
    c.state === "active" &&
    !d.reviewCurrent &&
    Boolean(d.verificationState) &&
    ((c.implementationState !== undefined && c.implementationState !== "committed") ||
      ["failed", "stopped"].includes(c.buildTurnState ?? ""));
  const pending = !unsub && PENDING_VER.has(d.verificationState ?? "");
  const active =
    c.state === "active" && ws.current.ticket.state !== "cancelled" && !ws.current.ticket.trashedAt;
  const msg = pick<string>([
    [d.checksStopId, t("tickets.checksDetailPaused")],
    [d.promotionFailure, d.promotionFailure ? plainFailureMessage(d.promotionFailure) : ""],
    [
      d.cleanupError,
      (d.promotionState === "succeeded"
        ? deliveryCleanupProgress(d.cleanupError ?? "")
        : undefined) ?? t("tickets.checksMainPreviewNotReady"),
    ],
    [
      pending && d.verificationPreparationFailure,
      t("tickets.checksLastPrepIssue", { issue: d.verificationPreparationFailure ?? "" }),
    ],
    [
      pending &&
        d.verificationComputeWait &&
        active &&
        !d.checksRetryAttemptId &&
        !d.reviewState &&
        !isActiveTurnState(d.correctionState),
      t("tickets.checksCapacityMessage"),
    ],
  ]);
  return msg ? rec("checks-alert", msg) : undefined;
}

function resolveStalled(
  ws: TicketWorkspaceProps,
  c: NonNullable<TicketWorkspaceProps["change"]>,
  d: TicketWorkspaceProps["delivery"],
  canDeliver: boolean,
): TicketRecoveryAction | undefined {
  if (TERMINAL_CHANGE.has(c.state) || isActiveTurnState(d?.correctionState)) return undefined;
  const ide: Partial<TicketRecoveryAction> =
    ws.canDevelop && ws.onOpenIDE
      ? { actionLabel: t("tickets.actionOpenIDE"), run: () => ws.onOpenIDE() }
      : {};
  const stopped = c.buildTurnState === "stopped" || c.implementationState === "stopped";
  const failed =
    stopped ||
    c.state === "failed" ||
    c.buildTurnState === "failed" ||
    c.implementationState === "failed";
  const href = d?.verificationState === "failed" ? forgejoSsoURL(d.actionRunUrl) : undefined;
  const ciExtra: Partial<TicketRecoveryAction> = href
    ? {
        actionLabel: t("common.viewCiLogs"),
        href,
        ...(ide.run ? { secondaryLabel: ide.actionLabel, secondaryRun: ide.run } : {}),
      }
    : ide;
  return pick([
    [
      failed,
      rec(
        "coding-failed",
        msgOr(c.failure, stopped ? "tickets.recoveryBuildStopped" : "tickets.recoveryBuildFailed"),
        ide,
      ),
    ],
    [
      d?.verificationState === "failed",
      rec("checks-failed", msgOr(d?.verificationSummary, "tickets.recoveryChecksFailed"), ciExtra),
    ],
    [
      !canDeliver && d?.reviewState === "changes-requested",
      rec(
        "changes-requested",
        msgOr(d?.reviewSummary, "tickets.recoveryReviewChangesRequested"),
        ide,
      ),
    ],
  ]);
}

function resolveTicketRecoveryAction(o: {
  workspace: TicketWorkspaceProps;
  implementationBusy: boolean;
  canDeliver: boolean;
}): TicketRecoveryAction | undefined {
  const { workspace: ws, implementationBusy: busy, canDeliver } = o;
  const { change: c, delivery: d } = ws;
  if (ws.current.ticket.trashedAt || !c) return undefined;
  if (
    ws.canDevelop &&
    ws.onRetryPromotion &&
    c.state === "delivering" &&
    d?.mergeState === "succeeded" &&
    d.promotionState === "failed" &&
    d.promotionId
  )
    return act(
      "retry-promotion",
      msgOr(d.promotionFailure, "tickets.checksMainPreviewNeedsAttention"),
      "tickets.actionRetryMainPreview",
      () => ws.onRetryPromotion?.(c.id),
    );
  if (busy) return undefined;
  const canRetryRev =
    c.state === "active" ||
    (["starting", "failed"].includes(c.state) &&
      ["stopped", "failed"].includes(c.runtimeState ?? ""));
  const quick = pick([
    [
      ws.canDevelop && ws.onResumeChecks && (d?.checksStopId || d?.checksRetryAttemptId),
      act(
        "resume-checks",
        d?.checksStopId
          ? t("tickets.checksDetailPaused")
          : msgOr(d?.verificationPreparationFailure, "tickets.checksEnvFailed"),
        d?.checksStopId ? "tickets.actionResumeChecks" : "tickets.actionRetryChecks",
        () => ws.onResumeChecks?.(c.id),
      ),
    ],
    [
      !canDeliver && ws.onRetryReview && canRetryRev && RETRY_REVIEW.has(d?.reviewState ?? ""),
      act(
        "retry-review",
        t(
          d?.reviewState === "incomplete"
            ? "common.autoReviewIncomplete"
            : "tickets.checksAutoReviewInterrupted",
        ),
        "tickets.actionRetryReview",
        () => ws.onRetryReview?.(c.id),
      ),
    ],
  ]);
  return quick ?? resolveStalled(ws, c, d, canDeliver) ?? (d ? resolveAlert(ws, c, d) : undefined);
}

type StatusOpts = Record<
  | "hasProposal"
  | "editing"
  | "hasChanges"
  | "saving"
  | "savedDocument"
  | "technicalDirty"
  | "canInterview"
  | "implementationBusy"
  | "canDeliver"
  | "requirementsIncomplete",
  boolean
> & {
  workspace: TicketWorkspaceProps;
  editorError: string | undefined;
  technical: TechnicalDesignRevision | undefined;
  incompleteReason: string;
  visibleDisabledReason: string | undefined;
};

const badge = (labelKey: TranslationKey, live = false) => ({ labelKey, live });
const bnr = (message: string, actionable: boolean, hasActionReasonId = true) => ({
  message,
  actionable,
  hasActionReasonId,
});

function resolveBanner(o: StatusOpts): TicketStatusView["banner"] {
  const { workspace: ws, hasProposal, technicalDirty: dirty, requirementsIncomplete: inc } = o;
  const { ticket } = ws.current;
  if (ws.computeWait || ticket.trashedAt || ticket.convertedToEpicId) return undefined;
  const passive = !ws.change && !o.visibleDisabledReason;
  return pick([
    [dirty, bnr(t("tickets.bannerTechnicalDirty"), true)],
    [hasProposal && !ws.planningBusy, bnr(t("tickets.bannerProposalReview"), true, inc)],
    [inc && !ws.planningBusy && !ws.awaitingAnswer, bnr(o.incompleteReason, true)],
    [passive && ws.awaitingAnswer && inc, bnr(t("tickets.progressInterviewWaiting"), false)],
    [passive && ws.planningBusy, bnr(t("tickets.actionReasonPlanningBusy"), false)],
    [
      passive && ws.current.technicalPlanningPending && inc,
      bnr(t("tickets.bannerTechPlanningUnfinished"), false),
    ],
  ]);
}

export function resolveTicketStatusView(o: StatusOpts): TicketStatusView {
  const { workspace: ws, hasProposal, technical, technicalDirty: dirty } = o;
  const { ticket } = ws.current;
  const saveFeedback =
    pick<TicketStatusView["saveFeedback"]>([
      [o.saving, "saving"],
      [o.editorError, "error"],
      [o.editing && o.hasChanges && hasProposal, "proposal-private"],
      [o.editing && o.hasChanges, "dirty"],
      [o.savedDocument, "saved"],
    ]) ?? "idle";
  const tp = ws.current.technicalPlanningPending;
  const planningActive = Boolean(
    !ws.change &&
      !hasProposal &&
      tp &&
      (ws.planningBusy ||
        (ws.clarificationAction.status && Boolean(ws.clarificationAction.working))),
  );
  const technicalBadge =
    !ws.change && !hasProposal && ticket.state === "ready" && ws.latestRevision
      ? pick([
          [dirty, badge("tickets.badgeEditingDesign")],
          [tp && planningActive, badge("tickets.badgeTechPlanningInProgress", true)],
          [tp, badge("tickets.badgeDesignPending")],
          [
            technicalDesignStale(technical, ws.latestRevision.id),
            badge("tickets.badgeDesignStale"),
          ],
          [
            ws.current.technicalDesignPresent && !ws.canDevelop,
            badge("tickets.badgeDevReviewRequired"),
          ],
        ])
      : undefined;
  const banner = resolveBanner(o);
  const clarificationStatus =
    o.canInterview && ws.clarificationAction.status && !planningActive
      ? ws.clarificationAction.label
      : undefined;
  const buildStatus = resolveBuildStatus({
    change: ws.change,
    delivery: ws.delivery,
    implementationBusy: o.implementationBusy,
    computeWait: ws.computeWait,
    trashed: Boolean(ticket.trashedAt),
    buildTodos: ws.buildTodos,
    buildActivity: ws.buildActivity,
  });
  const rawRec = resolveTicketRecoveryAction({
    workspace: ws,
    implementationBusy: o.implementationBusy,
    canDeliver: o.canDeliver,
  });
  const recovery =
    rawRec &&
    (!buildStatus ||
      (rawRec.kind === "checks-alert" && Boolean(ws.delivery?.verificationPreparationFailure)))
      ? rawRec
      : undefined;
  return {
    saveFeedback,
    ...(technicalBadge ? { technicalBadge } : {}),
    ...(clarificationStatus ? { clarificationStatus } : {}),
    ...(banner ? { banner } : {}),
    ...(buildStatus ? { buildStatus } : {}),
    ...(recovery ? { recovery } : {}),
  };
}
