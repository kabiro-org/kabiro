import { deliveryCleanupProgress } from "#domain/interface";
import type { AgentMessage, AgentTodoItem } from "../../agents/agent/contracts";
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

export function documentChangedSinceImplementation(
  docs: readonly DocFields[],
  impl: { id: string; approvedAt?: string | null | undefined } | undefined,
) {
  const cur = docs[0];
  const at = Date.parse(impl?.approvedAt ?? "");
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

const isSparseTicketBody = (markdown: string): boolean => {
  const trimmed = markdown.trim();
  return (
    trimmed.length < 120 && !/^#{1,6}\s/m.test(trimmed) && !/^(?:[-*+]|\d+\.)\s/m.test(trimmed)
  );
};

export const isSparseInterviewMode = (o: {
  hasRevision: boolean;
  hasProposal: boolean;
  hasChange: boolean;
  interviewActive: boolean;
  body: string;
}): boolean =>
  !o.hasRevision &&
  !o.hasProposal &&
  !o.hasChange &&
  o.interviewActive &&
  isSparseTicketBody(o.body);

const NOISE_TOOL_RE =
  /(?:^|_)(?:read|read_file|grep|search|glob|list|ls|find|todowrite|todo_write|update_plan|webfetch|websearch|skill)$/;
const EDIT_TOOL_RE = /(?:^|_)(?:edit|write|patch|apply_patch|multiedit|create_file|delete_file)$/;
const COMMAND_TOOL_RE = /(?:^|_)(?:bash|shell|exec|terminal|run_command)$/;

export type BuildLogEntry = {
  readonly id: string;
  readonly kind: "edit" | "command" | "milestone" | "tool";
  readonly label: string;
  readonly detail?: string | undefined;
  readonly status: "running" | "done" | "error";
};

function concisePath(path: string): { name: string; parent?: string | undefined } {
  const parts = path.split("/").filter(Boolean);
  const name = parts.at(-1) ?? path;
  const parent = parts.length > 1 ? parts.slice(-3, -1).join("/") : undefined;
  return { name, ...(parent ? { parent } : {}) };
}

function summarizeMilestone(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const first = clean.split(/(?<=[.!?])\s+/)[0] ?? clean;
  return first.length > 140 ? `${first.slice(0, 137).trimEnd()}…` : first;
}

function toolLogStatus(status: string | undefined): BuildLogEntry["status"] {
  if (status === "error") return "error";
  return status === "completed" ? "done" : "running";
}

function projectBuildLogMessage(
  msg: AgentMessage,
): { entry: BuildLogEntry; editKey?: string | undefined; editPath?: string | undefined } | null {
  if (msg.role === "assistant") {
    const summary = summarizeMilestone(msg.text);
    return summary
      ? { entry: { id: msg.id, kind: "milestone", label: summary, status: "done" } }
      : null;
  }
  if (msg.role !== "tool") return null;
  const toolName = msg.activity?.name?.trim().toLowerCase() ?? "";
  if (NOISE_TOOL_RE.test(toolName)) return null;
  const status = toolLogStatus(msg.activity?.status);

  if (EDIT_TOOL_RE.test(toolName)) {
    const path = msg.activity?.navigation?.path?.trim();
    const info = path ? concisePath(path) : undefined;
    const label = info?.name ?? msg.text.trim();
    if (!label) return null;
    return {
      editKey: path ?? label,
      editPath: path,
      entry: {
        id: msg.id,
        kind: "edit",
        label,
        ...(info?.parent ? { detail: info.parent } : {}),
        status,
      },
    };
  }

  const text = msg.text.replace(/\s+/g, " ").trim();
  if (!text) return null;
  const label = text.length > 110 ? `${text.slice(0, 107).trimEnd()}…` : text;
  return {
    entry: {
      id: msg.id,
      kind: COMMAND_TOOL_RE.test(toolName) ? "command" : "tool",
      label,
      status,
    },
  };
}

export function extractBuildLog(messages: readonly AgentMessage[] | undefined): {
  entries: BuildLogEntry[];
  editedFilesCount: number;
} {
  if (!messages?.length) return { entries: [], editedFilesCount: 0 };
  const editedKeys = new Set<string>();
  const raw: Array<{ entry: BuildLogEntry; editKey?: string | undefined }> = [];

  for (const msg of messages) {
    const projected = projectBuildLogMessage(msg);
    if (!projected) continue;
    if (projected.editKey) {
      editedKeys.add(projected.editKey);
      const prevIdx = raw.findIndex((item) => item.editKey === projected.editKey);
      if (prevIdx >= 0) raw.splice(prevIdx, 1);
    }
    raw.push({ entry: projected.entry, editKey: projected.editKey });
  }

  return { entries: raw.slice(-8).map((item) => item.entry), editedFilesCount: editedKeys.size };
}

type BuildPhaseId = "workspace" | "code" | "checks" | "review";
export type BuildStatusView = {
  activePhase: BuildPhaseId;
  activityKey: TranslationKey;
  buildActivity: string | undefined;
  todos: readonly AgentTodoItem[] | undefined;
  logEntries: readonly BuildLogEntry[];
  editedFilesCount: number;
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

function resolveActiveBuildPhase(o: {
  change: TicketWorkspaceProps["change"];
  implementationBusy: boolean;
  computeWait: string | null | undefined;
  corr: boolean;
  checks: boolean;
  review: boolean;
}): BuildPhaseId {
  const { change: c, implementationBusy: busy } = o;
  const coding =
    c?.implementationState === "working" ||
    c?.buildTurnState === "running" ||
    c?.state === "working";
  return (
    pick<BuildPhaseId>([
      [o.corr || (c?.buildTurnPurpose === "review" && isActiveTurnState(c.buildTurnState)), "code"],
      [o.review && !busy, "review"],
      [o.checks && (!busy || c?.implementationState === "committed"), "checks"],
      [isWsStarting(c, o.computeWait) && !coding, "workspace"],
    ]) ?? "code"
  );
}

function resolveBuildStatus(o: {
  change?: TicketWorkspaceProps["change"];
  delivery?: TicketWorkspaceProps["delivery"];
  implementationBusy: boolean;
  computeWait?: string | null | undefined;
  trashed?: boolean | undefined;
  buildTodos?: readonly AgentTodoItem[] | undefined;
  buildActivity?: string | undefined;
  buildMessages?: readonly AgentMessage[] | undefined;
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
  const activePhase = resolveActiveBuildPhase({
    change: c,
    implementationBusy: busy,
    computeWait: wait,
    corr,
    checks,
    review,
  });
  const log = extractBuildLog(o.buildMessages);
  const actionRunUrl = activePhase === "checks" ? forgejoSsoURL(d?.actionRunUrl) : undefined;
  return {
    activePhase,
    activityKey: phaseActivityKey(activePhase, c, d, vs, wait, corr),
    buildActivity: o.buildActivity?.trim() || undefined,
    todos: o.buildTodos?.length ? o.buildTodos : undefined,
    logEntries: log.entries,
    editedFilesCount: log.editedFilesCount,
    ...(actionRunUrl ? { actionRunUrl } : {}),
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

function resolveTicketRecoveryAction(
  ws: TicketWorkspaceProps,
  busy: boolean,
  canDeliver: boolean,
): TicketRecoveryAction | undefined {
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
  return (
    pick([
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
    ]) ??
    resolveStalled(ws, c, d, canDeliver) ??
    (d ? resolveAlert(ws, c, d) : undefined)
  );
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
  const interviewing = Boolean(ws.interviewActive || ws.awaitingAnswer);
  return pick([
    [dirty, bnr(t("tickets.bannerTechnicalDirty"), true)],
    [hasProposal && !ws.planningBusy, bnr(t("tickets.bannerProposalReview"), true, inc)],
    [inc && !ws.planningBusy && !interviewing, bnr(o.incompleteReason, true)],
    [
      passive && ws.planningBusy && !interviewing,
      bnr(t("tickets.actionReasonPlanningBusy"), false),
    ],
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
  const sparseInterview = isSparseInterviewMode({
    hasRevision: Boolean(ws.latestRevision),
    hasProposal,
    hasChange: Boolean(ws.change),
    interviewActive: Boolean(ws.interviewActive || ws.awaitingAnswer),
    body: ws.current.ticket.description,
  });
  const clarificationStatus =
    o.canInterview && ws.clarificationAction.status && !planningActive && !sparseInterview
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
    buildMessages: ws.buildMessages,
  });
  const rawRec = resolveTicketRecoveryAction(ws, o.implementationBusy, o.canDeliver);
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
