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
import { assertSpendingBudgetIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { requireDeliveredPrerequisites } from "./dependencies";
import {
  admitChangeBuildIn,
  ensureImplementationApprovalIn,
  type ImplementationAdmission,
} from "./requirement-approval";

type Database = ReturnType<typeof createDatabase>;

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

export type CommissionedChange = {
  changeID: string;
  defaultBranch?: { name: string; headSha: string };
};

export async function commissionChangeIn(
  database: Database,
  ticketID: string,
  userID: string,
  implementation: ImplementationAdmission,
  forgeConfig: ForgeCommissionConfig,
): Promise<CommissionedChange> {
  if (!implementation)
    throw new CommandError(
      "invalid",
      "Use Implement with an exact saved Requirement Revision and command identity.",
    );

  // Resolve Forge default branch outside the Ticket row lock so external HTTP never blocks Postgres.
  const [meta] = await database.db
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
  await projectAuthorityIn(database.db, userID, meta.projectID);
  if (meta.trashed || meta.state === "cancelled" || meta.state === "done")
    throw new CommandError("conflict", "Completed or trashed Tickets cannot start implementation");

  const [activeChange] = await database.db
    .select({ id: changeTable.id })
    .from(changeTable)
    .where(
      and(
        eq(changeTable.ticketId, ticketID),
        inArray(changeTable.state, ["starting", "active", "cancelling"]),
      ),
    )
    .limit(1);

  let defaultBranch: { name: string; headSha: string } | undefined;
  if (!activeChange) {
    await requireDeliveredPrerequisites(database.client, meta.projectID, ticketID);
    const repository = validateForgeRepository(
      meta.repositoryURL,
      forgeConfig.forgeOrigins,
      forgeConfig.forgeOwner,
    );
    const resolved = await forgeConfig.forge.getDefaultBranch(repository);
    if (resolved.name !== meta.defaultBranch)
      throw new Error("Project default branch does not match Forge");
    if (implementation.expectedBaseSHA && resolved.headSha !== implementation.expectedBaseSHA)
      throw new CommandError(
        "conflict",
        "The default branch changed after monitoring diagnosis. Review the incident against the current source.",
      );
    defaultBranch = resolved;
  }

  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [locked] = await db
      .select({
        projectID: ticketTable.projectId,
        state: ticketTable.state,
        trashed: query<boolean>`${isNotNull(ticketTable.trashedAt)} OR ${isNotNull(ticketTable.convertedToEpicId)}`,
        repositoryURL: project.repositoryUrl,
        defaultBranch: project.defaultBranch,
      })
      .from(ticketTable)
      .innerJoin(project, eq(project.id, ticketTable.projectId))
      .where(eq(ticketTable.id, ticketID))
      .for("update", { of: ticketTable });
    if (!locked) throw new CommandError("not-found", "Ticket not found");
    if (locked.trashed || locked.state === "cancelled" || locked.state === "done")
      throw new CommandError(
        "conflict",
        "Completed or trashed Tickets cannot start implementation",
      );
    await ensureImplementationApprovalIn(sql, ticketID, locked.projectID, userID, implementation);

    const [existing] = await db
      .select({ id: changeTable.id })
      .from(changeTable)
      .where(
        and(
          eq(changeTable.ticketId, ticketID),
          inArray(changeTable.state, ["starting", "active", "cancelling"]),
        ),
      )
      .limit(1);
    if (existing) {
      await admitChangeBuildIn(sql, existing.id, implementation);
      return { changeID: existing.id, ...(defaultBranch ? { defaultBranch } : {}) };
    }

    await assertSpendingBudgetIn(database, sql, {
      projectID: locked.projectID,
      userID,
      purpose: "coding",
    });
    const latestRevision = db
      .select({ id: ticketRevision.id })
      .from(ticketRevision)
      .where(
        and(eq(ticketRevision.ticketId, ticketTable.id), eq(ticketRevision.kind, "requirement")),
      )
      .orderBy(desc(ticketRevision.ordinal))
      .limit(1);
    const [approved] = await db
      .select({ revisionID: ticketTable.approvedRequirementRevisionId })
      .from(ticketTable)
      .where(
        and(
          eq(ticketTable.id, ticketID),
          isNotNull(ticketTable.approvedRequirementRevisionId),
          eq(ticketTable.approvedRequirementRevisionId, latestRevision),
        ),
      );
    if (!approved?.revisionID)
      throw new CommandError("conflict", "Ticket requires an approved Requirement Revision");
    await requireDeliveredPrerequisites(sql, locked.projectID, ticketID);
    if (
      !defaultBranch ||
      locked.repositoryURL !== meta.repositoryURL ||
      locked.defaultBranch !== meta.defaultBranch
    )
      throw new CommandError("conflict", "Project repository changed during Change commissioning");

    const identity = changeIdentity(ticketID, approved.revisionID);
    await db.insert(changeTable).values({
      id: identity.changeID,
      projectId: locked.projectID,
      ticketId: ticketID,
      approvedRequirementRevisionId: approved.revisionID,
      branchName: identity.branchName,
      baseSha: defaultBranch.headSha,
      state: "starting",
      createdBy: userID,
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
          eq(ticketTable.id, ticketID),
          inArray(ticketTable.state, ["inbox", "backlog", "ready"]),
        ),
      );
    await notifyInvalidation(db, [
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
    await admitChangeBuildIn(sql, identity.changeID, implementation);
    return { changeID: identity.changeID, defaultBranch };
  });
}
