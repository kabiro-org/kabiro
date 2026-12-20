import type { SSOOptions, SSOUserResolutionInput } from "@better-auth/sso";
import {
  APIError,
  type BetterAuthPlugin,
  type DBTransactionAdapter,
  getCurrentAdapter,
} from "better-auth";
import { addOAuthServerContext, createAuthMiddleware, getOAuthState } from "better-auth/api";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, isUniqueViolation } from "#db/client";
import { authExternalIdentity } from "#db/schema";

export type AuthDatabase = ReturnType<typeof createDatabase>;

const sessionPolicyFields = z.object({ loginMethod: z.string(), authenticatedAt: z.coerce.date() });

export {
  checkPasswordChange,
  PasswordChangeError,
  passwordChangeMessage,
  passwordPolicy,
} from "#domain/identity";
export const developmentAdministratorPassword = "kabiro-local-password";
export const emergencyAdministratorID = "01994a7d-0000-7000-8000-000000000001";

export type IdentityPolicy = {
  sessionDays: number;
  provider?: NonNullable<SSOOptions["defaultSSO"]>[number];
};
export type IdentityPolicyStatus = {
  readonly sessionDays: number;
  readonly companySignIn: boolean;
};

export function identityPolicyFromEnv(
  env: Record<string, string | undefined> = process.env,
): IdentityPolicy {
  const rawDays = env["KABIRO_SESSION_DAYS"]?.trim();
  const sessionDays = rawDays ? Number(rawDays) : 7;
  if (!Number.isInteger(sessionDays) || sessionDays < 1 || sessionDays > 30) {
    throw new Error("KABIRO_SESSION_DAYS must be an integer between 1 and 30");
  }
  const issuer = env["KABIRO_OIDC_ISSUER"]?.trim();
  const clientId = env["KABIRO_OIDC_CLIENT_ID"]?.trim();
  const clientSecret = env["KABIRO_OIDC_CLIENT_SECRET"]?.trim();
  const domain = env["KABIRO_OIDC_DOMAIN"]?.trim();
  if (!(issuer || clientId || clientSecret || domain)) return { sessionDays };
  if (!issuer || !clientId || !clientSecret || !domain) {
    throw new Error(
      "OIDC sign-in requires KABIRO_OIDC_ISSUER, KABIRO_OIDC_CLIENT_ID, KABIRO_OIDC_CLIENT_SECRET, and KABIRO_OIDC_DOMAIN",
    );
  }
  const base = issuer.replace(/\/$/, "");
  return {
    sessionDays,
    provider: {
      providerId: "company",
      domain,
      oidcConfig: {
        issuer: base,
        discoveryEndpoint: `${base}/.well-known/openid-configuration`,
        pkce: true,
        clientId,
        clientSecret,
        scopes: ["openid", "profile", "email"],
      },
    },
  };
}

export async function requireAccountAccess(database: DBTransactionAdapter, userId: string) {
  const access = await database.findOne<{
    id: string;
    disabledAt: Date | null;
  }>({ model: "user", where: [{ field: "id", value: userId }] });
  if (!access || access.disabledAt)
    throw new APIError("FORBIDDEN", {
      code: "ACCOUNT_DISABLED",
      message: "Account access is disabled",
    });
  return access;
}

const BLOCKED_SELF_SERVICE_PATHS = new Set([
  "/link-social",
  "/unlink-account",
  "/change-email",
  "/delete-user",
  "/set-password",
  "/change-password",
  "/sign-up/email",
  "/sign-in/social",
]);
const SSO_SESSION_MAX_AGE_MS = 24 * 60 * 60_000;

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object";
const returnedUserId = (v: unknown) =>
  isRecord(v) && isRecord(v["user"]) && typeof v["user"]["id"] === "string"
    ? v["user"]["id"]
    : null;

export function isSessionPolicyDisallowed(
  session: { readonly loginMethod: string; readonly authenticatedAt: Date },
  userId: string,
  policy: IdentityPolicy,
): boolean {
  if (policy.provider && session.loginMethod === "password" && userId !== emergencyAdministratorID)
    return true;
  return (
    session.loginMethod === "sso" &&
    Date.now() - session.authenticatedAt.getTime() > SSO_SESSION_MAX_AGE_MS
  );
}

