import { and, desc, eq, sql as expression, inArray, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  authUser,
  change,
  developmentWorkspace,
  project,
  projectMembership,
  runtimeAttempt,
  ticket,
} from "#db/schema";
import { projectCapabilities } from "#domain/project";
import { CommandError } from "../../shared/command-error";

type WorkspaceDb = Pick<ReturnType<typeof createDatabase>["db"], "select">;
export type WorkspaceSQL =
  | DatabaseTransaction
  | ReturnType<typeof createDatabase>["client"]
  | WorkspaceDb;

function workspaceDb(target: WorkspaceSQL): WorkspaceDb {
  return "select" in target ? target : drizzleTransaction(target);
}

export type WorkspaceAuthority = {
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
  attemptGeneration: string | null;
  attemptReady: boolean;
  attemptReadable: boolean;
  attemptComputeWait: string | null;
  attemptBinding: unknown;
};

const liveNativeActorSql = expression`(${runtimeAttempt.actorUid} IS NOT NULL AND ${runtimeAttempt.state} <> 'stopped' AND ${runtimeAttempt.deletedAt} IS NULL)`;

function attemptJoinCondition(mode: "none" | "latest" | "ready" | "active-change") {
  if (mode === "none") return expression`false`;
  if (mode === "latest") {
    return and(
      eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
      expression`NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt newer WHERE newer.workspace_id=${developmentWorkspace.id} AND newer.generation>${runtimeAttempt.generation})`,
    );
  }
  if (mode === "ready") {
    return and(
      eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
      eq(runtimeAttempt.state, "ready"),
      isNull(runtimeAttempt.deletedAt),
    );
  }
  return and(
    eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
    eq(runtimeAttempt.projectId, developmentWorkspace.projectId),
    expression`((${developmentWorkspace.changeId} IS NULL AND ${runtimeAttempt.changeId} IS NULL) OR (${developmentWorkspace.changeId} IS NOT NULL AND ${runtimeAttempt.changeId} = ${developmentWorkspace.changeId} AND ${runtimeAttempt.id} = ${change.runtimeAttemptId}))`,
  );
}

/**
 * Single-query canonical resolver for workspace lookup, developer/owner authority,
 * optional active coding-turn write conflict check, and optional RuntimeAttempt selection.
 */
export async function resolveAuthorizedWorkspaceIn(
  sql: WorkspaceSQL,
  target:
    | { workspaceID: string; userID: string }
    | { projectID: string; userID: string; kind: "personal" },
  options: {
    write?: boolean;
    kind?: "personal" | "ticket";
    attempt?: "none" | "latest" | "ready" | "active-change";
    notFoundMessage?: string;
  } = {},
): Promise<AuthorizedWorkspaceRow> {
  const userID = target.userID;
  const attemptMode = options.attempt ?? "none";
  const activeCodingTurnExpr = options.write
    ? expression<boolean>`(${developmentWorkspace.changeId} IS NOT NULL AND EXISTS(SELECT 1 FROM kabiro.agent_turn t WHERE t.change_id = ${developmentWorkspace.changeId} AND t.state IN ('pending','dispatching','running')))`
    : expression<boolean>`false`;
  const whereClause =
    "workspaceID" in target
      ? options.kind
        ? and(
            eq(developmentWorkspace.id, target.workspaceID),
            eq(developmentWorkspace.kind, options.kind),
          )
        : eq(developmentWorkspace.id, target.workspaceID)
      : and(
          eq(developmentWorkspace.projectId, target.projectID),
          eq(developmentWorkspace.kind, "personal"),
          eq(developmentWorkspace.ownerUserId, userID),
        );

  const [row] = await workspaceDb(sql)
    .select({
      workspaceID: developmentWorkspace.id,
      projectID: developmentWorkspace.projectId,
      projectName: project.name,
      repositoryURL: project.repositoryUrl,
      defaultBranch: project.defaultBranch,
      kind: developmentWorkspace.kind,
      ownerID: developmentWorkspace.ownerUserId,
      changeID: developmentWorkspace.changeId,
      baseSha: change.baseSha,
      ticketTitle: ticket.title,
      available: expression<boolean>`${developmentWorkspace.kind}='personal' OR (${change.state} IN ('starting','active','failed') AND ${ticket.trashedAt} IS NULL)`,
      accountUserID: authUser.id,
      authorName: authUser.name,
      authorEmail: authUser.email,
      disabledAt: authUser.disabledAt,
      directoryDisabledAt: authUser.directoryDisabledAt,
      administratorSince: authUser.administratorSince,
      role: projectMembership.role,
      manageProject: projectMembership.manageProject,
      hasActiveCodingTurn: activeCodingTurnExpr,
      attemptID: runtimeAttempt.id,
      attemptState: runtimeAttempt.state,
      attemptFailure: runtimeAttempt.failure,
      attemptGeneration: expression<string | null>`${runtimeAttempt.generation}::text`,
      attemptReady: expression<boolean>`(${runtimeAttempt.state}='ready' AND ${liveNativeActorSql})`,
      attemptReadable: expression<boolean>`(${runtimeAttempt.state} IN ('starting','ready') AND ${liveNativeActorSql})`,
      attemptComputeWait: expression<string | null>`${runtimeAttempt.meta}->>'computeWaitReason'`,
      attemptBinding: expression<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
    })
    .from(developmentWorkspace)
    .innerJoin(project, eq(project.id, developmentWorkspace.projectId))
    .leftJoin(authUser, eq(authUser.id, userID))
    .leftJoin(
      projectMembership,
      and(eq(projectMembership.projectId, project.id), eq(projectMembership.userId, authUser.id)),
    )
    .leftJoin(change, eq(change.id, developmentWorkspace.changeId))
    .leftJoin(ticket, eq(ticket.id, developmentWorkspace.ticketId))
    .leftJoin(runtimeAttempt, attemptJoinCondition(attemptMode))
    .where(whereClause)
    .orderBy(desc(runtimeAttempt.generation))
    .limit(1);

  if (!row) throw new CommandError("not-found", options.notFoundMessage ?? "Workspace not found");
  if (!row.accountUserID || row.disabledAt || row.directoryDisabledAt)
    throw new CommandError("forbidden", "Account access is disabled");
  const systemManager = Boolean(row.administratorSince);
  if (!row.role && !systemManager) throw new CommandError("not-found", "Project not found");
  if (
    !projectCapabilities(
      systemManager ? "system-manager" : (row.role ?? undefined),
      row.manageProject ?? undefined,
    ).develop
  )
    throw new CommandError("forbidden", "Developer access required");
  if (row.kind === "personal" && row.ownerID !== userID)
    throw new CommandError("not-found", "Workspace not found");
  if (options.write && row.hasActiveCodingTurn)
    throw new CommandError(
      "conflict",
      "Coding agent is working on this Ticket. Stop Coding before editing.",
    );

  return {
    workspaceID: row.workspaceID,
    projectID: row.projectID,
    projectName: row.projectName,
    repositoryURL: row.repositoryURL,
    defaultBranch: row.defaultBranch,
    kind: row.kind,
    ownerID: row.ownerID,
    changeID: row.changeID,
    baseSha: row.baseSha,
    ticketTitle: row.ticketTitle,
    available: row.available,
    authorName: row.authorName,
    authorEmail: row.authorEmail,
    attemptID: row.attemptID,
    attemptState: row.attemptState,
    attemptFailure: row.attemptFailure,
    attemptGeneration: row.attemptGeneration,
    attemptReady: row.attemptReady,
    attemptReadable: row.attemptReadable,
    attemptComputeWait: row.attemptComputeWait,
    attemptBinding: row.attemptBinding,
  };
}

