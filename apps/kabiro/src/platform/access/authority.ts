import { and, eq, isNotNull } from "drizzle-orm";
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

type AuthoritySQL = DatabaseTransaction | ReturnType<typeof createDatabase>["client"];

export async function requireActiveAccountIn(sql: AuthoritySQL, userID: string, lock = false) {
  const db = drizzleTransaction(sql);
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

export async function administratorIn(sql: AuthoritySQL, userID: string, lock = false) {
  const query = drizzleTransaction(sql)
    .select({ userId: accountAccess.userId })
    .from(accountAccess)
    .where(and(eq(accountAccess.userId, userID), isNotNull(accountAccess.administratorSince)));
  const [row] = lock ? await query.for("share") : await query;
  return Boolean(row);
}

export async function requireSystemManagerIn(
  sql: DatabaseTransaction,
  userID: string,
  message = "System Manager access required",
) {
  const { systemManager } = await requireActiveAccountIn(sql, userID, true);
  if (!systemManager) throw new CommandError("forbidden", message);
}

export async function projectAccessIn(
  sql: AuthoritySQL,
  userID: string,
  projectID: string,
  lock = false,
) {
  const { systemManager } = await requireActiveAccountIn(sql, userID, lock);
  const db = drizzleTransaction(sql);
  const memberQuery = db
    .select({ role: projectMembership.role, manageProject: projectMembership.manageProject })
    .from(projectMembership)
    .where(and(eq(projectMembership.projectId, projectID), eq(projectMembership.userId, userID)));
  const [[member], [row]] = await Promise.all([
    lock ? memberQuery.for("share") : memberQuery,
    db.select({ id: project.id }).from(project).where(eq(project.id, projectID)),
  ]);
  if (!row || (!member && !systemManager)) throw new CommandError("not-found", "Project not found");
  return projectCapabilities(
    systemManager ? "system-manager" : member?.role,
    member?.manageProject,
  );
}

export async function projectAuthorityIn(
  sql: DatabaseTransaction,
  userID: string,
  projectID: string,
  manage = false,
) {
  const access = await projectAccessIn(sql, userID, projectID, true);
  if (manage && !access.manage)
    throw new CommandError("forbidden", "Project Manager access required");
  return access.manage;
}

export async function projectDevelopmentAuthorityIn(
  sql: AuthoritySQL,
  userID: string,
  projectID: string,
  lock = false,
) {
  if (!(await projectAccessIn(sql, userID, projectID, lock)).develop)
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
