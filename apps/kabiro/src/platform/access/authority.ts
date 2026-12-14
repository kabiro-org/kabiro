import { and, eq } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  accountAccess,
  authUser,
  change,
  installationSetting,
  project,
  projectMembership,
  ticket,
} from "#db/schema";
import { projectCapabilities } from "#domain/project";
import { CommandError } from "../../shared/command-error";

type AuthorityDb = Pick<ReturnType<typeof createDatabase>["db"], "select">;
type AuthoritySQL = DatabaseTransaction | ReturnType<typeof createDatabase>["client"] | AuthorityDb;

function authorityDb(target: AuthoritySQL): AuthorityDb {
  return "select" in target ? target : drizzleTransaction(target);
}

export async function requireActiveAccountIn(sql: AuthoritySQL, userID: string, lock = false) {
  const db = authorityDb(sql);
  const query = db
    .select({
      id: authUser.id,
      disabledAt: accountAccess.disabledAt,
      directoryDisabledAt: accountAccess.directoryDisabledAt,
      administratorSince: accountAccess.administratorSince,
    })
    .from(authUser)
    .innerJoin(accountAccess, eq(accountAccess.userId, authUser.id))
    .where(eq(authUser.id, userID));
  const [account] = lock ? await query.for("share") : await query;
  if (!account || account.disabledAt || account.directoryDisabledAt)
    throw new CommandError("forbidden", "Account access is disabled");
  return { systemManager: Boolean(account.administratorSince) };
}

export async function requireSystemManagerIn(
  sql: AuthoritySQL,
  userID: string,
  message = "System Manager access required",
  lock = false,
) {
  const { systemManager } = await requireActiveAccountIn(sql, userID, lock);
  if (!systemManager) throw new CommandError("forbidden", message);
}

async function readUnlockedProjectAccess(
  db: AuthorityDb,
  userID: string,
  projectID: string,
  account: { systemManager: boolean } | undefined,
) {
  if (!account) {
    const [row] = await db
      .select({
        disabledAt: accountAccess.disabledAt,
        directoryDisabledAt: accountAccess.directoryDisabledAt,
        administratorSince: accountAccess.administratorSince,
        projectId: project.id,
        role: projectMembership.role,
        manageProject: projectMembership.manageProject,
      })
      .from(authUser)
      .innerJoin(accountAccess, eq(accountAccess.userId, authUser.id))
      .leftJoin(project, eq(project.id, projectID))
      .leftJoin(
        projectMembership,
        and(eq(projectMembership.projectId, project.id), eq(projectMembership.userId, authUser.id)),
      )
      .where(eq(authUser.id, userID));
    if (!row || row.disabledAt || row.directoryDisabledAt)
      throw new CommandError("forbidden", "Account access is disabled");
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

export async function projectAccessIn(
  sql: AuthoritySQL,
  userID: string,
  projectID: string,
  lock = false,
  account?: { systemManager: boolean },
) {
  const db = authorityDb(sql);
  if (!lock) return readUnlockedProjectAccess(db, userID, projectID, account);
  const { systemManager } = account ?? (await requireActiveAccountIn(sql, userID, true));
  const memberQuery = db
    .select({ role: projectMembership.role, manageProject: projectMembership.manageProject })
    .from(projectMembership)
    .where(and(eq(projectMembership.projectId, projectID), eq(projectMembership.userId, userID)));
  const [[member], [row]] = await Promise.all([
    memberQuery.for("share"),
    db.select({ id: project.id }).from(project).where(eq(project.id, projectID)),
  ]);
  if (!row || (!member && !systemManager)) throw new CommandError("not-found", "Project not found");
  return projectCapabilities(
    systemManager ? "system-manager" : member?.role,
    member?.manageProject,
  );
}

export async function projectAuthorityIn(
  sql: AuthoritySQL,
  userID: string,
  projectID: string,
  manage = false,
  lock = false,
  account?: { systemManager: boolean },
) {
  const access = await projectAccessIn(sql, userID, projectID, lock, account);
  if (manage && !access.manage)
    throw new CommandError("forbidden", "Project Manager access required");
  return access.manage;
}

export async function projectDevelopmentAuthorityIn(
  sql: AuthoritySQL,
  userID: string,
  projectID: string,
  lock = false,
  account?: { systemManager: boolean },
) {
  if (!(await projectAccessIn(sql, userID, projectID, lock, account)).develop)
    throw new CommandError("forbidden", "Developer access required");
}

type GuardDB = Pick<ReturnType<typeof drizzleTransaction>, "select">;

export async function assertInstallationAdmittingIn(db: GuardDB): Promise<void> {
  const [maintenance] = await db
    .select({ state: installationSetting.state })
    .from(installationSetting)
    .where(eq(installationSetting.key, "maintenance"))
    .for("share");
  if (!maintenance) throw new Error("Installation maintenance state is unavailable");
  if (maintenance.state === "enabled")
    throw new CommandError("unavailable", "Kabiro is in maintenance; new work was not admitted");
}

export async function assertUntrashedTicketIn(db: GuardDB, ticketId: string): Promise<void> {
  const [row] = await db
    .select({ trashedAt: ticket.trashedAt })
    .from(ticket)
    .where(eq(ticket.id, ticketId))
    .for("share");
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
