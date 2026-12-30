import { sso } from "@better-auth/sso";
import { APIError, type DBAdapter, getCurrentAdapter } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { betterAuth } from "better-auth/minimal";
import { betterAuthSchema } from "#db/schema";
import {
  type AuthDatabase,
  developmentAdministratorPassword,
  emergencyAdministratorID,
  type IdentityPolicy,
  type IdentityPolicyStatus,
  identityPolicy,
  identityPolicyFromEnv,
  passwordPolicy,
  requireAccountAccess,
  resolveIdentity,
} from "./policy";
import { createSessionAccessHelpers } from "./session-access";
import { isDevelopmentOrigin, kabiroSigningSecret } from "./signing-secret";

function createBetterAuthInstance(params: {
  database: AuthDatabase;
  policy: IdentityPolicy;
  baseURL: string;
  secret: string;
  cookiePrefix: string;
}) {
  const { database, policy, baseURL, secret, cookiePrefix } = params;
  const stripProviderTokens = async <T extends Record<string, unknown>>(account: T) => ({
    data: { ...account, accessToken: null, refreshToken: null, idToken: null },
  });
  const secure = baseURL.startsWith("https://");

  return betterAuth({
    appName: "Kabiro",
    baseURL,
    basePath: "/api/auth",
    secret,
    trustedOrigins: [
      new URL(baseURL).origin,
      ...(policy.provider?.oidcConfig ? [new URL(policy.provider.oidcConfig.issuer).origin] : []),
    ],
    database: drizzleAdapter(database.db, {
      provider: "pg",
      schema: betterAuthSchema,
      schemaName: "auth",
      transaction: true,
    }),
    logger: { disabled: true },
    plugins: [
      identityPolicy(policy),
      ...(policy.provider
        ? [
            sso({
              defaultSSO: [policy.provider],
              resolveUser: (input, context) =>
                resolveIdentity(input, context.database, policy, database.db),
            }),
          ]
        : []),
    ],
    account: {
      storeStateStrategy: "database",
      accountLinking: { enabled: false, disableImplicitLinking: true },
    },
    databaseHooks: {
      account: { create: { before: stripProviderTokens }, update: { before: stripProviderTokens } },
      session: {
        create: {
          before: async (
            session: { userId: string },
            context: { path: string; context: { adapter: DBAdapter } } | null,
          ) => {
            if (!context) throw new APIError("FORBIDDEN");
            await requireAccountAccess(
              await getCurrentAdapter(context.context.adapter),
              session.userId,
            );
            const ssoLogin = context.path.startsWith("/sso/callback/");
            if (policy.provider && !ssoLogin && session.userId !== emergencyAdministratorID)
              throw new APIError("FORBIDDEN", { message: "Use company sign-in" });
            return {
              data: {
                authenticatedAt: new Date(),
                loginMethod: ssoLogin ? "sso" : policy.provider ? "emergency" : "password",
              },
            };
          },
        },
      },
    },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: passwordPolicy.minLength,
      maxPasswordLength: passwordPolicy.maxLength,
    },
    session: {
      expiresIn: 60 * 60 * 24 * policy.sessionDays,
      updateAge: 60 * 60 * 24,
      cookieCache: { enabled: false },
      additionalFields: {
        authenticatedAt: {
          type: "date",
          required: true,
          input: false,
          defaultValue: () => new Date(),
        },
        loginMethod: { type: "string", required: true, input: false, defaultValue: "password" },
      },
    },
    advanced: {
      useSecureCookies: secure,
      cookiePrefix,
      defaultCookieAttributes: { httpOnly: true, sameSite: "lax", secure, path: "/" },
      disableCSRFCheck: false,
      disableOriginCheck: false,
      ...(process.env["KABIRO_TRUSTED_PROXIES"]
        ? {
            ipAddress: {
              trustedProxies: process.env["KABIRO_TRUSTED_PROXIES"]
                .split(",")
                .map((v) => v.trim())
                .filter(Boolean),
            },
          }
        : {}),
      database: { generateId: () => crypto.randomUUID(), joins: false },
    },
  });
}

export type KabiroBetterAuth = ReturnType<typeof createBetterAuthInstance>;

export function createKabiroAuth(
  database: AuthDatabase,
  policy: IdentityPolicy = identityPolicyFromEnv(),
  options: {
    cookiePrefix?: string;
    onSessionsInvalidated?: (userId?: string) => void | Promise<void>;
  } = {},
) {
  const { KABIRO_ADMIN_EMAIL, KABIRO_ADMIN_PASSWORD, KABIRO_BASE_URL, KABIRO_AUTH_COOKIE_PREFIX } =
    process.env;
  const baseURL = KABIRO_BASE_URL ?? "http://127.0.0.1:3000";
  const secret = kabiroSigningSecret();
  const development = isDevelopmentOrigin(baseURL);
  if (!development && new URL(baseURL).protocol !== "https:")
    throw new Error("Non-development installations require an HTTPS Kabiro URL");
  if (
    !development &&
    (!KABIRO_ADMIN_PASSWORD || KABIRO_ADMIN_PASSWORD === developmentAdministratorPassword)
  )
    throw new Error(
      "Non-development installations require a unique signing secret and emergency administrator password",
    );

  const auth = createBetterAuthInstance({
    database,
    policy,
    baseURL,
    secret,
    cookiePrefix: options.cookiePrefix ?? KABIRO_AUTH_COOKIE_PREFIX ?? "kabiro",
  });
  const sessionAccess = createSessionAccessHelpers({
    database,
    auth,
    policy,
    adminEmail: KABIRO_ADMIN_EMAIL,
    adminPassword: KABIRO_ADMIN_PASSWORD,
  });
  const policyStatus: IdentityPolicyStatus = {
    sessionDays: policy.sessionDays,
    companySignIn: Boolean(policy.provider),
  };
  return {
    auth,
    policy: policyStatus,
    async handler(request: Request) {
      const pathname = new URL(request.url).pathname;
      const isSessionInvalidation =
        request.method === "POST" &&
        (pathname === "/api/auth/sign-out" ||
          pathname === "/api/auth/revoke-session" ||
          pathname === "/api/auth/revoke-sessions" ||
          pathname === "/api/auth/revoke-other-sessions");
      const actorUserId = isSessionInvalidation
        ? (await sessionAccess.session(request).catch(() => null))?.user.id
        : undefined;
      const response = await auth.handler(request);
      if (isSessionInvalidation && response.status >= 200 && response.status < 300 && actorUserId) {
        try {
          await options.onSessionsInvalidated?.(actorUserId);
        } catch {
          // Listener failure must not break auth response.
        }
      }
      return response;
    },
    ...sessionAccess,
  };
}

export type KabiroAuth = ReturnType<typeof createKabiroAuth>;
