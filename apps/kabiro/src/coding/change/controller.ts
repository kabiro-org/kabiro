import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  sql as query,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { createDatabase, DbExecutor } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import {
  agentTurn,
  change as changeTable,
  project,
  runtimeAttempt,
  ticketConversation,
  ticket as ticketTable,
} from "#db/schema";
import { changeIdentity } from "#domain/change";
import type { CodingReasoning } from "#domain/models";
import { type createForgejoClient, ForgeConflictError, isTransientForgeError } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { createWorkWatch } from "../../shared/run-bounded";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import type { RuntimeAttemptView } from "../runtime/contracts";
import {
  deliveryApprovedAtSql,
  failedVerificationRuntimeCondition,
  latestChangeLaterals,
  latestTicketRevisionIn,
  notifyChangeIn,
  notifyTicketIn,
  requireDeliveredPrerequisites,
  stopChangeWork,
} from "./dependencies";

type Database = ReturnType<typeof createDatabase>;
type RuntimeController = { stop(attemptID: string): Promise<RuntimeAttemptView | null> };
type ImplementationAdmission = {
  commandID: string;
  revisionID: string;
  technicalDesignRevisionID?: string;
  codingReasoning?: CodingReasoning;
  expectedBaseSHA?: string;
  admitBuild(tx: DbExecutor, changeID: string): Promise<unknown>;
};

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
  const { turn, verification: verified } = latestChangeLaterals(db);
  const superseded = and(
    eq(changeTable.commitSource, "workspace"),
    eq(changeTable.submissionState, "succeeded"),
    eq(changeTable.submissionCommitSha, changeTable.headSha),
    eq(changeTable.sessionState, "committed"),
    isNull(changeTable.cancelRequestedAt),
    ne(query<string>`${turn.input}->>'kind'`, "change-review"),
    inArray(turn.state, ["completed", "failed", "stopped"]),
    lt(turn.updatedAt, changeTable.submissionCreatedAt),
  );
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
      buildTurnState: query<
        string | null
      >`CASE WHEN ${superseded} THEN NULL ELSE ${turn.state}::text END`,
      buildTurnPurpose: query<
        string | null
      >`CASE WHEN ${superseded} THEN NULL WHEN ${turn.input}->>'kind' = 'change-review' THEN 'review' ELSE 'implementation' END`,
      implementationState: changeTable.sessionState,
      deliveryApprovedAt: query<
        string | null
      >`(${deliveryApprovedAtSql(verified.id, verified.commitSha)})::text`,
      mergeState: query<
        string | null
      >`CASE WHEN ${changeTable.deliveryApproval}->>'commitSha' = ${verified.commitSha} THEN ${changeTable.mergeState} END`,
      promotionState: query<string | null>`${changeTable.stagingPromotion}->>'state'`,
    })
    .from(changeTable)
    .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, changeTable.runtimeAttemptId))
    .leftJoinLateral(turn, query`true`)
    .leftJoinLateral(verified, query`true`)
    .leftJoin(
      failedVerification,
      and(
        eq(failedVerification.id, verified.runtimeAttemptId),
        failedVerificationRuntimeCondition(verified.state, failedVerification),
      ),
    )
    .where(filter);
}

