import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  notInArray,
  sql as query,
} from "drizzle-orm";
import { type AnyPgColumn, alias } from "drizzle-orm/pg-core";
import type { z } from "zod";
import { emergencyAdministratorID, PasswordChangeError } from "#auth/policy";
import type { KabiroAuth } from "#auth/server";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import {
  membershipInvalidationEvents,
  notifyInvalidation,
  notifyUserInboxInvalidation,
} from "#db/invalidation";
import {
  agentTurn,
  authAccount,
  authSession,
  authUser,
  change,
  developmentWorkspace,
  projectMembership,
  runtimeAttempt,
} from "#db/schema";
import type { ProjectRole } from "#domain/project";
import { CommandError } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";
import { reportFailure } from "../server/failure-log";
import { projectAuthorityIn, requireActiveAccountIn, requireSystemManagerIn } from "./authority";
import type {
  managedUserInput,
  memberInput,
  ownProfileInput,
  passwordChangeInput,
} from "./contracts";

type Database = ReturnType<typeof createDatabase>;
type Membership = { userId: string; role: ProjectRole; manageProject: boolean };
type MembershipSetting = { email: string; role: ProjectRole; manageProject: boolean };

const membershipFields = {
  userId: projectMembership.userId,
  role: projectMembership.role,
  manageProject: projectMembership.manageProject,
};

const activeOtherManagerWhere = (
  tbl: { projectId: AnyPgColumn; userId: AnyPgColumn; manageProject: AnyPgColumn },
  projectRef: string | AnyPgColumn,
  excludeUserID: string,
) =>
  and(
    eq(tbl.projectId, projectRef),
    ne(tbl.userId, excludeUserID),
    eq(tbl.manageProject, true),
    isNull(authUser.disabledAt),
  );

async function stopRevokedWork(
  db: DbExecutor,
  userID: string,
  disabled: boolean,
  stopRuntime?: (attemptID: string) => Promise<unknown>,
  stopAgent?: (changeID: string) => Promise<unknown>,
) {
  if (!disabled) {
    const [admin] = await db
      .select({ userID: authUser.id })
      .from(authUser)
      .where(and(eq(authUser.id, userID), isNotNull(authUser.administratorSince)));
    if (admin) return;
  }
  const memberships = disabled
    ? []
    : await db
        .select({ projectId: projectMembership.projectId, role: projectMembership.role })
        .from(projectMembership)
        .where(eq(projectMembership.userId, userID));
  const memberProjects = new Set(memberships.map((m) => m.projectId));
  const devProjects = new Set(
    memberships.filter((m) => m.role === "developer").map((m) => m.projectId),
  );
  const [humanWork, personalWork, changes] = await Promise.all([
    db
      .select({ attemptID: change.runtimeAttemptId, projectId: change.projectId })
      .from(change)
      .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, change.runtimeAttemptId))
      .where(and(eq(runtimeAttempt.createdBy, userID), isNotNull(change.runtimeAttemptId))),
    db
      .select({ attemptID: runtimeAttempt.id, projectId: developmentWorkspace.projectId })
      .from(runtimeAttempt)
      .innerJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
      .where(
        and(
          eq(developmentWorkspace.kind, "personal"),
          eq(developmentWorkspace.ownerUserId, userID),
          notInArray(runtimeAttempt.state, ["stopped", "failed"]),
        ),
      ),
    db
      .selectDistinct({ id: change.id, projectId: change.projectId })
      .from(agentTurn)
      .innerJoin(change, eq(change.id, agentTurn.changeId))
      .where(
        and(
          eq(agentTurn.createdBy, userID),
          inArray(agentTurn.state, ["pending", "dispatching", "running"]),
        ),
      ),
  ]);
  for (const work of [...humanWork, ...personalWork])
    if (work.attemptID && (disabled || !devProjects.has(work.projectId)))
      await stopRuntime?.(work.attemptID);
  for (const item of changes)
    if (disabled || !memberProjects.has(item.projectId)) await stopAgent?.(item.id);
}

