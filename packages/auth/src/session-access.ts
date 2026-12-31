import { createHash, randomBytes } from "node:crypto";
import { APIError } from "better-auth";
import {
  and,
  DrizzleQueryError,
  desc,
  eq,
  sql as expression,
  gt,
  isNull,
  lt,
  ne,
  or,
} from "drizzle-orm";
import { notifyUserInboxInvalidation } from "#db/invalidation";
import { authAccount, authSession, authUser, personalAccessToken } from "#db/schema";
import {
  type AuthDatabase,
  checkPasswordChange,
  developmentAdministratorPassword,
  effectiveSessionExpiryMs,
  emergencyAdministratorID,
  type IdentityPolicy,
  PasswordChangeError,
  passwordChangeMessage,
} from "./policy";
import type { KabiroBetterAuth } from "./server";

type SessionPolicyInput = { readonly companySignIn?: boolean; readonly provider?: unknown };

const PAT_PREFIX = "kabiro_pat_";
const ALLOWED_SCOPES = new Set(["kabiro:read", "kabiro:work"]);
const PASSWORD_VERIFY_WINDOW_MS = 15 * 60_000;
const PASSWORD_VERIFY_MAX_FAILURES = 5;
const PASSWORD_VERIFY_COOLDOWN_MS = [60_000, 300_000, 900_000] as const;
const PASSWORD_VERIFY_MAX_CONCURRENT = 8;
const PASSWORD_VERIFY_MAX_ENTRIES = 10_000;

type PasswordAttemptBucket = { failures: number; windowStartedAt: number; lockedUntil: number };

function createPasswordChangeThrottle() {
  const buckets = new Map<string, PasswordAttemptBucket>();
  let activeVerifies = 0;

  const prune = (now: number) => {
    if (buckets.size < PASSWORD_VERIFY_MAX_ENTRIES) return;
    for (const [key, b] of buckets) {
      if (now - b.windowStartedAt > PASSWORD_VERIFY_WINDOW_MS && b.lockedUntil <= now)
        buckets.delete(key);
    }
    if (buckets.size >= PASSWORD_VERIFY_MAX_ENTRIES) {
      const oldest = buckets.keys().next().value;
      if (oldest) buckets.delete(oldest);
    }
  };

  const keysFor = (userID: string, sessionID: string) => [`u:${userID}`, `s:${sessionID}`];

  return {
    tryAcquire(userID: string, sessionID: string, now = Date.now()) {
      for (const key of keysFor(userID, sessionID)) {
        const bucket = buckets.get(key);
        if (bucket && bucket.lockedUntil > now) {
          throw new PasswordChangeError(
            "locked",
            "Too many incorrect password attempts. Try again later.",
          );
        }
      }
      if (activeVerifies >= PASSWORD_VERIFY_MAX_CONCURRENT) {
        throw new PasswordChangeError(
          "locked",
          "Too many password verification requests in progress. Try again shortly.",
        );
      }
      activeVerifies += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        activeVerifies = Math.max(0, activeVerifies - 1);
      };
    },
    recordFailure(userID: string, sessionID: string, now = Date.now()) {
      prune(now);
      for (const key of keysFor(userID, sessionID)) {
        const existing = buckets.get(key);
        const reset = !existing || now - existing.windowStartedAt > PASSWORD_VERIFY_WINDOW_MS;
        const failures = reset ? 1 : existing.failures + 1;
        const windowStartedAt = reset ? now : existing.windowStartedAt;
        const cooldown =
          PASSWORD_VERIFY_COOLDOWN_MS[
            Math.min(
              failures - PASSWORD_VERIFY_MAX_FAILURES,
              PASSWORD_VERIFY_COOLDOWN_MS.length - 1,
            )
          ] ?? PASSWORD_VERIFY_COOLDOWN_MS[2];
        const lockedUntil = failures >= PASSWORD_VERIFY_MAX_FAILURES ? now + cooldown : 0;
        buckets.set(key, { failures, windowStartedAt, lockedUntil });
      }
    },
    recordSuccess(userID: string, sessionID: string) {
      for (const key of keysFor(userID, sessionID)) buckets.delete(key);
    },
  };
}

