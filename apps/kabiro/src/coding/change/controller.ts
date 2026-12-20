import { and, desc, eq, inArray, isNotNull, isNull, ne, sql as query, type SQL } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { project, ticketConversation, ticket as ticketTable, workspace } from "#db/schema";
import { changeIdentity } from "#domain/change";
import type { CodingReasoning } from "#domain/models";
import { type createForgejoClient, ForgeConflictError, isTransientForgeError } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { activeRuns } from "../../agents/active-runs";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { createWorkWatch } from "../../shared/run-bounded";
import type { RuntimeAttemptView } from "../runtime/contracts";
import {
  isoOpt,
  latestTicketRevisionIn,
  latestVerificationLateral,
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

const ACTIVE_DELIVERY_STATES = new Set(["building", "verifying", "reviewing", "ready"]);
const ACTIVE_VERIFICATION_STATES = new Set(["pending", "runner-starting", "running"]);

function mapChangeState(deliveryState: string | null, ticketState: string): string {
  if (deliveryState === "delivered") return "delivered";
  if (deliveryState === "delivering") return "delivering";
  if (deliveryState === "failed") return "failed";
  if (ticketState === "cancelled" || deliveryState === null) return "cancelled";
  return "active";
}

function resolveImplementationState(
  run: ReturnType<typeof activeRuns.byChange>,
  headSha: string | null,
  deliveryState: string | null,
): string | null {
  if (run && run.kind !== "review") return "working";
  if (headSha) return "committed";
  if (deliveryState === "failed") return "failed";
  return deliveryState === "building" ? "starting" : null;
}

function resolveMergeState(mergeSha: string | null, deliveryState: string | null): string | null {
  if (mergeSha) return "succeeded";
  return deliveryState === "delivering" ? "pending" : null;
}

function projectChangeView(row: {
  id: string;
  projectId: string;
  ticketState: string;
  approvedRequirementRevisionId: string | null;
  branchName: string | null;
  baseSha: string | null;
  headSha: string | null;
  mergeSha: string | null;
  deliveryState: string | null;
  deliveryError: string | null;
  deliveredAt: Date | null;
  version: number;
  workspaceId: string | null;
  workspaceState: string | null;
  verificationState: string | null;
  verificationActorState: string | null;
}): ChangeView {
  const run = activeRuns.byChange(row.id);
  const verificationFailed =
    row.verificationActorState === "failed" &&
    ACTIVE_VERIFICATION_STATES.has(row.verificationState ?? "");
  return {
    id: row.id,
    projectId: row.projectId,
    ticketId: row.id,
    approvedRequirementRevisionId: row.approvedRequirementRevisionId ?? "",
    branchName: row.branchName ?? "",
    baseSha: row.baseSha ?? "",
    headSha: row.headSha,
    state: mapChangeState(row.deliveryState, row.ticketState),
    version: Number(row.version),
    runtimeAttemptId: row.workspaceId ?? null,
    failure: row.deliveryError ?? null,
    runtimeState: row.workspaceState ?? null,
    verificationState: verificationFailed ? "failed" : (row.verificationState ?? null),
    buildTurnState: run ? "running" : null,
    buildTurnPurpose: run ? (run.kind === "review" ? "review" : "implementation") : null,
    implementationState: resolveImplementationState(run, row.headSha, row.deliveryState),
    deliveryApprovedAt: isoOpt(row.deliveredAt) ?? null,
    mergeState: resolveMergeState(row.mergeSha, row.deliveryState),
    promotionState: row.deliveryState === "delivered" ? "succeeded" : null,
  };
}

async function loadChangeViews(
  db: Database["db"],
  filter?: SQL,
  listOrder = false,
): Promise<ChangeView[]> {
  const verified = latestVerificationLateral(db);
  const where = filter
    ? and(isNotNull(ticketTable.branchName), filter)
    : isNotNull(ticketTable.branchName);
  const baseQuery = db
    .select({
      id: ticketTable.id,
      projectId: ticketTable.projectId,
      ticketState: ticketTable.state,
      approvedRequirementRevisionId: ticketTable.approvedRequirementRevisionId,
      branchName: ticketTable.branchName,
      baseSha: ticketTable.baseSha,
      headSha: ticketTable.headSha,
      mergeSha: ticketTable.mergeSha,
      deliveryState: ticketTable.deliveryState,
      deliveryError: ticketTable.deliveryError,
      deliveredAt: ticketTable.deliveredAt,
      version: query<number>`${ticketTable.version}`,
      workspaceId: workspace.id,
      workspaceState: workspace.state,
      verificationState: verified.state,
      verificationActorState: verified.actorState,
    })
    .from(ticketTable)
    .leftJoin(workspace, and(eq(workspace.ticketId, ticketTable.id), eq(workspace.kind, "ticket")))
    .leftJoinLateral(verified, query`true`)
    .where(where);

  const rows = listOrder
    ? await baseQuery
        .orderBy(
          query`CASE WHEN ${ticketTable.deliveryState} IN ('building', 'verifying', 'reviewing', 'ready', 'delivering') THEN 0 ELSE 1 END`,
          desc(ticketTable.createdAt),
        )
        .limit(200)
    : await baseQuery;

  return rows.map(projectChangeView);
}

const ticketProjectRow = async (db: DbExecutor, ticketID: string) => {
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
};

const isActiveImplementation = (row: { branchName: string | null; deliveryState: string | null }) =>
  Boolean(row.branchName && row.deliveryState && ACTIVE_DELIVERY_STATES.has(row.deliveryState));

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
    if (!isActiveImplementation(meta)) {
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

  const activateWatch = createWorkWatch<string>(
    (ticketID) =>
      void activateBranch(ticketID)
        .then((ok) => (ok ? onReady?.(ticketID) : undefined))
        .catch(reportFailure("Change branch retry")),
    { baseRetryMs: 10_000 },
  );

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
  ): Promise<boolean> {
    if (closed) return false;
    const [row] = await database.db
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
      return false;
    try {
      await ensureChangeBranch(
        forgeRepositoryFromURL(row.repositoryURL),
        { branchName: row.branchName, baseSha: row.baseSha },
        ticketID,
        defaultBranch,
      );
      activateWatch.reset(ticketID);
      await notifyChangeIn(database.db, row.projectId, ticketID);
      return true;
    } catch (cause) {
      if (isTransientForgeError(cause)) {
        activateWatch.retry(ticketID);
        return false;
      }
      activateWatch.reset(ticketID);
      const message = cause instanceof Error ? cause.message : "branch creation failed";
      const [failed] = await database.db
        .update(ticketTable)
        .set({
          deliveryState: "failed",
          deliveryError: message,
          version: query`${ticketTable.version} + 1`,
          updatedAt: query`now()`,
        })
        .where(and(eq(ticketTable.id, ticketID), eq(ticketTable.deliveryState, "building")))
        .returning({ projectId: ticketTable.projectId });
      if (failed) await notifyChangeIn(database.db, failed.projectId, ticketID);
      return false;
    }
  }

  return {
    async recover() {
      const pending = await database.db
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
          .then((ok) => (ok && !closed ? onReady?.(t.id) : undefined))
          .catch(reportFailure("Change branch recovery"));
      }
      return pending.length > 0;
    },
    async start(ticketID: string, userID: string, implementation: ImplementationAdmission) {
      const { changeID, defaultBranch } = await commissionChange(ticketID, userID, implementation);
      await activateBranch(changeID, defaultBranch);
      const view = await this.get(changeID);
      if (view?.state === "active") await onReady?.(changeID);
      return view;
    },
    async cancel(ticketID: string) {
      activateWatch.reset(ticketID);
      const [row] = await database.db
        .select({
          projectId: ticketTable.projectId,
          state: ticketTable.state,
          deliveryState: ticketTable.deliveryState,
          branchName: ticketTable.branchName,
          workspaceId: workspace.id,
          workspaceState: workspace.state,
        })
        .from(ticketTable)
        .leftJoin(
          workspace,
          and(eq(workspace.ticketId, ticketTable.id), eq(workspace.kind, "ticket")),
        )
        .where(eq(ticketTable.id, ticketID));
      if (!row?.branchName || row.deliveryState === "delivered") return this.get(ticketID);
      let stopError: string | null = null;
      if (row.workspaceId && row.workspaceState !== "stopped") {
        try {
          await stopChangeWork([runtime.stop(row.workspaceId)]);
        } catch (cause) {
          stopError = cause instanceof Error ? cause.message : "Runtime cleanup failed";
        }
      }
      await database.db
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
      await notifyInvalidation(database.db, [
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
      return this.get(ticketID);
    },
    get: async (ticketID: string): Promise<ChangeView | null> =>
      (await loadChangeViews(database.db, eq(ticketTable.id, ticketID)))[0] ?? null,
    list: async (projectID: string | undefined, _userID: string): Promise<ChangeView[]> =>
      loadChangeViews(
        database.db,
        projectID == null ? undefined : eq(ticketTable.projectId, projectID),
        true,
      ),
    close() {
      closed = true;
      activateWatch.close();
    },
  };
}
