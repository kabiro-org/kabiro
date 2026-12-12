import { and, desc, eq, inArray, isNotNull, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { change as changeTable, project, ticketRevision, ticket as ticketTable } from "#db/schema";
import { changeIdentity } from "#domain/change";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { projectAuthorityIn } from "../../platform/access/authority";
import { codingBudgetIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { requireDeliveredPrerequisites } from "./dependencies";
import {
  admitChangeBuildIn,
  ensureImplementationApprovalIn,
  type ImplementationAdmission,
} from "./requirement-approval";

type Database = ReturnType<typeof createDatabase>;
type TransactionDB = ReturnType<typeof drizzleTransaction>;

export type ForgeCommissionConfig = {
  forge: ReturnType<typeof createForgejoClient>;
  forgeOrigins: ReadonlySet<string>;
  forgeOwner: string;
};

function validateForgeRepository(
  repositoryURL: string,
  forgeOrigins: ReadonlySet<string>,
  forgeOwner: string,
) {
  const url = new URL(repositoryURL);
  const parts = url.pathname.split("/").slice(1).map(decodeURIComponent);
  if (
    !forgeOrigins.has(url.origin) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    parts.length !== 2 ||
    parts.some((part) => !part || part === "." || part === ".." || /[/\\\0]/.test(part))
  )
    throw new Error("Project repository is not on the configured Forge");
  const repository = forgeRepositoryFromURL(repositoryURL);
  if (repository.owner !== forgeOwner) throw new Error("Project Forge owner is not allowed");
  return repository;
}

async function loadApprovedProjectInputIn(db: TransactionDB, ticketID: string) {
  const latestRevision = db
    .select({ id: ticketRevision.id })
    .from(ticketRevision)
    .where(and(eq(ticketRevision.ticketId, ticketTable.id), eq(ticketRevision.kind, "requirement")))
    .orderBy(desc(ticketRevision.ordinal))
    .limit(1);
  const [input] = await db
    .select({
      repositoryURL: project.repositoryUrl,
      defaultBranch: project.defaultBranch,
      approvedRequirementRevisionID: ticketTable.approvedRequirementRevisionId,
    })
    .from(project)
    .innerJoin(ticketTable, eq(ticketTable.projectId, project.id))
    .where(
      and(
        eq(ticketTable.id, ticketID),
        isNotNull(ticketTable.approvedRequirementRevisionId),
        eq(ticketTable.approvedRequirementRevisionId, latestRevision),
      ),
    );
  if (!input?.approvedRequirementRevisionID)
    throw new CommandError("conflict", "Ticket requires an approved Requirement Revision");
  return { ...input, approvedRequirementRevisionID: input.approvedRequirementRevisionID };
}

function verifyBaseScope(baseHeadSha: string, implementation: ImplementationAdmission) {
  if (implementation.expectedBaseSHA && baseHeadSha !== implementation.expectedBaseSHA)
    throw new CommandError(
      "conflict",
      "The default branch changed after monitoring diagnosis. Review the incident against the current source.",
    );
}

async function createCommissionedChangeIn(
  db: TransactionDB,
  params: {
    projectID: string;
    ticketID: string;
    userID: string;
    approvedRequirementRevisionID: string;
    repository: { owner: string; name: string };
    baseHeadSha: string;
  },
) {
  const identity = changeIdentity(params.ticketID, params.approvedRequirementRevisionID);
  await db.insert(changeTable).values({
    id: identity.changeID,
    projectId: params.projectID,
    ticketId: params.ticketID,
    approvedRequirementRevisionId: params.approvedRequirementRevisionID,
    branchName: identity.branchName,
    baseSha: params.baseHeadSha,
    state: "branch-pending",
    createdBy: params.userID,
    meta: query`jsonb_build_object(
      'branchCreate',
      ${JSON.stringify({
        id: identity.branchOperationID,
        state: "pending",
        repositoryOwner: params.repository.owner,
        repositoryName: params.repository.name,
        branchName: identity.branchName,
        baseSha: params.baseHeadSha,
        startSha: params.baseHeadSha,
        attemptCount: 0,
        leaseGeneration: 0,
        reconcileAfter: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        observedHeadSha: null,
        error: null,
        completedAt: null,
      })}::jsonb || jsonb_build_object('createdAt', now()::text, 'updatedAt', now()::text)
    )`,
  });
  await db
    .update(ticketTable)
    .set({
      state: "in-progress",
      version: query`${ticketTable.version} + 1`,
      updatedAt: query`now()`,
    })
    .where(
      and(
        eq(ticketTable.id, params.ticketID),
        inArray(ticketTable.state, ["inbox", "backlog", "ready"]),
      ),
    );
  await notifyInvalidation(db, [
    ...changeInvalidationEvents({
      projectId: params.projectID,
      changeId: identity.changeID,
      ticketId: params.ticketID,
    }),
    ...ticketInvalidationEvents({
      projectId: params.projectID,
      ticketId: params.ticketID,
      planning: true,
      conversation: true,
    }),
  ]);
  return identity.changeID;
}

export async function commissionChangeIn(
  database: Database,
  ticketID: string,
  userID: string,
  implementation: ImplementationAdmission,
  forgeConfig: ForgeCommissionConfig,
): Promise<string> {
  if (!implementation)
    throw new CommandError(
      "invalid",
      "Use Implement with an exact saved Requirement Revision and command identity.",
    );
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [ticket] = await db
      .select({
        projectID: ticketTable.projectId,
        state: ticketTable.state,
        trashed: query<boolean>`${isNotNull(ticketTable.trashedAt)}
          OR ${isNotNull(ticketTable.convertedToEpicId)}`,
      })
      .from(ticketTable)
      .where(eq(ticketTable.id, ticketID))
      .for("update");
    if (!ticket) throw new CommandError("not-found", "Ticket not found");
    await projectAuthorityIn(sql, userID, ticket.projectID);
    if (ticket.trashed || ticket.state === "cancelled" || ticket.state === "done")
      throw new CommandError(
        "conflict",
        "Completed or trashed Tickets cannot start implementation",
      );
    await ensureImplementationApprovalIn(sql, ticketID, ticket.projectID, userID, implementation);
    const existing = await db
      .select({ id: changeTable.id })
      .from(changeTable)
      .where(
        and(
          eq(changeTable.ticketId, ticketID),
          inArray(changeTable.state, ["branch-pending", "starting", "active", "cancelling"]),
        ),
      );
    if (existing[0]) {
      await admitChangeBuildIn(sql, existing[0].id, implementation);
      return existing[0].id;
    }
    const budget = await codingBudgetIn(sql, ticket.projectID, false);
    if (!budget.allowed)
      throw new CommandError(
        "conflict",
        "The monthly Coding allowance is used. New work waits for a reset or allowance increase.",
      );
    const input = await loadApprovedProjectInputIn(db, ticketID);
    const repository = validateForgeRepository(
      input.repositoryURL,
      forgeConfig.forgeOrigins,
      forgeConfig.forgeOwner,
    );
    await requireDeliveredPrerequisites(sql, ticket.projectID, ticketID);
    // Resolve the current default only after waiting for the Ticket and checking delivered prerequisites.
    const base = await forgeConfig.forge.getDefaultBranch(repository);
    if (base.name !== input.defaultBranch)
      throw new Error("Project default branch does not match Forge");
    verifyBaseScope(base.headSha, implementation);
    const changeID = await createCommissionedChangeIn(db, {
      projectID: ticket.projectID,
      ticketID,
      userID,
      approvedRequirementRevisionID: input.approvedRequirementRevisionID,
      repository,
      baseHeadSha: base.headSha,
    });
    await admitChangeBuildIn(sql, changeID, implementation);
    return changeID;
  });
}