export type PersonalAccessTokenSummary = {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
};

export const hashPersonalAccessToken = (raw: string) =>
  createHash("sha256").update(raw).digest("hex");

export function extractBearerToken(request: Request): string | null {
  const token = /^Bearer\s+(\S+)$/i.exec((request.headers.get("authorization") ?? "").trim())?.[1];
  return token?.startsWith(PAT_PREFIX) ? token : null;
}

const toTokenSummary = (row: {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
}): PersonalAccessTokenSummary => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
  lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  expiresAt: row.expiresAt?.toISOString() ?? null,
});

export async function findActivePolicySession(
  db: AuthDatabase["db"],
  input: {
    userId: string;
    sessionId?: string;
    policy?: SessionPolicyInput | undefined;
    requireAccountActive?: boolean;
  },
): Promise<{ id: string; expiresAtMs: number } | null> {
  const restricted =
    Boolean(input.policy?.companySignIn || input.policy?.provider) &&
    input.userId !== emergencyAdministratorID;
  const baseWhere = and(
    ...(input.sessionId !== undefined ? [eq(authSession.id, input.sessionId)] : []),
    eq(authSession.userId, input.userId),
    gt(authSession.expiresAt, expression`now()`),
    ...(restricted ? [ne(authSession.loginMethod, "password")] : []),
    or(
      ne(authSession.loginMethod, "sso"),
      gt(authSession.authenticatedAt, expression`now()-interval '24 hours'`),
    ),
  );
  const cols = {
    id: authSession.id,
    expiresAt: authSession.expiresAt,
    loginMethod: authSession.loginMethod,
    authenticatedAt: authSession.authenticatedAt,
  };
  const limit = input.sessionId !== undefined ? 1 : 20;
  const rows = input.requireAccountActive
    ? await db
        .select(cols)
        .from(authSession)
        .innerJoin(authUser, eq(authUser.id, authSession.userId))
        .where(and(baseWhere, isNull(authUser.disabledAt)))
        .orderBy(desc(authSession.expiresAt))
        .limit(limit)
    : await db
        .select(cols)
        .from(authSession)
        .where(baseWhere)
        .orderBy(desc(authSession.expiresAt))
        .limit(limit);
  const nowMs = Date.now();
  let best: { id: string; expiresAtMs: number } | null = null;
  for (const row of rows) {
    const expiresAtMs = effectiveSessionExpiryMs(row);
    if (expiresAtMs <= nowMs) continue;
    if (!best || expiresAtMs > best.expiresAtMs) best = { id: row.id, expiresAtMs };
  }
  return best;
}

const authWriteFailure = (cause: unknown): never => {
  if (cause instanceof DrizzleQueryError && cause.cause) throw cause.cause;
  throw cause;
};