export function createAccessRevocation(options: {
  database: Database;
  revokeRuntime?: (userID: string) => unknown;
  reconcileEditor?: (userID: string) => Promise<unknown>;
  reconcileSources?: (userID: string) => Promise<unknown>;
  stopRuntime?: (attemptID: string) => Promise<unknown>;
  stopAgent?: (changeID: string) => Promise<unknown>;
  onRevoke?: (userID: string, disabled: boolean) => Promise<void>;
}) {
  let closed = false;
  const { db } = options.database;

  async function revokeAccount(userID: string, disabled: boolean): Promise<void> {
    if (options.onRevoke) return options.onRevoke(userID, disabled);
    await options.revokeRuntime?.(userID);
    await options.reconcileEditor?.(userID);
    await options.reconcileSources?.(userID);
    await stopRevokedWork(db, userID, disabled, options.stopRuntime, options.stopAgent);
  }

  return {
    revokeAccount,
    async drainUser(userID: string): Promise<boolean> {
      if (closed) return false;
      const [row] = await db
        .select({ disabledAt: authUser.disabledAt })
        .from(authUser)
        .where(eq(authUser.id, userID))
        .limit(1);
      if (!row) return false;
      await revokeAccount(userID, Boolean(row.disabledAt));
      return true;
    },
    close() {
      closed = true;
      return Promise.resolve();
    },
  };
}

async function requireExistingAccount(db: DbExecutor, userID: string) {
  const [account] = await db
    .select({ userId: authUser.id, disabledAt: authUser.disabledAt })
    .from(authUser)
    .where(eq(authUser.id, userID));
  if (!account) throw new CommandError("not-found", "Account not found");
  return account;
}

async function changeMembershipIn(
  db: DbExecutor,
  input: { projectID: string; actorID: string; target: MembershipSetting | { userID: string } },
): Promise<Membership | null> {
  await projectAuthorityIn(db, input.actorID, input.projectID, true);
  const setting = "email" in input.target ? input.target : null;
  const [target] = await db
    .select({ id: authUser.id })
    .from(authUser)
    .where(
      setting
        ? eq(authUser.email, setting.email.toLowerCase())
        : eq(authUser.id, (input.target as { userID: string }).userID),
    );
  if (!target) throw new CommandError("not-found", "Account not found");
  const memberWhere = and(
    eq(projectMembership.projectId, input.projectID),
    eq(projectMembership.userId, target.id),
  );
  const [previous] = await db.select(membershipFields).from(projectMembership).where(memberWhere);
  if (setting) {
    await requireActiveAccountIn(db, target.id);
    if (
      target.id === input.actorID &&
      setting.role === "developer" &&
      previous?.role !== "developer"
    )
      throw new CommandError("forbidden", "Another Project Manager must grant Developer access");
  }
  if (previous?.manageProject && !setting?.manageProject) {
    const [other] = await db
      .select({ userId: projectMembership.userId })
      .from(projectMembership)
      .innerJoin(authUser, eq(authUser.id, projectMembership.userId))
      .where(activeOtherManagerWhere(projectMembership, input.projectID, target.id))
      .limit(1);
    if (!other)
      throw new CommandError(
        "conflict",
        "Assign another Project Manager before removing the last one",
      );
  }
  if (!setting) {
    await db.delete(projectMembership).where(memberWhere);
    if (previous)
      await notifyInvalidation(db, membershipInvalidationEvents(input.projectID, target.id));
    return null;
  }
  const [saved] = await db
    .insert(projectMembership)
    .values({
      projectId: input.projectID,
      userId: target.id,
      role: setting.role,
      manageProject: setting.manageProject,
      updatedBy: input.actorID,
    })
    .onConflictDoUpdate({
      target: [projectMembership.projectId, projectMembership.userId],
      set: {
        role: setting.role,
        manageProject: setting.manageProject,
        updatedBy: input.actorID,
        updatedAt: query`now()`,
      },
    })
    .returning(membershipFields);
  if (!saved) throw new CommandError("conflict", "Project membership was not saved");
  if (!previous || previous.role !== saved.role || previous.manageProject !== saved.manageProject)
    await notifyInvalidation(db, membershipInvalidationEvents(input.projectID, target.id));
  return saved;
}

