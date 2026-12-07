import { eq } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { developmentWorkspace } from "#db/schema";
import { CommandError } from "../command-error";
import { projectDevelopmentAuthorityIn } from "./authority";

export type WorkspaceAuthority = {
  projectID: string;
  kind: string;
  ownerID: string | null;
  changeID: string | null;
};

/** Project membership is always the upper bound; personal Workspaces belong strictly to their owner. */
export async function workspaceAuthorityIn(
  sql: DatabaseTransaction,
  workspaceID: string,
  userID: string,
  _write = false,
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
    .where(eq(developmentWorkspace.id, workspaceID))
    .for("share");
  if (!workspace) throw new CommandError("not-found", "Workspace not found");
  await projectDevelopmentAuthorityIn(sql, userID, workspace.projectID);
  if (workspace.kind === "personal" && workspace.ownerID !== userID) {
    throw new CommandError("not-found", "Workspace not found");
  }
  return workspace;
}
