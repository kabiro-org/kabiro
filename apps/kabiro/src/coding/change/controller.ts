import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql as query,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { createDatabase } from "#db/client";
import {
  agentTurn,
  change as changeTable,
  project,
  runtimeAttempt,
  verification,
} from "#db/schema";
import {
  type createForgejoClient,
  ForgeAmbiguousWriteError,
  ForgeConflictError,
} from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { reportFailure } from "../../platform/server/failure-log";
import type { RuntimeAttemptView } from "../runtime/contracts";
import { commissionChangeIn, type ImplementationAdmission } from "./commission";
import { notifyChangeIn, stopChangeWork } from "./dependencies";

type Database = ReturnType<typeof createDatabase>;
type RuntimeController = { stop(attemptID: string): Promise<RuntimeAttemptView | null> };
const DEFAULT_BRANCH_RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;

export type ChangeView = {
  id: string;
  projectId: string;
  ticketId: string;
  approvedRequirementRevisionId: string;
  branchName: string;
  baseSha: string;
  headSha: string | null;
  state: string;
  version: number;
  runtimeAttemptId: string | null;
  failure: string | null;
  runtimeState: string | null;
  verificationState: string | null;
  buildTurnState: string | null;
  buildTurnPurpose?: string | null;
  implementationState: string | null;
  deliveryApprovedAt: string | null;
  mergeState: string | null;
  promotionState: string | null;
};

function changeViewQuery(db: Database["db"], filter?: SQL) {
  const turn = db
    .select({
      turnState: query<string>`${agentTurn.state}`.as("turn_state"),
      turnInput: query<unknown>`${agentTurn.input}`.as("turn_input"),
      turnUpdatedAt: query<Date>`${agentTurn.updatedAt}`.as("turn_updated_at"),
    })
    .from(agentTurn)
    .where(eq(agentTurn.changeId, changeTable.id))
    .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
    .limit(1)
    .as("turn");
  const superseded = and(
    query`${changeTable.meta}->>'commitSource' = 'workspace'`,
    query`${changeTable.meta}->'submission'->>'state' = 'succeeded'`,
    query`${changeTable.meta}->'submission'->>'commitSha' = ${changeTable.headSha}`,
    eq(changeTable.sessionState, "committed"),
    isNull(changeTable.cancelRequestedAt),
    ne(query<string>`${turn.turnInput}->>'kind'`, "change-review"),
    inArray(turn.turnState, ["completed", "failed", "stopped"]),
    lt(
      turn.turnUpdatedAt,
      query<Date>`(${changeTable.meta}->'submission'->>'createdAt')::timestamptz`,
    ),
  );
  const build = db
    .select({
      state: query<
        string | null
      >`CASE WHEN ${superseded} THEN NULL ELSE ${turn.turnState}::text END`.as("build_turn_state"),
      purpose: query<
        string | null
      >`CASE WHEN ${superseded} THEN NULL WHEN ${turn.turnInput}->>'kind' = 'change-review' THEN 'review' ELSE 'implementation' END`.as(
        "build_turn_purpose",
      ),
    })
    .from(turn)
    .as("build");
  const verified = db
    .select({
      id: verification.id,
      state: verification.state,
      commitSha: verification.commitSha,
      runtimeAttemptId: verification.runtimeAttemptId,
    })
    .from(verification)
    .where(
      and(
        eq(verification.changeId, changeTable.id),
        eq(verification.commitSha, changeTable.headSha),
      ),
    )
    .orderBy(desc(verification.createdAt))
    .limit(1)
    .as("verification");
  const failedVerification = alias(runtimeAttempt, "failed_verification");
  return db
    .select({
      id: changeTable.id,
      projectId: changeTable.projectId,
      ticketId: changeTable.ticketId,
      approvedRequirementRevisionId: changeTable.approvedRequirementRevisionId,
      branchName: changeTable.branchName,
      baseSha: changeTable.baseSha,
      headSha: changeTable.headSha,
      state: changeTable.state,
      version: query<number>`${changeTable.version}`,
      runtimeAttemptId: changeTable.runtimeAttemptId,
      failure: changeTable.failure,
      runtimeState: runtimeAttempt.state,
      verificationState: query<
        string | null
      >`CASE WHEN ${isNotNull(failedVerification.id)} THEN 'failed' ELSE ${verified.state}::text END`,
      buildTurnState: build.state,
      buildTurnPurpose: build.purpose,
      implementationState: changeTable.sessionState,
      deliveryApprovedAt: query<string | null>`(CASE
        WHEN ${changeTable.deliveryApproval}->>'verificationId' = ${verified.id}::text
          AND (CASE WHEN ${changeTable.meta}->'merge'->>'commitSha' = ${verified.commitSha}
            THEN ${changeTable.meta}->'merge'->>'approvalId' END IS NULL
            OR ${changeTable.deliveryApproval}->>'id' = ${changeTable.meta}->'merge'->>'approvalId')
        THEN (${changeTable.deliveryApproval}->>'approvedAt')::timestamptz ELSE NULL END)::text`,
      mergeState: query<
        string | null
      >`CASE WHEN ${changeTable.meta}->'merge'->>'commitSha' = ${verified.commitSha} THEN ${changeTable.meta}->'merge'->>'state' END`,
      promotionState: query<string | null>`${changeTable.stagingPromotion}->>'state'`,
    })
    .from(changeTable)
    .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, changeTable.runtimeAttemptId))
    .leftJoinLateral(build, query`true`)
    .leftJoinLateral(verified, query`true`)
    .leftJoin(
      failedVerification,
      and(
        eq(failedVerification.id, verified.runtimeAttemptId),
        inArray(verified.state, ["pending", "runner-starting", "running"]),
        or(
          eq(failedVerification.state, "failed"),
          and(eq(failedVerification.state, "stopped"), isNotNull(failedVerification.failure)),
        ),
      ),
    )
    .where(filter);
}

