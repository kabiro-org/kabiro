import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import {
  agentTurn,
  change as changeTable,
  project,
  ticketConversation,
  ticketRevision,
  ticket as ticketTable,
} from "#db/schema";
import { changeIdentity } from "#domain/change";
import type { CodingReasoning } from "#domain/models";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  type ChangeDb,
  latestTicketRevisionIn,
  notifyTicketIn,
  requireDeliveredPrerequisites,
} from "./dependencies";

export type ImplementationAdmission = {
  commandID: string;
  revisionID: string;
  technicalDesignRevisionID?: string;
  codingReasoning?: CodingReasoning;
  expectedBaseSHA?: string;
  admitBuild(sql: DatabaseTransaction, changeID: string): Promise<unknown>;
};

export type ForgeCommissionConfig = {
  forge: ReturnType<typeof createForgejoClient>;
  forgeOrigins: ReadonlySet<string>;
  forgeOwner: string;
};

export type CommissionedChange = {
  changeID: string;
  defaultBranch?: { name: string; headSha: string };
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
    parts.some((p) => !p || p === "." || p === ".." || /[/\\\0]/.test(p))
  )
    throw new Error("Project repository is not on the configured Forge");
  const repository = forgeRepositoryFromURL(repositoryURL);
  if (repository.owner !== forgeOwner) throw new Error("Project Forge owner is not allowed");
  return repository;
}

const lockedTicket = alias(ticketTable, "ticket");
const ticketProjectQuery = (db: ChangeDb, ticketID: string) =>
  db
    .select({
      projectID: lockedTicket.projectId,
      state: lockedTicket.state,
      trashed: query<boolean>`${isNotNull(lockedTicket.trashedAt)} OR ${isNotNull(lockedTicket.convertedToEpicId)}`,
      repositoryURL: project.repositoryUrl,
      defaultBranch: project.defaultBranch,
    })
    .from(lockedTicket)
    .innerJoin(project, eq(project.id, lockedTicket.projectId))
    .where(eq(lockedTicket.id, ticketID));

const findActiveChange = async (db: ChangeDb, ticketID: string) =>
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

function assertStartable<T extends { state: string; trashed: boolean }>(meta: T | undefined): T {
  if (!meta) throw new CommandError("not-found", "Ticket not found");
  if (meta.trashed || meta.state === "cancelled" || meta.state === "done")
    throw new CommandError("conflict", "Completed or trashed Tickets cannot start implementation");
  return meta;
}

async function ensureImplementationApprovalIn(
  sql: DatabaseTransaction,
  ticketID: string,
  projectID: string,
  userID: string,
  implementation: ImplementationAdmission,
) {
  const db = drizzleTransaction(sql);
  const [[command], latest, document, technical, [approval], [busy]] = await Promise.all([
    db
      .select({
        ticketID: agentTurn.ticketId,
        userID: agentTurn.createdBy,
        revisionID: query<string>`${agentTurn.authority}->>'requirementRevisionId'`,
        kind: query<string>`${agentTurn.input}->>'kind'`,
        codingReasoning: query<string | null>`${agentTurn.input}->>'codingReasoning'`,
      })
      .from(agentTurn)
      .where(eq(agentTurn.commandId, implementation.commandID)),
    latestTicketRevisionIn(db, ticketID, "requirement"),
    latestTicketRevisionIn(db, ticketID, "document"),
    latestTicketRevisionIn(db, ticketID, "technical_design"),
    db
      .select({
        revisionID: ticketTable.approvedRequirementRevisionId,
        technicalID: ticketTable.approvedTechnicalDesignRevisionId,
      })
      .from(ticketTable)
      .where(eq(ticketTable.id, ticketID)),
    db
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
  if (
    command &&
    (command.ticketID !== ticketID ||
      command.userID !== userID ||
      command.revisionID !== implementation.revisionID ||
      command.kind !== "change-start" ||
      (command.codingReasoning ?? null) !== (implementation.codingReasoning ?? null))
  )
    throw new CommandError(
      "conflict",
      "The implementation command identity was reused with different input",
    );
  if (latest?.id !== implementation.revisionID)
    throw new CommandError(
      "conflict",
      "The Ticket changed. Review the current requirements before implementing.",
    );
  if (document && document.requirementRevisionId !== implementation.revisionID)
    throw new CommandError("conflict", "Finish the current specification before implementing.");
  if (technical || implementation.technicalDesignRevisionID) {
    await projectDevelopmentAuthorityIn(sql, userID, projectID);
    if (
      technical?.id !== implementation.technicalDesignRevisionID ||
      technical?.requirementRevisionId !== implementation.revisionID
    )
      throw new CommandError(
        "conflict",
        "Review the current technical design for these exact requirements before implementing.",
      );
  }
  if (approval?.revisionID && approval.revisionID !== implementation.revisionID)
    throw new CommandError("conflict", "This Ticket already implements different requirements.");
  if (
    approval?.revisionID &&
    approval.technicalID !== (implementation.technicalDesignRevisionID ?? null)
  )
    throw new CommandError("conflict", "This Ticket keeps its approved technical design.");
  if (!approval?.revisionID)
    await db
      .update(ticketTable)
      .set({
        approvedRequirementRevisionId: implementation.revisionID,
        approvedTechnicalDesignRevisionId: implementation.technicalDesignRevisionID ?? null,
        requirementApprovedBy: userID,
        requirementApprovedAt: query`now()`,
      })
      .where(and(eq(ticketTable.id, ticketID), isNull(ticketTable.approvedRequirementRevisionId)));
  if (busy)
    throw new CommandError("conflict", "Wait for the Requirements response before implementing.");
  await db
    .update(ticketConversation)
    .set({
      mode: "build",
      version: query`${ticketConversation.version} + 1`,
      updatedAt: query`now()`,
    })
    .where(and(eq(ticketConversation.ticketId, ticketID), ne(ticketConversation.mode, "build")));
  await notifyTicketIn(sql, projectID, ticketID);
}

async function admitChangeBuildIn(
  sql: DatabaseTransaction,
  changeID: string,
  implementation: ImplementationAdmission,
) {
  const [bootstrap] = await drizzleTransaction(sql)
    .select({ commandID: agentTurn.commandId })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.changeId, changeID),
        query`(${agentTurn.meta}->>'codingBootstrap')::boolean = true`,
      ),
    )
    .orderBy(asc(agentTurn.createdAt))
    .limit(1);
  if (!bootstrap || bootstrap.commandID === implementation.commandID)
    await implementation.admitBuild(sql, changeID);
}

export async function commissionChangeIn(
  database: ReturnType<typeof createDatabase>,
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
  const meta = assertStartable((await ticketProjectQuery(database.db, ticketID))[0]);
  await projectAuthorityIn(database.db, userID, meta.projectID);

  let defaultBranch: { name: string; headSha: string } | undefined;
  if (!(await findActiveChange(database.db, ticketID))) {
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
    const locked = assertStartable((await ticketProjectQuery(db, ticketID))[0]);
    await ensureImplementationApprovalIn(sql, ticketID, locked.projectID, userID, implementation);

    const existing = await findActiveChange(db, ticketID);
    if (existing) {
      await admitChangeBuildIn(sql, existing.id, implementation);
      return { changeID: existing.id, ...(defaultBranch ? { defaultBranch } : {}) };
    }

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
