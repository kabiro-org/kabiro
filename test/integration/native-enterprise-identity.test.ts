import { expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { z } from "zod";
import { forgeClientID, forgeClientSecret } from "#auth/forge-issuer";
import { createKabiroAuth } from "#auth/server";
import {
  seedProjectGraph,
  withMockHttpServer,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";

const cookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");

const adminCreds = () => ({
  email: process.env["KABIRO_ADMIN_EMAIL"] ?? "admin@kabiro.local",
  password: process.env["KABIRO_ADMIN_PASSWORD"] ?? "kabiro-local-password",
});

async function withAuthHost<T>(
  run: (ctx: {
    fixture: Awaited<ReturnType<typeof kabiroProcess>>;
    database: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;
    startServer: (handler: (request: Request) => Response | Promise<Response>) => void;
    signInEmail: (email: string, password: string, oauthQuery?: string) => Promise<Response>;
  }) => Promise<T>,
) {
  return withOwnedResource(kabiroProcess, async (fixture) => {
    const database = fixture.connect();
    const previousBase = process.env["KABIRO_BASE_URL"];
    process.env["KABIRO_BASE_URL"] = fixture.base;
    let server: ReturnType<typeof Bun.serve> | undefined;
    try {
      return await run({
        fixture,
        database,
        startServer: (handler) => {
          server = Bun.serve({
            hostname: "127.0.0.1",
            port: Number(new URL(fixture.base).port),
            fetch: handler,
          });
        },
        signInEmail: (email, password, oauthQuery) =>
          fetch(`${fixture.base}/api/auth/sign-in/email`, {
            method: "POST",
            headers: { origin: fixture.base, "content-type": "application/json" },
            body: JSON.stringify({
              email,
              password,
              ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
            }),
            redirect: "manual",
          }),
      });
    } finally {
      await server?.stop(true);
      if (previousBase === undefined) delete process.env["KABIRO_BASE_URL"];
      else process.env["KABIRO_BASE_URL"] = previousBase;
      await database.client.end();
    }
  });
}

test(
  "native OIDC binds verified issuer/subject, rejects nonce/signature/replay/email collisions and disabled accounts",
  () =>
    withAuthHost(async ({ fixture, database, startServer, signInEmail }) => {
      const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const codes = new Map<
        string,
        {
          sub: string;
          email: string;
          nonce: string;
          codeChallenge: string;
          authTime: number;
          wrongSignature?: boolean;
        }
      >();
      await withMockHttpServer(
        async (request) => {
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
                {
                  ...keys.publicKey.export({ format: "jwk" }),
                  kid: "controlled-key",
                  alg: "RS256",
                  use: "sig",
                },
              ],
            });
          if (url.pathname !== "/token") return new Response(null, { status: 404 });
          const form = await request.formData();
          const code = codes.get(String(form.get("code")));
          codes.delete(String(form.get("code")));
          if (!code || form.get("client_secret") !== "controlled-client-secret")
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          const challenge = new Bun.CryptoHasher("sha256")
            .update(String(form.get("code_verifier")))
            .digest("base64url");
          if (challenge !== code.codeChallenge)
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          const header = Buffer.from(
            JSON.stringify({ alg: "RS256", kid: "controlled-key" }),
          ).toString("base64url");
          const payload = Buffer.from(
            JSON.stringify({
              iss: url.origin,
              aud: "kabiro-controlled",
              sub: code.sub,
              email: code.email,
              name: "Controlled user",
              nonce: code.nonce,
              auth_time: code.authTime,
              iat: Math.floor(Date.now() / 1000),
              exp: Math.floor(Date.now() / 1000) + 300,
            }),
          ).toString("base64url");
          const signingKey = code.wrongSignature
            ? generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
            : keys.privateKey;
          const signature = sign(
            "RSA-SHA256",
            Buffer.from(`${header}.${payload}`),
            signingKey,
          ).toString("base64url");
          return Response.json({
            token_type: "Bearer",
            access_token: "controlled-token-never-persist",
            id_token: `${header}.${payload}.${signature}`,
            expires_in: 300,
          });
        },
        async ({ url: issuerOrigin }) => {
          const provider = {
            domain: "example.test",
            providerId: "company",
            oidcConfig: {
              issuer: issuerOrigin,
              discoveryEndpoint: `${issuerOrigin}/.well-known/openid-configuration`,
              clientId: "kabiro-controlled",
              clientSecret: "controlled-client-secret",
              pkce: true,
              scopes: ["openid", "email", "profile"],
            },
          };
          let identity = createKabiroAuth(database, { sessionDays: 7, provider });
          await identity.bootstrap();
          startServer((request) => identity.auth.handler(request));

          const sessionFor = (cookie: string) =>
            identity.session(new Request(fixture.base, { headers: { cookie } }));
          async function login(input: {
            sub: string;
            email: string;
            badNonce?: boolean;
            wrongSignature?: boolean;
            oldAuth?: boolean;
            badState?: boolean;
            oauthQuery?: string;
          }) {
            const start = await fetch(`${fixture.base}/api/auth/sign-in/sso`, {
              method: "POST",
              headers: { origin: fixture.base, "content-type": "application/json" },
              body: JSON.stringify({
                callbackURL: fixture.base,
                providerId: "company",
                ...(input.oauthQuery ? { oauth_query: input.oauthQuery } : {}),
              }),
            });
            expect(start.status).toBe(200);
            const url = new URL(((await start.json()) as { url: string }).url);
            expect(url.searchParams.get("nonce")).toBeTruthy();
            expect(url.searchParams.get("code_challenge")).toBeTruthy();
            const code = crypto.randomUUID();
            codes.set(code, {
              sub: input.sub,
              email: input.email,
              nonce: input.badNonce ? "wrong" : (url.searchParams.get("nonce") ?? ""),
              codeChallenge: url.searchParams.get("code_challenge") ?? "",
              authTime: Math.floor(Date.now() / 1000) - (input.oldAuth ? 600 : 0),
              ...(input.wrongSignature ? { wrongSignature: true } : {}),
            });
            const callback = new URL(`${fixture.base}/api/auth/sso/callback/company`);
            callback.searchParams.set("code", code);
            callback.searchParams.set(
              "state",
              input.badState ? "wrong" : (url.searchParams.get("state") ?? ""),
            );
            const response = await fetch(callback, {
              redirect: "manual",
              headers: {
                cookie: cookies(start),
                accept: "text/html",
                "sec-fetch-mode": "navigate",
              },
            });
            return { response, callback, stateCookie: cookies(start) };
          }

          const first = await login({ sub: "subject-a", email: "a@example.test" });
          expect(first.response.headers.get("location")).toBe(fixture.base);
          const session = await sessionFor(cookies(first.response));
          expect(session?.user.email).toBe("a@example.test");
          if (!session) throw new Error("OIDC session missing");
          expect(session.systemManager).toBe(false);
          expect(
            await database.client`SELECT * FROM kabiro.project_membership WHERE user_id=${session.user.id}`,
          ).toHaveLength(0);
          expect(
            await database.client`SELECT * FROM auth.account WHERE user_id=${session.user.id} AND (access_token IS NOT NULL OR refresh_token IS NOT NULL OR id_token IS NOT NULL)`,
          ).toHaveLength(0);

          const adminLogin = await signInEmail(adminCreds().email, adminCreds().password);
          expect(adminLogin.status).toBe(200);
          const forgeCallback = "https://forge.example.test/user/oauth2/Kabiro/callback";
          await identity.ensureForgeClient(
            new Headers({ cookie: cookies(adminLogin) }),
            forgeCallback,
          );
          await seedProjectGraph(database.client, {
            existingUserId: session.user.id,
            projectName: "Owned SSO Forge",
            membership: { role: "developer", manageProject: false },
          });
          const authorize = new URL(`${fixture.base}/api/auth/oauth2/authorize`);
          for (const [key, value] of Object.entries({
            client_id: forgeClientID,
            redirect_uri: forgeCallback,
            response_type: "code",
            scope: "openid profile email",
            state: "owned-sso-forge-state",
            code_challenge_method: "S256",
            code_challenge: new Bun.CryptoHasher("sha256")
              .update("owned-sso-forge-verifier")
              .digest("base64url"),
          }))
            authorize.searchParams.set(key, value);
          const signInURL = new URL(
            (await fetch(authorize, { redirect: "manual" })).headers.get("location") ?? "",
            fixture.base,
          );
          const continued = await login({
            sub: "subject-a",
            email: "a@example.test",
            oauthQuery: signInURL.search.slice(1),
          });
          const continuedURL = new URL(
            continued.response.headers.get("location") ?? "",
            fixture.base,
          );
          expect(continuedURL.origin).toBe(new URL(forgeCallback).origin);
          expect(continuedURL.searchParams.get("state")).toBe("owned-sso-forge-state");
          expect(continuedURL.searchParams.get("code")).toBeTruthy();

          const replay = await fetch(first.callback, {
            redirect: "manual",
            headers: { cookie: first.stateCookie },
          });
          expect(replay.headers.get("set-cookie") ?? "").not.toContain("session_token");
          for (const failure of [
            { sub: "subject-b", email: "a@example.test" },
            { sub: "subject-c", email: "c@example.test", badNonce: true },
            { sub: "subject-d", email: "d@example.test", wrongSignature: true },
            { sub: "subject-e", email: "e@example.test", oldAuth: true },
            { sub: "subject-f", email: "f@example.test", badState: true },
            { sub: "subject-g", email: "g@outside.test" },
          ]) {
            const rejected = await login(failure);
            expect(rejected.response.headers.get("set-cookie") ?? "").not.toContain(
              "session_token",
            );
            expect(rejected.response.headers.get("location")).not.toBe(fixture.base);
          }
          expect(
            await database.client`SELECT item FROM kabiro.account_access, jsonb_array_elements(external_identities) AS item`,
          ).toHaveLength(1);
          const renamed = await login({ sub: "subject-a", email: "renamed@example.test" });
          expect((await sessionFor(cookies(renamed.response)))?.user.id).toBe(session.user.id);

          await database.client`UPDATE kabiro.account_access SET directory_disabled_at=now() WHERE user_id=${session.user.id}`;
          expect(await sessionFor(cookies(first.response))).toBeNull();
          expect(
            await (
              await fetch(`${fixture.base}/api/auth/get-session`, {
                headers: { cookie: cookies(first.response) },
              })
            ).json(),
          ).toBeNull();
          expect(
            (await login({ sub: "subject-a", email: "a@example.test" })).response.headers.get(
              "set-cookie",
            ) ?? "",
          ).not.toContain("session_token");

          const passwordUser = await createKabiroAuth(database).createManagedUser({
            name: "Local",
            email: "local@example.test",
            password: "controlled-password-value",
          });
          expect(
            (await signInEmail(passwordUser?.email ?? "", "controlled-password-value")).status,
          ).toBe(403);
          await expect(
            identity.createManagedUser({
              name: "No fallback",
              email: "no@example.test",
              password: "controlled-password-value",
            }),
          ).rejects.toThrow("Accounts are provisioned");
          for (const path of ["sso/register", "link-social", "change-email"])
            expect(
              (
                await fetch(`${fixture.base}/api/auth/${path}`, {
                  method: "POST",
                  headers: { origin: fixture.base, "content-type": "application/json" },
                  body: "{}",
                })
              ).status,
            ).not.toBe(200);

          identity = createKabiroAuth(database, {
            sessionDays: 7,
            provider,
            directory: { token: "controlled-scim-bearer-secret", subjectClaim: "sub" },
          });
          expect(
            (
              await login({ sub: "directory-a", email: "directory@example.test" })
            ).response.headers.get("set-cookie") ?? "",
          ).not.toContain("session_token");
          const scimCommand = (
            path: string,
            method: string,
            body?: unknown,
            token = "controlled-scim-bearer-secret",
          ) =>
            fetch(`${fixture.base}/api/auth/scim/v2/${path}`, {
              method,
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/scim+json",
              },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
          const resource = {
            schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
            externalId: "directory-a",
            userName: "directory@example.test",
            displayName: "Directory user",
            emails: [{ value: "directory@example.test", primary: true }],
            active: true,
          };
          expect((await scimCommand("Users", "POST", resource, "wrong")).status).toBe(401);
          const created = await scimCommand("Users", "POST", resource);
          expect(created.status).toBe(201);
          const provisioned = (await created.json()) as { id: string };
          const directoryLogin = await login({
            sub: "directory-a",
            email: "directory@example.test",
          });
          const directorySession = await sessionFor(cookies(directoryLogin.response));
          expect(directorySession?.user.email).toBe("directory@example.test");
          if (!directorySession) throw new Error("Directory session missing");
          const patch = {
            schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            Operations: [{ op: "Replace", path: "active", value: false }],
          };
          expect((await scimCommand(`Users/${provisioned.id}`, "PATCH", patch)).status).toBe(200);
          expect(await sessionFor(cookies(directoryLogin.response))).toBeNull();
          expect(
            await database.client`SELECT id FROM auth.session WHERE user_id=${directorySession.user.id}`,
          ).toHaveLength(0);
          expect(
            (
              await database.client`SELECT revocation->>'state' AS state, revocation->>'version' AS version FROM kabiro.account_access WHERE user_id=${directorySession.user.id}`
            )[0],
          ).toEqual({ state: "pending", version: "1" });
          expect(
            (
              await login({ sub: "directory-a", email: "directory@example.test" })
            ).response.headers.get("set-cookie") ?? "",
          ).not.toContain("session_token");
          await database.client`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${directorySession.user.id}`;
          expect(
            (
              await scimCommand(`Users/${provisioned.id}`, "PATCH", {
                ...patch,
                Operations: [{ op: "Replace", path: "active", value: true }],
              })
            ).status,
          ).toBe(200);
          expect(
            (
              await login({ sub: "directory-a", email: "directory@example.test" })
            ).response.headers.get("set-cookie") ?? "",
          ).not.toContain("session_token");
        },
      );
    }),
  60_000,
);

