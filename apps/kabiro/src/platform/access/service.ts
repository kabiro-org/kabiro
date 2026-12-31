import { and, asc, eq, isNotNull, isNull, ne, notExists, or, sql as query } from "drizzle-orm";
import { type AnyPgColumn, alias } from "drizzle-orm/pg-core";
import type { z } from "zod";
import { emergencyAdministratorID, PasswordChangeError } from "#auth/policy";
import type { KabiroAuth } from "#auth/server";
import {
  type createDatabase,
  type DbExecutor,
  isUniqueViolation,
  runSerializableTransaction,
} from "#db/client";
import {
  membershipInvalidationEvents,
  notifyInvalidation,
  notifyUserInboxInvalidation,
} from "#db/invalidation";
import {
  authAccount,
  authSession,
  authUser,
  projectMembership,
  workspace,
  workspaceCodingSession,
} from "#db/schema";
import type { ProjectRole } from "#domain/project";
import { activeRuns } from "../../agents/active-runs";
import { CommandError } from "../../shared/command-error";
import { projectAuthorityIn, requireActiveAccountIn, requireSystemManagerIn } from "./authority";
import type {
  managedUserInput,
  memberInput,
  ownProfileInput,
  passwordChangeInput,
} from "./contracts";

type Database = ReturnType<typeof createDatabase>;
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

async function assertRemainingProjectManagersIn(
  tx: DbExecutor,
  input: {
    userID: string;
    projectID?: string | undefined;
    message: string;
  },
): Promise<void> {
  if (input.projectID) {
    const [other] = await tx
      .select({ userId: projectMembership.userId })
      .from(projectMembership)
      .innerJoin(authUser, eq(authUser.id, projectMembership.userId))
      .where(activeOtherManagerWhere(projectMembership, input.projectID, input.userID))
      .limit(1);
    if (!other) throw new CommandError("conflict", input.message);
    return;
  }
  const other = alias(projectMembership, "other");
  const [stranded] = await tx
    .select({ projectId: projectMembership.projectId })
    .from(projectMembership)
    .where(
      and(
        eq(projectMembership.userId, input.userID),
        eq(projectMembership.manageProject, true),
        notExists(
          tx
            .select({ userId: other.userId })
            .from(other)
            .innerJoin(authUser, eq(authUser.id, other.userId))
            .where(activeOtherManagerWhere(other, projectMembership.projectId, input.userID)),
        ),
      ),
    )
    .limit(1);
  if (stranded) throw new CommandError("conflict", input.message);
}

