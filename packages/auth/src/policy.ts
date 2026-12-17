import { AsyncLocalStorage } from "node:async_hooks";
import {
  acquireActiveSCIMUserLink,
  type SCIMIdentityResolutionContext,
  type SCIMIdentityResolutionInput,
  scim,
} from "@better-auth/scim";
import type { SSOOptions, SSOUserResolutionInput } from "@better-auth/sso";
import {
  APIError,
  type BetterAuthPlugin,
  type DBTransactionAdapter,
  getCurrentAdapter,
} from "better-auth";
import { addOAuthServerContext, createAuthMiddleware, getOAuthState } from "better-auth/api";
import { z } from "zod";
import type { ExternalIdentityStore } from "./adapter-bridge";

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
  directory?: { token: string; subjectClaim: string };
  emergencyOnly?: boolean;
};
export type IdentityPolicyStatus = {
  readonly sessionDays: number;
  readonly companySignIn: boolean;
  readonly emergencyOnly: boolean;
};

export async function requireAccountAccess(database: DBTransactionAdapter, userId: string) {
  const access = await database.findOne<{
    id: string;
    disabledAt: Date | null;
    directoryDisabledAt: Date | null;
  }>({ model: "user", where: [{ field: "id", value: userId }] });
  if (!access || access.disabledAt || access.directoryDisabledAt)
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
export const deferSessionAccessCheck = new AsyncLocalStorage<boolean>();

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
  if (session.loginMethod === "identity-test") return true;
  if (policy.emergencyOnly && userId !== emergencyAdministratorID) return true;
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
          directoryDisabledAt: { type: "date", required: false, input: false, returned: false },
          externalIdentities: { type: "json", required: false, input: false, returned: false },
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
                  ...(typeof ctx.body?.oauth_query === "string"
                    ? { oauth_query: ctx.body.oauth_query }
                    : {}),
                },
              },
            };
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) => ctx.path === "/sign-in/sso" || ctx.path === "/get-session",
          handler: createAuthMiddleware(async (ctx) => {
            const ret = ctx.context.returned;
            if (ctx.path === "/sign-in/sso") {
              const nonce = (await getOAuthState())?.serverContext?.["kabiroNonce"];
              const returnedUrl =
                isRecord(ret) && typeof ret["url"] === "string" ? ret["url"] : null;
              if (!nonce || !returnedUrl) return;
              const url = new URL(returnedUrl);
              url.searchParams.set("nonce", String(nonce));
              return ctx.json({ url: url.toString(), redirect: true });
            }
            if (isRecord(ret) && "session" in ret) {
              const parsed = sessionPolicyFields.safeParse(ret["session"]);
              if (
                parsed.success &&
                isSessionPolicyDisallowed(parsed.data, returnedUserId(ret) ?? "", policy)
              )
                return ctx.json(null);
            }
            if (deferSessionAccessCheck.getStore()) return;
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
  externalIdentities: ExternalIdentityStore,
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

  const previous = await externalIdentities.findExternalIdentity({
    issuer: input.accountKey.issuer,
    subject: input.accountKey.accountId,
  });
  let provisionedUserId: string | undefined;
  if (policy.directory) {
    const externalId = claims[policy.directory.subjectClaim];
    if (typeof externalId !== "string" || !externalId)
      throw new APIError("FORBIDDEN", { code: "DIRECTORY_IDENTITY_REQUIRED" });
    const link = await acquireActiveSCIMUserLink(
      { connectionId: "company", externalId },
      { database },
    );
    if (
      !link ||
      (previous && (previous.userId !== link.userId || previous.directorySubject !== externalId))
    )
      throw new APIError("FORBIDDEN", { code: "DIRECTORY_ACCESS_DISABLED" });
    provisionedUserId = link.userId;
  }

  if (previous) {
    await requireAccountAccess(database, previous.userId);
    return { action: "link", userId: previous.userId, profile: "preserve" } as const;
  }
  if (provisionedUserId) {
    await requireAccountAccess(database, provisionedUserId);
    const directorySubject = claims[policy.directory?.subjectClaim ?? ""];
    await externalIdentities.createExternalIdentity(database, {
      issuer: input.accountKey.issuer,
      subject: input.accountKey.accountId,
      userId: provisionedUserId,
      directorySubject: typeof directorySubject === "string" ? directorySubject : null,
    });
    return { action: "link", userId: provisionedUserId, profile: "preserve" } as const;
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
  await externalIdentities.createExternalIdentity(database, {
    issuer: input.accountKey.issuer,
    subject: input.accountKey.accountId,
    userId,
    directorySubject: null,
  });
  await requireAccountAccess(database, userId);
  return { action: "link", userId, profile: "preserve" } as const;
}

export function directoryProvisioning(
  policy: IdentityPolicy,
  callbacks: {
    findExternalIdentity: ExternalIdentityStore["findExternalIdentity"];
    reconcileAccess: (
      userId: string,
      active: boolean,
      database: DBTransactionAdapter,
    ) => Promise<void>;
  },
): BetterAuthPlugin[] {
  if (!policy.directory) return [];
  if (!policy.provider) throw new Error("Directory provisioning requires company sign-in");
  const issuer = policy.provider.oidcConfig?.issuer ?? "";
  const native = scim({
    connections: [
      {
        id: "company",
        credentials: [{ type: "bearer", id: "company-directory", token: policy.directory.token }],
      },
    ],
    identity: {
      async resolveUser(
        input: SCIMIdentityResolutionInput,
        _context: SCIMIdentityResolutionContext,
      ) {
        if (!input.resource.externalId)
          throw new APIError("BAD_REQUEST", {
            message: "A stable directory externalId is required",
          });
        const bound = await callbacks.findExternalIdentity({
          issuer,
          directorySubject: input.resource.externalId,
        });
        return bound
          ? { action: "link", userId: bound.userId, profile: "preserve" }
          : { action: "create" };
      },
      reconcileUser: (input, context) =>
        callbacks.reconcileAccess(input.userId, input.active, context.database),
    },
  });
  const {
    scimManagedConnection: _c,
    scimManagedCredential: _cr,
    scimManagedConnectionEvent: _e,
    ...schema
  } = native.schema;
  return [{ ...native, schema }];
}
