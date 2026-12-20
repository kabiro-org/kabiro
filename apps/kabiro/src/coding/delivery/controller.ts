import { and, eq, inArray, isNotNull, isNull, ne, sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { project, ticketConversation, ticket as ticketTable, workspace } from "#db/schema";
import { changeIdentity } from "#domain/change";
import type { CodingReasoning } from "#domain/models";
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
import { createWorkWatch, runBounded } from "../../shared/run-bounded";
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
  assertReadyForDelivery,
  buildDeliveryView,
  countFailedCorrections,
  type Database,
  type DeliveryIntegration,
  type DeliveryState,
  type DiagnosisMeta,
  type ForgeClient,
  failureMessage,
  getDeliveryView,
  hasActiveAgentTurn,
  IneligibleCommitError,
  listReconcilableChanges,
  loadDeliveryState,
  loadDeliverySummaries,
  nextDeliveryAction,
  notifyIf,
  prNum,
  type ReviewResultShape,
  type RuntimeController,
} from "./state";
import { createDeliveryVerification } from "./verification";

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

const ACTIVE_DELIVERY_STATES = new Set(["building", "verifying", "reviewing", "ready"]);

const isActiveImplementation = (row: { branchName: string | null; deliveryState: string | null }) =>
  Boolean(row.branchName && row.deliveryState && ACTIVE_DELIVERY_STATES.has(row.deliveryState));

const notifyChangeIn = (target: DbExecutor, projectId: string, ticketId: string) =>
  notifyInvalidation(target, changeInvalidationEvents({ projectId, changeId: ticketId, ticketId }));

const notifyTicketIn = (target: DbExecutor, projectId: string, ticketId: string) =>
  notifyInvalidation(
    target,
    ticketInvalidationEvents({ projectId, ticketId, planning: true, conversation: true }),
  );

async function readTicketProjectRow(db: DbExecutor, ticketID: string) {
  const [meta] = await db
    .select({
      projectID: ticketTable.projectId,
      state: ticketTable.state,
      branchName: ticketTable.branchName,
      deliveryState: ticketTable.deliveryState,
      trashed: query<boolean>`${isNotNull(ticketTable.trashedAt)} OR ${isNotNull(ticketTable.convertedToEpicId)}`,
      repositoryURL: project.repositoryUrl,
      defaultBranch: project.defaultBranch,
    })
    .from(ticketTable)
    .innerJoin(project, eq(project.id, ticketTable.projectId))
    .where(eq(ticketTable.id, ticketID));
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
  const [latest, doc, technical, [approval]] = await Promise.all([
    latestTicketRevisionIn(tx, ticketID, "requirement"),
    latestTicketRevisionIn(tx, ticketID, "authoring"),
    latestTicketRevisionIn(tx, ticketID, "technical_design"),
    tx
      .select({
        revisionID: ticketTable.approvedRequirementRevisionId,
        technicalID: ticketTable.approvedTechnicalDesignRevisionId,
      })
      .from(ticketTable)
      .where(eq(ticketTable.id, ticketID)),
  ]);
  if (latest?.id !== impl.revisionID)
    throw new CommandError(
      "conflict",
      "The Ticket changed. Review the current requirements before implementing.",
    );
  const docReqId = doc ? (doc.kind === "requirement" ? doc.id : doc.requirementRevisionId) : null;
  if (doc && docReqId !== impl.revisionID)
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
  await notifyTicketIn(tx, projectID, ticketID);
}

