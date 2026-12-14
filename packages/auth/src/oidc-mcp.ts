import { oauthProviderResourceClient } from "@better-auth/oauth-provider/resource-client";
import { APIError } from "better-auth";
import { and, arrayContains, eq, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import { accountAccess, authSession, oauthClient, oauthConsent } from "#db/schema";
import type { AuthDatabase } from "./adapter-bridge";
import { forgeBackchannelMetadata, forgeClientID, forgeClientSecret } from "./forge-issuer";
import { kabiroMCPClientPrefix, kabiroMCPResource, kabiroMCPScopes } from "./mcp-registration";
import type { IdentityPolicy } from "./policy";
import type { KabiroBetterAuth } from "./server";
import { activeSessionPolicyWhere } from "./session-access";

export function createOidcMcpHelpers(deps: {
  database: AuthDatabase;
  auth: KabiroBetterAuth;
  policy: IdentityPolicy;
  baseURL: string;
  secret: string;
  internalIssuer: URL | undefined;
  backchannel: URL | undefined;
  getSession: (request: Request) => Promise<unknown | null>;
  requireFresh: (request: Request) => Promise<{ user: { id: string } }>;
}) {
  const {
    database,
    auth,
    policy,
    baseURL,
    secret,
    internalIssuer,
    backchannel,
    getSession,
    requireFresh,
  } = deps;
  const { db } = database;
  const resourceActions = oauthProviderResourceClient(auth).getActions();

  async function mcpConsentDetails(request: Request, query: string) {
    const session = await getSession(request);
    if (!session) throw new APIError("UNAUTHORIZED");
    const parameters = new URLSearchParams(query);
    const clientID = z
      .string()
      .startsWith(kabiroMCPClientPrefix)
      .parse(parameters.get("client_id"));
    const [registered] = await db
      .select({ name: oauthClient.name })
      .from(oauthClient)
      .where(
        and(
          eq(oauthClient.clientId, clientID),
          eq(oauthClient.disabled, false),
          eq(oauthClient.tokenEndpointAuthMethod, "none"),
        ),
      );
    if (!registered) throw new APIError("NOT_FOUND");
    return {
      clientID,
      name: registered.name ?? "MCP client",
      scopes:
        parameters
          .get("scope")
          ?.split(/\s+/)
          .filter((scope) => kabiroMCPScopes.some((allowed) => allowed === scope)) ?? [],
    };
  }

  return {
    async mcpDiscovery() {
      const metadata = await auth.api.getOAuthServerConfig();
      return {
        ...metadata,
        registration_endpoint: `${baseURL}/api/auth/mcp/register`,
        scopes_supported: [...kabiroMCPScopes],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
      };
    },

    async mcpResourceMetadata() {
      return resourceActions.getProtectedResourceMetadata({
        resource: kabiroMCPResource(baseURL),
        authorization_servers: [`${baseURL}/api/auth`],
        scopes_supported: ["kabiro:read", "kabiro:work"],
        bearer_methods_supported: ["header"],
        resource_name: "Kabiro workspaces",
      });
    },

    async mcpSession(request: Request) {
      if (policy.setupCommandID || policy.emergencyOnly) throw new APIError("UNAUTHORIZED");
      const payload = await resourceActions.verifyAccessTokenRequest(request, {
        // Fetch public keys over the installation's existing backchannel, without
        // changing the signed issuer, audience or request-bound token checks.
        ...(backchannel ? { jwksUrl: new URL("/api/auth/jwks", backchannel).href } : {}),
        verifyOptions: { audience: kabiroMCPResource(baseURL) },
        requiredScopes: ["kabiro:read"],
      });
      const userID = z.uuid().parse(payload.sub);
      const sessionID = z.uuid().parse(payload["sid"]);
      const clientID = z.string().startsWith(kabiroMCPClientPrefix).parse(payload["azp"]);
      const scopes = z.string().parse(payload["scope"]).split(/\s+/);
      const [row] = await db
        .select({ scopes: oauthConsent.scopes })
        .from(authSession)
        .innerJoin(accountAccess, eq(accountAccess.userId, authSession.userId))
        .innerJoin(oauthClient, eq(oauthClient.clientId, clientID))
        .innerJoin(
          oauthConsent,
          and(eq(oauthConsent.userId, authSession.userId), eq(oauthConsent.clientId, clientID)),
        )
        .where(
          and(
            activeSessionPolicyWhere(userID, policy, sessionID),
            isNull(accountAccess.disabledAt),
            isNull(accountAccess.directoryDisabledAt),
            eq(oauthClient.disabled, false),
            eq(oauthClient.tokenEndpointAuthMethod, "none"),
            arrayContains(oauthConsent.scopes, ["kabiro:read"]),
          ),
        )
        .limit(1);
      if (!row) throw new APIError("UNAUTHORIZED", { message: "Kabiro MCP access was revoked" });
      return {
        userID,
        sessionID,
        clientID,
        scopes: scopes.filter((scope) => row.scopes.includes(scope)),
      };
    },

    mcpConsentDetails,

    async mcpConsent(request: Request, query: string, accept: boolean, work: boolean) {
      await mcpConsentDetails(request, query);
      const requested = new URLSearchParams(query).get("scope")?.split(/\s+/) ?? [];
      const scope = requested
        .filter(
          (value) =>
            kabiroMCPScopes.some((allowed) => allowed === value) &&
            (work || value !== "kabiro:work"),
        )
        .join(" ");
      const headers = new Headers(request.headers);
      headers.set("origin", new URL(baseURL).origin);
      headers.set("content-type", "application/json");
      headers.set("accept", "application/json");
      const response = await auth.handler(
        new Request(`${baseURL}/api/auth/oauth2/consent`, {
          method: "POST",
          headers,
          body: JSON.stringify({ oauth_query: query, accept, scope }),
        }),
      );
      if (!response.ok)
        throw new APIError("BAD_REQUEST", { message: "OAuth consent was not accepted" });
      return z.object({ redirect: z.boolean(), url: z.url() }).parse(await response.json());
    },

    async discovery() {
      const native = await auth.api.getOpenIdConfig();
      if (!internalIssuer) return forgeBackchannelMetadata(native, backchannel);
      const internal = (url: string) => `${internalIssuer.origin}${new URL(url).pathname}`;
      // Browser authorization remains public. Native claims and server-to-server discovery
      // use the same issuer reached from local Docker, without disabling certificate checks.
      return {
        ...native,
        issuer: internalIssuer.href,
        token_endpoint: internal(native.token_endpoint),
        userinfo_endpoint: internal(native.userinfo_endpoint),
        ...(native.jwks_uri ? { jwks_uri: internal(native.jwks_uri) } : {}),
      };
    },

    async ensureForgeClient(headers: Headers, redirectURI: string) {
      const session = await requireFresh(new Request(baseURL, { headers }));
      const [manager] = await db
        .select({ userID: accountAccess.userId })
        .from(accountAccess)
        .where(
          and(
            eq(accountAccess.userId, session.user.id),
            isNotNull(accountAccess.administratorSince),
          ),
        );
      if (!manager) throw new APIError("FORBIDDEN");
      const expectedSecretHash = new Bun.CryptoHasher("sha256")
        .update(forgeClientSecret(secret))
        .digest("base64url");
      const findExisting = async () => {
        const [existing] = await db
          .select({
            redirectUris: oauthClient.redirectUris,
            disabled: oauthClient.disabled,
            clientSecret: oauthClient.clientSecret,
            requirePKCE: oauthClient.requirePKCE,
            tokenEndpointAuthMethod: oauthClient.tokenEndpointAuthMethod,
          })
          .from(oauthClient)
          .where(eq(oauthClient.clientId, forgeClientID));
        if (!existing) return false;
        if (
          existing.disabled ||
          existing.redirectUris.length !== 1 ||
          existing.redirectUris[0] !== redirectURI ||
          existing.clientSecret !== expectedSecretHash ||
          existing.requirePKCE !== true ||
          existing.tokenEndpointAuthMethod !== "client_secret_basic"
        )
          throw new Error("Forgejo callback differs from its registered identity");
        return true;
      };
      if (await findExisting()) return forgeClientID;
      try {
        await auth.api.adminCreateOAuthClient({
          headers,
          body: {
            client_name: "Kabiro Forgejo",
            redirect_uris: [redirectURI],
            scope: "openid profile email",
            token_endpoint_auth_method: "client_secret_basic",
            grant_types: ["authorization_code"],
            response_types: ["code"],
            skip_consent: true,
            require_pkce: true,
            application_type: ["localhost", "127.0.0.1", "[::1]"].includes(
              new URL(redirectURI).hostname,
            )
              ? "native"
              : "web",
          },
        });
      } catch (cause) {
        if (!(await findExisting())) throw cause;
      }
      return forgeClientID;
    },
  };
}
