import { and, eq, sql as expression } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { authUser, project, ticket, workspace } from "#db/schema";
import { activeRuns } from "../../agents/active-runs";
import { CommandError } from "../../shared/command-error";
import { assertWorkspaceAccess, workspaceAccountQuery } from "./authority";

type WorkspaceDb = Pick<DbExecutor, "select">;
type WorkspaceAuthority = {
  projectID: string;
  kind: string;
  ownerID: string | null;
  changeID: string | null;
};

export type AuthorizedWorkspaceRow = WorkspaceAuthority & {
  workspaceID: string;
  projectName: string;
  repositoryURL: string;
  defaultBranch: string;
  baseSha: string | null;
  ticketTitle: string | null;
  available: boolean;
  authorName: string | null;
  authorEmail: string | null;
  attemptID: string | null;
  attemptReadable: boolean;
  attemptBinding: unknown;
  workspaceActorUID: string | null;
};

const ticketChangeActiveSql = expression<boolean>`${ticket.branchName} IS NOT NULL AND ${ticket.mergeSha} IS NULL AND ${ticket.deliveredAt} IS NULL AND ${ticket.deliveryApproval} IS NULL AND ${ticket.trashedAt} IS NULL`;

export async function resolveAuthorizedWorkspaceIn(
  sql: WorkspaceDb,
  target: { workspaceID: string; userID: string },
  options: {
    write?: boolean;
    kind?: "personal" | "ticket";
    includeBinding?: boolean;
    notFoundMessage?: string;
  } = {},
): Promise<AuthorizedWorkspaceRow> {
  const { workspaceID, userID } = target;
  const [raw] = await workspaceAccountQuery(sql, userID, {
    workspaceID: workspace.id,
    projectID: workspace.projectId,
    projectName: project.name,
    repositoryURL: project.repositoryUrl,
    defaultBranch: project.defaultBranch,
    kind: workspace.kind,
    ownerID: workspace.ownerUserId,
    ticketID: workspace.ticketId,
    baseSha: ticket.baseSha,
    ticketTitle: ticket.title,
    humanControl: ticket.humanControl,
    available: expression<boolean>`${workspace.kind} = 'personal' OR (${ticketChangeActiveSql})`,
    authorName: authUser.name,
    authorEmail: authUser.email,
    actorUid: workspace.actorUid,
    spec: options.includeBinding ? workspace.spec : expression<unknown>`NULL`,
  })
    .leftJoin(ticket, eq(ticket.id, workspace.ticketId))
    .where(
      and(
        eq(workspace.id, workspaceID),
        ...(options.kind ? [eq(workspace.kind, options.kind)] : []),
      ),
    )
    .limit(1);

  const row = assertWorkspaceAccess(raw, userID, true, options.notFoundMessage);
  const changeID = row.kind === "ticket" ? row.ticketID : null;
  if (options.write && changeID) {
    if (activeRuns.hasActiveChange(changeID))
      throw new CommandError(
        "conflict",
        "Coding agent is working on this Ticket. Take over or stop Coding before editing.",
      );
    if (row.humanControl && row.humanControl.userId !== userID)
      throw new CommandError(
        "conflict",
        `${row.humanControl.userName} currently has control of this Ticket Workspace.`,
      );
  }

  const liveActor = row.actorUid !== null;
  return {
    workspaceID: row.workspaceID,
    projectID: row.projectID,
    projectName: row.projectName,
    repositoryURL: row.repositoryURL,
    defaultBranch: row.defaultBranch,
    kind: row.kind,
    ownerID: row.ownerID,
    changeID,
    baseSha: row.baseSha,
    ticketTitle: row.ticketTitle,
    available: row.available,
    authorName: row.authorName,
    authorEmail: row.authorEmail,
    attemptID: row.workspaceID,
    attemptReadable: liveActor,
    attemptBinding: row.spec ?? null,
    workspaceActorUID: row.actorUid,
  };
}

const pickAuthority = ({
  projectID,
  kind,
  ownerID,
  changeID,
}: AuthorizedWorkspaceRow): WorkspaceAuthority => ({ projectID, kind, ownerID, changeID });

export const workspaceAuthorityIn = async (sql: WorkspaceDb, workspaceID: string, userID: string) =>
  pickAuthority(await resolveAuthorizedWorkspaceIn(sql, { workspaceID, userID }));

export const workspaceWriteAuthorityIn = async (
  sql: WorkspaceDb,
  workspaceID: string,
  userID: string,
) =>
  pickAuthority(await resolveAuthorizedWorkspaceIn(sql, { workspaceID, userID }, { write: true }));