function applyEnsuredVerification(
  state: DeliveryState,
  ensured: NonNullable<
    Awaited<ReturnType<ReturnType<typeof createDeliveryVerification>["ensure"]>>
  >,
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
  if (r.reviewId && r.reviewState) {
    const result = (r.reviewResult ?? null) as ReviewResultShape;
    state.latestReview = {
      id: r.reviewId,
      state: r.reviewState,
      result,
      hasBlockingFindings: Boolean(result?.findings?.some((f) => f.severity === "blocking")),
    };
  }
  if ("deliveryState" in ensured && ensured.deliveryState)
    state.deliveryState = ensured.deliveryState;
  if (ensured.promptedRepair) state.hasActiveTurn = true;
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
    state.deliveryState === "delivered" ||
    state.deliveryState === "failed" ||
    state.deliveryState === null ||
    state.ticketState === "cancelled" ||
    state.trashed ||
    nextDeliveryAction(state).kind === "noop"
  )
    return false;
  if (!state.commitSHA) return false;
  if (
    state.hasActiveTurn ||
    !v ||
    v.commitSHA !== state.commitSHA ||
    v.runnerID ||
    ["pending", "runner-starting", "running"].includes(v.state)
  )
    return true;
  return (
    v.state === "succeeded" &&
    (!state.latestReview || ["pending", "running"].includes(state.latestReview.state))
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
  const tasks = new Map<string, { promise: Promise<boolean>; dirty: boolean }>();
  const promptedReviewRepairs = new Set<string>();
  const mergeQueue = createKeyedQueue();
  let [closed, sweeping] = [false, false];
  let closing: Promise<void> | undefined;
  const failedCorrections = (ticketID: string) => countFailedCorrections(db, ticketID);
  const checks = createDeliveryVerification(database, runtime, forge, agent, failedCorrections);
  const watch = createWorkWatch<string>(
    (ticketID) => {
      void reconcileTracked(ticketID).catch(() => {});
    },
    { baseRetryMs: 10_000 },
  );

  async function commissionChange(
    ticketID: string,
    userID: string,
    impl: ImplementationAdmission,
  ): Promise<{ changeID: string; defaultBranch?: { name: string; headSha: string } }> {
    if (!impl)
      throw new CommandError(
        "invalid",
        "Use Implement with an exact saved Requirement Revision and command identity.",
      );
    const meta = await readTicketProjectRow(db, ticketID);
    await projectAuthorityIn(db, userID, meta.projectID);
    let defaultBranch: { name: string; headSha: string } | undefined;
    if (!isActiveImplementation(meta)) {
      await requireDeliveredPrerequisites(db, meta.projectID, ticketID);
      const repo = forgeRepositoryFromURL(
        meta.repositoryURL,
        () => new Error("Project repository is not on the configured Forge"),
      );
      const resolved = await forge.getDefaultBranch(repo);
      if (resolved.name !== meta.defaultBranch)
        throw new Error("Project default branch does not match Forge");
      if (impl.expectedBaseSHA && resolved.headSha !== impl.expectedBaseSHA)
        throw new CommandError(
          "conflict",
          "The default branch changed after monitoring diagnosis. Review the incident against the current source.",
        );
      defaultBranch = resolved;
    }
    return db.transaction(async (tx) => {
      const locked = await readTicketProjectRow(tx, ticketID);
      await ensureImplementationApprovalIn(tx, ticketID, locked.projectID, userID, impl);
      if (isActiveImplementation(locked)) {
        await impl.admitBuild(tx, ticketID);
        return { changeID: ticketID, ...(defaultBranch ? { defaultBranch } : {}) };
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
      const branchName = locked.branchName ?? changeIdentity(ticketID, impl.revisionID).branchName;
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
      await impl.admitBuild(tx, ticketID);
      return { changeID: ticketID, defaultBranch };
    });
  }

  async function ensureChangeBranch(
    repository: ReturnType<typeof forgeRepositoryFromURL>,
    row: { branchName: string; baseSha: string },
    ticketID: string,
    defaultBranch?: { name: string; headSha: string },
  ) {
    const existing = defaultBranch ? null : await forge.getBranch(repository, row.branchName);
    if (existing) {
      if (existing.headSha !== row.baseSha)
        throw new ForgeConflictError(
          `Branch ${row.branchName} exists at ${existing.headSha}, expected ${row.baseSha}`,
        );
      return;
    }
    await protectNewBranch?.(ticketID);
    const headSha = defaultBranch?.headSha ?? (await forge.getDefaultBranch(repository)).headSha;
    if (headSha !== row.baseSha && !(await forge.getBranch(repository, row.branchName)))
      throw new ForgeConflictError("Project default branch moved before Change branch creation");
    await forge.ensureBranch(repository, row.branchName, row.baseSha);
  }

  async function activateBranch(
    ticketID: string,
    defaultBranch?: { name: string; headSha: string },
  ): Promise<"activated" | "retry" | "noop"> {
    if (closed) return "noop";
    const [row] = await db
      .select({
        projectId: ticketTable.projectId,
        deliveryState: ticketTable.deliveryState,
        branchName: ticketTable.branchName,
        baseSha: ticketTable.baseSha,
        repositoryURL: project.repositoryUrl,
        workspaceId: workspace.id,
      })
      .from(ticketTable)
      .innerJoin(project, eq(project.id, ticketTable.projectId))
      .leftJoin(
        workspace,
        and(eq(workspace.ticketId, ticketTable.id), eq(workspace.kind, "ticket")),
      )
      .where(eq(ticketTable.id, ticketID));
    if (row?.deliveryState !== "building" || !row.branchName || !row.baseSha || row.workspaceId)
      return "noop";
    try {
      await ensureChangeBranch(
        forgeRepositoryFromURL(row.repositoryURL),
        { branchName: row.branchName, baseSha: row.baseSha },
        ticketID,
        defaultBranch,
      );
      watch.reset(ticketID);
      await notifyChangeIn(db, row.projectId, ticketID);
      return "activated";
    } catch (cause) {
      if (isTransientForgeError(cause)) return "retry";
      watch.reset(ticketID);
      const message = cause instanceof Error ? cause.message : "branch creation failed";
      const [failed] = await db
        .update(ticketTable)
        .set({
          deliveryState: "failed",
          deliveryError: message,
          version: query`${ticketTable.version} + 1`,
          updatedAt: query`now()`,
        })
        .where(and(eq(ticketTable.id, ticketID), eq(ticketTable.deliveryState, "building")))
        .returning({ projectId: ticketTable.projectId });
      if (failed) await notifyChangeIn(db, failed.projectId, ticketID);
      return "noop";
    }
  }

  function reconcileTracked(ticketID: string): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    watch.clear(ticketID);
    const active = tasks.get(ticketID);
    if (active) {
      active.dirty = true;
      return active.promise;
    }
    const entry = { promise: null as unknown as Promise<boolean>, dirty: false };
    entry.promise = (async (): Promise<boolean> => {
      let progressed = false;
      let followUp: "watch" | "retry" | "none" = "none";
      try {
        do {
          entry.dirty = false;
          const outcome = await reconcilePass(ticketID);
          if (outcome.progressed) progressed = true;
          followUp = outcome.followUp;
        } while (entry.dirty && !closed);
        return progressed;
      } finally {
        tasks.delete(ticketID);
        if (!closed) {
          if (followUp === "watch") {
            watch.reset(ticketID);
            watch.schedule(ticketID, 5_000);
          } else if (followUp === "retry") watch.retry(ticketID);
          else watch.reset(ticketID);
        }
      }
    })();
    tasks.set(ticketID, entry);
    return entry.promise;
  }

  const reconcile = (ticketID: string): Promise<void> => reconcileTracked(ticketID).then(() => {});

  async function ensureReviewRow(state: DeliveryState, verificationID: string) {
    if (state.latestReview) return state.latestReview;
    const created = await db.execute<{
      id: string;
      state: "pending" | "running" | "passed" | "changes-requested" | "incomplete";
      result: unknown;
    }>(query`
      UPDATE kabiro.verification
      SET review_id=${crypto.randomUUID()}::uuid, review_state='pending', updated_at=now()
      WHERE id=${verificationID}::uuid AND review_id IS NULL
      RETURNING review_id AS id, review_state AS state, review_result AS result`);
    const row = created[0];
    if (!row) return null;
    await notifyIf(db, created, state.id);
    await db.execute(query`
      UPDATE kabiro.ticket SET delivery_state='reviewing', updated_at=now()
      WHERE id=${state.id} AND delivery_state IN ('building','verifying')`);
    if (state.deliveryState === "building" || state.deliveryState === "verifying")
      state.deliveryState = "reviewing";
    const reviewResult = (row.result ?? null) as ReviewResultShape;
    state.latestReview = {
      id: row.id,
      state: row.state,
      result: reviewResult,
      hasBlockingFindings: Boolean(reviewResult?.findings?.some((f) => f.severity === "blocking")),
    };
    return state.latestReview;
  }

  async function ensureCandidateReview(state: DeliveryState): Promise<void> {
    const v = state.verification;
    if (v?.state !== "succeeded" || !(await checks.cleanupConfirmed(v.id))) return;
    const review = await ensureReviewRow(state, v.id);
    if (!review || hasActiveAgentTurn(state.id)) return;
    if (review.state === "pending") {
      if (!agent.review) throw new Error("Independent candidate review is not configured");
      await agent.review(state.id, review.id, state.userID);
      review.state = "running";
      return;
    }
    if (review.state === "passed") {
      await notifyIf(
        db,
        await db.execute<{ id: string }>(query`
          UPDATE kabiro.ticket SET delivery_state='ready', updated_at=now()
          WHERE id=${state.id} AND delivery_state IN ('verifying','reviewing') RETURNING id`),
        state.id,
      );
      if (state.deliveryState === "verifying" || state.deliveryState === "reviewing")
        state.deliveryState = "ready";
      return;
    }
    if (review.state !== "changes-requested" || promptedReviewRepairs.has(review.id)) return;
    if ((await failedCorrections(state.id)) >= 3)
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
    await notifyIf(
      db,
      await db.execute<{ id: string }>(query`
        UPDATE kabiro.ticket SET delivery_state='building', updated_at=now()
        WHERE id=${state.id} AND delivery_state IN ('verifying','reviewing','ready') RETURNING id`),
      state.id,
    );
    state.deliveryState = "building";
    state.hasActiveTurn = true;
  }

  async function syncBaseBranch(
    state: DeliveryState,
    repo: ReturnType<typeof forgeRepositoryFromURL>,
  ) {
    if (!integration || !state.baseSHA) return state;
    const base =
      (state.defaultBranch && typeof forge.getBranch === "function"
        ? await forge.getBranch(repo, state.defaultBranch)
        : null) ??
      (typeof forge.getDefaultBranchCached === "function"
        ? await forge.getDefaultBranchCached(repo)
        : await forge.getDefaultBranch(repo));
    if (base.headSha === state.baseSHA) return state;
    if (!(await integration.reconcile(state.id, base.headSha))) return null;
    const updated = await loadDeliveryState(db, state.id);
    return updated?.baseSHA === base.headSha ? updated : null;
  }

  async function runReconcile(
    initial: DeliveryState,
  ): Promise<{ progressed: boolean; state: DeliveryState | null }> {
    let state = initial;
    const action = nextDeliveryAction(state);
    const repo = forgeRepositoryFromURL(state.repositoryURL);
    if (action.kind === "cancel" || action.kind === "noop") {
      if (action.kind === "cancel") {
        await checks.cancel(state.id, repo);
        if (state.verification) {
          state.verification.runnerID = null;
          state.verification.actorState = "stopped";
        }
      }
      return { progressed: action.kind === "cancel", state };
    }
    await checks.cancel(state.id, repo, state.commitSHA);
    const synced = await syncBaseBranch(state, repo);
    if (!synced) return { progressed: true, state };
    state = synced;
    if (nextDeliveryAction(state).kind !== "verify-and-review") return { progressed: false, state };
    const pull = await ensurePullRequest(db, forge, allowedOwner, state);
    const ensured = await checks.ensure(state, pull.repository, pull.pullRequest);
    if (ensured) applyEnsuredVerification(state, ensured);
    if (pull.pullRequest.headSha === state.commitSHA && !pull.pullRequest.merged)
      await ensureCandidateReview(state);
    return { progressed: true, state };
  }

  async function reconcilePass(
    ticketID: string,
  ): Promise<{ progressed: boolean; followUp: "watch" | "retry" | "none" }> {
    let latestState: DeliveryState | null = null;
    try {
      const initial = await loadDeliveryState(db, ticketID);
      if (!initial) return { progressed: false, followUp: "none" };
      latestState = initial;
      if (initial.deliveryState === "building" && !initial.workspaceID && !initial.commitSHA) {
        const res = await activateBranch(ticketID);
        if (res === "retry") return { progressed: false, followUp: "retry" };
        if (res === "activated" && !closed) await onReady?.(ticketID);
        return { progressed: res === "activated", followUp: "none" };
      }
      const { progressed, state } = await runReconcile(initial);
      return { progressed, followUp: needsDeliveryFollowUp(state) ? "watch" : "none" };
    } catch (cause) {
      const message = failureMessage(cause, "Delivery failed");
      await notifyIf(
        db,
        await db.execute<{ id: string }>(query`
          UPDATE kabiro.ticket
          SET delivery_error=${message}, version=version+1, updated_at=now()
          WHERE id=${ticketID} AND delivery_state IS NOT NULL AND delivery_state <> 'delivered'
            AND delivery_error IS DISTINCT FROM ${message}
          RETURNING id`),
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
            if (closed) return;
            if (res === "activated") return onReady?.(t.id);
            if (res === "retry") watch.retry(t.id);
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
      const { changeID, defaultBranch } = await commissionChange(ticketID, userID, implementation);
      const res = await activateBranch(changeID, defaultBranch);
      if (res === "retry" && !closed) watch.retry(changeID);
      const view = await api.getLifecycle(changeID);
      if (view?.state === "active" && res !== "retry") await onReady?.(changeID);
      return view;
    },
    async sweep(): Promise<boolean> {
      if (closed) return false;
      if (sweeping) return true;
      sweeping = true;
      try {
        const recovered = await api.recover();
        const tickets = await listReconcilableChanges(db);
        if (!tickets.length) return recovered;
        let progressed = recovered;
        await runBounded(tickets, 6, async (t) => {
          if (await reconcileTracked(t.id)) progressed = true;
        });
        return progressed;
      } finally {
        sweeping = false;
      }
    },
    async reconcileAttempt(attemptID: string): Promise<void> {
      if (closed) return;
      const rows = await db.execute<{ id: string }>(query`
        SELECT DISTINCT id FROM (
          SELECT ticket_id AS id FROM kabiro.workspace WHERE id=${attemptID}::uuid AND ticket_id IS NOT NULL
          UNION ALL
          SELECT ticket_id AS id FROM kabiro.verification WHERE id=${attemptID}::uuid OR actor_name=${attemptID}
        ) matched`);
      await runBounded(rows, 4, (r) => reconcileTracked(r.id).then(() => {}));
    },
    async reconcileProject(projectID: string): Promise<void> {
      if (closed) return;
      const rows = await db.execute<{ id: string }>(query`
        SELECT id FROM kabiro.ticket
        WHERE project_id=${projectID} AND branch_name IS NOT NULL AND head_sha IS NOT NULL
          AND trashed_at IS NULL AND delivery_state IN ('building','verifying','reviewing','ready')`);
      await runBounded(rows, 6, (r) => reconcileTracked(r.id).then(() => {}));
    },
    close() {
      closed = true;
      watch.close();
      closing ??= Promise.allSettled([...tasks.values()].map((t) => t.promise)).then(() => {});
      return closing;
    },
    async approve(ticketID: string, userID: string) {
      const state = await loadDeliveryState(db, ticketID);
      if (!state) throw new CommandError("not-found", "Change not found");
      await projectDevelopmentAuthorityIn(db, userID, state.projectID);
      const commitSHA = state.commitSHA;
      if (!commitSHA || !state.baseSHA || !state.branchName)
        throw new CommandError("conflict", "Change has no delivered commit candidate");
      await mergeQueue.run(state.projectID, async () => {
        const repo = forgeRepositoryFromURL(state.repositoryURL);
        const [pr, base] = await Promise.all([
          forge.getPullRequest(repo, state.defaultBranch, state.branchName ?? ""),
          forge.getDefaultBranch(repo),
        ]);
        if (!pr || pr.headSha !== commitSHA || base.headSha !== state.baseSHA) {
          if (integration) void reconcile(ticketID);
          throw new CommandError("conflict", "Current commit is not eligible for delivery");
        }
        const fresh = await loadDeliveryState(db, ticketID);
        try {
          assertReadyForDelivery(fresh, { commitSHA, baseSHA: state.baseSHA });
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
    async cancel(ticketID: string): Promise<TicketDeliverySummary | null> {
      watch.reset(ticketID);
      const [row] = await db
        .select({
          projectId: ticketTable.projectId,
          state: ticketTable.state,
          deliveryState: ticketTable.deliveryState,
          branchName: ticketTable.branchName,
          repositoryURL: project.repositoryUrl,
          workspaceId: workspace.id,
          workspaceState: workspace.state,
        })
        .from(ticketTable)
        .innerJoin(project, eq(project.id, ticketTable.projectId))
        .leftJoin(
          workspace,
          and(eq(workspace.ticketId, ticketTable.id), eq(workspace.kind, "ticket")),
        )
        .where(eq(ticketTable.id, ticketID));
      if (!row?.branchName || row.deliveryState === "delivered") return api.getLifecycle(ticketID);
      await checks.cancel(ticketID, forgeRepositoryFromURL(row.repositoryURL));
      let stopError: string | null = null;
      if (row.workspaceId && row.workspaceState !== "stopped") {
        try {
          await runtime.stop(row.workspaceId);
        } catch (cause) {
          stopError = cause instanceof Error ? cause.message : "Runtime cleanup failed";
        }
      }
      await db
        .update(ticketTable)
        .set(
          stopError
            ? {
                deliveryState: "failed",
                deliveryError: stopError,
                version: query`${ticketTable.version} + 1`,
                updatedAt: query`now()`,
              }
            : {
                deliveryState: null,
                deliveryError: null,
                state: row.state === "done" ? "done" : "cancelled",
                version: query`${ticketTable.version} + 1`,
                updatedAt: query`now()`,
              },
        )
        .where(eq(ticketTable.id, ticketID));
      await notifyInvalidation(db, [
        ...changeInvalidationEvents({
          projectId: row.projectId,
          changeId: ticketID,
          ticketId: ticketID,
        }),
        ...ticketInvalidationEvents({
          projectId: row.projectId,
          ticketId: ticketID,
          planning: true,
          conversation: true,
        }),
      ]);
      return api.getLifecycle(ticketID);
    },
    async retryStep(ticketID: string, userID: string, commandID: string, step: RetryStepInput) {
      const resolved: RetryDeliveryStep = step.kind === "review" ? { ...step, agent } : step;
      const admitted = await retryDeliveryStep(database, ticketID, userID, commandID, resolved);
      if (step.kind === "resume-checks" || (admitted && step.kind !== "review"))
        await reconcile(ticketID);
      else if (admitted && step.kind === "review") watch.schedule(ticketID, 5_000);
      return getDeliveryView(database, ticketID);
    },
    async stopForTrash(ticketID: string) {
      watch.clear(ticketID);
      const state = await loadDeliveryState(db, ticketID);
      if (!state) return;
      const repo = forgeRepositoryFromURL(state.repositoryURL);
      await checks.cancel(ticketID, repo);
      while (tasks.has(ticketID)) {
        const active = tasks.get(ticketID);
        if (!active) break;
        active.dirty = false;
        await active.promise.catch(() => {});
      }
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