export function createSessionAccessHelpers(deps: {
  database: AuthDatabase;
  auth: KabiroBetterAuth;
  policy: IdentityPolicy;
  adminEmail: string | undefined;
  adminPassword: string | undefined;
}) {
  const { auth, policy, adminEmail, adminPassword } = deps;
  const { db } = deps.database;
  const passwordThrottle = createPasswordChangeThrottle();

  return {
    async session(request: Request) {
      const resolved = await auth.api.getSession({ headers: request.headers });
      if (!resolved) return null;
      return {
        ...resolved,
        systemManager: Boolean(
          (resolved.user as { administratorSince?: Date | null }).administratorSince,
        ),
        expiresAtMs: effectiveSessionExpiryMs(
          resolved.session as {
            expiresAt: Date | string;
            loginMethod?: string | null;
            authenticatedAt?: Date | string | null;
          },
        ),
      };
    },
    async bootstrap() {
      const email = (adminEmail ?? "admin@kabiro.local").toLowerCase();
      const name = "Local administrator";
      const password = adminPassword ?? developmentAdministratorPassword;
      const context = await auth.$context;
      const existing = await context.internalAdapter.findUserByEmail(email, {
        includeAccounts: true,
      });
      if (existing && existing.user.id !== emergencyAdministratorID)
        throw new Error("The emergency administrator email belongs to another identity");
      if (!existing) {
        const now = new Date();
        await context.adapter.create({
          model: "user",
          forceAllowId: true,
          data: {
            id: emergencyAdministratorID,
            email,
            emailVerified: true,
            name,
            image: null,
            createdAt: now,
            updatedAt: now,
          },
        });
        await context.internalAdapter.createAccount({
          accountId: emergencyAdministratorID,
          providerId: "credential",
          userId: emergencyAdministratorID,
          password: await context.password.hash(password),
        });
      } else if (password !== developmentAdministratorPassword) {
        const cred = existing.accounts.find((a) => a.providerId === "credential");
        if (
          cred?.password &&
          (await context.password.verify({
            hash: cred.password,
            password: developmentAdministratorPassword,
          }))
        )
          await context.internalAdapter.updatePassword(
            existing.user.id,
            await context.password.hash(password),
          );
      }
      const targetUserId = existing?.user.id ?? emergencyAdministratorID;
      await db
        .update(authUser)
        .set({ administratorSince: expression`COALESCE(${authUser.administratorSince}, now())` })
        .where(eq(authUser.id, targetUserId));
      await notifyUserInboxInvalidation(db, targetUserId, {
        includeAuth: true,
        includeShared: true,
      });
    },
    async createManagedUser(input: { name: string; email: string; password: string }) {
      if (policy.provider)
        throw new APIError("FORBIDDEN", {
          message: "Accounts are provisioned through company sign-in",
        });
      const password = await (await auth.$context).password.hash(input.password);
      return db
        .transaction(async (tx) => {
          const id = crypto.randomUUID();
          const [user] = await tx
            .insert(authUser)
            .values({ id, name: input.name, email: input.email.toLowerCase(), emailVerified: true })
            .returning({ id: authUser.id, name: authUser.name, email: authUser.email });
          await tx.insert(authAccount).values({
            id: crypto.randomUUID(),
            accountId: id,
            providerId: "credential",
            userId: id,
            password,
          });
          return user;
        })
        .catch(authWriteFailure);
    },
    async changePassword(
      userID: string,
      sessionID: string,
      input: { currentPassword: string; newPassword: string; confirmPassword: string },
    ) {
      const refusal = checkPasswordChange(input);
      if (refusal) throw new PasswordChangeError("refused", passwordChangeMessage(refusal));
      const [session] = await db
        .select({ loginMethod: authSession.loginMethod, expiresAt: authSession.expiresAt })
        .from(authSession)
        .where(and(eq(authSession.id, sessionID), eq(authSession.userId, userID)));
      if (!session || new Date(session.expiresAt).getTime() <= Date.now())
        throw new PasswordChangeError(
          "unavailable",
          "Sign in again before changing your password.",
        );
      const [cred] = await db
        .select({ id: authAccount.id, password: authAccount.password })
        .from(authAccount)
        .where(and(eq(authAccount.userId, userID), eq(authAccount.providerId, "credential")));
      if (
        !cred?.password ||
        (session.loginMethod !== "password" && session.loginMethod !== "emergency")
      )
        throw new PasswordChangeError(
          "refused",
          "This account signs in through company sign-in and has no Kabiro password.",
        );
      const context = await auth.$context;
      const release = passwordThrottle.tryAcquire(userID, sessionID);
      let verified = false;
      try {
        verified = await context.password.verify({
          hash: cred.password as string,
          password: input.currentPassword,
        });
      } finally {
        release();
      }
      if (!verified) {
        passwordThrottle.recordFailure(userID, sessionID);
        throw new PasswordChangeError("wrong-password", "The current password is incorrect.");
      }
      passwordThrottle.recordSuccess(userID, sessionID);
      const hash = await context.password.hash(input.newPassword);
      await db
        .transaction(async (tx) => {
          await tx
            .update(authAccount)
            .set({ password: hash, updatedAt: expression`now()` })
            .where(eq(authAccount.id, cred.id));
          await tx
            .delete(authSession)
            .where(and(eq(authSession.userId, userID), ne(authSession.id, sessionID)));
        })
        .catch(authWriteFailure);
    },
    async createPersonalAccessToken(input: {
      userId: string;
      name: string;
      scopes?: readonly string[] | undefined;
      expiresInDays?: number | undefined;
    }): Promise<PersonalAccessTokenSummary & { token: string }> {
      const scopes = (input.scopes?.length ? input.scopes : ["kabiro:read", "kabiro:work"]).filter(
        (s) => ALLOWED_SCOPES.has(s),
      );
      if (!scopes.includes("kabiro:read")) scopes.unshift("kabiro:read");
      const raw = `${PAT_PREFIX}${randomBytes(24).toString("hex")}`;
      const [row] = await db
        .insert(personalAccessToken)
        .values({
          id: crypto.randomUUID(),
          userId: input.userId,
          name: input.name.trim().slice(0, 120) || "MCP access token",
          prefix: raw.slice(0, PAT_PREFIX.length + 8),
          tokenHash: hashPersonalAccessToken(raw),
          scopes,
          expiresAt:
            input.expiresInDays && input.expiresInDays > 0
              ? new Date(Date.now() + input.expiresInDays * 86_400_000)
              : null,
        })
        .returning();
      if (!row) throw new Error("Personal access token was not persisted");
      return { ...toTokenSummary(row), token: raw };
    },
    async listPersonalAccessTokens(userId: string): Promise<PersonalAccessTokenSummary[]> {
      const rows = await db
        .select({
          id: personalAccessToken.id,
          name: personalAccessToken.name,
          prefix: personalAccessToken.prefix,
          scopes: personalAccessToken.scopes,
          createdAt: personalAccessToken.createdAt,
          lastUsedAt: personalAccessToken.lastUsedAt,
          expiresAt: personalAccessToken.expiresAt,
        })
        .from(personalAccessToken)
        .where(eq(personalAccessToken.userId, userId))
        .orderBy(desc(personalAccessToken.createdAt));
      return rows.map(toTokenSummary);
    },
    async revokePersonalAccessToken(userId: string, tokenId: string): Promise<boolean> {
      const [revoked] = await db
        .delete(personalAccessToken)
        .where(and(eq(personalAccessToken.id, tokenId), eq(personalAccessToken.userId, userId)))
        .returning({ id: personalAccessToken.id });
      return Boolean(revoked);
    },
    async mcpSession(request: Request): Promise<{ userID: string; scopes: string[] }> {
      const raw = extractBearerToken(request);
      if (!raw) throw new Error("Missing Kabiro personal access token");
      const now = new Date();
      const [row] = await db
        .select({
          id: personalAccessToken.id,
          userId: personalAccessToken.userId,
          scopes: personalAccessToken.scopes,
          disabledAt: authUser.disabledAt,
        })
        .from(personalAccessToken)
        .innerJoin(authUser, eq(authUser.id, personalAccessToken.userId))
        .where(
          and(
            eq(personalAccessToken.tokenHash, hashPersonalAccessToken(raw)),
            or(isNull(personalAccessToken.expiresAt), gt(personalAccessToken.expiresAt, now)),
          ),
        )
        .limit(1);
      if (!row || row.disabledAt) throw new Error("Invalid or revoked Kabiro access token");
      if (
        policy.provider &&
        row.userId !== emergencyAdministratorID &&
        !(await findActivePolicySession(db, { userId: row.userId, policy }))
      )
        throw new Error("Active company sign-in session required for MCP access");
      void db
        .update(personalAccessToken)
        .set({ lastUsedAt: now })
        .where(
          and(
            eq(personalAccessToken.id, row.id),
            or(
              isNull(personalAccessToken.lastUsedAt),
              lt(personalAccessToken.lastUsedAt, new Date(now.getTime() - 5 * 60_000)),
            ),
          ),
        )
        .catch(() => {});
      return { userID: row.userId, scopes: row.scopes };
    },
  };
}