export function identityPolicy(policy: IdentityPolicy): BetterAuthPlugin {
  if (!Number.isInteger(policy.sessionDays) || policy.sessionDays < 1 || policy.sessionDays > 30)
    throw new Error("Session duration must be between one and thirty days");
  return {
    id: "kabiro-identity-policy",
    schema: {
      user: {
        fields: {
          disabledAt: { type: "date", required: false, input: false, returned: false },
          administratorSince: { type: "date", required: false, input: false },
        },
      },
      externalIdentity: {
        modelName: "external_identity",
        fields: {
          userId: { type: "string", required: true },
          issuer: { type: "string", required: true },
          subject: { type: "string", required: true },
          createdAt: { type: "date", required: false },
        },
      },
    },
    hooks: {
      before: [
        {
          matcher: () => true,
          handler: createAuthMiddleware(async (ctx) => {
            if (
              (ctx.path.startsWith("/sso/") && !ctx.path.startsWith("/sso/callback/")) ||
              BLOCKED_SELF_SERVICE_PATHS.has(ctx.path)
            )
              throw new APIError("NOT_FOUND");
            if (ctx.path !== "/sign-in/sso") return;
            if (!policy.provider) throw new APIError("NOT_FOUND");
            await addOAuthServerContext({ kabiroNonce: crypto.randomUUID() });
            return {
              context: {
                body: {
                  callbackURL: new URL(ctx.context.options.baseURL as string).origin,
                  providerId: policy.provider.providerId,
                  providerType: "oidc",
                  additionalParams: { prompt: "login", max_age: "300" },
                },
              },
            };
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) => ctx.path === "/sign-in/sso",
          handler: createAuthMiddleware(async (ctx) => {
            const ret = ctx.context.returned;
            const nonce = (await getOAuthState())?.serverContext?.["kabiroNonce"];
            const returnedUrl = isRecord(ret) && typeof ret["url"] === "string" ? ret["url"] : null;
            if (!nonce || !returnedUrl) return;
            const url = new URL(returnedUrl);
            url.searchParams.set("nonce", String(nonce));
            return ctx.json({ url: url.toString(), redirect: true });
          }),
        },
        {
          matcher: (ctx) => ctx.path === "/get-session",
          handler: createAuthMiddleware(async (ctx) => {
            const ret = ctx.context.returned;
            if (isRecord(ret) && "session" in ret) {
              const parsed = sessionPolicyFields.safeParse(ret["session"]);
              if (
                parsed.success &&
                isSessionPolicyDisallowed(parsed.data, returnedUserId(ret) ?? "", policy)
              )
                return ctx.json(null);
            }
            const rawUser = ctx.context.session?.user as { disabledAt?: Date | null } | undefined;
            if (rawUser && "disabledAt" in rawUser) {
              return rawUser.disabledAt ? ctx.json(null) : undefined;
            }
            const userId = returnedUserId(ret);
            if (!userId) return;
            try {
              await requireAccountAccess(await getCurrentAdapter(ctx.context.adapter), userId);
            } catch {
              return ctx.json(null);
            }
          }),
        },
      ],
    },
  };
}

export async function resolveIdentity(
  input: SSOUserResolutionInput,
  database: DBTransactionAdapter,
  policy: IdentityPolicy,
  db: AuthDatabase["db"],
) {
  if (
    input.protocol !== "oidc" ||
    !policy.provider ||
    input.accountKey.issuer !== policy.provider.oidcConfig?.issuer ||
    input.providerId !== policy.provider.providerId
  )
    throw new APIError("FORBIDDEN", { code: "IDENTITY_NOT_ALLOWED" });
  const claims = input.verifiedIdTokenClaims;
  const nonce = (await getOAuthState())?.serverContext?.["kabiroNonce"];
  const authTime = claims["auth_time"];
  const nowSec = Date.now() / 1000;
  if (
    typeof nonce !== "string" ||
    claims["nonce"] !== nonce ||
    typeof authTime !== "number" ||
    !Number.isFinite(authTime) ||
    authTime > nowSec + 60 ||
    authTime < nowSec - 300
  )
    throw new APIError("FORBIDDEN", { code: "IDENTITY_REVALIDATION_REQUIRED" });

  const [previous] = await db
    .select({ userId: authExternalIdentity.userId })
    .from(authExternalIdentity)
    .where(
      and(
        eq(authExternalIdentity.issuer, input.accountKey.issuer),
        eq(authExternalIdentity.subject, input.accountKey.accountId),
      ),
    )
    .limit(1);
  if (previous) {
    await requireAccountAccess(database, previous.userId);
    return { action: "link", userId: previous.userId, profile: "preserve" } as const;
  }

  const email = input.providerUser.email.toLowerCase();
  const allowedDomains = policy.provider.domain.split(",").map((d) => d.trim().toLowerCase());
  if (!allowedDomains.includes(email.split("@").at(-1) ?? ""))
    throw new APIError("FORBIDDEN", { code: "IDENTITY_DOMAIN_NOT_ALLOWED" });
  if (await database.findOne({ model: "user", where: [{ field: "email", value: email }] }))
    throw new APIError("CONFLICT", {
      code: "IDENTITY_EMAIL_CONFLICT",
      message: "Ask a System Manager to resolve this account",
    });
  const userId = crypto.randomUUID();
  await database.create({
    model: "user",
    forceAllowId: true,
    data: {
      id: userId,
      email,
      name: input.providerUser.name || email,
      emailVerified: input.providerUser.emailVerified,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });
  try {
    await database.create({
      model: "external_identity",
      data: {
        userId,
        issuer: input.accountKey.issuer,
        subject: input.accountKey.accountId,
        createdAt: new Date(),
      },
    });
  } catch (cause) {
    if (isUniqueViolation(cause))
      throw new APIError("CONFLICT", { message: "External identity is already bound" });
    throw cause;
  }
  await requireAccountAccess(database, userId);
  return { action: "link", userId, profile: "preserve" } as const;
}