export function createChangeController(
  database: Database,
  runtime: RuntimeController,
  onReady: ((changeID: string) => Promise<void>) | undefined,
  protectNewBranch: ((changeID: string) => Promise<void>) | undefined,
  forge: ReturnType<typeof createForgejoClient>,
  options?: { retryDelaysMS?: readonly number[] },
) {
  const { KABIRO_FORGEJO_API_URL, KABIRO_FORGEJO_PUBLIC_URL, KABIRO_FORGEJO_OWNER } = process.env;
  if (!KABIRO_FORGEJO_API_URL || !KABIRO_FORGEJO_OWNER)
    throw new Error("Forgejo configuration is required");
  const forgeOrigins = new Set([
    new URL(KABIRO_FORGEJO_API_URL).origin,
    ...(KABIRO_FORGEJO_PUBLIC_URL ? [new URL(KABIRO_FORGEJO_PUBLIC_URL).origin] : []),
  ]);
  const retryDelaysMS = options?.retryDelaysMS ?? DEFAULT_BRANCH_RETRY_DELAYS_MS;
  const running = new Set<string>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const retryAttempts = new Map<string, number>();
  let closed = false;

  async function settleCancellation(changeID: string) {
    const [current] = await database.db
      .select({
        state: changeTable.state,
        runtimeState: runtimeAttempt.state,
        failure: runtimeAttempt.failure,
      })
      .from(changeTable)
      .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, changeTable.runtimeAttemptId))
      .where(eq(changeTable.id, changeID));
    if (current?.state !== "cancelling") return;
    const values =
      current.runtimeState === null || current.runtimeState === "stopped"
        ? { state: "cancelled" as const, cancelledAt: query`now()` }
        : {
            state: "failed" as const,
            failure:
              current.runtimeState === "failed"
                ? (current.failure ?? "Runtime cleanup failed")
                : "Change cancellation did not settle",
          };
    const [updated] = await database.db
      .update(changeTable)
      .set({ ...values, version: query`${changeTable.version} + 1` })
      .where(and(eq(changeTable.id, changeID), eq(changeTable.state, "cancelling")))
      .returning({ projectId: changeTable.projectId, ticketId: changeTable.ticketId });
    if (updated) await notifyChangeIn(database.db, updated.projectId, changeID, updated.ticketId);
  }

  function clearBranchRetry(changeID: string, resetAttempts = true) {
    const existing = retryTimers.get(changeID);
    if (existing !== undefined) {
      clearTimeout(existing);
      retryTimers.delete(changeID);
    }
    if (resetAttempts) retryAttempts.delete(changeID);
  }

  function scheduleBranchRetry(changeID: string) {
    if (closed || retryTimers.has(changeID)) return;
    const attempt = retryAttempts.get(changeID) ?? 0;
    const delayMS = retryDelaysMS[attempt];
    if (delayMS === undefined) return void retryAttempts.delete(changeID);
    retryAttempts.set(changeID, attempt + 1);
    const timer = setTimeout(() => {
      retryTimers.delete(changeID);
      if (closed) return;
      void ensureChangeBranch(changeID)
        .then((activated) => (activated && !closed ? onReady?.(changeID) : undefined))
        .catch(reportFailure("Change branch retry"));
    }, delayMS);
    timer.unref?.();
    retryTimers.set(changeID, timer);
  }

  async function ensureProtectedBranch(
    changeID: string,
    repositoryURL: string,
    branchName: string,
    baseSha: string,
    defaultBranch?: { name: string; headSha: string },
  ) {
    const repository = forgeRepositoryFromURL(repositoryURL);
    if (!defaultBranch) {
      let existing: Awaited<ReturnType<typeof forge.getBranch>>;
      try {
        existing = await forge.getBranch(repository, branchName);
      } catch (cause) {
        if (cause instanceof ForgeConflictError) throw cause;
        throw new ForgeAmbiguousWriteError("Change branch observation is not confirmed");
      }
      if (existing) {
        if (existing.headSha !== baseSha)
          throw new ForgeConflictError(
            `Branch ${branchName} exists at ${existing.headSha}, expected ${baseSha}`,
          );
        return;
      }
    }
    try {
      await protectNewBranch?.(changeID);
    } catch {
      throw new ForgeAmbiguousWriteError("Change branch protection is not confirmed");
    }
    const baseMoved = defaultBranch
      ? defaultBranch.headSha !== baseSha && !(await forge.getBranch(repository, branchName))
      : (await forge.getDefaultBranch(repository)).headSha !== baseSha;
    if (baseMoved)
      throw new ForgeConflictError("Project default branch moved before Change branch creation");
    await forge.ensureBranch(repository, branchName, baseSha);
  }

  async function ensureChangeBranch(
    changeID: string,
    defaultBranch?: { name: string; headSha: string },
  ): Promise<boolean> {
    if (closed || running.has(changeID)) return false;
    clearBranchRetry(changeID, false);
    running.add(changeID);
    try {
      const [row] = await database.db
        .select({
          state: changeTable.state,
          branchName: changeTable.branchName,
          baseSha: changeTable.baseSha,
          runtimeAttemptID: changeTable.runtimeAttemptId,
          repositoryURL: project.repositoryUrl,
        })
        .from(changeTable)
        .innerJoin(project, eq(project.id, changeTable.projectId))
        .where(eq(changeTable.id, changeID));
      if (row?.state !== "starting" || row.runtimeAttemptID) {
        clearBranchRetry(changeID, true);
        return false;
      }
      await ensureProtectedBranch(
        changeID,
        row.repositoryURL,
        row.branchName,
        row.baseSha,
        defaultBranch,
      );
      const [activated] = await database.db
        .update(changeTable)
        .set({ state: "active", version: query`${changeTable.version} + 1` })
        .where(
          and(
            eq(changeTable.id, changeID),
            eq(changeTable.state, "starting"),
            isNull(changeTable.runtimeAttemptId),
          ),
        )
        .returning({ projectId: changeTable.projectId, ticketId: changeTable.ticketId });
      clearBranchRetry(changeID, true);
      if (activated)
        await notifyChangeIn(database.db, activated.projectId, changeID, activated.ticketId);
      return Boolean(activated);
    } catch (cause) {
      if (cause instanceof ForgeAmbiguousWriteError) {
        scheduleBranchRetry(changeID);
        return false;
      }
      clearBranchRetry(changeID, true);
      const message = cause instanceof Error ? cause.message : "branch creation failed";
      const [failed] = await database.db
        .update(changeTable)
        .set({ state: "failed", failure: message, version: query`${changeTable.version} + 1` })
        .where(and(eq(changeTable.id, changeID), eq(changeTable.state, "starting")))
        .returning({ projectId: changeTable.projectId, ticketId: changeTable.ticketId });
      if (failed) await notifyChangeIn(database.db, failed.projectId, changeID, failed.ticketId);
      return false;
    } finally {
      running.delete(changeID);
    }
  }

  return {
    async recover() {
      const changes = await database.db
        .select({
          id: changeTable.id,
          state: changeTable.state,
          runtimeAttemptID: changeTable.runtimeAttemptId,
        })
        .from(changeTable)
        .where(inArray(changeTable.state, ["starting", "cancelling"]));
      for (const change of changes) {
        if (change.state === "starting" && !change.runtimeAttemptID) {
          clearBranchRetry(change.id, true);
          void ensureChangeBranch(change.id)
            .then((activated) => (activated && !closed ? onReady?.(change.id) : undefined))
            .catch(reportFailure("Change branch recovery"));
        }
        if (change.state === "cancelling") {
          clearBranchRetry(change.id, true);
          void stopChangeWork(
            change.runtimeAttemptID ? [runtime.stop(change.runtimeAttemptID)] : [],
          )
            .catch(reportFailure("Cancelled change runtime stop"))
            .then(() => settleCancellation(change.id))
            .catch(reportFailure("Cancelled change settlement"));
        }
      }
    },
    async start(ticketID: string, userID: string, implementation: ImplementationAdmission) {
      const { changeID, defaultBranch } = await commissionChangeIn(
        database,
        ticketID,
        userID,
        implementation,
        { forge, forgeOrigins, forgeOwner: KABIRO_FORGEJO_OWNER },
      );
      await ensureChangeBranch(changeID, defaultBranch);
      const change = await this.get(changeID);
      if (change?.state === "active") await onReady?.(changeID);
      return change;
    },
    async cancel(changeID: string) {
      clearBranchRetry(changeID, true);
      const [cancelled] = await database.db
        .update(changeTable)
        .set({
          state: "cancelling",
          cancelRequestedAt: query`now()`,
          version: query`${changeTable.version} + 1`,
        })
        .where(
          and(
            eq(changeTable.id, changeID),
            inArray(changeTable.state, ["starting", "active", "failed"]),
          ),
        )
        .returning({
          attemptID: changeTable.runtimeAttemptId,
          projectId: changeTable.projectId,
          ticketId: changeTable.ticketId,
        });
      if (cancelled) {
        await notifyChangeIn(database.db, cancelled.projectId, changeID, cancelled.ticketId);
        if (cancelled.attemptID) await stopChangeWork([runtime.stop(cancelled.attemptID)]);
        await settleCancellation(changeID);
      }
      return this.get(changeID);
    },
    get: async (changeID: string): Promise<ChangeView | null> =>
      (await changeViewQuery(database.db, eq(changeTable.id, changeID)))[0] ?? null,
    list: async (projectID: string | undefined, _userID: string): Promise<ChangeView[]> =>
      changeViewQuery(
        database.db,
        projectID == null ? undefined : eq(changeTable.projectId, projectID),
      )
        .orderBy(
          query`CASE WHEN ${changeTable.state} IN ('starting', 'active', 'cancelling', 'delivering') THEN 0 ELSE 1 END`,
          desc(changeTable.createdAt),
        )
        .limit(200),
    close() {
      closed = true;
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      retryAttempts.clear();
    },
  };
}
