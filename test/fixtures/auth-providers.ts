import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callKabiroFunction, serverCall } from "./server-functions";

/** Mints a user-scoped Personal Access Token via Kabiro's authenticated server function. */
export async function ownedMCPAuthorization(base: string, cookie: string, work = true) {
  const created = await serverCall(
    callKabiroFunction(
      base,
      "createAccessToken",
      {
        name: "Owned MCP proof",
        scopes: work ? ["kabiro:read", "kabiro:work"] : ["kabiro:read"],
      },
      { cookie },
    ),
  );
  return {
    tokenID: created.id,
    accessToken: created.token,
  };
}

type Identity = {
  subject: string;
  email: string;
  oldAuthentication?: boolean | undefined;
  badNonce?: boolean | undefined;
  wrongSignature?: boolean | undefined;
  badState?: boolean | undefined;
};

type OidcOptions = { tls?: boolean; clientID?: string; clientSecret?: string; kid?: string };
const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

// An owned RS256 OIDC IdP (TLS by default, optional HTTP) with one-use codes and PKCE.
export async function oidcProviderFixture(options: OidcOptions = {}) {
  const {
    tls = true,
    clientID = "owned-kabiro",
    clientSecret = "owned-oidc-client-secret",
    kid = "owned",
  } = options;
  let directory: string | undefined;
  let tlsConfig:
    | { cert: ReturnType<typeof Bun.file>; key: ReturnType<typeof Bun.file> }
    | undefined;
  if (tls) {
    directory = await mkdtemp(join(tmpdir(), "kabiro-owned-oidc-"));
    const [cert, key] = [join(directory, "cert.pem"), join(directory, "key.pem")];
    const cmd = [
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
    ];
    if ((await Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" }).exited) !== 0) {
      await rm(directory, { recursive: true });
      throw new Error("Owned OIDC TLS certificate unavailable");
    }
    tlsConfig = { cert: Bun.file(cert), key: Bun.file(key) };
  }
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const codes = new Map<string, Identity & { nonce: string; challenge: string }>();
  let exchanges = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    ...(tlsConfig ? { tls: tlsConfig } : {}),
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
          keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }],
        });
      if (url.pathname !== "/token") return new Response(null, { status: 404 });
      const form = await request.formData();
      const rawCode = String(form.get("code"));
      const code = codes.get(rawCode);
      codes.delete(rawCode);
      const challenge = new Bun.CryptoHasher("sha256")
        .update(String(form.get("code_verifier")))
        .digest("base64url");
      if (!code || form.get("client_secret") !== clientSecret || challenge !== code.challenge)
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      exchanges++;
      const now = Math.floor(Date.now() / 1000);
      const header = b64url({ alg: "RS256", kid });
      const payload = b64url({
        iss: url.origin,
        aud: clientID,
        sub: code.subject,
        email: code.email,
        name: "Owned company member",
        nonce: code.nonce,
        auth_time: now - (code.oldAuthentication ? 600 : 0),
        iat: now,
        exp: now + 300,
      });
      const signingKey = code.wrongSignature
        ? generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
        : keys.privateKey;
      const sig = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), signingKey).toString(
        "base64url",
      );
      return Response.json({
        token_type: "Bearer",
        access_token: "owned-token-never-store",
        id_token: `${header}.${payload}.${sig}`,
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
        nonce: identity.badNonce ? "wrong" : (url.searchParams.get("nonce") ?? ""),
        challenge: url.searchParams.get("code_challenge") ?? "",
      });
      const callback = new URL(url.searchParams.get("redirect_uri") ?? "");
      callback.searchParams.set("code", code);
      callback.searchParams.set(
        "state",
        identity.badState ? "wrong" : (url.searchParams.get("state") ?? ""),
      );
      return callback;
    },
    async dispose() {
      await server.stop(true);
      if (directory) await rm(directory, { recursive: true });
    },
  };
}
