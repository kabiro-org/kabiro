import { and, eq, or, sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import {
  type InvalidationEvent,
  membershipInvalidationEvents,
  notifyInvalidation,
} from "#db/invalidation";
import {
  authUser,
  change,
  developmentWorkspace,
  installationSetting,
  project,
  projectMembership,
  runtimeAttempt,
  ticket,
} from "#db/schema";
import { type ProjectRole, projectCapabilities } from "#domain/project";
import { CommandError } from "../../shared/command-error";

type AuthorityDb = Pick<DbExecutor, "select">;

const assertNotTrashed = (row: { trashedAt: Date | null } | undefined) => {
  if (row && row.trashedAt !== null)
    throw new CommandError("conflict", "Restore the Ticket before starting work");
};

export function resolveProjectCapabilities(
  hasProject: boolean,
  role: ProjectRole | null,
  manageProject: boolean | null,
  systemManager: boolean,
) {
  if (!hasProject || (!role && !systemManager))
    throw new CommandError("not-found", "Project not found");
  return projectCapabilities(
    systemManager ? "system-manager" : (role ?? undefined),
    manageProject ?? undefined,
  );
}

export async function requireActiveAccountIn(sql: AuthorityDb, userID: string) {
  const [account] = await sql
    .select({ disabledAt: authUser.disabledAt, administratorSince: authUser.administratorSince })
    .from(authUser)
    .where(eq(authUser.id, userID));
  if (!account || account.disabledAt)
    throw new CommandError("forbidden", "Account access is disabled");
  return { systemManager: Boolean(account.administratorSince) };
}

export async function requireSystemManagerIn(
  sql: AuthorityDb,
  userID: string,
  message = "System Manager access required",
) {
  if (!(await requireActiveAccountIn(sql, userID)).systemManager)
    throw new CommandError("forbidden", message);
}

export async function projectAccessIn(
  sql: AuthorityDb,
  userID: string,
  projectID: string,
  account?: { systemManager: boolean },
) {
  if (!account) {
    const [row] = await sql
      .select({
        disabledAt: authUser.disabledAt,
        administratorSince: authUser.administratorSince,
        projectId: project.id,
        role: projectMembership.role,
        manageProject: projectMembership.manageProject,
      })
      .from(authUser)
      .leftJoin(project, eq(project.id, projectID))
      .leftJoin(
        projectMembership,
        and(eq(projectMembership.projectId, project.id), eq(projectMembership.userId, authUser.id)),
      )
      .where(eq(authUser.id, userID));
    if (!row || row.disabledAt) throw new CommandError("forbidden", "Account access is disabled");
    return resolveProjectCapabilities(
      Boolean(row.projectId),
      row.role,
      row.manageProject,
      Boolean(row.administratorSince),
    );
  }
  const [row] = await sql
    .select({
      id: project.id,
      role: projectMembership.role,
      manageProject: projectMembership.manageProject,
    })
    .from(project)
    .leftJoin(
      projectMembership,
      and(eq(projectMembership.projectId, project.id), eq(projectMembership.userId, userID)),
    )
    .where(eq(project.id, projectID));
  return resolveProjectCapabilities(
    Boolean(row),
    row?.role ?? null,
    row?.manageProject ?? null,
    account.systemManager,
  );
}

export async function projectAuthorityIn(
  sql: AuthorityDb,
  userID: string,
  projectID: string,
  manage = false,
  account?: { systemManager: boolean },
) {
  const access = await projectAccessIn(sql, userID, projectID, account);
  if (manage && !access.manage)
    throw new CommandError("forbidden", "Project Manager access required");
  return access.manage;
}

export async function projectDevelopmentAuthorityIn(
  sql: AuthorityDb,
  userID: string,
  projectID: string,
  account?: { systemManager: boolean },
) {
  if (!(await projectAccessIn(sql, userID, projectID, account)).develop)
    throw new CommandError("forbidden", "Developer access required");
}

export const canDevelopIn = async (sql: AuthorityDb, userID: string, projectID: string) =>
  (await projectAccessIn(sql, userID, projectID)).develop;

export async function requireChangeAccessIn(sql: AuthorityDb, userID: string, changeID: string) {
  const [row] = await sql
    .select({ projectID: change.projectId })
    .from(change)
    .where(eq(change.id, changeID));
  if (!row) throw new CommandError("not-found", "Change not found");
  return { projectID: row.projectID, access: await projectAccessIn(sql, userID, row.projectID) };
}

export const requireChangeIn = async (sql: AuthorityDb, userID: string, changeID: string) =>
  (await requireChangeAccessIn(sql, userID, changeID)).projectID;

export async function requireRuntimeIn(
  sql: AuthorityDb,
  userID: string,
  attemptID: string,
  channel?: "app" | "ide",
) {
  const [row] = await sql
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
  const isPersonal = row.kind === "personal" && Boolean(row.workspaceID);
  if (isPersonal || channel === "ide")
    await projectDevelopmentAuthorityIn(sql, userID, row.projectID);
  else await projectAuthorityIn(sql, userID, row.projectID);
  if (isPersonal && row.ownerID !== userID)
    throw new CommandError("not-found", "Workspace not found");
  return row.projectID;
}

export async function assertInstallationAdmittingIn(db: AuthorityDb): Promise<void> {
  const [maintenance] = await db
    .select({ state: installationSetting.state })
    .from(installationSetting)
    .where(eq(installationSetting.key, "maintenance"));
  if (!maintenance) throw new Error("Installation maintenance state is unavailable");
  if (maintenance.state === "enabled")
    throw new CommandError("unavailable", "Kabiro is in maintenance; new work was not admitted");
}

export async function assertUntrashedTicketIn(db: AuthorityDb, ticketId: string): Promise<void> {
  assertNotTrashed(
    (
      await db.select({ trashedAt: ticket.trashedAt }).from(ticket).where(eq(ticket.id, ticketId))
    )[0],
  );
}

export async function assertUntrashedChangeTicketIn(
  db: AuthorityDb,
  changeId: string,
): Promise<void> {
  assertNotTrashed(
    (
      await db
        .select({ trashedAt: ticket.trashedAt })
        .from(change)
        .innerJoin(ticket, eq(ticket.id, change.ticketId))
        .where(eq(change.id, changeId))
    )[0],
  );
}

export async function libraryCapabilitiesIn(
  db: DbExecutor,
  userId: string,
  projectId?: string,
): Promise<{ canManageSystem: boolean; canManageProject: boolean }> {
  const { systemManager } = await requireActiveAccountIn(db, userId);
  return {
    canManageSystem: systemManager,
    canManageProject: projectId
      ? await projectAuthorityIn(db, userId, projectId, false, { systemManager })
      : false,
  };
}

export async function requireSetupReady(db: DbExecutor, projectID: string) {
  const [blocked] = await db
    .select({ id: project.id })
    .from(project)
    .where(
      and(
        eq(project.id, projectID),
        or(
          query`(${project.setupState}->'repositoryIntent'->>'kind') = 'import'`,
          query`(${project.setupReadiness}->'configuration') IS NOT NULL`,
        ),
        query`(${project.setupReadiness}->'configuration'->>'state') IS DISTINCT FROM 'ready'`,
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
