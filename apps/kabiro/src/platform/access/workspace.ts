import { and, eq, sql as expression } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { authUser, project, projectMembership, ticket, workspace } from "#db/schema";
import { activeRuns } from "../../agents/active-runs";
import { CommandError } from "../../shared/command-error";
import { resolveProjectCapabilities } from "./authority";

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
  attemptState: string | null;
  attemptFailure: string | null;
  attemptReady: boolean;
  attemptReadable: boolean;
  attemptBinding: unknown;
};

const ticketChangeActiveSql = expression<boolean>`(${ticket.branchName} IS NOT NULL OR ${ticket.deliveryState} IS NOT NULL) AND (${ticket.deliveryState} IS NULL OR ${ticket.deliveryState} NOT IN ('delivering', 'delivered')) AND ${ticket.trashedAt} IS NULL`;

export async function resolveAuthorizedWorkspaceIn(
  sql: WorkspaceDb,
  target:
    | { workspaceID: string; userID: string }
    | { projectID: string; userID: string; kind: "personal" },
  options: {
    write?: boolean;
    kind?: "personal" | "ticket";
    attempt?: "none" | "latest" | "ready" | "active-change";
    includeBinding?: boolean;
    notFoundMessage?: string;
  } = {},
): Promise<AuthorizedWorkspaceRow> {
  const { userID } = target;
  const whereClause =
    "workspaceID" in target
      ? and(
          eq(workspace.id, target.workspaceID),
          ...(options.kind ? [eq(workspace.kind, options.kind)] : []),
        )
      : and(
          eq(workspace.projectId, target.projectID),
          eq(workspace.kind, "personal"),
          eq(workspace.ownerUserId, userID),
        );

  const [row] = await sql
    .select({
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
      available: expression<boolean>`${workspace.kind} = 'personal' OR (${ticketChangeActiveSql})`,
      accountUserID: authUser.id,
      authorName: authUser.name,
      authorEmail: authUser.email,
      disabledAt: authUser.disabledAt,
      administratorSince: authUser.administratorSince,
      role: projectMembership.role,
      manageProject: projectMembership.manageProject,
      state: workspace.state,
      failure: workspace.failure,
      actorUid: workspace.actorUid,
      spec: options.includeBinding ? workspace.spec : expression<unknown>`NULL`,
    })
    .from(workspace)
    .innerJoin(project, eq(project.id, workspace.projectId))
    .leftJoin(authUser, eq(authUser.id, userID))
    .leftJoin(
      projectMembership,
      and(eq(projectMembership.projectId, project.id), eq(projectMembership.userId, authUser.id)),
    )
    .leftJoin(ticket, eq(ticket.id, workspace.ticketId))
    .where(whereClause)
    .limit(1);

  if (!row) throw new CommandError("not-found", options.notFoundMessage ?? "Workspace not found");
  if (!row.accountUserID || row.disabledAt)
    throw new CommandError("forbidden", "Account access is disabled");
  if (
    !resolveProjectCapabilities(true, row.role, row.manageProject, Boolean(row.administratorSince))
      .develop
  )
    throw new CommandError("forbidden", "Developer access required");
  if (row.kind === "personal" && row.ownerID !== userID)
    throw new CommandError("not-found", "Workspace not found");

  const changeID = row.kind === "ticket" ? row.ticketID : null;
  if (options.write && changeID && activeRuns.hasActiveChange(changeID))
    throw new CommandError(
      "conflict",
      "Coding agent is working on this Ticket. Stop Coding before editing.",
    );

  const attemptMode = options.attempt ?? "none";
  const includeAttempt =
    attemptMode !== "none" && (attemptMode !== "ready" || row.state === "ready");
  const liveActor = row.actorUid !== null && row.state !== "stopped";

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
    attemptID: includeAttempt ? row.workspaceID : null,
    attemptState: includeAttempt ? row.state : null,
    attemptFailure: includeAttempt ? row.failure : null,
    attemptReady: includeAttempt && row.state === "ready" && liveActor,
    attemptReadable:
      includeAttempt && (row.state === "starting" || row.state === "ready") && liveActor,
    attemptBinding: includeAttempt ? row.spec : null,
  };
}

const pickAuthority = ({
  projectID,
  kind,
  ownerID,
  changeID,
}: AuthorizedWorkspaceRow): WorkspaceAuthority => ({
  projectID,
  kind,
  ownerID,
  changeID,
});

export const workspaceAuthorityIn = async (sql: WorkspaceDb, workspaceID: string, userID: string) =>
  pickAuthority(await resolveAuthorizedWorkspaceIn(sql, { workspaceID, userID }));

export const workspaceWriteAuthorityIn = async (
  sql: WorkspaceDb,
  workspaceID: string,
  userID: string,
) =>
  pickAuthority(await resolveAuthorizedWorkspaceIn(sql, { workspaceID, userID }, { write: true }));