const ticketProjectRow = async (db: DbExecutor, ticketID: string) => {
  const [meta] = await db
    .select({
      projectID: ticketTable.projectId,
      state: ticketTable.state,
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
};

const findActiveChange = async (db: DbExecutor, ticketID: string) =>
  (
    await db
      .select({ id: changeTable.id })
      .from(changeTable)
      .where(
        and(
          eq(changeTable.ticketId, ticketID),
          inArray(changeTable.state, ["starting", "active", "cancelling"]),
        ),
      )
      .limit(1)
  )[0];

async function ensureImplementationApprovalIn(
  tx: DbExecutor,
  ticketID: string,
  projectID: string,
  userID: string,
  impl: ImplementationAdmission,
) {
  const [latest, doc, technical, [approval], [busy]] = await Promise.all([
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
    tx
      .select({ id: agentTurn.id })
      .from(agentTurn)
      .where(
        and(
          eq(agentTurn.ticketId, ticketID),
          isNull(agentTurn.changeId),
          inArray(agentTurn.state, ["pending", "dispatching", "running"]),
        ),
      ),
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
  if (busy)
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

export function createChangeController(
  database: Database,
  runtime: RuntimeController,
  onReady: ((changeID: string) => Promise<void>) | undefined,
  protectNewBranch: ((changeID: string) => Promise<void>) | undefined,
  forge: ReturnType<typeof createForgejoClient>,
) {
  if (!process.env["KABIRO_FORGEJO_API_URL"] || !process.env["KABIRO_FORGEJO_OWNER"])
    throw new Error("Forgejo configuration is required");
  let closed = false;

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
    const meta = await ticketProjectRow(database.db, ticketID);
    await projectAuthorityIn(database.db, userID, meta.projectID);
    let defaultBranch: { name: string; headSha: string } | undefined;
    if (!(await findActiveChange(database.db, ticketID))) {
      await requireDeliveredPrerequisites(database.db, meta.projectID, ticketID);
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
    return database.db.transaction(async (tx) => {
      const locked = await ticketProjectRow(tx, ticketID);
      await ensureImplementationApprovalIn(tx, ticketID, locked.projectID, userID, impl);
      const existing = await findActiveChange(tx, ticketID);
      if (existing) {
        await impl.admitBuild(tx, existing.id);
        return { changeID: existing.id, ...(defaultBranch ? { defaultBranch } : {}) };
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
      const identity = changeIdentity(ticketID, impl.revisionID);
      await tx.insert(changeTable).values({
        id: identity.changeID,
        projectId: locked.projectID,
        ticketId: ticketID,
        approvedRequirementRevisionId: impl.revisionID,
        branchName: identity.branchName,
        baseSha: defaultBranch.headSha,
        state: "starting",
        createdBy: userID,
      });
      await tx
        .update(ticketTable)
        .set({
          state: "in-progress",
          version: query`${ticketTable.version} + 1`,
          updatedAt: query`now()`,
        })
        .where(
          and(
            eq(ticketTable.id, ticketID),
            inArray(ticketTable.state, ["inbox", "backlog", "ready"]),
          ),
        );
      await notifyInvalidation(tx, [
        ...changeInvalidationEvents({
          projectId: locked.projectID,
          changeId: identity.changeID,
          ticketId: ticketID,
        }),
        ...ticketInvalidationEvents({
          projectId: locked.projectID,
          ticketId: ticketID,
          planning: true,
          conversation: true,
        }),
      ]);
      await impl.admitBuild(tx, identity.changeID);
      return { changeID: identity.changeID, defaultBranch };
    });
  }

  async function ensureChangeBranch(
    changeID: string,
    row: { repositoryURL: string; branchName: string; baseSha: string },
    defaultBranch?: { name: string; headSha: string },
  ) {
    const repository = forgeRepositoryFromURL(row.repositoryURL);
    const existing = defaultBranch ? null : await forge.getBranch(repository, row.branchName);
    if (existing) {
      if (existing.headSha !== row.baseSha)
        throw new ForgeConflictError(
          `Branch ${row.branchName} exists at ${existing.headSha}, expected ${row.baseSha}`,
        );
      return;
    }
    await protectNewBranch?.(changeID);
    const headSha = defaultBranch?.headSha ?? (await forge.getDefaultBranch(repository)).headSha;
    if (headSha !== row.baseSha && !(await forge.getBranch(repository, row.branchName)))
      throw new ForgeConflictError("Project default branch moved before Change branch creation");
    await forge.ensureBranch(repository, row.branchName, row.baseSha);
  }

  const activateWatch = createWorkWatch<string>(
    (changeID) =>
      void activateBranch(changeID)
        .then((ok) => (ok ? onReady?.(changeID) : undefined))
        .catch(reportFailure("Change branch retry")),
    { baseRetryMs: 10_000 },
  );

  async function activateBranch(
    changeID: string,
    defaultBranch?: { name: string; headSha: string },
  ): Promise<boolean> {
    if (closed) return false;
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
    if (row?.state !== "starting" || row.runtimeAttemptID) return false;
    try {
      await ensureChangeBranch(changeID, row, defaultBranch);
      const [activated] = await database.db
        .update(changeTable)
        .set({ state: "active", version: query`${changeTable.version} + 1` })
        .where(and(eq(changeTable.id, changeID), eq(changeTable.state, "starting")))
        .returning({ projectId: changeTable.projectId, ticketId: changeTable.ticketId });
      if (activated) {
        activateWatch.reset(changeID);
        await notifyChangeIn(database.db, activated.projectId, changeID, activated.ticketId);
      }
      return Boolean(activated);
    } catch (cause) {
      if (isTransientForgeError(cause)) {
        activateWatch.retry(changeID);
        return false;
      }
      activateWatch.reset(changeID);
      const message = cause instanceof Error ? cause.message : "branch creation failed";
      const [failed] = await database.db
        .update(changeTable)
        .set({ state: "failed", failure: message, version: query`${changeTable.version} + 1` })
        .where(and(eq(changeTable.id, changeID), eq(changeTable.state, "starting")))
        .returning({ projectId: changeTable.projectId, ticketId: changeTable.ticketId });
      if (failed) await notifyChangeIn(database.db, failed.projectId, changeID, failed.ticketId);
      return false;
    }
  }

  async function stopAndMarkCancelled(changeID: string, attemptID: string | null) {
    let stopError: string | null = null;
    if (attemptID) {
      try {
        await stopChangeWork([runtime.stop(attemptID)]);
      } catch (cause) {
        stopError = cause instanceof Error ? cause.message : "Runtime cleanup failed";
      }
    }
    const [updated] = await database.db
      .update(changeTable)
      .set(
        stopError
          ? { state: "failed", failure: stopError, version: query`${changeTable.version} + 1` }
          : {
              state: "cancelled",
              cancelledAt: query`now()`,
              version: query`${changeTable.version} + 1`,
            },
      )
      .where(and(eq(changeTable.id, changeID), isNotNull(changeTable.cancelRequestedAt)))
      .returning({ projectId: changeTable.projectId, ticketId: changeTable.ticketId });
    if (updated) await notifyChangeIn(database.db, updated.projectId, changeID, updated.ticketId);
  }

  return {
    async recover() {
      const pending = await database.db
        .select({
          id: changeTable.id,
          state: changeTable.state,
          runtimeAttemptID: changeTable.runtimeAttemptId,
        })
        .from(changeTable)
        .where(inArray(changeTable.state, ["starting", "cancelling"]));
      for (const c of pending) {
        if (c.state === "starting" && !c.runtimeAttemptID)
          void activateBranch(c.id)
            .then((ok) => (ok && !closed ? onReady?.(c.id) : undefined))
            .catch(reportFailure("Change branch recovery"));
        else if (c.state === "cancelling")
          void stopAndMarkCancelled(c.id, c.runtimeAttemptID).catch(
            reportFailure("Cancelled change settlement"),
          );
      }
      return pending.length > 0;
    },
    async start(ticketID: string, userID: string, implementation: ImplementationAdmission) {
      const { changeID, defaultBranch } = await commissionChange(ticketID, userID, implementation);
      await activateBranch(changeID, defaultBranch);
      const change = await this.get(changeID);
      if (change?.state === "active") await onReady?.(changeID);
      return change;
    },
    async cancel(changeID: string) {
      activateWatch.reset(changeID);
      const [cancelled] = await database.db
        .update(changeTable)
        .set({ cancelRequestedAt: query`now()`, version: query`${changeTable.version} + 1` })
        .where(
          and(
            eq(changeTable.id, changeID),
            inArray(changeTable.state, ["starting", "active", "failed", "cancelling"]),
          ),
        )
        .returning({ attemptID: changeTable.runtimeAttemptId });
      if (cancelled) await stopAndMarkCancelled(changeID, cancelled.attemptID);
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
      activateWatch.close();
    },
  };
}
