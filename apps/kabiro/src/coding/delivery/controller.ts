import { and, eq, inArray, isNotNull, isNull, ne, notExists, or, sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { notifyChangeById, notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import {
  project,
  reviewFeedback as RF,
  ticket as T,
  ticketConversation,
  verification as V,
  workspace,
} from "#db/schema";
import { changeIdentity } from "#domain/digests";
import type { CodingReasoning } from "#domain/models";
import { isCompleteRequirement } from "#domain/requirement";
import {
  assessBlastRadius,
  candidateReviewResultInput,
  evaluateCarriedApproval,
  mergeBlastRadius,
} from "#domain/review";
import { ForgeConflictError, isTransientForgeError } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { activeRuns } from "../../agents/active-runs";
import { requireDeliveredPrerequisites } from "../../planning/tickets/service";
import {
  projectAccessIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
} from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { admitTokenUsageIn, policyIn } from "../../platform/usage/policy";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { createKeyedQueue } from "../../shared/singleflight";
import type { RequestActorLister } from "../runtime/api";
import type { ChangeCodeDiff, DeliveryView, TicketDeliverySummary } from "./contracts";
import {
  advanceQueueHead,
  dequeueDeliveryTicket,
  enqueueApprovedTicket,
  ensurePullRequest,
  type RetryDeliveryStep,
  retryDeliveryStep,
} from "./promotion";
import { sha256Hex } from "./provenance";
import {
  type AgentController,
  activeDeliveryWhere,
  buildDeliveryView,
  checkReadyForDelivery,
  type Database,
  type DeliveryIntegration,
  type DeliveryState,
  type ForgeClient,
  failureMessage,
  getDeliveryView,
  hasActiveAgentTurn,
  isAutoQueueEligible,
  isReviewReady,
  listReconcilableChanges,
  loadDeliveryState,
  loadDeliverySummaries,
  makeReviewSummary,
  nextDeliveryAction,
  notifyIf,
  notifyTicketAndChange,
  patchTicket,
  preDeliveryWhere,
  prNum,
  promptAutomaticRepair,
  queuedDeliveryWhere,
  type RuntimeController,
} from "./state";
import {
  createActionsReconciler,
  createDeliveryVerification,
  type ReconcileFollowUp,
} from "./verification";

export type ImplementationAdmission = {
  codingReasoning?: CodingReasoning;
  text?: string;
  expectedBaseSHA?: string;
  admitBuild(tx: DbExecutor, changeID: string): Promise<unknown>;
};
type RetryStepInput =
  { kind: "bootstrap"; verificationID: string } | { kind: "review"; previousReviewID: string };

const isActiveImpl = (row: { branchName: string | null; mergeSha: string | null }) =>
  Boolean(row.branchName && !row.mergeSha);

const loadTicketRow = (db: DbExecutor, ticketID: string) =>
  db
    .select({
      projectID: T.projectId,
      state: T.state,
      version: T.version,
      currentContent: T.currentContent,
      requirementApprovedAt: T.requirementApprovedAt,
      branchName: T.branchName,
      baseSha: T.baseSha,
      mergeSha: T.mergeSha,
      headSha: T.headSha,
      codingStoppedAt: T.codingStoppedAt,
      codingAdmission: T.codingAdmission,
      deliveryApproval: T.deliveryApproval,
      trashed: query<boolean>`(${T.trashedAt} IS NOT NULL)`,
      repositoryURL: project.repositoryUrl,
      defaultBranch: project.defaultBranch,
      workspaceId: workspace.id,
      workspaceState: query<string | null>`NULL`,
    })
    .from(T)
    .innerJoin(project, eq(project.id, T.projectId))
    .leftJoin(workspace, and(eq(workspace.ticketId, T.id), eq(workspace.kind, "ticket")))
    .where(eq(T.id, ticketID))
    .then(([row]) => row);

async function readCommissionableTicket(db: DbExecutor, ticketID: string) {
  const meta = await loadTicketRow(db, ticketID);
  if (!meta) throw new CommandError("not-found", "Ticket not found");
  if (meta.trashed || meta.state === "cancelled" || meta.state === "done")
    throw new CommandError("conflict", "Completed or trashed Tickets cannot start implementation");
  return meta;
}

async function admitTicketImplementationIn(
  tx: DbExecutor,
  ticketID: string,
  userID: string,
  meta: { repositoryURL: string; defaultBranch: string },
  defaultBranch: { name: string; headSha: string } | undefined,
) {
  const locked = await readCommissionableTicket(tx, ticketID);
  if (!locked.currentContent || !isCompleteRequirement(locked.currentContent))
    throw new CommandError("conflict", "Finish the current specification before implementing.");
  const activeRun = activeRuns.byTicket(ticketID);
  if (activeRun && activeRun.changeId === null)
    throw new CommandError("conflict", "Wait for the Requirements response before implementing.");
  const approve = locked.requirementApprovedAt
    ? {}
    : {
        requirementApprovedAt: query`now()`,
        requirementApprovedBy: userID,
        requirementDigest: sha256Hex(locked.currentContent),
      };
  if (!isActiveImpl(locked)) {
    if (
      !defaultBranch ||
      locked.repositoryURL !== meta.repositoryURL ||
      locked.defaultBranch !== meta.defaultBranch
    )
      throw new CommandError("conflict", "Project repository changed during Change commissioning");
    const [updated] = await tx
      .update(T)
      .set({
        ...approve,
        branchName: locked.branchName ?? changeIdentity(ticketID).branchName,
        baseSha: defaultBranch.headSha,
        codingStoppedAt: null,
        deliveryError: null,
        state: "in-progress",
        version: query`${T.version} + 1`,
        updatedAt: query`now()`,
      })
      .where(
        and(
          eq(T.id, ticketID),
          eq(T.version, locked.version),
          isNotNull(T.currentContent),
          locked.requirementApprovedAt ? undefined : isNull(T.requirementApprovedAt),
        ),
      )
      .returning({ id: T.id });
    if (!updated)
      throw new CommandError("conflict", "Finish the current specification before implementing.");
    await notifyTicketAndChange(tx, locked.projectID, ticketID);
  } else {
    if (!locked.requirementApprovedAt) {
      const [approved] = await tx
        .update(T)
        .set({ ...approve, version: query`${T.version} + 1` })
        .where(
          and(
            eq(T.id, ticketID),
            eq(T.version, locked.version),
            isNull(T.requirementApprovedAt),
            isNotNull(T.currentContent),
          ),
        )
        .returning({ id: T.id });
      if (!approved)
        throw new CommandError("conflict", "Specification changed while commissioning; retry.");
    }
    await notifyInvalidation(
      tx,
      ticketInvalidationEvents({
        projectId: locked.projectID,
        ticketId: ticketID,
        planning: true,
        conversation: true,
      }),
    );
  }
  await tx
    .update(ticketConversation)
    .set({
      mode: "build",
      updatedAt: query`now()`,
    })
    .where(and(eq(ticketConversation.ticketId, ticketID), ne(ticketConversation.mode, "build")));
}

function buildReviewRepairPrompt(
  commitSHA: string | null,
  result: unknown,
  scenarios?: readonly Record<string, unknown>[] | undefined,
): string {
  const findings = candidateReviewResultInput
    .parse(result)
    .findings.filter((f) => f.severity === "blocking");
  const failedScenarios = (scenarios ?? []).filter((s) => s["status"] === "failed");
  return [
    `Independent review of commit ${commitSHA} found these reproducible defects within the approved scope:`,
    ...findings.map(
      (f, i) =>
        `${i + 1}. ${f.title}${f.path ? ` (${f.path}${f.line ? `:${f.line}` : ""})` : ""}\n${f.explanation}\nReproduction: ${f.reproduction}`,
    ),
    ...(failedScenarios.length
      ? [
          "Failed Evidence Deck scenarios:\n" +
            failedScenarios
              .map(
                (s) =>
                  `- ${String(s["title"] ?? "Scenario")}\n  Expected: ${String(s["expected"] ?? "")}\n  Observed: ${typeof s["observed"] === "string" ? s["observed"] : "(none)"}`,
              )
              .join("\n"),
        ]
      : []),
    "Add or extend regression coverage for each fixed defect where the existing test toolchain supports it. Do not replace failing checks with skipped or weaker tests.",
    "Fix these defects in the retained checkout, preserve unrelated human edits and run the relevant checks. Do not weaken tests, expand scope for cosmetic preferences, commit or push. Kabiro will submit the corrected candidate for new exact Verification and independent review.",
  ].join("\n\n");
}

function needsDeliveryFollowUp(state: DeliveryState | null): boolean {
  if (!state) return false;
  const v = state.verification;
  if (
    v?.runnerID ||
    (v?.actorState && !["stopped", "failed"].includes(v.actorState)) ||
    (state.deliveryApproval && !state.mergeSha)
  )
    return true;
  return (
    nextDeliveryAction(state) === "verify-and-review" &&
    (!v ||
      ["pending", "running"].includes(v.state) ||
      (v.state === "succeeded" &&
        (!state.latestReview || ["pending", "running"].includes(state.latestReview.state))))
  );
}

export function createDeliveryController(
  database: Database,
  runtime: RuntimeController,
  agent: AgentController,
  retireBranch: (ticketID: string) => Promise<void>,
  forgeBinding: { client: ForgeClient; owner: string },
  options?: {
    integration?: DeliveryIntegration;
    protectNewBranch?: (ticketID: string) => Promise<void>;
    onDelivered?: (projectID: string, ticketID: string, userID: string) => Promise<void>;
  },
) {
  const db = database.db;
  const forge = forgeBinding.client;
  const { integration, protectNewBranch, onDelivered } = options ?? {};
  const mergeQueue = createKeyedQueue();
  let sweeping = false;
  let closing: Promise<void> | undefined;
  const checks = createDeliveryVerification(database, runtime, forge, agent);
  const reconciler = createActionsReconciler({
    baseRetryMs: 10_000,
    watchDelayMs: 5_000,
    reconcile: reconcilePass,
  });

  const deliveryDeps = { database, runtime, forge, agent, retireBranch, onDelivered };

  async function advanceProjectQueue(projectID: string): Promise<{
    progressed: boolean;
    watchTicketID: string | null;
  }> {
    return mergeQueue.run(projectID, async () => {
      let progressed = false;
      for (let step = 0; step < 16; step++) {
        const out = await advanceQueueHead(deliveryDeps, projectID, {
          integration,
          ensureChecks: (st, repo, pr, opts) => checks.ensure(st, repo, pr, opts),
          cancelStaleChecks: (tid, repo, keep) => checks.cancel(tid, repo, keep),
        });
        if (out.result === "empty") return { progressed, watchTicketID: null };
        if (out.result === "watch") {
          if (out.headTicketID && !reconciler.isClosed())
            reconciler.watch.schedule(out.headTicketID, 5_000);
          return { progressed, watchTicketID: out.headTicketID };
        }
        progressed = true;
      }
      return { progressed, watchTicketID: null };
    });
  }

  async function commissionChange(ticketID: string, userID: string, impl: ImplementationAdmission) {
    if (!impl) throw new CommandError("invalid", "Use Implement with complete saved requirements.");
    const meta = await readCommissionableTicket(db, ticketID);
    await projectAuthorityIn(db, userID, meta.projectID);
    await admitTokenUsageIn(db, meta.projectID);
    let defaultBranch: { name: string; headSha: string } | undefined;
    if (!isActiveImpl(meta)) {
      await requireDeliveredPrerequisites(db, meta.projectID, ticketID);
      const resolved = await forge.getDefaultBranch(
        forgeRepositoryFromURL(
          meta.repositoryURL,
          () => new Error("Project repository is not on the configured Forge"),
        ),
      );
      if (resolved.name !== meta.defaultBranch)
        throw new Error("Project default branch does not match Forge");
      if (impl.expectedBaseSHA && resolved.headSha !== impl.expectedBaseSHA)
        throw new CommandError(
          "conflict",
          "The default branch changed after monitoring diagnosis. Review the incident against the current source.",
        );
      defaultBranch = resolved;
    }
    let rollback: (() => void | Promise<void>) | undefined;
    try {
      return await db.transaction(async (tx) => {
        await admitTicketImplementationIn(tx, ticketID, userID, meta, defaultBranch);
        const admitted = (await impl.admitBuild(tx, ticketID)) as
          | { commit?: () => void; rollback?: () => void | Promise<void> }
          | undefined;
        rollback = admitted?.rollback;
        return {
          changeID: ticketID,
          ...(defaultBranch ? { defaultBranch } : {}),
          ...(admitted?.commit ? { commit: admitted.commit } : {}),
          ...(admitted?.rollback ? { rollback: admitted.rollback } : {}),
        };
      });
    } catch (cause) {
      await rollback?.();
      throw cause;
    }
  }

  async function activateBranch(
    ticketID: string,
    defaultBranch?: { name: string; headSha: string },
  ): Promise<"activated" | "retry" | "noop"> {
    if (reconciler.isClosed()) return "noop";
    const row = await loadTicketRow(db, ticketID);
    if (
      !row ||
      row.mergeSha ||
      row.deliveryApproval ||
      row.codingStoppedAt ||
      row.headSha ||
      !row.branchName ||
      !row.baseSha ||
      row.workspaceId
    )
      return "noop";
    const repo = forgeRepositoryFromURL(row.repositoryURL);
    try {
      const existing = defaultBranch ? null : await forge.getBranch(repo, row.branchName);
      if (existing) {
        if (existing.headSha !== row.baseSha)
          throw new ForgeConflictError(
            `Branch ${row.branchName} exists at ${existing.headSha}, expected ${row.baseSha}`,
          );
      } else {
        await protectNewBranch?.(ticketID);
        await forge.ensureBranch(repo, row.branchName, row.baseSha);
      }
      reconciler.watch.reset(ticketID);
      // Coding owns admission recovery when present; isolated Delivery also recovers its own.
      if (!activeRuns.byTicket(ticketID))
        await patchTicket(
          db,
          and(
            eq(T.id, ticketID),
            activeDeliveryWhere(),
            isNull(T.headSha),
            row.codingAdmission && !("recover" in agent)
              ? eq(query<string>`${T.codingAdmission}->>'id'`, row.codingAdmission.id)
              : isNull(T.codingAdmission),
            notExists(
              db
                .select({ id: workspace.id })
                .from(workspace)
                .where(and(eq(workspace.ticketId, T.id), eq(workspace.kind, "ticket"))),
            ),
          ),
          {
            codingAdmission: null,
            codingStoppedAt: query`now()`,
            deliveryError:
              "Coding startup was interrupted before its Workspace was created. Start it again.",
          },
          ticketID,
        );
      await notifyChangeById(db, ticketID);
      return "activated";
    } catch (cause) {
      if (isTransientForgeError(cause)) return "retry";
      reconciler.watch.reset(ticketID);
      await patchTicket(
        db,
        and(eq(T.id, ticketID), activeDeliveryWhere(), isNull(T.headSha)),
        {
          deliveryError: cause instanceof Error ? cause.message : "branch creation failed",
          version: query`${T.version} + 1`,
        },
        ticketID,
      );
      return "noop";
    }
  }

  const reconcile = (ticketID: string): Promise<void> => reconciler.run(ticketID).then(() => {});

  async function ensureReviewRecord(state: DeliveryState, verificationID: string) {
    if (state.latestReview) return state.latestReview;
    const [created] = await db
      .update(V)
      .set({ reviewId: crypto.randomUUID(), reviewState: "pending", updatedAt: query`now()` })
      .where(and(eq(V.id, verificationID), isNull(V.reviewId)))
      .returning({ id: V.reviewId, state: V.reviewState, result: V.reviewResult });
    if (!created?.id || !created.state) return null;
    await notifyIf(db, [{ id: created.id }], state.id);
    state.latestReview = makeReviewSummary(created.id, created.state, created.result);
    return state.latestReview;
  }

  type PullRequestFiles = Awaited<ReturnType<ForgeClient["listPullRequestFiles"]>> | null;
  function reviewChangedFiles(state: DeliveryState, listed?: PullRequestFiles) {
    const prNumber = prNum(state.prNumber);
    if (!prNumber) return undefined;
    if (!listed?.files.length) return undefined;
    return [
      `Changed files in PR #${prNumber} (${listed.files.length}${listed.truncated ? "+" : ""} file${listed.files.length === 1 ? "" : "s"}):`,
      ...listed.files.map(
        (f) =>
          `- [${f.status}] ${f.previousFilename ? `${f.previousFilename} -> ` : ""}${f.filename} (+${f.additions}/-${f.deletions})`,
      ),
      ...(listed.truncated ? ["- (file list truncated by Forgejo)"] : []),
    ]
      .join("\n")
      .slice(0, 8_192);
  }

  async function settleCarriedApproval(
    state: DeliveryState,
    verificationState: string,
    review: NonNullable<DeliveryState["latestReview"]>,
  ) {
    const carried = state.carriedApproval;
    if (!carried) return;
    const currentCandidate = and(
      eq(T.id, state.id),
      eq(T.headSha, state.commitSHA ?? ""),
      preDeliveryWhere(),
      query`${T.carriedApproval} = ${JSON.stringify(carried)}::jsonb`,
    );
    const openRows = await db
      .select({ id: RF.id })
      .from(RF)
      .where(and(eq(RF.ticketId, state.id), ne(RF.state, "resolved")));
    const parsedResult = review.result ? candidateReviewResultInput.safeParse(review.result) : null;
    const verdict = evaluateCarriedApproval({
      carried,
      currentCommitSha: state.commitSHA,
      requirementApprovedAt: state.requirementApprovedAt?.toISOString() ?? null,
      verificationState,
      reviewState: review.state,
      reviewResult: parsedResult?.success ? parsedResult.data : null,
      blastRadius: state.blastRadius ?? null,
      openFeedbackIds: openRows.map((r) => r.id),
    });
    if (verdict.eligible) {
      const settled = await db.transaction(async (tx) => {
        if (!(await patchTicket(tx, currentCandidate, { carriedApproval: null }, state.id)))
          return false;
        if (carried.feedbackIds.length > 0)
          await tx
            .update(RF)
            .set({ state: "resolved" })
            .where(and(eq(RF.ticketId, state.id), inArray(RF.id, carried.feedbackIds)));
        return true;
      });
      if (!settled) return;
      await api
        .approve(state.id, carried.approvedBy)
        .catch(reportFailure("Carried approval auto-delivery"));
      return;
    }
    if (state.commitSHA && state.commitSHA !== carried.fromCommitSha)
      await patchTicket(db, currentCandidate, { carriedApproval: null }, state.id);
  }

  async function ensureCandidateReview(
    state: DeliveryState,
    listed?: PullRequestFiles,
  ): Promise<void> {
    const v = state.verification;
    if (v?.state !== "succeeded" || v.commitSHA !== state.commitSHA || state.codingAdmission)
      return;
    const review = await ensureReviewRecord(state, v.id);
    if (!review || hasActiveAgentTurn(state.id)) return;
    if (review.state === "pending") {
      if (!agent.review) throw new Error("Independent candidate review is not configured");
      await agent.review(state.id, review.id, state.userID, reviewChangedFiles(state, listed));
      review.state = "running";
      return;
    }
    if (isReviewReady(review)) {
      await settleCarriedApproval(state, v.state, review);
      return;
    }
    if (review.state !== "changes-requested") return;
    const prompted = await promptAutomaticRepair(db, agent, {
      ticketID: state.id,
      verificationID: v.id,
      userID: state.userID,
      commandID: review.id,
      promptText: buildReviewRepairPrompt(
        state.commitSHA,
        review.result,
        v.reviewScenarios as readonly Record<string, unknown>[] | undefined,
      ),
      column: "reviewRepairPromptedAt",
      limitError:
        "Automatic correction paused after three failed candidates. Review the findings and resume Build manually.",
    });
    if (prompted) {
      state.hasActiveTurn = true;
    }
  }

  async function syncBase(state: DeliveryState, repo: ReturnType<typeof forgeRepositoryFromURL>) {
    if (!integration || !state.baseSHA) return { stop: false, state };
    const base = await forge.getDefaultBranch(repo);
    if (base.headSha === state.baseSHA) return { stop: false, state };
    const res = await integration.reconcile(state.id, base.headSha);
    if (res.outcome !== "integrated" && res.outcome !== "up-to-date") return { stop: true, state };
    const updated = await loadDeliveryState(db, state.id, forge);
    return updated?.baseSHA === base.headSha
      ? { stop: false, state: updated }
      : { stop: true, state };
  }

  async function stopInactiveDelivery(
    initial: DeliveryState,
    action: "cancel" | "noop",
    repo: ReturnType<typeof forgeRepositoryFromURL>,
  ) {
    if (action === "cancel") {
      await checks.cancel(initial.id, repo);
      if (initial.verification)
        Object.assign(initial.verification, { runnerID: null, actorState: "stopped" });
    }
    if (initial.mergeSha || initial.deliveredAt || initial.codingStoppedAt)
      await checks.release(initial.id, repo);
    return { progressed: action === "cancel", state: initial };
  }

  async function persistCommitBlastRadius(
    state: DeliveryState,
    repo: ReturnType<typeof forgeRepositoryFromURL>,
    pr: NonNullable<DeliveryState["pullRequest"]>,
  ) {
    const v = state.verification;
    const needsReview =
      v?.state === "succeeded" && (!state.latestReview || state.latestReview.state === "pending");
    if (
      !v ||
      (v.changedFiles != null && !needsReview) ||
      pr.headSha !== state.commitSHA ||
      typeof forge.listPullRequestFiles !== "function"
    )
      return;
    const listed = await forge
      .listPullRequestFiles(repo, pr.number, { includePatches: false })
      .catch(() => null);
    if (!listed) return null;
    if (v.changedFiles != null) return listed;
    const changedFiles = listed.files.map((f) => f.filename).slice(0, 100);
    const deterministic = assessBlastRadius(listed.files, { truncated: listed.truncated });
    const [updated] = await db
      .update(V)
      .set({ changedFiles, blastRadius: deterministic, updatedAt: query`now()` })
      .where(and(eq(V.id, v.id), isNull(V.changedFiles)))
      .returning({ id: V.id });
    if (updated) await notifyIf(db, [updated], state.id);
    v.changedFiles = changedFiles;
    v.blastRadius = deterministic;
    state.hasDeterministicBlastRadius = true;
    state.blastRadius = mergeBlastRadius(deterministic, state.blastRadius);
    return listed;
  }

  async function maybeAutoQueue(state: DeliveryState): Promise<boolean> {
    if (state.deliveryApproval || !state.commitSHA || !state.baseSHA) return false;
    // Fail CLOSED if policy cannot be read: governance errors must never bypass human review.
    let policyAllowsAutoQueue = false;
    try {
      const pol = await policyIn(db, state.projectID);
      policyAllowsAutoQueue =
        pol.effective.autoQueueLowBlastRadius && pol.effective.deliveryPolicy === "standard";
    } catch {
      return false;
    }
    const safetyLevel = state.latestReview?.result?.safetyProof?.level;
    const unprovenSafety = safetyLevel !== undefined && safetyLevel < 4;
    const eligible = isAutoQueueEligible({
      verificationState: state.verification?.state,
      reviewState: state.latestReview?.state,
      blastRadius: unprovenSafety ? "medium" : state.blastRadius,
      hasDeterministicBlastRadius: state.hasDeterministicBlastRadius,
      openReviewThreads: state.openReviewThreads,
      hasActiveTurn: state.hasActiveTurn,
      alreadyQueued: Boolean(state.deliveryApproval),
      humanReviewRequired: state.humanReviewRequired,
      policyAllowsAutoQueue,
    });
    if (!eligible) return false;
    const enqueued = await enqueueApprovedTicket(db, state, state.userID, { autoQueued: true });
    if (enqueued)
      void advanceProjectQueue(state.projectID).catch(reportFailure("Merge Queue advance"));
    return enqueued;
  }

  async function runActiveReconcile(
    initial: DeliveryState,
  ): Promise<{ progressed: boolean; state: DeliveryState }> {
    const action = nextDeliveryAction(initial);
    const repo = forgeRepositoryFromURL(initial.repositoryURL);
    if (action !== "verify-and-review") return stopInactiveDelivery(initial, action, repo);
    await checks.cancel(initial.id, repo, initial.commitSHA);
    const { stop, state } = await syncBase(initial, repo);
    if (stop) return { progressed: true, state };
    if (nextDeliveryAction(state) !== "verify-and-review") return { progressed: false, state };
    const pull = await ensurePullRequest(db, forge, state);
    const ensured = await checks.ensure(state, pull.repository, pull.pullRequest);
    if (ensured) {
      const priorScenarios = state.verification ? state.verification.reviewScenarios : [];
      state.verification = { ...ensured.row, reviewScenarios: priorScenarios };
      if (ensured.promptedRepair) state.hasActiveTurn = true;
    }
    if (pull.pullRequest.headSha === state.commitSHA && !pull.pullRequest.merged) {
      const listed = await persistCommitBlastRadius(state, pull.repository, pull.pullRequest);
      await ensureCandidateReview(state, listed);
      await maybeAutoQueue(state);
    }
    return { progressed: true, state };
  }

  async function reconcilePass(
    ticketID: string,
  ): Promise<{ progressed: boolean; followUp: ReconcileFollowUp }> {
    let latestState: DeliveryState | null = null;
    try {
      const initial = await loadDeliveryState(db, ticketID, forge);
      if (!initial) return { progressed: false, followUp: "none" };
      latestState = initial;
      if (initial.deliveryApproval && !initial.mergeSha && initial.commitSHA) {
        const { progressed, watchTicketID } = await advanceProjectQueue(initial.projectID);
        return { progressed, followUp: watchTicketID === ticketID ? "watch" : "none" };
      }
      if (
        !initial.codingStoppedAt &&
        !initial.deliveryError &&
        !initial.mergeSha &&
        !initial.workspaceID &&
        !initial.commitSHA
      ) {
        const res = await activateBranch(ticketID);
        if (res === "retry") return { progressed: false, followUp: "retry" };
        return { progressed: res === "activated", followUp: "none" };
      }
      const { progressed, state } = await runActiveReconcile(initial);
      latestState = state;
      return { progressed, followUp: needsDeliveryFollowUp(state) ? "watch" : "none" };
    } catch (cause) {
      const message = failureMessage(cause, "Delivery failed");
      await patchTicket(
        db,
        and(
          eq(T.id, ticketID),
          isNotNull(T.branchName),
          isNull(T.mergeSha),
          query`${T.deliveryError} IS DISTINCT FROM ${message}`,
        ),
        { deliveryError: message, version: query`${T.version} + 1` },
        ticketID,
      );
      return { progressed: false, followUp: needsDeliveryFollowUp(latestState) ? "retry" : "none" };
    }
  }

  const requireState = async (ticketID: string) => {
    const state = await loadDeliveryState(db, ticketID, forge);
    if (!state) throw new CommandError("not-found", "Change not found");
    return state;
  };
  const requireView = (view: DeliveryView | null): DeliveryView => {
    if (!view) throw new CommandError("not-found", "Change not found");
    return view;
  };

  const api = {
    async start(
      ticketID: string,
      userID: string,
      implementation: ImplementationAdmission,
    ): Promise<TicketDeliverySummary | null> {
      const { changeID, defaultBranch, commit, rollback } = await commissionChange(
        ticketID,
        userID,
        implementation,
      );
      const res = await activateBranch(changeID, defaultBranch);
      if (res === "retry") {
        await rollback?.();
        if (!reconciler.isClosed()) reconciler.watch.retry(changeID);
      } else {
        if (res !== "activated") await rollback?.();
        const view = await api.getLifecycle(changeID);
        if (res === "activated") {
          if (view?.state === "active") commit?.();
          else await rollback?.();
        }
        return view;
      }
      return api.getLifecycle(changeID);
    },
    async sweep(): Promise<boolean> {
      if (reconciler.isClosed()) return false;
      if (sweeping) return true;
      sweeping = true;
      try {
        let progressed = false;
        await runBounded(await listReconcilableChanges(db), 6, async (t) => {
          if (await reconciler.run(t.id)) progressed = true;
        });
        return progressed;
      } finally {
        sweeping = false;
      }
    },
    async reconcileAttempt(attemptID: string): Promise<void> {
      if (reconciler.isClosed()) return;
      const rows = await db
        .selectDistinct({ id: workspace.ticketId })
        .from(workspace)
        .where(and(eq(workspace.id, attemptID), isNotNull(workspace.ticketId)));
      await runBounded(rows, 4, (r) => (r.id ? reconcile(r.id) : Promise.resolve()));
    },
    async reconcileProject(projectID: string): Promise<void> {
      if (reconciler.isClosed()) return;
      const rows = await db
        .select({ id: T.id })
        .from(T)
        .where(
          and(
            eq(T.projectId, projectID),
            isNotNull(T.branchName),
            isNotNull(T.headSha),
            or(activeDeliveryWhere(), queuedDeliveryWhere()),
          ),
        );
      await runBounded(rows, 6, (r) => reconcile(r.id));
    },
    close: () => (closing ??= reconciler.close().then(() => checks.close())),
    async approve(ticketID: string, userID: string) {
      const state = await requireState(ticketID);
      await projectDevelopmentAuthorityIn(db, userID, state.projectID);
      const { commitSHA, baseSHA, branchName } = state;
      if (!commitSHA || !baseSHA || !branchName)
        throw new CommandError("conflict", "Change has no delivered commit candidate");
      const pullRequest = state.pullRequest;
      if (
        !pullRequest ||
        pullRequest.headSha !== commitSHA ||
        !checkReadyForDelivery(state, { commitSHA, baseSHA, requireCurrentBase: false })
      ) {
        if (integration) void reconcile(ticketID);
        throw new CommandError("conflict", "Current commit is not eligible for delivery");
      }
      await enqueueApprovedTicket(db, state, userID);
      // Kick off queue advancement off the HTTP request path so clicking Publish is instant.
      void advanceProjectQueue(state.projectID).catch(reportFailure("Merge Queue advance"));
      if (!reconciler.isClosed()) reconciler.watch.schedule(ticketID, 1_000);
      return getDeliveryView(database, ticketID, forge);
    },
    async dequeue(ticketID: string, userID: string) {
      const row = await loadTicketRow(db, ticketID);
      if (!row) throw new CommandError("not-found", "Change not found");
      await projectDevelopmentAuthorityIn(db, userID, row.projectID);
      // Serialize dequeue inside the project's mergeQueue lock so it can never race an in-flight merge.
      const projectID = await mergeQueue.run(row.projectID, () =>
        dequeueDeliveryTicket(db, ticketID, userID),
      );
      void advanceProjectQueue(projectID).catch(reportFailure("Merge Queue advance"));
      return getDeliveryView(database, ticketID, forge);
    },
    async retryStep(ticketID: string, userID: string, step: RetryStepInput) {
      if (step.kind === "bootstrap") {
        const state = await requireState(ticketID);
        await projectDevelopmentAuthorityIn(db, userID, state.projectID);
        if (buildDeliveryView(state).checksRetryAttemptId !== step.verificationID)
          throw new CommandError("conflict", "Verification is not eligible for bootstrap retry");
      }
      const resolved: RetryDeliveryStep = step.kind === "review" ? { ...step, agent } : step;
      await retryDeliveryStep(database, ticketID, userID, resolved);
      if (step.kind !== "review") await reconcile(ticketID);
      else if (!reconciler.isClosed()) reconciler.watch.schedule(ticketID, 5_000);
      return getDeliveryView(database, ticketID, forge);
    },
    async stopForTrash(ticketID: string) {
      await reconciler.drain(ticketID);
      const state = await loadDeliveryState(db, ticketID, forge);
      if (!state) return;
      const repo = forgeRepositoryFromURL(state.repositoryURL);
      await checks.cancel(ticketID, repo);
      await checks.revokeRetainedRunners(ticketID, repo);
    },
    get: (ticketID: string) => getDeliveryView(database, ticketID, forge),
    getLifecycle: async (ticketID: string): Promise<TicketDeliverySummary | null> =>
      (await loadDeliverySummaries(db, forge, eq(T.id, ticketID)))[0] ?? null,
    listLifecycle: async (
      projectID?: string,
      actorControl?: RequestActorLister,
    ): Promise<TicketDeliverySummary[]> =>
      loadDeliverySummaries(
        db,
        forge,
        projectID == null ? undefined : eq(T.projectId, projectID),
        true,
        undefined,
        actorControl,
      ),
    async view(userID: string, ticketID: string): Promise<DeliveryView> {
      const state = await loadDeliveryState(db, ticketID, forge, {
        includeOverlaps: true,
        includeReceipt: true,
      });
      if (!state) throw new CommandError("not-found", "Change not found");
      await projectAccessIn(db, userID, state.projectID);
      return buildDeliveryView(state);
    },
    async diff(
      userID: string,
      ticketID: string,
      options?: { paths?: readonly string[] | undefined },
    ): Promise<ChangeCodeDiff> {
      const [row] = await db
        .select({
          projectID: T.projectId,
          branchName: T.branchName,
          prNumber: T.prNumber,
          baseSHA: T.baseSha,
          commitSHA: T.headSha,
          repositoryURL: project.repositoryUrl,
          defaultBranch: project.defaultBranch,
        })
        .from(T)
        .innerJoin(project, eq(project.id, T.projectId))
        .where(eq(T.id, ticketID))
        .limit(1);
      if (!row?.branchName) throw new CommandError("not-found", "Change not found");
      await projectDevelopmentAuthorityIn(db, userID, row.projectID);
      const repo = forgeRepositoryFromURL(row.repositoryURL);
      const existingPr = prNum(row.prNumber);
      const pr = existingPr
        ? {
            number: existingPr,
            url: `${row.repositoryURL.replace(/\.git$/, "")}/pulls/${existingPr}`,
          }
        : await forge.getPullRequest(repo, row.defaultBranch, row.branchName);
      const requestedPaths = options?.paths ? new Set(options.paths) : null;
      const includePatches = requestedPaths === null || requestedPaths.size > 0;
      const cacheKey =
        row.baseSHA && row.commitSHA ? `${row.baseSHA}..${row.commitSHA}` : undefined;
      const listed = pr?.number
        ? await forge.listPullRequestFiles(repo, pr.number, { includePatches, cacheKey })
        : null;
      const rawFiles = listed?.files ?? [];
      const files = rawFiles.map((file, index) => {
        const keepPatch = requestedPaths ? requestedPaths.has(file.filename) : index < 8;
        return keepPatch
          ? { ...file, patchLoaded: true }
          : { ...file, patch: "", patchLoaded: false };
      });
      return {
        ...(pr?.number ? { pullRequestNumber: pr.number } : {}),
        ...(pr?.url ? { pullRequestUrl: pr.url } : {}),
        baseBranch: row.defaultBranch,
        headBranch: row.branchName,
        ...(row.commitSHA ? { headSha: row.commitSHA } : {}),
        totalAdditions: rawFiles.reduce((s, f) => s + f.additions, 0),
        totalDeletions: rawFiles.reduce((s, f) => s + f.deletions, 0),
        truncated: Boolean(listed?.truncated),
        files,
      };
    },
    approveView: async (userID: string, ticketID: string): Promise<DeliveryView> =>
      requireView(await api.approve(ticketID, userID)),
    dequeueView: async (userID: string, ticketID: string): Promise<DeliveryView> =>
      requireView(await api.dequeue(ticketID, userID)),
    retryStepView: async (
      userID: string,
      ticketID: string,
      step: RetryStepInput,
    ): Promise<DeliveryView> => requireView(await api.retryStep(ticketID, userID, step)),
    async exportProvenance(userID: string, ticketID: string) {
      const [row] = await db
        .select({
          id: T.id,
          projectId: T.projectId,
          mergeSha: T.mergeSha,
          deliveredAt: T.deliveredAt,
          deliveryReceipt: T.deliveryReceipt,
        })
        .from(T)
        .where(eq(T.id, ticketID))
        .limit(1);
      if (!row) throw new CommandError("not-found", "Ticket not found");
      await projectAccessIn(db, userID, row.projectId);
      if (!row.deliveredAt || !row.mergeSha || !row.deliveryReceipt)
        throw new CommandError("conflict", "Provenance is available after the Ticket is delivered");
      return {
        filename: `delivery-provenance-${row.id.slice(0, 8)}.json`,
        record: row.deliveryReceipt,
      };
    },
    reconcile,
  };
  return api;
}
