import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { kabiroMCPResource } from "#auth/mcp-registration";
import { emergencyAdministratorID } from "#auth/policy";
import { createKabiroAuth } from "#auth/server";
import { kabiroProcess } from "../fixtures/kabiro-process";

test("native MCP OAuth registers a public PKCE client without changing the Forgejo identity", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect();
  const previous = process.env["KABIRO_BASE_URL"];
  const previousBackchannel = process.env["KABIRO_AUTH_BACKCHANNEL_URL"];
  const backchannel = `https://${crypto.randomUUID()}.keys.kabiro.invalid`;
  process.env["KABIRO_BASE_URL"] = fixture.base;
  process.env["KABIRO_AUTH_BACKCHANNEL_URL"] = backchannel;
  const identity = createKabiroAuth(database);
  const networkFetch = globalThis.fetch;
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    await identity.bootstrap();
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: Number(new URL(fixture.base).port),
      fetch: (request) => identity.auth.handler(request),
    });
    const callback = "http://127.0.0.1:39999/callback";
    const registered = await fetch(`${fixture.base}/api/auth/mcp/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Owned MCP client",
        redirect_uris: [callback],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(registered.status).toBe(201);
    const client = (await registered.json()) as {
      client_id: string;
      client_secret?: string;
      require_pkce?: boolean;
    };
    expect(client.client_id).toStartWith("kabiro-mcp-");
    expect(client.client_secret).toBeUndefined();
    const [record] = await database.client<
      { pkce: boolean | null; method: string }[]
    >`SELECT "requirePKCE" AS pkce,"tokenEndpointAuthMethod" AS method FROM auth."oauthClient" WHERE "clientId"=${client.client_id}`;
    expect(record?.method).toBe("none");
    // Native public-client policy requires PKCE even when the optional stored flag is NULL.
    expect(record?.pkce).not.toBe(false);
    const forbidden = await fetch(`${fixture.base}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(forbidden.status).toBe(404);
    const invalid = await fetch(`${fixture.base}/api/auth/mcp/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["http://169.254.169.254/callback"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(invalid.status).toBe(400);
    const password = "owned-mcp-developer-password";
    const user = await identity.createManagedUser({
      name: "Owned MCP developer",
      email: `${crypto.randomUUID()}@kabiro.invalid`,
      password,
    });
    if (!user) throw new Error("Owned MCP user creation failed");
    const projectID = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by) VALUES(${projectID},${`mcp-auth-${projectID}`},'Owned MCP OAuth','https://example.invalid/project.git','main','.kabiro/actor-template.json',${user.id})`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectID},${user.id},'developer',${user.id})`;
    const login = await fetch(`${fixture.base}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: fixture.base, "content-type": "application/json" },
      body: JSON.stringify({ email: user.email, password }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const authorization = new URL(`${fixture.base}/api/auth/oauth2/authorize`);
    for (const [key, value] of Object.entries({
      client_id: client.client_id,
      response_type: "code",
      redirect_uri: callback,
      scope: "kabiro:read kabiro:work offline_access",
      resource: kabiroMCPResource(fixture.base),
      state: "owned-mcp-state",
      code_challenge_method: "S256",
      code_challenge: new Bun.CryptoHasher("sha256").update(verifier).digest("base64url"),
    }))
      authorization.searchParams.set(key, value);
    const consentRequest = new Request(fixture.base, { headers: { cookie } });
    const consentQuery = authorization.search.slice(1);
    expect(await identity.mcpConsentDetails(consentRequest, consentQuery)).toMatchObject({
      clientID: client.client_id,
      name: "Owned MCP client",
      scopes: ["kabiro:read", "kabiro:work", "offline_access"],
    });
    await database.client`UPDATE auth."oauthClient" SET name=NULL WHERE "clientId"=${client.client_id}`;
    expect(await identity.mcpConsentDetails(consentRequest, consentQuery)).toMatchObject({
      name: "MCP client",
    });
    for (const disabled of [true, null]) {
      await database.client`UPDATE auth."oauthClient" SET disabled=${disabled} WHERE "clientId"=${client.client_id}`;
      await expect(identity.mcpConsentDetails(consentRequest, consentQuery)).rejects.toThrow();
    }
    await database.client`UPDATE auth."oauthClient" SET disabled=false,"tokenEndpointAuthMethod"=NULL
      WHERE "clientId"=${client.client_id}`;
    await expect(identity.mcpConsentDetails(consentRequest, consentQuery)).rejects.toThrow();
    await database.client`UPDATE auth."oauthClient" SET name='Owned MCP client',"tokenEndpointAuthMethod"='none'
      WHERE "clientId"=${client.client_id}`;
    const missingPKCE = new URL(authorization);
    missingPKCE.searchParams.delete("code_challenge");
    missingPKCE.searchParams.delete("code_challenge_method");
    const rejected = await fetch(missingPKCE, { headers: { cookie }, redirect: "manual" });
    expect([302, 400]).toContain(rejected.status);
    if (rejected.status === 302) {
      const redirect = new URL(rejected.headers.get("location") ?? "", fixture.base);
      expect(redirect.searchParams.get("error")).toBe("invalid_request");
      expect(redirect.searchParams.get("code")).toBeNull();
    } else {
      const failure = (await rejected.json()) as { error?: string };
      expect(failure.error).toBe("invalid_request");
    }
    const prompted = await fetch(authorization, { headers: { cookie }, redirect: "manual" });
    expect(prompted.status).toBe(302);
    const consentURL = new URL(prompted.headers.get("location") ?? "", fixture.base);
    expect(consentURL.origin).toBe(fixture.base);
    const consent = await identity.mcpConsent(
      new Request(fixture.base, { headers: { cookie } }),
      consentURL.search.slice(1),
      true,
      true,
    );
    const result = new URL(consent.url);
    expect(result.searchParams.get("state")).toBe("owned-mcp-state");
    const code = result.searchParams.get("code");
    if (!code) throw new Error("No code from explicitly approved OAuth consent");
    const exchange = await fetch(`${fixture.base}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        redirect_uri: callback,
        resource: kabiroMCPResource(fixture.base),
      }),
    });
    expect(exchange.status).toBe(200);
    const token = (await exchange.json()) as { access_token: string; refresh_token: string };
    expect(typeof token.refresh_token).toBe("string");
    const request = new Request(kabiroMCPResource(fixture.base), {
      headers: { authorization: `Bearer ${token.access_token}` },
    });
    const keyRequests: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname === "/api/auth/jwks") {
          keyRequests.push(url.href);
          if (url.origin === backchannel)
            return identity.auth.handler(new Request(`${fixture.base}${url.pathname}`, init));
          if (url.origin === fixture.base)
            return Response.json({ error: "Public key transport is unavailable" }, { status: 503 });
        }
        return networkFetch(input, init);
      },
      { preconnect: networkFetch.preconnect },
    );
    const authenticated = await identity.mcpSession(request);
    expect(keyRequests).toEqual([`${backchannel}/api/auth/jwks`]);
    expect(authenticated.userID).toBe(user.id);
    expect(authenticated.clientID).toBe(client.client_id);
    expect(authenticated.scopes).toContain("kabiro:work");
    const [header, payload, signature] = token.access_token.split(".");
    const altered = `${header}.${payload}.${signature?.startsWith("A") ? "B" : "A"}${signature?.slice(1)}`;
    await expect(
      identity.mcpSession(
        new Request(kabiroMCPResource(fixture.base), {
          headers: { authorization: `Bearer ${altered}` },
        }),
      ),
    ).rejects.toThrow("invalid access token");
    await database.client`UPDATE auth."oauthConsent" SET scopes=ARRAY['kabiro:read']::text[] WHERE "clientId"=${client.client_id} AND "userId"=${user.id}`;
    expect((await identity.mcpSession(request)).scopes).not.toContain("kabiro:work");
    await database.client`DELETE FROM auth."oauthConsent" WHERE "clientId"=${client.client_id} AND "userId"=${user.id}`;
    await expect(identity.mcpSession(request)).rejects.toThrow("revoked");
  } finally {
    globalThis.fetch = networkFetch;
    await server?.stop(true);
    await database.client.end({ timeout: 2 });
    await fixture.dispose();
    if (previous === undefined) delete process.env["KABIRO_BASE_URL"];
    else process.env["KABIRO_BASE_URL"] = previous;
    if (previousBackchannel === undefined) delete process.env["KABIRO_AUTH_BACKCHANNEL_URL"];
    else process.env["KABIRO_AUTH_BACKCHANNEL_URL"] = previousBackchannel;
  }
}, 60_000);

describe("MCP session and refresh enforce active SSO session policy", () => {
  type Grant = {
    userID: string;
    sessionID: string;
    accessToken: string;
    refreshToken: string;
  };
  let fixture: Awaited<ReturnType<typeof kabiroProcess>> | undefined;
  let database: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]> | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let previousBase: string | undefined;
  let ssoIdentity: ReturnType<typeof createKabiroAuth> | undefined;
  let clientID = "";
  const grants: Record<"developer" | "emergency", Grant | undefined> = {
    developer: undefined,
    emergency: undefined,
  };

  beforeAll(async () => {
    fixture = await kabiroProcess();
    database = fixture.connect();
    previousBase = process.env["KABIRO_BASE_URL"];
    process.env["KABIRO_BASE_URL"] = fixture.base;
    const localIdentity = createKabiroAuth(database);
    await localIdentity.bootstrap();
    ssoIdentity = createKabiroAuth(database, {
      sessionDays: 7,
      provider: {
        providerId: "company",
        domain: "company.test",
        oidcConfig: {
          issuer: "https://identity.example.test",
          discoveryEndpoint: "https://identity.example.test/.well-known/openid-configuration",
          clientId: "kabiro-sso-mcp",
          clientSecret: "kabiro-sso-secret",
          pkce: true,
          scopes: ["openid", "profile", "email"],
        },
      },
    });
    let currentHandler = localIdentity.auth.handler;
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: Number(new URL(fixture.base).port),
      fetch: (request) => currentHandler(request),
    });

    const callback = "http://127.0.0.1:39998/callback";
    const registered = await fetch(`${fixture.base}/api/auth/mcp/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Owned SSO MCP client",
        redirect_uris: [callback],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(registered.status).toBe(201);
    clientID = ((await registered.json()) as { client_id: string }).client_id;

    const devPassword = "owned-sso-mcp-developer-password";
    const devUser = await localIdentity.createManagedUser({
      name: "Owned SSO MCP developer",
      email: `${crypto.randomUUID()}@company.test`,
      password: devPassword,
    });
    if (!devUser) throw new Error("Owned SSO MCP user creation failed");
    const projectID = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${projectID},${`sso-mcp-${projectID}`},'Owned SSO MCP','https://example.invalid/project.git','main','.kabiro/actor-template.json',${devUser.id})`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${projectID},${devUser.id},'developer',${devUser.id})`;

    async function issueGrant(email: string, password: string): Promise<Grant> {
      if (!fixture || !database) throw new Error("Fixture missing");
      const login = await fetch(`${fixture.base}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { origin: fixture.base, "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      expect(login.status).toBe(200);
      const cookie = login.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; ");
      const session = await localIdentity.session(
        new Request(fixture.base, { headers: { cookie } }),
      );
      if (!session) throw new Error("Issued local session missing");
      const verifier = crypto.randomUUID() + crypto.randomUUID();
      const authorization = new URL(`${fixture.base}/api/auth/oauth2/authorize`);
      for (const [key, value] of Object.entries({
        client_id: clientID,
        response_type: "code",
        redirect_uri: callback,
        scope: "kabiro:read kabiro:work offline_access",
        resource: kabiroMCPResource(fixture.base),
        state: crypto.randomUUID(),
        code_challenge_method: "S256",
        code_challenge: new Bun.CryptoHasher("sha256").update(verifier).digest("base64url"),
      }))
        authorization.searchParams.set(key, value);
      const prompted = await fetch(authorization, { headers: { cookie }, redirect: "manual" });
      expect(prompted.status).toBe(302);
      const consentURL = new URL(prompted.headers.get("location") ?? "", fixture.base);
      const consent = await localIdentity.mcpConsent(
        new Request(fixture.base, { headers: { cookie } }),
        consentURL.search.slice(1),
        true,
        true,
      );
      const code = new URL(consent.url).searchParams.get("code");
      if (!code) throw new Error("No authorization code from consent");
      const exchange = await fetch(`${fixture.base}/api/auth/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientID,
          code,
          code_verifier: verifier,
          redirect_uri: callback,
          resource: kabiroMCPResource(fixture.base),
        }),
      });
      expect(exchange.status).toBe(200);
      const tokens = (await exchange.json()) as { access_token: string; refresh_token: string };
      return {
        userID: session.user.id,
        sessionID: session.session.id,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
      };
    }

    grants.developer = await issueGrant(devUser.email, devPassword);
    grants.emergency = await issueGrant(
      process.env["KABIRO_ADMIN_EMAIL"] ?? "admin@kabiro.local",
      process.env["KABIRO_ADMIN_PASSWORD"] ?? "kabiro-local-password",
    );
    expect(grants.emergency.userID).toBe(emergencyAdministratorID);
    currentHandler = ssoIdentity.auth.handler;
  }, 60_000);

  afterAll(async () => {
    await server?.stop(true);
    await database?.client.end({ timeout: 2 });
    await fixture?.dispose();
    if (previousBase === undefined) delete process.env["KABIRO_BASE_URL"];
    else process.env["KABIRO_BASE_URL"] = previousBase;
  });

  test.each([
    {
      name: "rejects non-emergency password session under active SSO",
      account: "developer" as const,
      loginMethod: "password",
      ageHours: 0,
      allowed: false,
    },
    {
      name: "rejects expired SSO session under active SSO",
      account: "developer" as const,
      loginMethod: "sso",
      ageHours: 25,
      allowed: false,
    },
    {
      name: "rejects identity-test session under active SSO",
      account: "developer" as const,
      loginMethod: "identity-test",
      ageHours: 0,
      allowed: false,
    },
    {
      name: "allows fresh SSO session under active SSO",
      account: "developer" as const,
      loginMethod: "sso",
      ageHours: 1,
      allowed: true,
    },
    {
      name: "allows emergency administrator password session under active SSO",
      account: "emergency" as const,
      loginMethod: "password",
      ageHours: 0,
      allowed: true,
    },
  ])("$name", async ({ account, loginMethod, ageHours, allowed }) => {
    if (!fixture || !database || !ssoIdentity) throw new Error("Fixture not initialized");
    const grant = grants[account];
    if (!grant) throw new Error(`Grant missing for ${account}`);
    await database.client`
      UPDATE auth.session
      SET login_method=${loginMethod},
          authenticated_at=now() - (${ageHours} * interval '1 hour'),
          expires_at=now() + interval '1 day'
      WHERE id=${grant.sessionID}`;

    const request = new Request(kabiroMCPResource(fixture.base), {
      headers: { authorization: `Bearer ${grant.accessToken}` },
    });
    if (allowed) {
      const session = await ssoIdentity.mcpSession(request);
      expect(session.userID).toBe(grant.userID);
      expect(session.sessionID).toBe(grant.sessionID);
    } else {
      await expect(ssoIdentity.mcpSession(request)).rejects.toThrow("revoked");
    }

    const refreshed = await fetch(`${fixture.base}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientID,
        refresh_token: grant.refreshToken,
        resource: kabiroMCPResource(fixture.base),
      }),
    });
    if (allowed) {
      expect(refreshed.status).toBe(200);
      const next = (await refreshed.json()) as { access_token: string; refresh_token?: string };
      expect(typeof next.access_token).toBe("string");
      grant.accessToken = next.access_token;
      if (next.refresh_token) grant.refreshToken = next.refresh_token;
    } else {
      expect(refreshed.status).toBe(401);
    }
  });
});
