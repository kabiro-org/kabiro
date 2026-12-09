import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OAuthClientProvider, StoredOAuthTokens } from "@modelcontextprotocol/client";
import { kabiroMCPResource } from "#auth/mcp-registration";

const mcpCallback = "http://127.0.0.1:39999/owned-mcp-callback";

// The SDK owns discovery, refresh and its authenticated retry. Keep only the
// already approved fixture registration/tokens here; never silently re-consent.
export function ownedMCPAuthProvider(grant: {
  clientID: string;
  accessToken: string;
  refreshToken: string;
  issuer: string;
}): OAuthClientProvider {
  let tokens: StoredOAuthTokens = {
    access_token: grant.accessToken,
    refresh_token: grant.refreshToken,
    token_type: "Bearer",
    issuer: grant.issuer,
  };
  const explicitAuthorization = () => {
    throw new Error("Owned MCP authorization needs a new explicit consent");
  };
  return {
    redirectUrl: mcpCallback,
    clientMetadata: {
      client_name: "Owned MCP proof",
      redirect_uris: [mcpCallback],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    },
    clientInformation: () => ({
      client_id: grant.clientID,
      token_endpoint_auth_method: "none",
      issuer: grant.issuer,
    }),
    tokens: () => tokens,
    saveTokens: (next) => {
      tokens = next;
    },
    redirectToAuthorization: explicitAuthorization,
    saveCodeVerifier: explicitAuthorization,
    codeVerifier: explicitAuthorization,
  };
}

/** An explicit OAuth grant in a separately owned installation, never a copied personal login. */
export async function ownedMCPAuthorization(base: string, cookie: string, work = true) {
  const discovery = await fetch(`${base}/.well-known/oauth-authorization-server/api/auth`);
  if (!discovery.ok) throw new Error(`Owned MCP issuer discovery failed: ${discovery.status}`);
  const { issuer } = (await discovery.json()) as { issuer?: unknown };
  if (typeof issuer !== "string" || issuer !== `${base.replace(/\/$/, "")}/api/auth`)
    throw new Error("Owned MCP issuer differs from this Kabiro");
  const registration = await fetch(`${base}/api/auth/mcp/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Owned MCP proof",
      redirect_uris: [mcpCallback],
      token_endpoint_auth_method: "none",
    }),
  });
  if (registration.status !== 201)
    throw new Error(`Owned MCP registration failed: ${registration.status}`);
  const registered = (await registration.json()) as { client_id: string };
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const scope = work ? "kabiro:read kabiro:work offline_access" : "kabiro:read offline_access";
  const authorize = new URL(`${base}/api/auth/oauth2/authorize`);
  for (const [name, value] of Object.entries({
    client_id: registered.client_id,
    redirect_uri: mcpCallback,
    response_type: "code",
    scope,
    resource: kabiroMCPResource(base),
    state: crypto.randomUUID(),
    code_challenge_method: "S256",
    code_challenge: new Bun.CryptoHasher("sha256").update(verifier).digest("base64url"),
  }))
    authorize.searchParams.set(name, value);
  const prompted = await fetch(authorize, { headers: { cookie }, redirect: "manual" });
  if (prompted.status !== 302)
    throw new Error(`Owned OAuth consent prompt failed: ${prompted.status}`);
  const consent = new URL(prompted.headers.get("location") ?? "", base);
  if (consent.origin !== base || !consent.searchParams.has("sig"))
    throw new Error("Owned consent did not target Kabiro");
  const approved = await fetch(`${base}/api/auth/oauth2/consent`, {
    method: "POST",
    headers: {
      cookie,
      origin: base,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ accept: true, scope, oauth_query: consent.search.slice(1) }),
  });
  if (!approved.ok) throw new Error(`Explicit owned OAuth consent failed: ${approved.status}`);
  const result = (await approved.json()) as { url: string };
  const code = new URL(result.url).searchParams.get("code");
  if (!code) throw new Error("Owned OAuth grant has no code");
  const exchanged = await fetch(`${base}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: registered.client_id,
      code,
      code_verifier: verifier,
      redirect_uri: mcpCallback,
      resource: kabiroMCPResource(base),
    }),
  });
  if (!exchanged.ok) throw new Error(`Owned OAuth exchange failed: ${exchanged.status}`);
  const tokens = (await exchanged.json()) as { access_token: string; refresh_token: string };
  return {
    clientID: registered.client_id,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    issuer,
  };
}

