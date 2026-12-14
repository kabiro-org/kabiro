import { APIError } from "better-auth";
import { and, DrizzleQueryError, eq, sql as expression, gt, isNull, ne, or } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { notifyUserInboxInvalidation } from "#db/invalidation";
import { accountAccess, authAccount, authSession, authUser } from "#db/schema";
import type { AuthDatabase } from "./adapter-bridge";
import {
  checkPasswordChange,
  deferSessionAccessCheck,
  developmentAdministratorPassword,
  emergencyAdministratorID,
  type IdentityPolicy,
  isSessionPolicyDisallowed,
  PasswordChangeError,
  passwordChangeMessage,
} from "./policy";
import type { KabiroBetterAuth } from "./server";

const administratorID = emergencyAdministratorID;

type SessionPolicyInput = {
  readonly companySignIn?: boolean;
  readonly provider?: unknown;
  readonly emergencyOnly?: boolean;
};

export function activeSessionPolicyWhere(
  userId: string,
  policy: SessionPolicyInput | undefined,
  sessionId?: string,
) {
  const restricted =
    Boolean(policy?.companySignIn || policy?.provider) && userId !== emergencyAdministratorID;
  return and(
    ...(sessionId !== undefined ? [eq(authSession.id, sessionId)] : []),
    eq(authSession.userId, userId),
    gt(authSession.expiresAt, expression`now()`),
    ne(authSession.loginMethod, "identity-test"),
    ...(restricted ? [ne(authSession.loginMethod, "password")] : []),
    or(
      ne(authSession.loginMethod, "sso"),
      gt(authSession.authenticatedAt, expression`now()-interval '24 hours'`),
    ),
  );
}

export async function hasActivePolicySession(
  db: AuthDatabase["db"],
  input: {
    userId: string;
    sessionId?: string;
    policy?: SessionPolicyInput | undefined;
    requireAccountActive?: boolean;
  },
): Promise<boolean> {
  if (input.policy?.emergencyOnly && input.userId !== emergencyAdministratorID) return false;
  if (input.requireAccountActive) {
    const [row] = await db
      .select({ id: authSession.id })
      .from(authSession)
      .innerJoin(accountAccess, eq(accountAccess.userId, authSession.userId))
      .where(
        and(
          activeSessionPolicyWhere(input.userId, input.policy, input.sessionId),
          isNull(accountAccess.disabledAt),
          isNull(accountAccess.directoryDisabledAt),
        ),
      )
      .limit(1);
    return Boolean(row);
  }
  const [row] = await db
    .select({ id: authSession.id })
    .from(authSession)
    .where(activeSessionPolicyWhere(input.userId, input.policy, input.sessionId))
    .limit(1);
  return Boolean(row);
}

function authWriteFailure(cause: unknown): never {
  // Preserve SQLSTATE for callers without Drizzle's password-bearing query parameters.
  if (cause instanceof DrizzleQueryError && cause.cause) throw cause.cause;
  throw cause;
}

