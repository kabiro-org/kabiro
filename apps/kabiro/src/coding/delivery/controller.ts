import { and, eq, inArray, isNotNull, isNull, ne, sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import {
  project,
  ticketConversation,
  ticket as ticketTable,
  verification,
  workspace,
} from "#db/schema";
import { changeIdentity } from "#domain/digests";
import type { CodingReasoning } from "#domain/models";
import { isCompleteRequirement } from "#domain/requirement";
import { candidateReviewResultInput } from "#domain/review";
import { ForgeConflictError, isTransientForgeError } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { activeRuns } from "../../agents/active-runs";
import {
  latestTicketRevisionIn,
  requireDeliveredPrerequisites,
} from "../../planning/tickets/service";
import {
  projectAccessIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
} from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { createKeyedQueue } from "../../shared/singleflight";
import type { ChangeCodeDiff, DeliveryView, TicketDeliverySummary } from "./contracts";
import {
  deliverApprovedTicket,
  ensurePullRequest,
  type RetryDeliveryStep,
  retryDeliveryStep,
} from "./promotion";
import {
  type AgentController,
  activeDeliveryWhere,
  assertReadyForDelivery,
  buildDeliveryView,
  countFailedCorrections,
  createBoundedSet,
  type Database,
  type DeliveryIntegration,
  type DeliveryState,
  type DiagnosisMeta,
  type ForgeClient,
  failureMessage,
  getDeliveryView,
  hasActiveAgentTurn,
  IneligibleCommitError,
  isActiveDeliveryState,
  isReviewReady,
  isVerificationCleanedUp,
  listReconcilableChanges,
  loadDeliveryState,
  loadDeliverySummaries,
  makeReviewSummary,
  nextDeliveryAction,
  notifyIf,
  prNum,
  type RuntimeController,
} from "./state";
import {
  createActionsReconciler,
  createDeliveryVerification,
  type ReconcileFollowUp,
} from "./verification";

export type ImplementationAdmission = {
  commandID: string;
  revisionID: string;
  technicalDesignRevisionID?: string;
  codingReasoning?: CodingReasoning;
  expectedBaseSHA?: string;
  admitBuild(tx: DbExecutor, changeID: string): Promise<unknown>;
};

type RetryStepInput =
  | { kind: "bootstrap"; verificationID: string }
  | { kind: "resume-checks" }
  | { kind: "review"; previousReviewID: string };

const isActiveImpl = (row: { branchName: string | null; deliveryState: string | null }) =>
  Boolean(row.branchName && isActiveDeliveryState(row.deliveryState));

async function loadTicketProjectRow(db: DbExecutor, ticketID: string) {
  return (
    await db
      .select({
        projectID: ticketTable.projectId,
        state: ticketTable.state,
        branchName: ticketTable.branchName,
        baseSha: ticketTable.baseSha,
        deliveryState: ticketTable.deliveryState,
        trashed: query<boolean>`${isNotNull(ticketTable.trashedAt)} OR ${isNotNull(ticketTable.convertedToEpicId)}`,
        repositoryURL: project.repositoryUrl,
        defaultBranch: project.defaultBranch,
        workspaceId: workspace.id,
        workspaceState: workspace.state,
      })
      .from(ticketTable)
      .innerJoin(project, eq(project.id, ticketTable.projectId))
      .leftJoin(
        workspace,
        and(eq(workspace.ticketId, ticketTable.id), eq(workspace.kind, "ticket")),
      )
      .where(eq(ticketTable.id, ticketID))
  )[0];
}

async function readCommissionableTicket(db: DbExecutor, ticketID: string) {
  const meta = await loadTicketProjectRow(db, ticketID);
  if (!meta) throw new CommandError("not-found", "Ticket not found");
  if (meta.trashed || meta.state === "cancelled" || meta.state === "done")
    throw new CommandError("conflict", "Completed or trashed Tickets cannot start implementation");
  return meta;
}

async function ensureImplementationApprovalIn(
  tx: DbExecutor,
  ticketID: string,
  projectID: string,
  userID: string,
  impl: ImplementationAdmission,
) {
  const [latest, technical, [approval]] = await Promise.all([
    latestTicketRevisionIn(tx, ticketID, "requirement"),
    latestTicketRevisionIn(tx, ticketID, "technical_design"),
    tx
      .select({
        revisionID: ticketTable.approvedRequirementRevisionId,
        technicalID: ticketTable.approvedTechnicalDesignRevisionId,
        currentContent: ticketTable.currentContent,
      })
      .from(ticketTable)
      .where(eq(ticketTable.id, ticketID)),
  ]);
  if (latest?.id !== impl.revisionID)
    throw new CommandError(
      "conflict",
      "The Ticket changed. Review the current requirements before implementing.",
    );
  if (approval?.currentContent != null && !isCompleteRequirement(approval.currentContent))
    throw new CommandError("conflict", "Finish the current specification before implementing.");
  if (technical || impl.technicalDesignRevisionID) {
    await projectDevelopmentAuthorityIn(tx, userID, projectID);
    if (
      technical?.id !== impl.technicalDesignRevisionID ||
      technical?.requirementRevisionId !== impl.revisionID
    )
      throw new CommandError(
        "conflict",
        "Review the current technical design for these exact requirements before implementing.",
      );
  }
  if (approval?.revisionID && approval.revisionID !== impl.revisionID)
    throw new CommandError("conflict", "This Ticket already implements different requirements.");
  if (approval?.revisionID && approval.technicalID !== (impl.technicalDesignRevisionID ?? null))
    throw new CommandError("conflict", "This Ticket keeps its approved technical design.");
  if (!approval?.revisionID)
    await tx
      .update(ticketTable)
      .set({
        approvedRequirementRevisionId: impl.revisionID,
        approvedTechnicalDesignRevisionId: impl.technicalDesignRevisionID ?? null,
        requirementApprovedBy: userID,
        requirementApprovedAt: query`now()`,
      })
      .where(and(eq(ticketTable.id, ticketID), isNull(ticketTable.approvedRequirementRevisionId)));
  const activeRun = activeRuns.byTicket(ticketID);
  if (activeRun && activeRun.changeId === null)
    throw new CommandError("conflict", "Wait for the Requirements response before implementing.");
  await tx
    .update(ticketConversation)
    .set({
      mode: "build",
      version: query`${ticketConversation.version} + 1`,
      updatedAt: query`now()`,
    })
    .where(and(eq(ticketConversation.ticketId, ticketID), ne(ticketConversation.mode, "build")));
  await notifyInvalidation(
    tx,
    ticketInvalidationEvents({
      projectId: projectID,
      ticketId: ticketID,
      planning: true,
      conversation: true,
    }),
  );
}

function buildReviewRepairPrompt(commitSHA: string | null, result: unknown): string {
  const findings = candidateReviewResultInput
    .parse(result)
    .findings.filter((f) => f.severity === "blocking");
  return [
    `Independent review of commit ${commitSHA} found these reproducible defects within the approved scope:`,
    ...findings.map(
      (f, i) =>
        `${i + 1}. ${f.title}${f.path ? ` (${f.path}${f.line ? `:${f.line}` : ""})` : ""}\n${f.explanation}\nReproduction: ${f.reproduction}`,
    ),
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
    state.deliveryState === "delivering"
  )
    return true;
  if (
    !state.commitSHA ||
    !state.deliveryState ||
    ["delivered", "failed"].includes(state.deliveryState) ||
    state.ticketState === "cancelled" ||
    state.trashed ||
    nextDeliveryAction(state) === "noop"
  )
    return false;
  return (
    state.hasActiveTurn ||
    !v ||
    v.commitSHA !== state.commitSHA ||
    ["pending", "runner-starting", "running"].includes(v.state) ||
    (v.state === "succeeded" &&
      (!state.latestReview || ["pending", "running"].includes(state.latestReview.state)))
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
    onReady?: (ticketID: string) => Promise<void>;
    protectNewBranch?: (ticketID: string) => Promise<void>;
  },
) {
  const db = database.db;
  const { client: forge, owner: allowedOwner } = forgeBinding;
  const { integration, onReady, protectNewBranch } = options ?? {};
  const promptedReviewRepairs = createBoundedSet();
  const mergeQueue = createKeyedQueue();
  let sweeping = false;
  const checks = createDeliveryVerification(database, runtime, forge, agent, (id) =>
    countFailedCorrections(db, id),
  );
  const reconciler = createActionsReconciler({
    baseRetryMs: 10_000,
    watchDelayMs: 5_000,
    reconcile: reconcilePass,
  });

  const transitionDeliveryState = async (
    ticketID: string,
    next: "building" | "reviewing" | "ready",
    from: readonly ("building" | "verifying" | "reviewing" | "ready")[],
  ) =>
    notifyIf(
      db,
      await db
        .update(ticketTable)
        .set({ deliveryState: next, updatedAt: query`now()` })
        .where(and(eq(ticketTable.id, ticketID), inArray(ticketTable.deliveryState, [...from])))
        .returning({ id: ticketTable.id }),
      ticketID,
    );

  async function commissionChange(
    ticketID: string,
    userID: string,
    impl: ImplementationAdmission,
  ): Promise<{
    changeID: string;
    defaultBranch?: { name: string; headSha: string };
    commit?: () => void;
  }> {
    if (!impl)
      throw new CommandError(
        "invalid",
        "Use Implement with an exact saved Requirement Revision and command identity.",
      );
    const meta = await readCommissionableTicket(db, ticketID);
    await projectAuthorityIn(db, userID, meta.projectID);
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
    let rollback: (() => void) | undefined;
    try {
      return await db.transaction(async (tx) => {
        const locked = await readCommissionableTicket(tx, ticketID);
        await ensureImplementationApprovalIn(tx, ticketID, locked.projectID, userID, impl);
        if (isActiveImpl(locked)) {
          const admitted = (await impl.admitBuild(tx, ticketID)) as
            | { commit?: () => void; rollback?: () => void }
            | undefined;
          rollback = admitted?.rollback;
          return {
            changeID: ticketID,
            ...(defaultBranch ? { defaultBranch } : {}),
            ...(admitted?.commit ? { commit: admitted.commit } : {}),
          };
        }
        if (
          !defaultBranch ||
          locked.repositoryURL !== meta.repositoryURL ||
          locked.defaultBranch !== meta.defaultBranch
        )
          throw new CommandError(
            "conflict",
            "Project repository changed during Change commissioning",
          );
        const branchName =
          locked.branchName ?? changeIdentity(ticketID, impl.revisionID).branchName;
        await tx
          .update(ticketTable)
          .set({
            branchName,
            baseSha: defaultBranch.headSha,
            deliveryState: "building",
            deliveryError: null,
            state: query`CASE WHEN ${inArray(ticketTable.state, ["inbox", "backlog", "ready"])} THEN 'in-progress'::text ELSE ${ticketTable.state} END`,
            version: query`${ticketTable.version} + 1`,
            updatedAt: query`now()`,
          })
          .where(eq(ticketTable.id, ticketID));
        await notifyInvalidation(tx, [
          ...changeInvalidationEvents({
            projectId: locked.projectID,
            changeId: ticketID,
            ticketId: ticketID,
          }),
          ...ticketInvalidationEvents({
            projectId: locked.projectID,
            ticketId: ticketID,
            planning: true,
            conversation: true,
          }),
        ]);
        const admitted = (await impl.admitBuild(tx, ticketID)) as
          | { commit?: () => void; rollback?: () => void }
          | undefined;
        rollback = admitted?.rollback;
        return {
          changeID: ticketID,
          defaultBranch,
          ...(admitted?.commit ? { commit: admitted.commit } : {}),
        };
      });
    } catch (cause) {
      rollback?.();
      throw cause;
    }
  }

  async function activateBranch(
    ticketID: string,
    defaultBranch?: { name: string; headSha: string },
  ): Promise<"activated" | "retry" | "noop"> {
    if (reconciler.isClosed()) return "noop";
    const row = await loadTicketProjectRow(db, ticketID);
    if (row?.deliveryState !== "building" || !row.branchName || !row.baseSha || row.workspaceId)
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
        const headSha = defaultBranch?.headSha ?? (await forge.getDefaultBranch(repo)).headSha;
        if (headSha !== row.baseSha && !(await forge.getBranch(repo, row.branchName)))
          throw new ForgeConflictError(
            "Project default branch moved before Change branch creation",
          );
        await forge.ensureBranch(repo, row.branchName, row.baseSha);
      }
      reconciler.watch.reset(ticketID);
      await notifyInvalidation(
        db,
        changeInvalidationEvents({
          projectId: row.projectID,
          changeId: ticketID,
          ticketId: ticketID,
        }),
      );
      return "activated";
    } catch (cause) {
      if (isTransientForgeError(cause)) return "retry";
      reconciler.watch.reset(ticketID);
      const [failed] = await db
        .update(ticketTable)
        .set({
          deliveryState: "failed",
          deliveryError: cause instanceof Error ? cause.message : "branch creation failed",
          version: query`${ticketTable.version} + 1`,
          updatedAt: query`now()`,
        })
        .where(and(eq(ticketTable.id, ticketID), eq(ticketTable.deliveryState, "building")))
        .returning({ projectId: ticketTable.projectId });
      if (failed)
        await notifyInvalidation(
          db,
          changeInvalidationEvents({
            projectId: failed.projectId,
            changeId: ticketID,
            ticketId: ticketID,
          }),
        );
      return "noop";
    }
  }

  const reconcile = (ticketID: string): Promise<void> => reconciler.run(ticketID).then(() => {});

  async function createPendingReview(state: DeliveryState, verificationID: string) {
    const [created] = await db
      .update(verification)
      .set({
        reviewId: crypto.randomUUID(),
        reviewState: "pending",
        updatedAt: query`now()`,
      })
      .where(and(eq(verification.id, verificationID), isNull(verification.reviewId)))
      .returning({
        id: verification.reviewId,
        state: verification.reviewState,
        result: verification.reviewResult,
      });
    if (!created?.id || !created.state) return;
    await notifyIf(db, [{ id: created.id }], state.id);
    await transitionDeliveryState(state.id, "reviewing", ["building", "verifying"]);
    if (state.deliveryState === "building" || state.deliveryState === "verifying")
      state.deliveryState = "reviewing";
    state.latestReview = makeReviewSummary(created.id, created.state, created.result);
  }

  async function ensureCandidateReview(state: DeliveryState): Promise<void> {
    const v = state.verification;
    if (v?.state !== "succeeded" || !isVerificationCleanedUp(v)) return;
    if (!state.latestReview) await createPendingReview(state, v.id);
    const review = state.latestReview;
    if (!review || hasActiveAgentTurn(state.id)) return;
    if (review.state === "pending") {
      if (!agent.review) throw new Error("Independent candidate review is not configured");
      await agent.review(state.id, review.id, state.userID);
      review.state = "running";
      return;
    }
    if (isReviewReady(review)) {
      await transitionDeliveryState(state.id, "ready", ["verifying", "reviewing"]);
      if (state.deliveryState === "verifying" || state.deliveryState === "reviewing")
        state.deliveryState = "ready";
      return;
    }
    if (review.state !== "changes-requested" || promptedReviewRepairs.has(review.id)) return;
    if ((await countFailedCorrections(db, state.id)) >= 3)
      throw new Error(
        "Automatic correction paused after three failed candidates. Review the findings and resume Build manually.",
      );
    promptedReviewRepairs.add(review.id);
    await agent.prompt(
      state.id,
      buildReviewRepairPrompt(state.commitSHA, review.result),
      state.userID,
      review.id,
      true,
    );
    await transitionDeliveryState(state.id, "building", ["verifying", "reviewing", "ready"]);
    state.deliveryState = "building";
    state.hasActiveTurn = true;
  }

  async function reconcileBaseBranch(
    state: DeliveryState,
    repo: ReturnType<typeof forgeRepositoryFromURL>,
  ): Promise<{ done: boolean; state: DeliveryState }> {
    if (!integration || !state.baseSHA) return { done: false, state };
    const base =
      (state.defaultBranch && typeof forge.getBranch === "function"
        ? await forge.getBranch(repo, state.defaultBranch)
        : null) ?? (await forge.getDefaultBranch(repo));
    if (base.headSha === state.baseSHA) return { done: false, state };
    if (!(await integration.reconcile(state.id, base.headSha))) return { done: true, state };
    const updated = await loadDeliveryState(db, state.id);
    return updated?.baseSHA === base.headSha
      ? { done: false, state: updated }
      : { done: true, state };
  }

  function applyEnsuredVerification(
    state: DeliveryState,
    ensured: NonNullable<Awaited<ReturnType<typeof checks.ensure>>>,
  ) {
    const r = ensured.row;
    state.verification = {
      id: r.id,
      commitSHA: state.commitSHA ?? "",
      state: r.state,
      summary: state.verification?.summary ?? null,
      diagnosis: (r.diagnosis ?? null) as DiagnosisMeta,
      actionRunUrl: state.verification?.actionRunUrl ?? null,
      runnerID: r.runnerID,
      actorName: r.actorName,
      actorState: r.actorState,
    };
    if (r.reviewId && r.reviewState)
      state.latestReview = makeReviewSummary(r.reviewId, r.reviewState, r.reviewResult);
    if ("deliveryState" in ensured && ensured.deliveryState)
      state.deliveryState = ensured.deliveryState;
    if (ensured.promptedRepair) state.hasActiveTurn = true;
  }

  async function runReconcile(
    initial: DeliveryState,
  ): Promise<{ progressed: boolean; state: DeliveryState }> {
    const action = nextDeliveryAction(initial);
    const repo = forgeRepositoryFromURL(initial.repositoryURL);
    if (action !== "verify-and-review") {
      if (action === "cancel") {
        await checks.cancel(initial.id, repo);
        if (initial.verification) {
          initial.verification.runnerID = null;
          initial.verification.actorState = "stopped";
        }
      }
      return { progressed: action === "cancel", state: initial };
    }
    await checks.cancel(initial.id, repo, initial.commitSHA);
    const integrated = await reconcileBaseBranch(initial, repo);
    if (integrated.done) return { progressed: true, state: integrated.state };
    const state = integrated.state;
    if (nextDeliveryAction(state) !== "verify-and-review") return { progressed: false, state };
    const pull = await ensurePullRequest(db, forge, allowedOwner, state);
    const ensured = await checks.ensure(state, pull.repository, pull.pullRequest);
    if (ensured) applyEnsuredVerification(state, ensured);
    if (pull.pullRequest.headSha === state.commitSHA && !pull.pullRequest.merged)
      await ensureCandidateReview(state);
    return { progressed: true, state };
  }

  async function reconcilePass(
    ticketID: string,
  ): Promise<{ progressed: boolean; followUp: ReconcileFollowUp }> {
    let latestState: DeliveryState | null = null;
    try {
      const initial = await loadDeliveryState(db, ticketID);
      if (!initial) return { progressed: false, followUp: "none" };
      latestState = initial;
      if (initial.deliveryState === "building" && !initial.workspaceID && !initial.commitSHA) {
        const res = await activateBranch(ticketID);
        if (res === "retry") return { progressed: false, followUp: "retry" };
        if (res === "activated" && !reconciler.isClosed()) await onReady?.(ticketID);
        return { progressed: res === "activated", followUp: "none" };
      }
      const { progressed, state } = await runReconcile(initial);
      return { progressed, followUp: needsDeliveryFollowUp(state) ? "watch" : "none" };
    } catch (cause) {
      const message = failureMessage(cause, "Delivery failed");
      await notifyIf(
        db,
        await db
          .update(ticketTable)
          .set({
            deliveryError: message,
            version: query`${ticketTable.version} + 1`,
            updatedAt: query`now()`,
          })
          .where(
            and(
              eq(ticketTable.id, ticketID),
              isNotNull(ticketTable.deliveryState),
              ne(ticketTable.deliveryState, "delivered"),
              query`${ticketTable.deliveryError} IS DISTINCT FROM ${message}`,
            ),
          )
          .returning({ id: ticketTable.id }),
        ticketID,
      );
      return { progressed: false, followUp: needsDeliveryFollowUp(latestState) ? "retry" : "none" };
    }
  }

  const requireView = (view: DeliveryView | null): DeliveryView => {
    if (!view) throw new CommandError("not-found", "Change not found");
    return view;
  };

  const api = {
    async recover(): Promise<boolean> {
      const pending = await db
        .select({ id: ticketTable.id })
        .from(ticketTable)
        .leftJoin(
          workspace,
          and(eq(workspace.ticketId, ticketTable.id), eq(workspace.kind, "ticket")),
        )
        .where(
          and(
            eq(ticketTable.deliveryState, "building"),
            isNotNull(ticketTable.branchName),
            isNull(workspace.id),
          ),
        );
      for (const t of pending) {
        void activateBranch(t.id)
          .then((res) => {
            if (reconciler.isClosed()) return;
            if (res === "activated") return onReady?.(t.id);
            if (res === "retry") reconciler.watch.retry(t.id);
          })
          .catch(reportFailure("Change branch recovery"));
      }
      return pending.length > 0;
    },
    async start(
      ticketID: string,
      userID: string,
      implementation: ImplementationAdmission,
    ): Promise<TicketDeliverySummary | null> {
      const { changeID, defaultBranch, commit } = await commissionChange(
        ticketID,
        userID,
        implementation,
      );
      commit?.();
      const res = await activateBranch(changeID, defaultBranch);
      if (res === "retry" && !reconciler.isClosed()) reconciler.watch.retry(changeID);
      const view = await api.getLifecycle(changeID);
      if (view?.state === "active" && res !== "retry") await onReady?.(changeID);
      return view;
    },
    async sweep(): Promise<boolean> {
      if (reconciler.isClosed()) return false;
      if (sweeping) return true;
      sweeping = true;
      try {
        let progressed = await api.recover();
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
        .select({ id: ticketTable.id })
        .from(ticketTable)
        .where(
          and(
            eq(ticketTable.projectId, projectID),
            isNotNull(ticketTable.branchName),
            isNotNull(ticketTable.headSha),
            activeDeliveryWhere(),
          ),
        );
      await runBounded(rows, 6, (r) => reconcile(r.id));
    },
    close: () => reconciler.close(),
    async approve(ticketID: string, userID: string) {
      const state = await loadDeliveryState(db, ticketID);
      if (!state) throw new CommandError("not-found", "Change not found");
      await projectDevelopmentAuthorityIn(db, userID, state.projectID);
      const { commitSHA, baseSHA, branchName } = state;
      if (!commitSHA || !baseSHA || !branchName)
        throw new CommandError("conflict", "Change has no delivered commit candidate");
      await mergeQueue.run(state.projectID, async () => {
        const repo = forgeRepositoryFromURL(state.repositoryURL);
        const [pr, base] = await Promise.all([
          forge.getPullRequest(repo, state.defaultBranch, branchName),
          forge.getDefaultBranch(repo),
        ]);
        if (!pr || pr.headSha !== commitSHA || base.headSha !== baseSHA) {
          if (integration) void reconcile(ticketID);
          throw new CommandError("conflict", "Current commit is not eligible for delivery");
        }
        const fresh = await loadDeliveryState(db, ticketID);
        try {
          assertReadyForDelivery(fresh, { commitSHA, baseSHA });
        } catch (cause) {
          if (cause instanceof IneligibleCommitError) {
            if (integration) void reconcile(ticketID);
            throw new CommandError("conflict", "Current commit is not eligible for delivery");
          }
          throw cause;
        }
        if (!fresh) throw new CommandError("not-found", "Change not found");
        await deliverApprovedTicket(
          { database, runtime, forge, allowedOwner, retireBranch },
          fresh,
          userID,
        );
      });
      return getDeliveryView(database, ticketID);
    },
    async retryStep(ticketID: string, userID: string, commandID: string, step: RetryStepInput) {
      const resolved: RetryDeliveryStep = step.kind === "review" ? { ...step, agent } : step;
      const admitted = await retryDeliveryStep(database, ticketID, userID, commandID, resolved);
      if (step.kind === "resume-checks" || (admitted && step.kind !== "review"))
        await reconcile(ticketID);
      else if (admitted && step.kind === "review" && !reconciler.isClosed())
        reconciler.watch.schedule(ticketID, 5_000);
      return getDeliveryView(database, ticketID);
    },
    async stopForTrash(ticketID: string) {
      reconciler.watch.clear(ticketID);
      const state = await loadDeliveryState(db, ticketID);
      if (!state) return;
      const repo = forgeRepositoryFromURL(state.repositoryURL);
      await checks.cancel(ticketID, repo);
      await reconciler.drain(ticketID);
      await checks.cancel(ticketID, repo);
      await checks.revokeRetainedRunners(ticketID, repo);
    },
    get: (ticketID: string) => getDeliveryView(database, ticketID),
    getLifecycle: async (ticketID: string): Promise<TicketDeliverySummary | null> =>
      (await loadDeliverySummaries(db, eq(ticketTable.id, ticketID)))[0] ?? null,
    listLifecycle: async (projectID?: string): Promise<TicketDeliverySummary[]> =>
      loadDeliverySummaries(
        db,
        projectID == null ? undefined : eq(ticketTable.projectId, projectID),
        true,
      ),
    async view(userID: string, ticketID: string): Promise<DeliveryView> {
      const state = await loadDeliveryState(db, ticketID);
      if (!state) throw new CommandError("not-found", "Change not found");
      await projectAccessIn(db, userID, state.projectID);
      return buildDeliveryView(state);
    },
    async diff(userID: string, ticketID: string): Promise<ChangeCodeDiff> {
      const state = await loadDeliveryState(db, ticketID);
      if (!state?.branchName) throw new CommandError("not-found", "Change not found");
      await projectDevelopmentAuthorityIn(db, userID, state.projectID);
      const repo = forgeRepositoryFromURL(state.repositoryURL);
      const existingPr = prNum(state.prNumber);
      const pr = existingPr
        ? { number: existingPr, url: state.prUrl || undefined }
        : await forge.getPullRequest(repo, state.defaultBranch, state.branchName);
      const listed = pr?.number ? await forge.listPullRequestFiles(repo, pr.number) : null;
      const files = listed?.files ?? [];
      return {
        ...(pr?.number ? { pullRequestNumber: pr.number } : {}),
        ...(pr?.url ? { pullRequestUrl: pr.url } : {}),
        baseBranch: state.defaultBranch,
        headBranch: state.branchName,
        ...(state.commitSHA ? { headSha: state.commitSHA } : {}),
        totalAdditions: files.reduce((s, f) => s + f.additions, 0),
        totalDeletions: files.reduce((s, f) => s + f.deletions, 0),
        truncated: Boolean(listed?.truncated),
        files,
      };
    },
    approveView: async (userID: string, ticketID: string): Promise<DeliveryView> =>
      requireView(await api.approve(ticketID, userID)),
    retryStepView: async (
      userID: string,
      ticketID: string,
      commandID: string,
      step: RetryStepInput,
    ): Promise<DeliveryView> => requireView(await api.retryStep(ticketID, userID, commandID, step)),
    reconcile,
  };
  return api;
}
