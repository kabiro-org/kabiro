import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import type { SelectedFields } from "drizzle-orm/pg-core";
import type { DbExecutor } from "#db/client";
import {
  type InvalidationEvent,
  membershipInvalidationEvents,
  notifyInvalidation,
} from "#db/invalidation";
import { authUser, project, projectMembership, ticket, workspace } from "#db/schema";
import { type ProjectRole, projectCapabilities } from "#domain/project";
import { CommandError } from "../../shared/command-error";

type AuthorityDb = Pick<DbExecutor, "select">;
type AuthRow = {
  accountID?: string | null;
  disabledAt: Date | null;
  administratorSince: Date | null;
  role: ProjectRole | null;
  manageProject: boolean | null;
};

const authFields = {
  disabledAt: authUser.disabledAt,
  administratorSince: authUser.administratorSince,
  role: projectMembership.role,
  manageProject: projectMembership.manageProject,
};

function assertProjectAccess(row: AuthRow | undefined, hasProject: boolean) {
  if (!row || row.accountID === null || row.disabledAt)
    throw new CommandError("forbidden", "Account access is disabled");
  const systemManager = Boolean(row.administratorSince);
  if (!hasProject || (!row.role && !systemManager))
    throw new CommandError("not-found", "Project not found");
  return {
    systemManager,
    access: projectCapabilities(
      systemManager ? "system-manager" : (row.role ?? undefined),
      row.manageProject ?? undefined,
    ),
  };
}

async function loadProjectAccess(sql: AuthorityDb, userID: string, projectID: string) {
  const [row] = await sql
    .select({ ...authFields, projectId: project.id })
    .from(authUser)
    .leftJoin(project, eq(project.id, projectID))
    .leftJoin(
      projectMembership,
      and(eq(projectMembership.projectId, project.id), eq(projectMembership.userId, authUser.id)),
    )
    .where(eq(authUser.id, userID));
  return assertProjectAccess(row, Boolean(row?.projectId));
}

export const workspaceAccountQuery = <T extends SelectedFields>(
  sql: AuthorityDb,
  userID: string,
  extra: T,
) =>
  sql
    .select({ ...authFields, accountID: authUser.id, ...extra })
    .from(workspace)
    .innerJoin(project, eq(project.id, workspace.projectId))
    .leftJoin(authUser, eq(authUser.id, userID))
    .leftJoin(
      projectMembership,
      and(eq(projectMembership.projectId, project.id), eq(projectMembership.userId, authUser.id)),
    );

export function assertWorkspaceAccess<R extends AuthRow & { kind: string; ownerID: string | null }>(
  row: R | undefined,
  userID: string,
  requireDevelop: boolean,
  notFound = "Workspace not found",
) {
  if (!row) throw new CommandError("not-found", notFound);
  const { access } = assertProjectAccess(row, true);
  const personal = row.kind === "personal";
  if ((personal || requireDevelop) && !access.develop)
    throw new CommandError("forbidden", "Developer access required");
  if (personal && row.ownerID !== userID)
    throw new CommandError("not-found", "Workspace not found");
  return row;
}

export async function requireActiveAccountIn(sql: AuthorityDb, userID: string) {
  const [a] = await sql
    .select({ disabledAt: authUser.disabledAt, administratorSince: authUser.administratorSince })
    .from(authUser)
    .where(eq(authUser.id, userID));
  if (!a || a.disabledAt) throw new CommandError("forbidden", "Account access is disabled");
  return { systemManager: Boolean(a.administratorSince) };
}

export async function requireSystemManagerIn(
  sql: AuthorityDb,
  userID: string,
  message = "System Manager access required",
) {
  if (!(await requireActiveAccountIn(sql, userID)).systemManager)
    throw new CommandError("forbidden", message);
}

export const projectAccessIn = async (sql: AuthorityDb, userID: string, projectID: string) =>
  (await loadProjectAccess(sql, userID, projectID)).access;