type Identity = { subject: string; email: string; oldAuthentication?: boolean };

// An owned TLS IdP with real RS256 signatures, one-use authorization codes and PKCE.
export async function oidcProviderFixture() {
  const directory = await mkdtemp(join(tmpdir(), "kabiro-owned-oidc-"));
  const cert = join(directory, "cert.pem");
  const key = join(directory, "key.pem");
  const generated = Bun.spawn(
    [
      "mise",
      "exec",
      "--",
      "mkcert",
      "-cert-file",
      cert,
      "-key-file",
      key,
      "localhost",
      "127.0.0.1",
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  if ((await generated.exited) !== 0) {
    await rm(directory, { recursive: true });
    throw new Error("Owned OIDC TLS certificate unavailable");
  }
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const codes = new Map<string, Identity & { nonce: string; challenge: string }>();
  let exchanges = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: Bun.file(cert), key: Bun.file(key) },
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/.well-known/openid-configuration")
        return Response.json({
          issuer: url.origin,
          authorization_endpoint: `${url.origin}/authorize`,
          token_endpoint: `${url.origin}/token`,
          jwks_uri: `${url.origin}/jwks`,
          response_types_supported: ["code"],
          id_token_signing_alg_values_supported: ["RS256"],
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        });
      if (url.pathname === "/jwks")
        return Response.json({
          keys: [
            { ...keys.publicKey.export({ format: "jwk" }), kid: "owned", alg: "RS256", use: "sig" },
          ],
        });
      if (url.pathname !== "/token") return new Response(null, { status: 404 });
      const form = await request.formData();
      const code = codes.get(String(form.get("code")));
      codes.delete(String(form.get("code")));
      const challenge = new Bun.CryptoHasher("sha256")
        .update(String(form.get("code_verifier")))
        .digest("base64url");
      if (
        !code ||
        form.get("client_secret") !== "owned-oidc-client-secret" ||
        challenge !== code.challenge
      )
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      exchanges++;
      const now = Math.floor(Date.now() / 1000);
      const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "owned" })).toString(
        "base64url",
      );
      const payload = Buffer.from(
        JSON.stringify({
          iss: url.origin,
          aud: "owned-kabiro",
          sub: code.subject,
          email: code.email,
          name: "Owned company member",
          nonce: code.nonce,
          auth_time: now - (code.oldAuthentication ? 600 : 0),
          iat: now,
          exp: now + 300,
        }),
      ).toString("base64url");
      const signature = sign(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        keys.privateKey,
      ).toString("base64url");
      return Response.json({
        token_type: "Bearer",
        access_token: "owned-token-never-store",
        id_token: `${header}.${payload}.${signature}`,
        expires_in: 300,
      });
    },
  });
  return {
    issuer: server.url.origin,
    exchanges: () => exchanges,
    callback(authorization: string, identity: Identity) {
      const url = new URL(authorization);
      const code = crypto.randomUUID();
      codes.set(code, {
        ...identity,
        nonce: url.searchParams.get("nonce") ?? "",
        challenge: url.searchParams.get("code_challenge") ?? "",
      });
      const callback = new URL(url.searchParams.get("redirect_uri") ?? "");
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", url.searchParams.get("state") ?? "");
      return callback;
    },
    async dispose() {
      await server.stop(true);
      await rm(directory, { recursive: true });
    },
  };
}