test(
  "Kabiro native OIDC issuer registers one intended client and signs developer-only PKCE login",
  () =>
    withAuthHost(async ({ fixture, database, startServer, signInEmail }) => {
      const identity = createKabiroAuth(database);
      const nativeCreateClient = identity.auth.api.adminCreateOAuthClient;
      const login = async (email: string, password: string) => {
        const response = await signInEmail(email, password);
        expect(response.status).toBe(200);
        return cookies(response);
      };
      try {
        await identity.bootstrap();
        startServer((request) => identity.auth.handler(request));
        const administrator = await login(adminCreds().email, adminCreds().password);
        const callback = "https://forge.example.test/user/oauth2/Kabiro/callback";
        const headers = new Headers({ cookie: administrator });
        Object.assign(identity.auth.api, {
          adminCreateOAuthClient: async () => {
            throw new Error("Owned client creation was not acknowledged");
          },
        });
        await expect(identity.ensureForgeClient(headers, callback)).rejects.toThrow(
          "Owned client creation was not acknowledged",
        );
        expect(await database.client`SELECT id FROM auth."oauthClient"`).toHaveLength(0);
        Object.assign(identity.auth.api, {
          adminCreateOAuthClient: async (input: Parameters<typeof nativeCreateClient>[0]) => {
            await nativeCreateClient(input);
            throw new Error("Owned client creation reply was lost");
          },
        });
        expect(await identity.ensureForgeClient(headers, callback)).toBe(forgeClientID);
        Object.assign(identity.auth.api, { adminCreateOAuthClient: nativeCreateClient });
        expect(await createKabiroAuth(database).ensureForgeClient(headers, callback)).toBe(
          forgeClientID,
        );
        expect(await database.client`SELECT id FROM auth."oauthClient"`).toHaveLength(1);
        await database.client`UPDATE auth."oauthClient" SET disabled=NULL WHERE "clientId"=${forgeClientID}`;
        expect(await identity.ensureForgeClient(headers, callback)).toBe(forgeClientID);
        await database.client`UPDATE auth."oauthClient" SET disabled=false WHERE "clientId"=${forgeClientID}`;
        const [client] = await database.client<
          { secret: string }[]
        >`SELECT "clientSecret" AS secret FROM auth."oauthClient"`;
        const signingKey =
          process.env["KABIRO_AUTH_SECRET"] ?? "local-development-secret-change-before-production";
        expect(client?.secret).not.toBe(forgeClientSecret(signingKey));
        await expect(
          identity.ensureForgeClient(headers, "http://127.0.0.1:33334/callback"),
        ).rejects.toThrow("differs");

        const password = "owned-developer-password";
        const developer = await identity.createManagedUser({
          name: "Owned developer",
          email: `${crypto.randomUUID()}@company.test`,
          password,
        });
        if (!developer) throw new Error("Developer missing");
        await seedProjectGraph(database.client, {
          existingUserId: developer.id,
          projectName: "Owned issuer",
          membership: { role: "developer", manageProject: false },
        });
        const cookie = await login(developer.email, password);
        const verifier = crypto.randomUUID() + crypto.randomUUID();
        const authorization = new URL(`${fixture.base}/api/auth/oauth2/authorize`);
        for (const [key, value] of Object.entries({
          client_id: forgeClientID,
          response_type: "code",
          redirect_uri: callback,
          scope: "openid profile email",
          state: "owned-client-state",
          nonce: "owned-client-nonce",
          code_challenge_method: "S256",
          code_challenge: new Bun.CryptoHasher("sha256").update(verifier).digest("base64url"),
        }))
          authorization.searchParams.set(key, value);

        const authorized = await fetch(authorization, { redirect: "manual", headers: { cookie } });
        expect(authorized.status).toBe(302);
        const location = new URL(authorized.headers.get("location") ?? "");
        expect(location.origin).toBe(new URL(callback).origin);
        expect(location.searchParams.get("state")).toBe("owned-client-state");
        const code = location.searchParams.get("code");
        expect(code).toBeTruthy();

        const prelogin = await fetch(authorization, { redirect: "manual" });
        expect(prelogin.status).toBe(302);
        const signinURL = new URL(prelogin.headers.get("location") ?? "", fixture.base);
        expect(signinURL.origin).toBe(fixture.base);
        const continued = await signInEmail(developer.email, password, signinURL.search.slice(1));
        expect(continued.status).toBe(200);
        const continuedURL = new URL(z.object({ url: z.url() }).parse(await continued.json()).url);
        expect(continuedURL.origin).toBe(new URL(callback).origin);
        expect(continuedURL.searchParams.get("code")).toBeTruthy();

        const exchange = (requestedCode: string, requestedVerifier: string) =>
          fetch(`${fixture.base}/api/auth/oauth2/token`, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              authorization: `Basic ${Buffer.from(`${forgeClientID}:${forgeClientSecret(signingKey)}`).toString("base64")}`,
            },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              client_id: forgeClientID,
              redirect_uri: callback,
              code: requestedCode,
              code_verifier: requestedVerifier,
            }),
          });
        const token = await exchange(code ?? "", verifier);
        expect(token.status).toBe(200);
        const tokens = z
          .object({ id_token: z.string(), access_token: z.string() })
          .parse(await token.json());
        const keysRes = await fetch(`${fixture.base}/api/auth/jwks`);
        expect(keysRes.status).toBe(200);
        const publicKeys = z
          .object({
            keys: z.array(
              z.object({ kty: z.literal("RSA"), n: z.string(), e: z.string(), kid: z.string() }),
            ),
          })
          .parse(await keysRes.json());
        const [encodedHeader, encodedClaims, signature] = tokens.id_token.split(".");
        const header = z
          .object({ alg: z.literal("RS256"), kid: z.string() })
          .parse(JSON.parse(Buffer.from(encodedHeader ?? "", "base64url").toString()));
        const key = publicKeys.keys.find((c) => c.kid === header.kid);
        if (!key || !signature) throw new Error("Native signing key missing");
        expect(
          verify(
            "RSA-SHA256",
            Buffer.from(`${encodedHeader}.${encodedClaims}`),
            createPublicKey({ key, format: "jwk" }),
            Buffer.from(signature, "base64url"),
          ),
        ).toBe(true);

        const next = await fetch(authorization, { redirect: "manual", headers: { cookie } });
        const nextCode = new URL(next.headers.get("location") ?? "").searchParams.get("code");
        expect(nextCode).toBeTruthy();
        expect((await exchange(nextCode ?? "", "wrong-verifier")).status).not.toBe(200);
        expect(JSON.parse(Buffer.from(encodedClaims ?? "", "base64url").toString())).toMatchObject({
          sub: developer.id,
          aud: forgeClientID,
          nonce: "owned-client-nonce",
          iss: `${fixture.base}/api/auth`,
        });

        const userinfo = () =>
          fetch(`${fixture.base}/api/auth/oauth2/userinfo`, {
            headers: { authorization: `Bearer ${tokens.access_token}` },
          });
        const info = await userinfo();
        expect(info.status).toBe(200);
        expect(await info.json()).toMatchObject({
          sub: developer.id,
          preferred_username: `kabiro-${developer.id.replaceAll("-", "")}`,
        });
        await database.client`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${developer.id}`;
        expect((await userinfo()).status).toBe(403);
        expect(
          (await fetch(authorization, { redirect: "manual", headers: { cookie } })).status,
        ).not.toBe(200);
        await database.client`UPDATE kabiro.account_access SET disabled_at=NULL WHERE user_id=${developer.id}`;
        const renewedCookie = await login(developer.email, password);
        await database.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE user_id=${developer.id}`;
        expect(
          (await fetch(authorization, { redirect: "manual", headers: { cookie: renewedCookie } }))
            .status,
        ).toBe(403);
        expect((await userinfo()).status).toBe(403);
        expect(
          (
            await fetch(`${fixture.base}/api/auth/oauth2/register`, {
              method: "POST",
              headers: { cookie, origin: fixture.base, "content-type": "application/json" },
              body: "{}",
            })
          ).status,
        ).not.toBe(200);
        expect(JSON.stringify(publicKeys)).not.toContain("privateKey");
        expect((await exchange(code ?? "", verifier)).status).not.toBe(200);
      } finally {
        Object.assign(identity.auth.api, { adminCreateOAuthClient: nativeCreateClient });
      }
    }),
  60_000,
);
