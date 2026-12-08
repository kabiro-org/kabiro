import { and, desc, eq, inArray, isNotNull, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  change as changeTable,
  operation as operationTable,
  project,
  requirementRevision,
  ticketRevision,
  ticket as ticketTable,
} from "#db/schema";
import { changeIdentity } from "#domain/change/change";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { codingBudgetIn } from "../../platform/usage/api";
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
    .select({ id: requirementRevision.id })
    .from(requirementRevision)
    .where(eq(requirementRevision.ticketId, ticketTable.id))
    .orderBy(desc(requirementRevision.ordinal))
    .limit(1);
  const [input] = await db
    .select({
      repositoryURL: project.repositoryUrl,
      defaultBranch: project.defaultBranch,
      approvalID: ticketTable.requirementApprovalId,
    })
    .from(project)
    .innerJoin(ticketTable, eq(ticketTable.projectId, project.id))
    .where(
      and(
        eq(ticketTable.id, ticketID),
        isNotNull(ticketTable.requirementApprovalId),
        eq(ticketTable.approvedRequirementRevisionId, latestRevision),
      ),
    );
  if (!input?.approvalID)
    throw new CommandError("conflict", "Ticket requires an approved Requirement Revision");
  return { ...input, approvalID: input.approvalID };
}

async function verifyBaseScopeIn(
  db: TransactionDB,
  approvalID: string,
  baseHeadSha: string,
  implementation: ImplementationAdmission,
) {
  const [technicalScope] = await db
    .select({ sourceCommit: query<string>`${ticketRevision.meta}->>'sourceCommit'` })
    .from(ticketTable)
    .innerJoin(
      ticketRevision,
      and(
        eq(ticketRevision.id, ticketTable.approvedTechnicalDesignRevisionId),
        eq(ticketRevision.kind, "technical_design"),
      ),
    )
    .where(eq(ticketTable.requirementApprovalId, approvalID));
  if (technicalScope && technicalScope.sourceCommit !== baseHeadSha)
    throw new CommandError(
      "conflict",
      "The source changed since Technical Planning. Review a new design before implementing.",
    );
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
    approvalID: string;
    repository: { owner: string; name: string };
    baseHeadSha: string;
  },
) {
  const identity = changeIdentity(params.ticketID, params.approvalID);
  await db.insert(changeTable).values({
    id: identity.changeID,
    projectId: params.projectID,
    ticketId: params.ticketID,
    requirementApprovalId: params.approvalID,
    branchName: identity.branchName,
    baseSha: params.baseHeadSha,
    state: "branch-pending",
    createdBy: params.userID,
  });
  await db.insert(operationTable).values({
    id: identity.branchOperationID,
    kind: "delivery.branch_create",
    scopeType: "change",
    scopeId: identity.changeID,
    idempotencyKey: `delivery.branch_create:change:${identity.changeID}:create-branch`,
    activeKey: `delivery.branch_create:${identity.changeID}`,
    state: "pending",
    payload: {
      changeId: identity.changeID,
      repositoryOwner: params.repository.owner,
      repositoryName: params.repository.name,
      branchName: identity.branchName,
      startSha: params.baseHeadSha,
      attemptCount: 0,
      leaseGeneration: 0,
      reconcileAfter: null,
    },
    createdBy: params.userID,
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
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-command:${implementation.commandID}`}, 0))`;
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ticket:${ticketID}`}, 0))`;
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
        budget.reason === "accounting-incomplete"
          ? "Coding accounting is incomplete. Check Usage & limits before commissioning work."
          : "The monthly Coding allowance is used. New work waits for a reset or allowance increase.",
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
    await verifyBaseScopeIn(db, input.approvalID, base.headSha, implementation);
    const changeID = await createCommissionedChangeIn(db, {
      projectID: ticket.projectID,
      ticketID,
      userID,
      approvalID: input.approvalID,
      repository,
      baseHeadSha: base.headSha,
    });
    await admitChangeBuildIn(sql, changeID, implementation);
    return changeID;
  });
}