export async function projectAuthorityIn(
  sql: AuthorityDb,
  userID: string,
  projectID: string,
  manage = false,
) {
  const { manage: canManage } = await projectAccessIn(sql, userID, projectID);
  if (manage && !canManage) throw new CommandError("forbidden", "Project Manager access required");
  return canManage;
}

export async function projectDevelopmentAuthorityIn(
  sql: AuthorityDb,
  userID: string,
  projectID: string,
) {
  if (!(await projectAccessIn(sql, userID, projectID)).develop)
    throw new CommandError("forbidden", "Developer access required");
}

export const canDevelopIn = async (sql: AuthorityDb, userID: string, projectID: string) =>
  (await projectAccessIn(sql, userID, projectID)).develop;

export async function requireChangeAccessIn(sql: AuthorityDb, userID: string, changeID: string) {
  const [row] = await sql
    .select({ projectID: ticket.projectId })
    .from(ticket)
    .where(
      and(
        eq(ticket.id, changeID),
        or(isNotNull(ticket.branchName), isNotNull(ticket.deliveryState)),
      ),
    );
  if (!row) throw new CommandError("not-found", "Change not found");
  return { projectID: row.projectID, access: await projectAccessIn(sql, userID, row.projectID) };
}

export async function requireRuntimeIn(
  sql: AuthorityDb,
  userID: string,
  workspaceID: string,
  channel?: "app" | "ide",
) {
  const [row] = await workspaceAccountQuery(sql, userID, {
    projectID: workspace.projectId,
    kind: workspace.kind,
    ownerID: workspace.ownerUserId,
  })
    .where(eq(workspace.id, workspaceID))
    .limit(1);
  return assertWorkspaceAccess(row, userID, channel === "ide", "Runtime not found").projectID;
}

export async function assertUntrashedTicketIn(db: AuthorityDb, ticketId: string): Promise<void> {
  const [row] = await db
    .select({ trashedAt: ticket.trashedAt })
    .from(ticket)
    .where(eq(ticket.id, ticketId));
  if (row?.trashedAt !== null && row !== undefined)
    throw new CommandError("conflict", "Restore the Ticket before starting work");
}

export async function libraryCapabilitiesIn(db: DbExecutor, userId: string, projectId?: string) {
  if (!projectId)
    return {
      canManageSystem: (await requireActiveAccountIn(db, userId)).systemManager,
      canManageProject: false,
    };
  const { systemManager, access } = await loadProjectAccess(db, userId, projectId);
  return { canManageSystem: systemManager, canManageProject: access.manage };
}

export async function requireSetupReady(db: DbExecutor, projectID: string) {
  const [blocked] = await db
    .select({ id: project.id })
    .from(project)
    .where(
      and(
        eq(project.id, projectID),
        or(eq(project.repositoryKind, "import"), isNotNull(project.configurationReady)),
        or(isNull(project.configurationReady), eq(project.configurationReady, false)),
      ),
    );
  if (blocked)
    throw new CommandError(
      "unavailable",
      "Confirm this Project's configuration before starting its environment. Planning is available.",
    );
}

export async function commitProjectRegistrationIn<TCreated>(
  db: DbExecutor,
  input: { id: string; createdBy: string },
  options: {
    createProject: () => Promise<TCreated>;
    afterAccessEnqueued?: (db: DbExecutor, projectId: string) => Promise<void>;
    extraInvalidations?: InvalidationEvent[];
  },
): Promise<{ created: TCreated }> {
  const created = await options.createProject();
  await db.insert(projectMembership).values({
    projectId: input.id,
    userId: input.createdBy,
    role: "developer",
    manageProject: true,
    updatedBy: input.createdBy,
  });
  await options.afterAccessEnqueued?.(db, input.id);
  await notifyInvalidation(db, [
    ...membershipInvalidationEvents(input.id, input.createdBy),
    ...(options.extraInvalidations ?? []),
    { projectId: input.id, scope: "lifecycle" },
  ]);
  return { created };
}
