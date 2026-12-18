import { eq } from "drizzle-orm";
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

type Database = ReturnType<typeof createDatabase>;

export function createAccessController(database: Database) {
  const db = database.db;
  const requireProject = async (userID: string, projectID: string, manage = false) => {
    await projectAuthorityIn(db, userID, projectID, manage);
  };
  const requireDevelopment = (userID: string, projectID: string) =>
    projectDevelopmentAuthorityIn(db, userID, projectID);

  async function requireOwnedProject(
    table: typeof ticket | typeof change,
    id: string,
    userID: string,
    notFoundMessage: string,
  ) {
    const [row] = await db
      .select({ projectID: table.projectId })
      .from(table)
      .where(eq(table.id, id));
    if (!row) throw new CommandError("not-found", notFoundMessage);
    await requireProject(userID, row.projectID);
    return row.projectID;
  }

  return {
    isSystemManager: async (userID: string) =>
      (await requireActiveAccountIn(db, userID)).systemManager,
    requireSystemManager: (userID: string) => requireSystemManagerIn(db, userID),
    requireProject,
    requireDevelopment,
    canDevelop: async (userID: string, projectID: string) =>
      (await projectAccessIn(db, userID, projectID)).develop,
    requireTicket: async (userID: string, ticketID: string) => {
      await requireOwnedProject(ticket, ticketID, userID, "Ticket not found");
    },
    requireChange: (userID: string, changeID: string) =>
      requireOwnedProject(change, changeID, userID, "Change not found"),
    async requireRuntime(userID: string, attemptID: string, channel?: "app" | "ide") {
      const [row] = await db
        .select({
          projectID: runtimeAttempt.projectId,
          kind: developmentWorkspace.kind,
          ownerID: developmentWorkspace.ownerUserId,
          workspaceID: developmentWorkspace.id,
        })
        .from(runtimeAttempt)
        .leftJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
        .where(eq(runtimeAttempt.id, attemptID));
      if (!row) throw new CommandError("not-found", "Runtime not found");
      if (row.kind === "personal" && row.workspaceID) {
        await requireDevelopment(userID, row.projectID);
        if (row.ownerID !== userID) throw new CommandError("not-found", "Workspace not found");
        return;
      }
      if (channel === "ide") await requireDevelopment(userID, row.projectID);
      else await requireProject(userID, row.projectID);
    },
  };
}