export function createSessionAccessHelpers(deps: {
  database: AuthDatabase;
  auth: KabiroBetterAuth;
  policy: IdentityPolicy;
  adminEmail: string | undefined;
  adminName: string | undefined;
  adminPassword: string | undefined;
}) {
  const { database, auth, policy, adminEmail, adminName, adminPassword } = deps;
  const { client, db } = database;

  async function readSession(request: Request) {
    const resolved = await deferSessionAccessCheck.run(true, () =>
      auth.api.getSession({ headers: request.headers }),
    );
    if (!resolved) return null;
    const [access] = await db
      .select({
        disabledAt: accountAccess.disabledAt,
        directoryDisabledAt: accountAccess.directoryDisabledAt,
        administratorSince: accountAccess.administratorSince,
      })
      .from(accountAccess)
      .where(eq(accountAccess.userId, resolved.user.id))
      .limit(1);
    if (!access || access.disabledAt || access.directoryDisabledAt) return null;
    if (isSessionPolicyDisallowed(resolved.session, resolved.user.id, policy)) return null;
    return { ...resolved, systemManager: Boolean(access.administratorSince) };
  }

  return {
    async requireFresh(request: Request) {
      const session = await readSession(request);
      if (!session || Date.now() - new Date(session.session.authenticatedAt).getTime() > 5 * 60_000)
        throw new Error("Sign in again before changing security settings");
      return session;
    },

    async bootstrap() {
      const email = (adminEmail ?? "admin@kabiro.local").toLowerCase();
      const name = adminName ?? "Local administrator";
      const password = adminPassword ?? developmentAdministratorPassword;
      const context = await auth.$context;
      const existing = await context.internalAdapter.findUserByEmail(email, {
        includeAccounts: true,
      });
      if (existing && existing.user.id !== administratorID)
        throw new Error("The emergency administrator email belongs to another identity");
      if (!existing) {
        await context.adapter.create({
          model: "user",
          forceAllowId: true,
          data: {
            id: administratorID,
            email,
            emailVerified: true,
            name,
            image: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        });
        await context.internalAdapter.createAccount({
          accountId: administratorID,
          providerId: "credential",
          userId: administratorID,
          password: await context.password.hash(password),
        });
      } else if (password !== developmentAdministratorPassword) {
        // A database first started with the development password must not keep it
        // once the installation is configured with a real one.
        const credential = existing.accounts.find((account) => account.providerId === "credential");
        if (
          credential?.password &&
          (await context.password.verify({
            hash: credential.password,
            password: developmentAdministratorPassword,
          }))
        )
          await context.internalAdapter.updatePassword(
            existing.user.id,
            await context.password.hash(password),
          );
      }
      const targetUserId = existing?.user.id ?? administratorID;
      await db
        .insert(accountAccess)
        .values({ userId: targetUserId, administratorSince: new Date() })
        .onConflictDoUpdate({
          target: accountAccess.userId,
          set: {
            administratorSince: expression`COALESCE(${accountAccess.administratorSince}, now())`,
          },
        });
      await notifyUserInboxInvalidation(db, targetUserId, {
        includeAuth: true,
        includeShared: true,
      });
    },

    async createManagedUser(input: { name: string; email: string; password: string }) {
      if (policy.provider || policy.emergencyOnly)
        throw new APIError("FORBIDDEN", {
          message: "Accounts are provisioned through company sign-in",
        });
      const context = await auth.$context;
      const password = await context.password.hash(input.password);
      return client
        .begin(async (sql) => {
          const id = crypto.randomUUID();
          const transaction = drizzleTransaction(sql);
          const users = await transaction
            .insert(authUser)
            .values({
              id,
              name: input.name,
              email: input.email.toLowerCase(),
              emailVerified: true,
            })
            .returning({ id: authUser.id, name: authUser.name, email: authUser.email });
          await transaction.insert(authAccount).values({
            id: crypto.randomUUID(),
            accountId: id,
            providerId: "credential",
            userId: id,
            password,
          });
          return users[0];
        })
        .catch(authWriteFailure);
    },

    /**
     * Self-service password rotation. Better Auth's own /change-password stays blocked; this is the
     * only path. Callers must already have passed the fresh-session write gate, which is checked
     * again here against the named session. Other sessions end; the current one stays.
     */
    async changePassword(
      userID: string,
      sessionID: string,
      input: { currentPassword: string; newPassword: string; confirmPassword: string },
    ) {
      const refusal = checkPasswordChange(input);
      if (refusal) throw new PasswordChangeError("refused", passwordChangeMessage(refusal));
      const [session] = await db
        .select({
          loginMethod: authSession.loginMethod,
          authenticatedAt: authSession.authenticatedAt,
          expiresAt: authSession.expiresAt,
        })
        .from(authSession)
        .where(and(eq(authSession.id, sessionID), eq(authSession.userId, userID)));
      if (!session || new Date(session.expiresAt).getTime() <= Date.now())
        throw new PasswordChangeError(
          "unavailable",
          "Sign in again before changing your password.",
        );
      if (Date.now() - new Date(session.authenticatedAt).getTime() > 5 * 60_000)
        throw new PasswordChangeError(
          "unavailable",
          "Sign in again before changing protected settings.",
        );
      const [credential] = await db
        .select({ id: authAccount.id, password: authAccount.password })
        .from(authAccount)
        .where(and(eq(authAccount.userId, userID), eq(authAccount.providerId, "credential")));
      if (
        !credential?.password ||
        (session.loginMethod !== "password" && session.loginMethod !== "emergency")
      )
        throw new PasswordChangeError(
          "refused",
          "This account signs in through company sign-in and has no Kabiro password.",
        );
      const context = await auth.$context;
      if (
        !(await context.password.verify({
          hash: credential.password,
          password: input.currentPassword,
        }))
      )
        throw new PasswordChangeError("wrong-password", "The current password is incorrect.");
      const hash = await context.password.hash(input.newPassword);
      await client
        .begin(async (sql) => {
          const transaction = drizzleTransaction(sql);
          await transaction
            .update(authAccount)
            .set({ password: hash, updatedAt: expression`now()` })
            .where(eq(authAccount.id, credential.id));
          await transaction
            .delete(authSession)
            .where(and(eq(authSession.userId, userID), ne(authSession.id, sessionID)));
        })
        .catch(authWriteFailure);
    },

    session: readSession,
  };
}
