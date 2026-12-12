import { createHmac } from "node:crypto";
import { oauthProvider } from "@better-auth/oauth-provider";
import { APIError, type BetterAuthPlugin } from "better-auth";
import { addOAuthServerContext, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { kabiroMCPRegistration, kabiroMCPResource, kabiroMCPScopes } from "./mcp-registration";
import { emergencyAdministratorID, type IdentityPolicy, isSessionPolicyDisallowed } from "./policy";

export const forgeClientID = "kabiro-forgejo";
const issuerSession = z.object({
  loginMethod: z.enum(["password", "sso", "emergency", "identity-test"]),
  authenticatedAt: z.coerce.date(),
});
export function forgeClientSecret(signingKey: string) {
  return createHmac("sha256", signingKey)
    .update("kabiro-forgejo-oidc-client-v1")
    .digest("base64url");
}

export function kabiroForgeIssuer(
  database: ReturnType<typeof createDatabase>,
  signingKey: string,
  baseURL: string,
  policy: IdentityPolicy,
) {
  async function developer(userID: string) {
    const [allowed] = await database.client`
      SELECT access.user_id FROM kabiro.account_access access
      WHERE access.user_id=${userID} AND disabled_at IS NULL AND directory_disabled_at IS NULL
        AND (access.administrator_since IS NOT NULL
          OR EXISTS(SELECT 1 FROM kabiro.project_membership WHERE user_id=${userID} AND role='developer'))`;
    if (!allowed) throw new APIError("FORBIDDEN", { message: "Developer access required" });
  }
  const boundary: BetterAuthPlugin = {
    id: "kabiro-forge-identity",
    hooks: {
      before: [
        {
          matcher: (context) =>
            Boolean(context.path?.startsWith("/oauth2/")) ||
            Boolean(context.path?.startsWith("/admin/oauth2/")) ||
            context.path === "/mcp/register" ||
            context.path === "/token",
          handler: createAuthMiddleware(async (context) => {
            if (policy.setupCommandID || policy.emergencyOnly) throw new APIError("NOT_FOUND");
            if (context.path === "/token") throw new APIError("NOT_FOUND");
            if (context.path.startsWith("/admin/oauth2/")) {
              // Native client creation is server-only. No client-administration product API.
              if (context.request) throw new APIError("NOT_FOUND");
              return;
            }
            if (
              [
                "/oauth2/create-client",
                "/oauth2/register",
                "/oauth2/update-client",
                "/oauth2/delete-client",
                "/oauth2/rotate-client-secret",
              ].includes(context.path)
            )
              throw new APIError("NOT_FOUND");
            if (context.path === "/oauth2/authorize") {
              const session = await getSessionFromCtx(context);
              if (!session) return;
              const fields = issuerSession.parse(session.session);
              if (isSessionPolicyDisallowed(fields, session.user.id, policy))
                throw new APIError("UNAUTHORIZED", {
                  message: "Company sign-in must be revalidated",
                });
              await developer(session.user.id);
            }
          }),
        },
      ],
    },
  };
  const native = oauthProvider({
    loginPage: "/",
    consentPage: "/",
    scopes: ["openid", "profile", "email", ...kabiroMCPScopes],
    advertisedMetadata: { scopes_supported: ["openid", "profile", "email"] },
    grantTypes: ["authorization_code", "refresh_token"],
    resources: [
      {
        identifier: kabiroMCPResource(baseURL),
        allowedScopes: [...kabiroMCPScopes],
        accessTokenTtl: 300,
      },
    ],
    accessTokenExpiresIn: 300,
    idTokenExpiresIn: 300,
    allowDynamicClientRegistration: false,
    generateClientId: () => forgeClientID,
    generateClientSecret: () => forgeClientSecret(signingKey),
    clientPrivileges: async ({ user, session, action }) => {
      if (
        !user ||
        !session ||
        action !== "create" ||
        Date.now() - issuerSession.parse(session).authenticatedAt.getTime() > 300_000
      )
        return false;
      const [manager] =
        await database.client`SELECT user_id FROM kabiro.account_access WHERE user_id=${user.id} AND administrator_since IS NOT NULL`;
      return Boolean(manager);
    },
    customIdTokenClaims: async ({ user }) => {
      await developer(user.id);
      return { preferred_username: `kabiro-${user.id.replaceAll("-", "")}` };
    },
    customUserInfoClaims: async ({ user }) => {
      await developer(user.id);
      return { preferred_username: `kabiro-${user.id.replaceAll("-", "")}` };
    },
    customAccessTokenClaims: async ({ user, scopes }) => {
      if (scopes.some((scope) => kabiroMCPScopes.some((allowed) => allowed === scope))) {
        if (!user) throw new APIError("FORBIDDEN", { message: "User authentication is required" });
        await developer(user.id);
        if (policy.emergencyOnly)
          throw new APIError("UNAUTHORIZED", {
            message: "Company sign-in must be revalidated",
          });
        const [activeSession] = await database.client`
          SELECT id FROM auth.session
          WHERE user_id=${user.id}
            AND expires_at>now()
            AND login_method<>'identity-test'
            AND (${!policy.provider} OR login_method<>'password' OR user_id=${emergencyAdministratorID})
            AND (login_method<>'sso' OR authenticated_at>now()-interval '24 hours')
          LIMIT 1`;
        if (!activeSession)
          throw new APIError("UNAUTHORIZED", {
            message: "Company sign-in must be revalidated",
          });
      }
      return {};
    },
  });
  // The pinned plugin's generated OpenAPI parameter union contains explicit undefined keys.
  // Keep its native handler and endpoint options; Kabiro does not expose OpenAPI documentation.
  const authorize = native.endpoints.oauth2Authorize;
  const { openapi: _openapi, ...metadata } = authorize.options.metadata;
  const adaptedAuthorize = Object.assign(
    (...args: Parameters<typeof authorize>) => authorize(...args),
    { ...authorize, options: { ...authorize.options, metadata } },
  );
  const before = native.hooks.before.map((hook) => ({
    ...hook,
    handler: createAuthMiddleware(async (context) => {
      const { request, headers, ...input } = context;
      await hook.handler({
        ...input,
        ...(request ? { request } : {}),
        ...(headers ? { headers } : {}),
      });
      if (context.path !== "/sign-in/sso" || typeof context.body?.oauth_query !== "string") return;
      // Native OAuth middleware has already verified the signature and expiry.
      // Carry its authorization through native SSO state, as upstream does for social login.
      const query = new URLSearchParams(context.body.oauth_query);
      const issued = query.get("ba_iat");
      query.delete("sig");
      query.delete("exp");
      query.delete("ba_iat");
      query.delete("ba_pl");
      await addOAuthServerContext({
        query: query.toString(),
        ...(issued ? { signedQueryIssuedAtMs: Number(issued) } : {}),
      });
    }),
  }));
  return [
    boundary,
    jwt({
      jwks: { keyPairConfig: { alg: "RS256", modulusLength: 2048 } },
      jwt: {
        issuer: process.env["KABIRO_FORGE_ISSUER_URL"] ?? `${baseURL.replace(/\/$/, "")}/api/auth`,
      },
      disableSettingJwtHeader: true,
    }),
    {
      ...native,
      hooks: { ...native.hooks, before },
      endpoints: { ...native.endpoints, oauth2Authorize: adaptedAuthorize },
    },
    kabiroMCPRegistration(developer, kabiroMCPResource(baseURL)),
  ] as const;
}

const LOCAL_DEV_ISSUER_HOSTS = new Set(["host.orb.internal", "host.docker.internal"]);

export function requireLocalForgeIssuer(
  baseURL: string,
  issuerOverride: string | undefined,
  development: boolean,
  issuerHost?: string,
) {
  const publicIssuer = `${baseURL.replace(/\/$/, "")}/api/auth`;
  const internalIssuer =
    issuerOverride && issuerOverride !== publicIssuer ? new URL(issuerOverride) : undefined;
  const hostAllowed =
    issuerHost !== undefined
      ? internalIssuer?.hostname === issuerHost
      : internalIssuer !== undefined && LOCAL_DEV_ISSUER_HOSTS.has(internalIssuer.hostname);
  if (
    internalIssuer &&
    (!development ||
      !["localhost", "127.0.0.1", "[::1]"].includes(new URL(baseURL).hostname) ||
      !hostAllowed ||
      internalIssuer.protocol !== "http:" ||
      internalIssuer.port !== new URL(baseURL).port ||
      internalIssuer.pathname !== "/api/auth" ||
      internalIssuer.username ||
      internalIssuer.password ||
      internalIssuer.search ||
      internalIssuer.hash)
  )
    throw new Error(
      "Internal Forge issuer override is limited to the exact local development listener",
    );
  return internalIssuer;
}

export function forgeBackchannelOrigin(value: string | undefined) {
  if (!value) return undefined;
  const url = new URL(value);
  const clusterService =
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.svc$/;
  if (
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && clusterService.test(url.hostname))
    ) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("Forge backchannel must be an HTTPS origin or a qualified Kubernetes Service");
  return url;
}

// Discovery transport and token endpoints are not the issuer identity. Public
// authorization and signed issuer claims remain unchanged in every deployment.
export function forgeBackchannelMetadata<
  T extends {
    token_endpoint?: string | undefined;
    userinfo_endpoint?: string | undefined;
    jwks_uri?: string | undefined;
  },
>(metadata: T, origin: URL | undefined): T {
  if (!origin) return metadata;
  const internal = (value: string) => new URL(new URL(value).pathname, origin).href;
  return {
    ...metadata,
    ...(metadata.token_endpoint ? { token_endpoint: internal(metadata.token_endpoint) } : {}),
    ...(metadata.userinfo_endpoint
      ? { userinfo_endpoint: internal(metadata.userinfo_endpoint) }
      : {}),
    ...(metadata.jwks_uri ? { jwks_uri: internal(metadata.jwks_uri) } : {}),
  };
}