export function createAccessRevocation(options: {
  database: Database;
  revokeRuntime?: (userID: string) => unknown;
  reconcileSources?: (userID: string) => Promise<unknown>;
  stopRuntime?: (attemptID: string) => Promise<unknown>;
  stopAgent?: (changeID: string) => Promise<unknown>;
  revokeConversations?: (userID: string, allowedProjectIds: ReadonlySet<string> | null) => unknown;
}) {
  const { db } = options.database;
  const revokeOwnedWorkspaces = async (
    userID: string,
    disabled: boolean,
    devProjects: ReadonlySet<string>,
  ) => {
    const workspaces = await db
      .select({ id: workspace.id, kind: workspace.kind, projectId: workspace.projectId })
      .from(workspace)
      .where(
        and(
          or(
            and(eq(workspace.kind, "personal"), eq(workspace.ownerUserId, userID)),
            and(eq(workspace.kind, "ticket"), eq(workspace.createdBy, userID)),
          ),
        ),
      );
    for (const w of workspaces) {
      if (!disabled && devProjects.has(w.projectId)) continue;
      if (w.kind === "personal") {
        await db
          .update(workspaceCodingSession)
          .set({ admission: null, updatedAt: query`now()` })
          .where(
            and(
              eq(workspaceCodingSession.workspaceId, w.id),
              isNotNull(workspaceCodingSession.admission),
            ),
          );
      }
      await options.stopRuntime?.(w.id);
    }
  };
  const revokeActiveRuns = async (
    userID: string,
    disabled: boolean,
    memberProjects: ReadonlySet<string>,
  ) => {
    const activeChanges = new Map<string, string>();
    for (const run of activeRuns.all()) {
      if (run.userId !== userID) continue;
      if (run.changeId) activeChanges.set(run.changeId, run.projectId);
      else if (disabled || !memberProjects.has(run.projectId))
        run.abort.abort(new CommandError("forbidden", "Access to this project has been revoked"));
    }
    await options.revokeConversations?.(userID, disabled ? null : memberProjects);
    for (const [changeID, projectId] of activeChanges)
      if (disabled || !memberProjects.has(projectId)) await options.stopAgent?.(changeID);
  };
  return {
    async revokeAccount(userID: string, disabled: boolean): Promise<void> {
      await options.revokeRuntime?.(userID);
      await options.reconcileSources?.(userID);
      if (!disabled) {
        const [admin] = await db
          .select({ id: authUser.id })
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
      await revokeOwnedWorkspaces(userID, disabled, devProjects);
      await revokeActiveRuns(userID, disabled, memberProjects);
    },
  };
}

async function changeMembershipIn(
  db: DbExecutor,
  projectID: string,
  actorID: string,
  input: MembershipSetting | { userID: string },
) {
  await projectAuthorityIn(db, actorID, projectID, true);
  const setting = "email" in input ? input : null;
  const [target] = await db
    .select({ id: authUser.id })
    .from(authUser)
    .where(
      "email" in input
        ? eq(authUser.email, input.email.toLowerCase())
        : eq(authUser.id, input.userID),
    );
  if (!target) throw new CommandError("not-found", "Account not found");
  const memberWhere = and(
    eq(projectMembership.projectId, projectID),
    eq(projectMembership.userId, target.id),
  );
  const [previous] = await db.select(membershipFields).from(projectMembership).where(memberWhere);
  if (setting) {
    await requireActiveAccountIn(db, target.id);
    if (target.id === actorID && setting.role === "developer" && previous?.role !== "developer")
      throw new CommandError("forbidden", "Another Project Manager must grant Developer access");
  }
  if (previous?.manageProject && !setting?.manageProject) {
    await assertRemainingProjectManagersIn(db, {
      userID: target.id,
      projectID,
      message: "Assign another Project Manager before removing the last one",
    });
  }
  if (!setting) {
    await db.delete(projectMembership).where(memberWhere);
    if (previous) await notifyInvalidation(db, membershipInvalidationEvents(projectID, target.id));
    return null;
  }
  const [saved] = await db
    .insert(projectMembership)
    .values({
      projectId: projectID,
      userId: target.id,
      role: setting.role,
      manageProject: setting.manageProject,
      updatedBy: actorID,
    })
    .onConflictDoUpdate({
      target: [projectMembership.projectId, projectMembership.userId],
      set: {
        role: setting.role,
        manageProject: setting.manageProject,
        updatedBy: actorID,
        updatedAt: query`now()`,
      },
    })
    .returning(membershipFields);
  if (!saved) throw new CommandError("conflict", "Project membership was not saved");
  if (!previous || previous.role !== saved.role || previous.manageProject !== saved.manageProject)
    await notifyInvalidation(db, membershipInvalidationEvents(projectID, target.id));
  return saved;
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
}) {
  const { db } = options.database;
  const { identity } = options;

  const requireExisting = async (tx: DbExecutor, userID: string) => {
    const [account] = await tx
      .select({ userId: authUser.id, disabledAt: authUser.disabledAt })
      .from(authUser)
      .where(eq(authUser.id, userID));
    if (!account) throw new CommandError("not-found", "Account not found");
    return account;
  };
  const endSessions = async (actorID: string, userID: string, requireManager: boolean) => {
    await db.transaction(async (tx) => {
      await (requireManager
        ? requireSystemManagerIn(tx, actorID)
        : requireActiveAccountIn(tx, actorID));
      await requireExisting(tx, userID);
      await tx.delete(authSession).where(eq(authSession.userId, userID));
    });
    await options.revokeAccount(userID, false);
  };

  return {
    async listAccessTokens(userID: string) {
      await requireActiveAccountIn(db, userID);
      return identity.listPersonalAccessTokens(userID);
    },
    async createAccessToken(
      userID: string,
      input: {
        name: string;
        scopes?: readonly string[] | undefined;
        expiresInDays?: number | undefined;
      },
    ) {
      await requireActiveAccountIn(db, userID);
      return identity.createPersonalAccessToken({ userId: userID, ...input });
    },
    async revokeAccessToken(userID: string, tokenID: string) {
      await requireActiveAccountIn(db, userID);
      if (!(await identity.revokePersonalAccessToken(userID, tokenID)))
        throw new CommandError("not-found", "Access token not found");
    },
    async passwordChange(userID: string) {
      const [cred] = await db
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
          Boolean(cred) && !(identity.policy.companySignIn && userID !== emergencyAdministratorID),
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
      const changed = await runSerializableTransaction(db, async (tx) => {
        await requireSystemManagerIn(tx, actorID);
        if (disabled && (actorID === userID || userID === emergencyAdministratorID))
          throw new CommandError(
            "conflict",
            "The emergency administrator and your own account must remain available",
          );
        const previous = await requireExisting(tx, userID);
        if (disabled) {
          await assertRemainingProjectManagersIn(tx, {
            userID,
            message: "Assign another Project Manager before disabling this account",
          });
        }
        await tx
          .update(authUser)
          .set({
            disabledAt: disabled ? query`now()` : null,
            updatedAt: query`now()`,
          })
          .where(eq(authUser.id, userID));
        if (disabled) await tx.delete(authSession).where(eq(authSession.userId, userID));
        const didChange = disabled || previous.disabledAt !== null;
        if (didChange)
          await notifyUserInboxInvalidation(tx, userID, { includeAuth: true, includeShared: true });
        return didChange;
      });
      if (changed) await options.revokeAccount(userID, disabled);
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
      const saved = await runSerializableTransaction(db, (tx) =>
        changeMembershipIn(tx, projectID, userID, input),
      );
      if (saved) {
        await options.revokeMember(projectID, saved.userId);
        await options.revokeAccount(saved.userId, false);
      }
      return saved;
    },
    async removeMember(userID: string, projectID: string, targetID: string) {
      await runSerializableTransaction(db, (tx) =>
        changeMembershipIn(tx, projectID, userID, { userID: targetID }),
      );
      await options.revokeMember(projectID, targetID);
      await options.revokeAccount(targetID, false);
    },
  };
}
