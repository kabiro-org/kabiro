import { and, eq, sql as expression, inArray, isNotNull, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurn, change, developmentWorkspace, runtimeAttempt, ticket } from "#db/schema";
import { CommandError } from "../../shared/command-error";
import { projectDevelopmentAuthorityIn } from "./authority";

export type WorkspaceAuthority = {
  projectID: string;
  kind: string;
  ownerID: string | null;
  changeID: string | null;
};

/** Project membership is always the upper bound; personal Workspaces belong to their owner. */
export async function workspaceAuthorityIn(
  sql: DatabaseTransaction,
  workspaceID: string,
  userID: string,
  write = false,
): Promise<WorkspaceAuthority> {
  const db = drizzleTransaction(sql);
  const [workspace] = await db
    .select({
      projectID: developmentWorkspace.projectId,
      kind: developmentWorkspace.kind,
      ownerID: developmentWorkspace.ownerUserId,
      changeID: developmentWorkspace.changeId,
    })
    .from(developmentWorkspace)
    .where(eq(developmentWorkspace.id, workspaceID));
  if (!workspace) throw new CommandError("not-found", "Workspace not found");
  // Hold FOR SHARE on account_access & project_membership only for state-mutating paths so
  // concurrent account/membership revocations serialize properly while read hot paths stay lock-free.
  await projectDevelopmentAuthorityIn(sql, userID, workspace.projectID, write);
  if (workspace.kind === "personal" && workspace.ownerID !== userID) {
    throw new CommandError("not-found", "Workspace not found");
  }
  return workspace;
}

export async function lockChangeIn(sql: DatabaseTransaction, changeID: string) {
  const db = drizzleTransaction(sql);
  const lockedChange = alias(change, "change");
  const lockedTicket = alias(ticket, "ticket");
  const [locked] = await db
    .select({
      projectID: lockedChange.projectId,
      available: expression<boolean>`${lockedChange.state} IN ('starting','active','failed') AND ${lockedChange.cancelRequestedAt} IS NULL AND ${lockedTicket.trashedAt} IS NULL`,
    })
    .from(lockedChange)
    .innerJoin(lockedTicket, eq(lockedTicket.id, lockedChange.ticketId))
    .where(eq(lockedChange.id, changeID))
    .for("update", { of: [lockedChange, lockedTicket] });
  if (!locked) throw new CommandError("not-found", "Change not found");
  return locked;
}

export async function hasActiveCodingTurnIn(
  sql: DatabaseTransaction | ReturnType<typeof createDatabase>["client"],
  changeID: string,
): Promise<boolean> {
  const db = drizzleTransaction(sql);
  const [activeTurn] = await db
    .select({ id: agentTurn.id })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.changeId, changeID),
        inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
      ),
    )
    .limit(1);
  if (activeTurn) return true;
  const [stopping] = await db
    .select({ id: change.id })
    .from(change)
    .where(and(eq(change.id, changeID), eq(change.sessionStopPending, true)))
    .limit(1);
  return Boolean(stopping);
}

/** Human and Coding Agent do not edit the same Ticket Workspace simultaneously. */
export async function workspaceWriteAuthorityIn(
  sql: DatabaseTransaction,
  workspaceID: string,
  userID: string,
): Promise<WorkspaceAuthority> {
  const workspace = await workspaceAuthorityIn(sql, workspaceID, userID, true);
  if (workspace.changeID && (await hasActiveCodingTurnIn(sql, workspace.changeID))) {
    throw new CommandError(
      "conflict",
      "Coding agent is working on this Ticket. Stop Coding before editing.",
    );
  }
  return workspace;
}

export async function runtimeWriteAuthorityIn(
  sql: DatabaseTransaction,
  attemptID: string,
  userID: string,
): Promise<WorkspaceAuthority> {
  const [attempt] = await drizzleTransaction(sql)
    .select({ workspaceID: runtimeAttempt.workspaceId })
    .from(runtimeAttempt)
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(runtimeAttempt.state, "ready"),
        isNotNull(runtimeAttempt.workspaceId),
        isNull(runtimeAttempt.stopIntendedAt),
        isNull(runtimeAttempt.deleteIntendedAt),
        isNull(runtimeAttempt.deletedAt),
      ),
    )
    .for("share");
  if (!attempt?.workspaceID)
    throw new CommandError("conflict", "Runtime writing authority is unavailable");
  return workspaceWriteAuthorityIn(sql, attempt.workspaceID, userID);
}
