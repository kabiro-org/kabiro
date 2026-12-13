import { and, asc, eq, isNotNull, isNull, ne, notExists, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { z } from "zod";
import { emergencyAdministratorID, PasswordChangeError } from "#auth/policy";
import {
  type createDatabase,
  type DatabaseTransaction,
  drizzleTransaction,
  isUniqueViolation,
} from "#db/client";
import {
  membershipInvalidationEvents,
  notifyInvalidation,
  notifyUserInboxInvalidation,
} from "#db/invalidation";
import { accountAccess, authAccount, authSession, authUser, projectMembership } from "#db/schema";
import type { ProjectRole } from "#domain/project";
import { CommandError } from "../../shared/command-error";
import { reportFailure } from "../server/failure-log";
import { projectAuthorityIn, requireActiveAccountIn, requireSystemManagerIn } from "./authority";
import type {
  managedUserInput,
  memberInput,
  ownProfileInput,
  passwordChangeInput,
} from "./commands";
import { createAccessController } from "./controller";
import type { createIdentityConfiguration } from "./identity-configuration";
import { enqueueAccessRevocationIn } from "./revocation";

async function lockAccountAccess(
  db: ReturnType<typeof drizzleTransaction>,
  userID: string,
  mode: "update" | "no key update" = "update",
) {
  const [account] = await db
    .select({
      userId: accountAccess.userId,
      disabledAt: accountAccess.disabledAt,
    })
    .from(accountAccess)
    .where(eq(accountAccess.userId, userID))
    .for(mode);
  if (!account) throw new CommandError("not-found", "Account not found");
  return account;
}

// Serialize Project Manager invariant checks across concurrent account disablement
// and membership edits so the last active Project Manager can never be stranded.
async function lockProjectManagersIn(sql: DatabaseTransaction) {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended('kabiro.project_managers', 0))`;
}

function createAccountCommands(database: ReturnType<typeof createDatabase>) {
  return {
    async disable(actorID: string, userID: string, disabled: boolean): Promise<boolean> {
      return database.client.begin(async (sql) => {
        if (disabled) await lockProjectManagersIn(sql);
        await requireSystemManagerIn(sql, actorID);
        const db = drizzleTransaction(sql);
        if (disabled && (actorID === userID || userID === emergencyAdministratorID))
          throw new CommandError(
            "conflict",
            "The emergency administrator and your own account must remain available",
          );
        const previous = await lockAccountAccess(db, userID);
        if (disabled) {
          const other = alias(projectMembership, "other");
          const [stranded] = await db
            .select({ projectId: projectMembership.projectId })
            .from(projectMembership)
            .where(
              and(
                eq(projectMembership.userId, userID),
                eq(projectMembership.manageProject, true),
                notExists(
                  db
                    .select({ userId: other.userId })
                    .from(other)
                    .innerJoin(accountAccess, eq(accountAccess.userId, other.userId))
                    .where(
                      and(
                        eq(other.projectId, projectMembership.projectId),
                        ne(other.userId, userID),
                        eq(other.manageProject, true),
                        isNull(accountAccess.disabledAt),
                        isNull(accountAccess.directoryDisabledAt),
                      ),
                    ),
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
        await db
          .update(accountAccess)
          .set({
            disabledAt: disabled ? query`now()` : null,
            disabledBy: actorID,
            updatedAt: query`now()`,
          })
          .where(eq(accountAccess.userId, userID));
        if (disabled) await db.delete(authSession).where(eq(authSession.userId, userID));
        const enqueued = disabled || previous.disabledAt !== null;
        if (enqueued) {
          await enqueueAccessRevocationIn(sql, [userID]);
          await notifyUserInboxInvalidation(sql, userID, {
            includeAuth: true,
            includeShared: true,
          });
        }
        return enqueued;
      });
    },
    async endSessions(actorID: string, userID: string, requireManager = actorID !== userID) {
      await database.client.begin(async (sql) => {
        if (requireManager) await requireSystemManagerIn(sql, actorID);
        else await requireActiveAccountIn(sql, actorID);
        const db = drizzleTransaction(sql);
        await lockAccountAccess(db, userID);
        await db.delete(authSession).where(eq(authSession.userId, userID));
      });
    },
  };
}

export function createAccessService(options: {
  database: ReturnType<typeof createDatabase>;
  identity: Pick<
    ReturnType<typeof createIdentityConfiguration>,
    "policy" | "createManagedUser" | "changePassword" | "view" | "save" | "activate"
  >;
  revokeMember(projectID: string, userID: string): Promise<void>;
  revokeAccount(userID: string, disabled: boolean): Promise<void>;
  onRevocationEnqueued?: (userID?: string) => unknown;
  forgeOrigin: string | undefined;
  mcpAuthorization?: Pick<ReturnType<typeof createIdentityConfiguration>, "mcpConsentDetails">;
}) {
  const { database, identity } = options;
  const access = createAccessController(database);
  const memberships = createMembershipCommands(database);
  const accounts = createAccountCommands(database);
  return {
    async mcpAuthorization(request: Request, queryText: string) {
      if (!options.mcpAuthorization)
        throw new CommandError("unavailable", "MCP authorization is unavailable");
      return options.mcpAuthorization.mcpConsentDetails(request, queryText);
    },
    async policy() {
      return { ...identity.policy };
    },
    async authentication(
      userID: string,
      fresh: boolean,
      freshUntilMs?: number | null,
    ): Promise<{
      fresh: boolean;
      freshUntilMs?: number | null;
      email: string;
      companySignIn: boolean;
    }> {
      const [person] = await database.db
        .select({ email: authUser.email })
        .from(authUser)
        .where(eq(authUser.id, userID));
      return {
        fresh,
        freshUntilMs: fresh ? (freshUntilMs ?? null) : null,
        email: person?.email ?? "",
        companySignIn: identity.policy.companySignIn && userID !== emergencyAdministratorID,
      };
    },
    /** Only accounts holding a Kabiro password are offered a change. Company sign-in accounts are not. */
    async passwordChange(userID: string) {
      const [credential] = await database.db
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
      const updates: { name: string; updatedAt: Date; image?: string | null } = {
        name: input.name,
        updatedAt: new Date(),
      };
      if (input.image !== undefined) updates.image = input.image;
      const [updated] = await database.db
        .update(authUser)
        .set(updates)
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
    async signOutDestination() {
      return {
        forgeLogoutURL: options.forgeOrigin
          ? new URL("/assets/kabiro-sign-out.html", options.forgeOrigin).href
          : null,
      };
    },
    async endOwnSessions(userID: string) {
      await accounts.endSessions(userID, userID, false);
      await options.revokeAccount(userID, false);
    },
    async users(userID: string) {
      await access.requireSystemManager(userID);
      const users = await database.db
        .select({
          id: authUser.id,
          name: authUser.name,
          email: authUser.email,
          disabled: query<boolean>`${accountAccess.disabledAt} IS NOT NULL`,
          directoryDisabled: query<boolean>`${accountAccess.directoryDisabledAt} IS NOT NULL`,
          systemManager: query<boolean>`${accountAccess.administratorSince} IS NOT NULL`,
        })
        .from(authUser)
        .innerJoin(accountAccess, eq(accountAccess.userId, authUser.id))
        .orderBy(asc(authUser.name), asc(authUser.id));
      return {
        users: users.map((user) => ({
          ...user,
          emergency: user.id === emergencyAdministratorID,
        })),
      };
    },
    async createUser(userID: string, input: z.output<typeof managedUserInput>) {
      await access.requireSystemManager(userID);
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
      const enqueued = await accounts.disable(actorID, userID, disabled);
      if (!enqueued) return;
      if (options.onRevocationEnqueued) {
        await options.onRevocationEnqueued(userID);
      } else {
        await options.revokeAccount(userID, disabled);
      }
    },
    async endAccountSessions(actorID: string, userID: string) {
      await accounts.endSessions(actorID, userID, true);
      await options.revokeAccount(userID, false);
    },
    async members(userID: string, projectID: string) {
      await access.requireProject(userID, projectID, true);
      const members = await database.db
        .select({
          userId: projectMembership.userId,
          role: projectMembership.role,
          manageProject: projectMembership.manageProject,
          name: authUser.name,
          email: authUser.email,
        })
        .from(projectMembership)
        .innerJoin(authUser, eq(authUser.id, projectMembership.userId))
        .where(eq(projectMembership.projectId, projectID))
        .orderBy(asc(authUser.name), asc(authUser.id));
      return { members };
    },
    async setMember(userID: string, projectID: string, input: z.output<typeof memberInput>) {
      const saved = await memberships.change({ projectID, actorID: userID, target: input });
      if (saved) {
        void Promise.resolve(options.onRevocationEnqueued?.()).catch(
          reportFailure("Access revocation remains pending"),
        );
        await options.revokeMember(projectID, saved.userId);
      }
      return saved;
    },
    async removeMember(userID: string, projectID: string, targetID: string) {
      await memberships.change({ projectID, actorID: userID, target: { userID: targetID } });
      void Promise.resolve(options.onRevocationEnqueued?.()).catch(
        reportFailure("Access revocation remains pending"),
      );
      await options.revokeMember(projectID, targetID);
    },
    async identityConfiguration(userID: string) {
      return identity.view(userID);
    },
    async saveIdentity(userID: string, input: Parameters<typeof identity.save>[1]) {
      return identity.save(userID, input);
    },
    async activateIdentity(userID: string, commandID: string) {
      return identity.activate(userID, commandID);
    },
  };
}

type Membership = { userId: string; role: ProjectRole; manageProject: boolean };
type MembershipSetting = { email: string; role: ProjectRole; manageProject: boolean };

async function ensureAnotherProjectManagerIn(
  db: ReturnType<typeof drizzleTransaction>,
  projectID: string,
  excludeUserID: string,
) {
  const [other] = await db
    .select({ userId: projectMembership.userId })
    .from(projectMembership)
    .innerJoin(accountAccess, eq(accountAccess.userId, projectMembership.userId))
    .where(
      and(
        eq(projectMembership.projectId, projectID),
        ne(projectMembership.userId, excludeUserID),
        eq(projectMembership.manageProject, true),
        isNull(accountAccess.disabledAt),
        isNull(accountAccess.directoryDisabledAt),
      ),
    )
    .limit(1);
  if (!other)
    throw new CommandError(
      "conflict",
      "Assign another Project Manager before removing the last one",
    );
}

async function validateMembershipSettingIn(
  sql: DatabaseTransaction,
  actorID: string,
  targetID: string,
  previous: Membership | undefined,
  setting: MembershipSetting,
) {
  await requireActiveAccountIn(sql, targetID, true);
  if (targetID === actorID && setting.role === "developer" && previous?.role !== "developer")
    throw new CommandError("forbidden", "Another Project Manager must grant Developer access");
}

async function applyMembershipChangeIn(
  sql: DatabaseTransaction,
  db: ReturnType<typeof drizzleTransaction>,
  input: {
    projectID: string;
    actorID: string;
    targetID: string;
    previous: Membership | undefined;
    setting: MembershipSetting | null;
  },
): Promise<Membership | null> {
  const { projectID, actorID, targetID, previous, setting } = input;
  if (setting) await validateMembershipSettingIn(sql, actorID, targetID, previous, setting);
  if (previous?.manageProject && !setting?.manageProject)
    await ensureAnotherProjectManagerIn(db, projectID, targetID);
  if (!setting) {
    await db
      .delete(projectMembership)
      .where(
        and(eq(projectMembership.projectId, projectID), eq(projectMembership.userId, targetID)),
      );
    if (previous) {
      await enqueueAccessRevocationIn(sql, [targetID]);
      await notifyInvalidation(sql, membershipInvalidationEvents(projectID, targetID));
    }
    return null;
  }
  const [saved] = await db
    .insert(projectMembership)
    .values({
      projectId: projectID,
      userId: targetID,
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
    .returning({
      userId: projectMembership.userId,
      role: projectMembership.role,
      manageProject: projectMembership.manageProject,
    });
  if (!saved) throw new CommandError("conflict", "Project membership was not saved");
  if (!previous || previous.role !== saved.role || previous.manageProject !== saved.manageProject) {
    await enqueueAccessRevocationIn(sql, [targetID]);
    await notifyInvalidation(sql, membershipInvalidationEvents(projectID, targetID));
  }
  return saved;
}

export function createMembershipCommands(database: ReturnType<typeof createDatabase>) {
  async function change(input: {
    projectID: string;
    actorID: string;
    target: MembershipSetting | { userID: string };
  }): Promise<Membership | null> {
    return database.client.begin(async (sql) => {
      await lockProjectManagersIn(sql);
      await projectAuthorityIn(sql, input.actorID, input.projectID, true);
      const db = drizzleTransaction(sql);
      const [target] = await db
        .select({ id: authUser.id })
        .from(authUser)
        .where(
          "email" in input.target
            ? eq(authUser.email, input.target.email.toLowerCase())
            : eq(authUser.id, input.target.userID),
        )
        .for("share");
      if (!target) throw new CommandError("not-found", "Account not found");
      await lockAccountAccess(db, target.id, "no key update");
      const [previous] = await db
        .select({
          userId: projectMembership.userId,
          role: projectMembership.role,
          manageProject: projectMembership.manageProject,
        })
        .from(projectMembership)
        .where(
          and(
            eq(projectMembership.projectId, input.projectID),
            eq(projectMembership.userId, target.id),
          ),
        )
        .for("update");
      return applyMembershipChangeIn(sql, db, {
        projectID: input.projectID,
        actorID: input.actorID,
        targetID: target.id,
        previous,
        setting: "email" in input.target ? input.target : null,
      });
    });
  }
  return { change };
}
