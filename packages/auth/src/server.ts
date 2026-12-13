import { sso } from "@better-auth/sso";
import { APIError, betterAuth, type DBAdapter, getCurrentAdapter } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { accountAccess, betterAuthSchema } from "#db/schema";
import {
  type AuthDatabase,
  createExternalIdentityStore,
  reconcileDirectoryAccess,
  recordIdentitySetupTest,
} from "./adapter-bridge";
import { forgeBackchannelOrigin, kabiroForgeIssuer, requireLocalForgeIssuer } from "./forge-issuer";
import { createOidcMcpHelpers } from "./oidc-mcp";
import {
  developmentAdministratorPassword,
  directoryProvisioning,
  emergencyAdministratorID,
  type IdentityPolicy,
  type IdentityPolicyStatus,
  identityPolicy,
  passwordPolicy,
  requireAccountAccess,
  resolveIdentity,
} from "./policy";
import { createSessionAccessHelpers } from "./session-access";
import { kabiroSigningSecret } from "./signing-secret";

function createAuthDatabaseHooks(
  policy: IdentityPolicy,
  recordIdentitySetupTest: (setupCommandID: string, userId: string) => Promise<void>,
) {
  const stripProviderTokens = async <T extends Record<string, unknown>>(account: T) => ({
    data: { ...account, accessToken: null, refreshToken: null, idToken: null },
  });
  return {
    account: {
      create: { before: stripProviderTokens },
      update: { before: stripProviderTokens },
    },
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
          if (
            (policy.provider || policy.emergencyOnly) &&
            !ssoLogin &&
            session.userId !== emergencyAdministratorID
          )
            throw new APIError("FORBIDDEN", { message: "Use company sign-in" });
          if (ssoLogin && policy.setupCommandID) {
            await recordIdentitySetupTest(policy.setupCommandID, session.userId);
          }
          return {
            data: {
              authenticatedAt: new Date(),
              loginMethod: policy.setupCommandID
                ? "identity-test"
                : ssoLogin
                  ? "sso"
                  : policy.provider
                    ? "emergency"
                    : "password",
            },
          };
        },
      },
    },
  };
}

function createBetterAuthInstance(params: {
  database: AuthDatabase;
  policy: IdentityPolicy;
  baseURL: string;
  secret: string;
  cookiePrefix: string;
}) {
  const { database, policy, baseURL, secret, cookiePrefix } = params;
  const externalIdentities = createExternalIdentityStore(database.db);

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
      schema: { ...betterAuthSchema, accountAccess },
      schemaName: "auth",
      transaction: true,
    }),
    logger: { disabled: true },
    plugins: [
      identityPolicy(policy),
      ...kabiroForgeIssuer(database, secret, baseURL, policy),
      ...directoryProvisioning(policy, {
        findExternalIdentity: externalIdentities.findExternalIdentity,
        reconcileAccess: (userId, active, txAdapter) =>
          reconcileDirectoryAccess(database.db, userId, active, txAdapter),
      }),
      ...(policy.provider
        ? [
            sso({
              defaultSSO: [policy.provider],
              resolveUser: (input, context) =>
                resolveIdentity(input, context.database, policy, externalIdentities),
            }),
          ]
        : []),
    ],
    account: {
      storeStateStrategy: "database",
      accountLinking: { enabled: false, disableImplicitLinking: true },
    },
    databaseHooks: createAuthDatabaseHooks(policy, (setupCommandID, userId) =>
      recordIdentitySetupTest(database.db, setupCommandID, userId),
    ),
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
      useSecureCookies: baseURL.startsWith("https://"),
      cookiePrefix,
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: "lax",
        secure: baseURL.startsWith("https://"),
        path: "/",
      },
      disableCSRFCheck: false,
      disableOriginCheck: false,
      database: { generateId: () => crypto.randomUUID(), joins: false },
    },
  });
}

export type KabiroBetterAuth = ReturnType<typeof createBetterAuthInstance>;

export function createKabiroAuth(
  database: AuthDatabase,
  policy: IdentityPolicy = { sessionDays: 7 },
  options: { cookiePrefix?: string } = {},
) {
  const {
    KABIRO_ADMIN_EMAIL,
    KABIRO_ADMIN_NAME,
    KABIRO_ADMIN_PASSWORD,
    KABIRO_BASE_URL,
    KABIRO_AUTH_COOKIE_PREFIX,
  } = process.env;
  const baseURL = KABIRO_BASE_URL ?? "http://127.0.0.1:3000";
  const secret = kabiroSigningSecret();
  const development =
    process.env["NODE_ENV"] !== "production" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(new URL(baseURL).hostname);
  const internalIssuer = requireLocalForgeIssuer(
    baseURL,
    process.env["KABIRO_FORGE_ISSUER_URL"],
    development,
  );
  const backchannel = forgeBackchannelOrigin(process.env["KABIRO_AUTH_BACKCHANNEL_URL"]);
  if (backchannel && internalIssuer)
    throw new Error("A Kubernetes Forge backchannel cannot rename the retained issuer");
  if (!development && new URL(baseURL).protocol !== "https:")
    throw new Error("Non-development installations require an HTTPS Kabiro URL");
  if (
    (process.env["NODE_ENV"] === "production" ||
      !["localhost", "127.0.0.1", "[::1]"].includes(new URL(baseURL).hostname)) &&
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
    adminName: KABIRO_ADMIN_NAME,
    adminPassword: KABIRO_ADMIN_PASSWORD,
  });
  const oidcMcp = createOidcMcpHelpers({
    database,
    auth,
    policy,
    baseURL,
    secret,
    internalIssuer,
    backchannel,
    getSession: sessionAccess.session,
    requireFresh: sessionAccess.requireFresh,
  });

  const policyStatus: IdentityPolicyStatus = {
    sessionDays: policy.sessionDays,
    companySignIn: Boolean(policy.provider || policy.emergencyOnly),
    emergencyOnly: Boolean(policy.emergencyOnly),
  };

  return {
    auth,
    policy: policyStatus,
    ...oidcMcp,
    ...sessionAccess,
  };
}
