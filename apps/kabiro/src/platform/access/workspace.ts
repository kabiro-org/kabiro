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
  state: string;
  failure: string | null;
  attemptID: string | null;
  attemptState: string | null;
  attemptFailure: string | null;
  attemptReadable: boolean;
  attemptBinding: unknown;
};

const ticketChangeActiveSql = expression<boolean>`(${ticket.branchName} IS NOT NULL OR ${ticket.deliveryState} IS NOT NULL) AND (${ticket.deliveryState} IS NULL OR ${ticket.deliveryState} NOT IN ('delivering', 'delivered')) AND ${ticket.trashedAt} IS NULL`;

export async function resolveAuthorizedWorkspaceIn(
  sql: WorkspaceDb,
  target: { workspaceID: string; userID: string },
  options: {
    write?: boolean;
    kind?: "personal" | "ticket";
    attempt?: "latest" | "ready";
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
    available: expression<boolean>`${workspace.kind} = 'personal' OR (${ticketChangeActiveSql})`,
    authorName: authUser.name,
    authorEmail: authUser.email,
    state: workspace.state,
    failure: workspace.failure,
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
  if (options.write && changeID && activeRuns.hasActiveChange(changeID))
    throw new CommandError(
      "conflict",
      "Coding agent is working on this Ticket. Stop Coding before editing.",
    );

  const includeAttempt = options.attempt !== "ready" || row.state === "ready";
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
    state: row.state,
    failure: row.failure,
    attemptID: includeAttempt ? row.workspaceID : null,
    attemptState: includeAttempt ? row.state : null,
    attemptFailure: includeAttempt ? row.failure : null,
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
}: AuthorizedWorkspaceRow): WorkspaceAuthority => ({ projectID, kind, ownerID, changeID });

export const workspaceAuthorityIn = async (sql: WorkspaceDb, workspaceID: string, userID: string) =>
  pickAuthority(await resolveAuthorizedWorkspaceIn(sql, { workspaceID, userID }));

export const workspaceWriteAuthorityIn = async (
  sql: WorkspaceDb,
  workspaceID: string,
  userID: string,
) =>
  pickAuthority(await resolveAuthorizedWorkspaceIn(sql, { workspaceID, userID }, { write: true }));