/** Project membership is always the upper bound; personal Workspaces belong to their owner. */
export async function workspaceAuthorityIn(
  sql: WorkspaceSQL,
  workspaceID: string,
  userID: string,
): Promise<WorkspaceAuthority> {
  const row = await resolveAuthorizedWorkspaceIn(sql, { workspaceID, userID });
  return {
    projectID: row.projectID,
    kind: row.kind,
    ownerID: row.ownerID,
    changeID: row.changeID,
  };
}

export async function lockChangeIn(sql: DatabaseTransaction, changeID: string, lock = true) {
  const db = drizzleTransaction(sql);
  const lockedChange = alias(change, "change");
  const lockedTicket = alias(ticket, "ticket");
  const base = db
    .select({
      projectID: lockedChange.projectId,
      available: expression<boolean>`${lockedChange.state} IN ('starting','active','failed') AND ${lockedChange.cancelRequestedAt} IS NULL AND ${lockedTicket.trashedAt} IS NULL`,
    })
    .from(lockedChange)
    .innerJoin(lockedTicket, eq(lockedTicket.id, lockedChange.ticketId))
    .where(eq(lockedChange.id, changeID));
  const [locked] = await (lock ? base.for("update", { of: [lockedChange, lockedTicket] }) : base);
  if (!locked) throw new CommandError("not-found", "Change not found");
  return locked;
}

export async function hasActiveCodingTurnIn(sql: WorkspaceSQL, changeID: string): Promise<boolean> {
  const db = workspaceDb(sql);
  const [activeTurn] = await db
    .select({ id: agentTurn.id })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.changeId, changeID),
        inArray(agentTurn.state, ["pending", "dispatching", "running"]),
      ),
    )
    .limit(1);
  return Boolean(activeTurn);
}

/** Human and Coding Agent do not edit the same Ticket Workspace simultaneously. */
export async function workspaceWriteAuthorityIn(
  sql: WorkspaceSQL,
  workspaceID: string,
  userID: string,
): Promise<WorkspaceAuthority> {
  const row = await resolveAuthorizedWorkspaceIn(sql, { workspaceID, userID }, { write: true });
  return {
    projectID: row.projectID,
    kind: row.kind,
    ownerID: row.ownerID,
    changeID: row.changeID,
  };
}
