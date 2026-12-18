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
  installationSetting,
  project,
  projectMembership,
  ticket,
} from "#db/schema";
import { projectCapabilities } from "#domain/project";
import { CommandError } from "../../shared/command-error";

type AuthorityDb = Pick<DbExecutor, "select">;
type AuthoritySQL = AuthorityDb;
const authorityDb = (target: AuthoritySQL): AuthorityDb => target;

export async function requireActiveAccountIn(sql: AuthoritySQL, userID: string) {
  const [account] = await authorityDb(sql)
    .select({
      disabledAt: authUser.disabledAt,
      administratorSince: authUser.administratorSince,
    })
    .from(authUser)
    .where(eq(authUser.id, userID));
  if (!account || account.disabledAt)
    throw new CommandError("forbidden", "Account access is disabled");
  return { systemManager: Boolean(account.administratorSince) };
}

export async function requireSystemManagerIn(
  sql: AuthoritySQL,
  userID: string,
  message = "System Manager access required",
) {
  if (!(await requireActiveAccountIn(sql, userID)).systemManager)
    throw new CommandError("forbidden", message);
}

export async function projectAccessIn(
  sql: AuthoritySQL,
  userID: string,
  projectID: string,
  account?: { systemManager: boolean },
) {
  const db = authorityDb(sql);
  if (!account) {
    const [row] = await db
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
    const systemManager = Boolean(row.administratorSince);
    if (!row.projectId || (!row.role && !systemManager))
      throw new CommandError("not-found", "Project not found");
    return projectCapabilities(
      systemManager ? "system-manager" : (row.role ?? undefined),
      row.manageProject ?? undefined,
    );
  }
  const [row] = await db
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
  if (!row || (!row.role && !account.systemManager))
    throw new CommandError("not-found", "Project not found");
  return projectCapabilities(
    account.systemManager ? "system-manager" : (row.role ?? undefined),
    row.manageProject ?? undefined,
  );
}

export async function projectAuthorityIn(
  sql: AuthoritySQL,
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
  sql: AuthoritySQL,
  userID: string,
  projectID: string,
  account?: { systemManager: boolean },
) {
  if (!(await projectAccessIn(sql, userID, projectID, account)).develop)
    throw new CommandError("forbidden", "Developer access required");
}

type GuardDB = Pick<DbExecutor, "select">;

export async function assertInstallationAdmittingIn(db: GuardDB): Promise<void> {
  const [maintenance] = await db
    .select({ state: installationSetting.state })
    .from(installationSetting)
    .where(eq(installationSetting.key, "maintenance"));
  if (!maintenance) throw new Error("Installation maintenance state is unavailable");
  if (maintenance.state === "enabled")
    throw new CommandError("unavailable", "Kabiro is in maintenance; new work was not admitted");
}

export async function assertUntrashedTicketIn(db: GuardDB, ticketId: string): Promise<void> {
  const [row] = await db
    .select({ trashedAt: ticket.trashedAt })
    .from(ticket)
    .where(eq(ticket.id, ticketId));
  if (row && row.trashedAt !== null)
    throw new CommandError("conflict", "Restore the Ticket before starting work");
}

export async function assertUntrashedChangeTicketIn(db: GuardDB, changeId: string): Promise<void> {
  const [target] = await db
    .select({ ticketId: change.ticketId })
    .from(change)
    .where(eq(change.id, changeId));
  if (target?.ticketId) await assertUntrashedTicketIn(db, target.ticketId);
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
): Promise<{ created: TCreated; skippedAdmins: string[] }> {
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
  return { created, skippedAdmins: [] };
}
