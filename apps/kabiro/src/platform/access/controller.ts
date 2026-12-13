import { and, eq, ne } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { change, developmentWorkspace, runtimeAttempt, ticket } from "#db/schema";
import { CommandError } from "../../shared/command-error";
import {
  projectAccessIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
  requireActiveAccountIn,
  requireSystemManagerIn,
} from "./authority";
import { workspaceAuthorityIn } from "./workspace";

type Database = ReturnType<typeof createDatabase>;

export function createAccessController(database: Database) {
  async function isSystemManager(userID: string) {
    const { systemManager } = await requireActiveAccountIn(database.client, userID, false);
    return systemManager;
  }
  async function requireSystemManager(userID: string) {
    await requireSystemManagerIn(database.client, userID, undefined, false);
  }
  async function requireProject(userID: string, projectID: string, manage = false) {
    await projectAuthorityIn(database.client, userID, projectID, manage, false);
  }
  async function requireDevelopment(userID: string, projectID: string) {
    await projectDevelopmentAuthorityIn(database.client, userID, projectID, false);
  }
  async function canDevelop(userID: string, projectID: string) {
    return (await projectAccessIn(database.client, userID, projectID, false)).develop;
  }
  async function requireRuntime(userID: string, attemptID: string, channel?: "app" | "ide") {
    const rows = await database.db
      .select({
        projectID: runtimeAttempt.projectId,
        kind: developmentWorkspace.kind,
        ownerID: developmentWorkspace.ownerUserId,
        workspaceID: developmentWorkspace.id,
      })
      .from(runtimeAttempt)
      .leftJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
      .where(and(eq(runtimeAttempt.id, attemptID), ne(runtimeAttempt.state, "provisioning")));
    const row = rows[0];
    if (!row) {
      throw new CommandError("not-found", "Runtime not found");
    }
    if (row.kind === "personal" && row.workspaceID) {
      const workspaceID = row.workspaceID;
      await database.client.begin((transaction) =>
        workspaceAuthorityIn(transaction, workspaceID, userID),
      );
      return;
    }
    if (channel === "ide") await requireDevelopment(userID, row.projectID);
    else await requireProject(userID, row.projectID);
  }
  async function requireTicket(userID: string, ticketID: string) {
    const rows = await database.db
      .select({ projectID: ticket.projectId })
      .from(ticket)
      .where(eq(ticket.id, ticketID));
    if (!rows[0]) throw new CommandError("not-found", "Ticket not found");
    await requireProject(userID, rows[0].projectID);
  }
  async function requireChange(userID: string, changeID: string) {
    const rows = await database.db
      .select({ projectID: change.projectId })
      .from(change)
      .where(eq(change.id, changeID));
    if (!rows[0]) throw new CommandError("not-found", "Change not found");
    await requireProject(userID, rows[0].projectID);
    return rows[0].projectID;
  }
  return {
    isSystemManager,
    requireSystemManager,
    requireProject,
    requireTicket,
    requireChange,
    requireDevelopment,
    canDevelop,
    requireRuntime,
  };
}