const membershipLocks = createKeyedQueue();

export function createMembershipCommands(database: Database) {
  return {
    change: (input: {
      projectID: string;
      actorID: string;
      target: MembershipSetting | { userID: string };
    }): Promise<Membership | null> =>
      membershipLocks.run(input.projectID, () =>
        database.db.transaction((db) => changeMembershipIn(db, input)),
      ),
  };
}

export function createAccessService(options: {
  database: Database;
  identity: Pick<
    KabiroAuth,
    | "policy"
    | "createManagedUser"
    | "changePassword"
    | "createPersonalAccessToken"
    | "listPersonalAccessTokens"
    | "revokePersonalAccessToken"
  >;
  revokeMember(projectID: string, userID: string): Promise<void>;
  revokeAccount(userID: string, disabled: boolean): Promise<void>;
  onRevocationEnqueued?: (userID?: string) => unknown;
}) {
  const { database, identity } = options;
  const { db } = database;
  const memberships = createMembershipCommands(database);

  const withActiveAccount = async <T>(userID: string, fn: () => Promise<T>) => {
    await requireActiveAccountIn(db, userID);
    return fn();
  };

  const endSessions = async (actorID: string, userID: string, requireManager: boolean) => {
    await db.transaction(async (tx) => {
      await (requireManager
        ? requireSystemManagerIn(tx, actorID)
        : requireActiveAccountIn(tx, actorID));
      await requireExistingAccount(tx, userID);
      await tx.delete(authSession).where(eq(authSession.userId, userID));
    });
    await options.revokeAccount(userID, false);
  };

  const enqueueMemberRevocation = async (projectID: string, targetID: string) => {
    void Promise.resolve(options.onRevocationEnqueued?.(targetID)).catch(
      reportFailure("Access revocation remains pending"),
    );
    await options.revokeMember(projectID, targetID);
  };

  return {
    listAccessTokens: (userID: string) =>
      withActiveAccount(userID, () => identity.listPersonalAccessTokens(userID)),
    createAccessToken: (
      userID: string,
      input: {
        name: string;
        scopes?: readonly string[] | undefined;
        expiresInDays?: number | undefined;
      },
    ) =>
      withActiveAccount(userID, () =>
        identity.createPersonalAccessToken({ userId: userID, ...input }),
      ),
    revokeAccessToken: (userID: string, tokenID: string) =>
      withActiveAccount(userID, async () => {
        if (!(await identity.revokePersonalAccessToken(userID, tokenID)))
          throw new CommandError("not-found", "Access token not found");
      }),
    policy: async () => ({ ...identity.policy }),
    async passwordChange(userID: string) {
      const [credential] = await db
        .select({ id: authAccount.id })
        .from(authAccount)
        .where(
          and(
            eq(authAccount.userId, userID),
            eq(authAccount.providerId, "credential"),
            isNotNull(authAccount.password),
          ),
        );
      return {
        available:
          Boolean(credential) &&
          !(identity.policy.companySignIn && userID !== emergencyAdministratorID),
      };
    },
    async changePassword(
      userID: string,
      sessionID: string,
      input: z.output<typeof passwordChangeInput>,
    ) {
      try {
        await identity.changePassword(userID, sessionID, input);
      } catch (cause) {
        if (cause instanceof PasswordChangeError)
          throw new CommandError(
            cause.kind === "unavailable"
              ? "forbidden"
              : cause.kind === "locked"
                ? "conflict"
                : "invalid",
            cause.message,
          );
        throw cause;
      }
      await options.revokeAccount(userID, false);
    },
    async updateOwnProfile(userID: string, input: z.output<typeof ownProfileInput>) {
      const [updated] = await db
        .update(authUser)
        .set({
          name: input.name,
          updatedAt: new Date(),
          ...(input.image !== undefined ? { image: input.image } : {}),
        })
        .where(eq(authUser.id, userID))
        .returning({
          id: authUser.id,
          name: authUser.name,
          email: authUser.email,
          image: authUser.image,
        });
      if (!updated) throw new CommandError("not-found", "Account not found");
      return updated;
    },
    endOwnSessions: (userID: string) => endSessions(userID, userID, false),
    endAccountSessions: (actorID: string, userID: string) => endSessions(actorID, userID, true),
    async users(userID: string) {
      await requireSystemManagerIn(db, userID);
      const rows = await db
        .select({
          id: authUser.id,
          name: authUser.name,
          email: authUser.email,
          disabled: query<boolean>`${authUser.disabledAt} IS NOT NULL`,
          systemManager: query<boolean>`${authUser.administratorSince} IS NOT NULL`,
        })
        .from(authUser)
        .orderBy(asc(authUser.name), asc(authUser.id));
      return { users: rows.map((u) => ({ ...u, emergency: u.id === emergencyAdministratorID })) };
    },
    async createUser(userID: string, input: z.output<typeof managedUserInput>) {
      await requireSystemManagerIn(db, userID);
      if (identity.policy.companySignIn)
        throw new CommandError("forbidden", "Accounts are provisioned through company sign-in");
      try {
        const created = await identity.createManagedUser(input);
        if (!created)
          throw new CommandError("unavailable", "Account creation outcome is unconfirmed");
        return created;
      } catch (cause) {
        if (isUniqueViolation(cause))
          throw new CommandError("conflict", "An account with that email already exists");
        throw cause;
      }
    },
    async setAccountAccess(actorID: string, userID: string, disabled: boolean) {
      const enqueued = await db.transaction(async (tx) => {
        await requireSystemManagerIn(tx, actorID);
        if (disabled && (actorID === userID || userID === emergencyAdministratorID))
          throw new CommandError(
            "conflict",
            "The emergency administrator and your own account must remain available",
          );
        const previous = await requireExistingAccount(tx, userID);
        if (disabled) {
          const other = alias(projectMembership, "other");
          const [stranded] = await tx
            .select({ projectId: projectMembership.projectId })
            .from(projectMembership)
            .where(
              and(
                eq(projectMembership.userId, userID),
                eq(projectMembership.manageProject, true),
                notExists(
                  tx
                    .select({ userId: other.userId })
                    .from(other)
                    .innerJoin(authUser, eq(authUser.id, other.userId))
                    .where(activeOtherManagerWhere(other, projectMembership.projectId, userID)),
                ),
              ),
            )
            .limit(1);
          if (stranded)
            throw new CommandError(
              "conflict",
              "Assign another Project Manager before disabling this account",
            );
        }
        await tx
          .update(authUser)
          .set({
            disabledAt: disabled ? query`now()` : null,
            disabledBy: disabled ? actorID : null,
            updatedAt: query`now()`,
          })
          .where(eq(authUser.id, userID));
        if (disabled) await tx.delete(authSession).where(eq(authSession.userId, userID));
        const changed = disabled || previous.disabledAt !== null;
        if (changed)
          await notifyUserInboxInvalidation(tx, userID, {
            includeAuth: true,
            includeShared: true,
          });
        return changed;
      });
      if (!enqueued) return;
      if (options.onRevocationEnqueued) await options.onRevocationEnqueued(userID);
      else await options.revokeAccount(userID, disabled);
    },
    async members(userID: string, projectID: string) {
      await projectAuthorityIn(db, userID, projectID, true);
      const members = await db
        .select({ ...membershipFields, name: authUser.name, email: authUser.email })
        .from(projectMembership)
        .innerJoin(authUser, eq(authUser.id, projectMembership.userId))
        .where(eq(projectMembership.projectId, projectID))
        .orderBy(asc(authUser.name), asc(authUser.id));
      return { members };
    },
    async setMember(userID: string, projectID: string, input: z.output<typeof memberInput>) {
      const saved = await memberships.change({ projectID, actorID: userID, target: input });
      if (saved) await enqueueMemberRevocation(projectID, saved.userId);
      return saved;
    },
    async removeMember(userID: string, projectID: string, targetID: string) {
      await memberships.change({ projectID, actorID: userID, target: { userID: targetID } });
      await enqueueMemberRevocation(projectID, targetID);
    },
  };
}
