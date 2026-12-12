import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { identityConfiguration } from "#domain/identity";
import { createIdentityConfiguration } from "../../apps/kabiro/src/platform/access/identity-configuration";
import { oidcProviderFixture } from "../fixtures/auth-providers";
import { kabiroProcess } from "../fixtures/kabiro-process";

type StoreValue = {
  commandID: string;
  fingerprint: string;
  configuration: ReturnType<typeof identityConfiguration.parse>;
};

const extractCookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");

const memSecrets = (vault: Map<string, StoreValue>) => ({
  configured: true,
  read: async (key: string) => vault.get(key),
  create: async (key: string, value: StoreValue) => {
    vault.set(key, value);
  },
});

test("identity configuration validates origins, masks secrets, rejects untested OIDC and publishes one concurrent activation", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect();
  const vault = new Map<string, StoreValue>();
  const control = createIdentityConfiguration(database, "identity-hmac-key", memSecrets(vault), [
    "https://identity.example.test",
  ]);
  try {
    await control.bootstrap();
    const [manager] = await database.client<{ id: string }[]>`
      SELECT user_id AS id FROM kabiro.account_access WHERE administrator_since IS NOT NULL`;
    if (!manager) throw new Error("Emergency administrator missing");
    const admin = manager.id;

    const first = {
      commandID: crypto.randomUUID(),
      version: 0,
      configuration: identityConfiguration.parse({ mode: "local", sessionDays: 14 }),
    };
    const second = {
      commandID: crypto.randomUUID(),
      version: 0,
      configuration: identityConfiguration.parse({ mode: "local", sessionDays: 30 }),
    };
    await control.save(admin, first);
    await expect(control.save(admin, first)).rejects.toThrow("reused");
    await control.save(admin, second);

    const testSessionID = crypto.randomUUID();
    await database.client`INSERT INTO auth.session(id,user_id,token,expires_at,login_method)
      VALUES(${testSessionID},${admin},${crypto.randomUUID()},now()+interval '1 day','identity-test')`;

    // Concurrent activation of two candidates publishes exactly one version and clears test sessions.
    const settled = await Promise.allSettled([
      control.activate(admin, first.commandID),
      control.activate(admin, second.commandID),
    ]);
    expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(settled.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(
      await database.client`SELECT id FROM auth.session WHERE id=${testSessionID}`,
    ).toHaveLength(0);
    expect((await control.view(admin)).version).toBe(1);

    // Stale version and non-HTTPS issuer are rejected; untested OIDC cannot activate; secrets stay masked.
    await expect(control.save(admin, { ...first, commandID: crypto.randomUUID() })).rejects.toThrow(
      "settings changed",
    );
    const oidc = {
      commandID: crypto.randomUUID(),
      version: 1,
      configuration: identityConfiguration.parse({
        mode: "oidc",
        sessionDays: 7,
        issuer: "https://identity.example.test",
        clientID: "client",
        clientSecret: "protected-provider-secret",
        domain: "company.test",
      }),
    };
    await control.save(admin, oidc);
    await expect(control.activate(admin, oidc.commandID)).rejects.toThrow(
      "Complete the sign-in check",
    );
    await expect(
      control.save(admin, {
        ...oidc,
        commandID: crypto.randomUUID(),
        configuration: { ...oidc.configuration, issuer: "http://127.0.0.1" },
      }),
    ).rejects.toThrow("HTTPS");
    const rows =
      await database.client`SELECT payload::text AS payload FROM kabiro.installation_setting WHERE key='identity_configuration_candidates'`;
    expect(JSON.stringify(rows)).not.toContain("protected-provider-secret");
    expect(JSON.stringify(await control.view(admin))).not.toContain("protected-provider-secret");
  } finally {
    await database.client.end();
    await fixture.dispose();
  }
}, 60_000);

test("OIDC candidate sign-in check survives restart, activates live SSO and falls back to emergency-only on secret outage", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect();
  const provider = await oidcProviderFixture();
  const previousBase = process.env["KABIRO_BASE_URL"];
  process.env["KABIRO_BASE_URL"] = fixture.base;
  const vault = new Map<string, StoreValue>();
  let control = createIdentityConfiguration(database, "oidc-key", memSecrets(vault), [
    provider.issuer,
  ]);
  let server: ReturnType<typeof Bun.serve> | undefined;
  const post = (path: string, body: unknown, cookie = "") =>
    fetch(`${fixture.base}/api/auth/${path}`, {
      method: "POST",
      headers: { origin: fixture.base, cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  try {
    await control.bootstrap();
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: Number(new URL(fixture.base).port),
      fetch: (request) => control.handler(request),
    });
    const login = await post("sign-in/email", {
      email: process.env["KABIRO_ADMIN_EMAIL"] ?? "admin@kabiro.local",
      password: process.env["KABIRO_ADMIN_PASSWORD"] ?? "kabiro-local-password",
    });
    expect(login.status).toBe(200);
    const adminCookie = extractCookies(login);
    const admin = await control.session(
      new Request(fixture.base, { headers: { cookie: adminCookie } }),
    );
    if (!admin) throw new Error("Emergency session missing");

    const configuration = identityConfiguration.parse({
      mode: "oidc",
      sessionDays: 7,
      issuer: provider.issuer,
      clientID: "owned-kabiro",
      clientSecret: "owned-oidc-client-secret",
      domain: "company.test",
    });
    const candidateID = crypto.randomUUID();
    await control.save(admin.user.id, { commandID: candidateID, version: 0, configuration });
    const start = await post("sign-in/sso", { setupCommandID: candidateID }, adminCookie);
    expect(start.status).toBe(200);
    const { url } = (await start.json()) as { url: string };
    const callback = provider.callback(url, {
      subject: "company-a",
      email: "company-a@company.test",
    });

    // Restart controller before callback to verify candidate hydration from DB + OpenBao.
    control = createIdentityConfiguration(database, "oidc-key", memSecrets(vault), [
      provider.issuer,
    ]);
    const cbRes = await fetch(callback, {
      redirect: "manual",
      headers: { cookie: `${adminCookie}; ${extractCookies(start)}; kabiro.state=unrelated` },
    });
    expect(cbRes.headers.get("location")).toBe(`${fixture.base}/?identity-check=${candidateID}`);
    expect(
      (await control.view(admin.user.id)).candidates.find((c) => c.commandID === candidateID)
        ?.tested,
    ).toBe(true);
    expect(
      await control.session(
        new Request(fixture.base, { headers: { cookie: extractCookies(cbRes) } }),
      ),
    ).toBeNull();

    // Activate tested OIDC setup and verify live company SSO sign-in.
    expect((await control.activate(admin.user.id, candidateID)).mode).toBe("oidc");
    expect(await control.currentPolicy()).toEqual({
      sessionDays: 7,
      companySignIn: true,
      emergencyOnly: false,
    });
    const normal = await post("sign-in/sso", {});
    expect(normal.status).toBe(200);
    const normalBody = (await normal.json()) as { url: string };
    const company = await fetch(
      provider.callback(normalBody.url, { subject: "company-a", email: "company-a@company.test" }),
      { redirect: "manual", headers: { cookie: extractCookies(normal) } },
    );
    const session = await control.session(
      new Request(fixture.base, { headers: { cookie: extractCookies(company) } }),
    );
    expect(session?.systemManager).toBe(false);

    // OpenBao outage falls back to emergency-only: emergency admin stays signed in, member blocked.
    const unavailable = createIdentityConfiguration(
      database,
      "oidc-key",
      {
        configured: true,
        read: async () => {
          throw new Error("Store unavailable");
        },
        create: async () => {
          throw new Error("Store unavailable");
        },
      },
      [provider.issuer],
    );
    await unavailable.bootstrap();
    expect(await unavailable.currentPolicy()).toEqual({
      sessionDays: 7,
      companySignIn: true,
      emergencyOnly: true,
    });
    expect(
      await unavailable.session(new Request(fixture.base, { headers: { cookie: adminCookie } })),
    ).not.toBeNull();
    expect(
      await unavailable.session(
        new Request(fixture.base, { headers: { cookie: extractCookies(company) } }),
      ),
    ).toBeNull();
  } finally {
    await server?.stop(true);
    await provider.dispose();
    if (previousBase === undefined) delete process.env["KABIRO_BASE_URL"];
    else process.env["KABIRO_BASE_URL"] = previousBase;
    await database.client.end();
    await fixture.dispose();
  }
}, 60_000);

describe("createIdentityConfiguration currentPolicy and onSessionsInvalidated", () => {
  let fixture: Awaited<ReturnType<typeof kabiroProcess>> | undefined;
  let database: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]> | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let previousBase: string | undefined;
  let control: ReturnType<typeof createIdentityConfiguration> | undefined;
  let adminID = "";
  let invalidations = 0;
  let failInvalidation = false;
  const vault = new Map<string, StoreValue>();

  beforeAll(async () => {
    fixture = await kabiroProcess();
    database = fixture.connect();
    previousBase = process.env["KABIRO_BASE_URL"];
    process.env["KABIRO_BASE_URL"] = fixture.base;
    control = createIdentityConfiguration(
      database,
      "invalidation-hmac-key",
      memSecrets(vault),
      [],
      {
        onSessionsInvalidated: async () => {
          invalidations++;
          if (failInvalidation) throw new Error("Simulated listener error");
        },
      },
    );
    await control.bootstrap();
    const [manager] = await database.client<{ id: string }[]>`
      SELECT user_id AS id FROM kabiro.account_access WHERE administrator_since IS NOT NULL`;
    if (!manager) throw new Error("Emergency administrator missing");
    adminID = manager.id;
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: Number(new URL(fixture.base).port),
      fetch: (request) => {
        if (!control) throw new Error("Control missing");
        return control.handler(request);
      },
    });
  }, 60_000);

  afterAll(async () => {
    await server?.stop(true);
    await database?.client.end();
    await fixture?.dispose();
    if (previousBase === undefined) delete process.env["KABIRO_BASE_URL"];
    else process.env["KABIRO_BASE_URL"] = previousBase;
  });

  test.each([
    {
      name: "activate fires onSessionsInvalidated once and refreshes currentPolicy",
      kind: "activate" as const,
      shouldFailListener: false,
      expectedDelta: 1,
    },
    {
      name: "POST /api/auth/sign-out fires onSessionsInvalidated on 2xx",
      kind: "sign-out" as const,
      shouldFailListener: false,
      expectedDelta: 1,
    },
    {
      name: "POST /api/auth/sign-out swallows listener errors without breaking 200 response",
      kind: "sign-out" as const,
      shouldFailListener: true,
      expectedDelta: 1,
    },
    {
      name: "GET /api/auth/get-session does not fire onSessionsInvalidated",
      kind: "get-session" as const,
      shouldFailListener: false,
      expectedDelta: 0,
    },
  ])("$name", async ({ kind, shouldFailListener, expectedDelta }) => {
    if (!fixture || !control) throw new Error("Fixture not initialized");
    failInvalidation = shouldFailListener;
    const before = invalidations;

    if (kind === "activate") {
      const commandID = crypto.randomUUID();
      await control.save(adminID, {
        commandID,
        version: 0,
        configuration: identityConfiguration.parse({ mode: "local", sessionDays: 14 }),
      });
      await control.activate(adminID, commandID);
      expect(invalidations - before).toBe(expectedDelta);
      expect((await control.currentPolicy()).sessionDays).toBe(14);
      return;
    }

    const login = await fetch(`${fixture.base}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: fixture.base, "content-type": "application/json" },
      body: JSON.stringify({
        email: process.env["KABIRO_ADMIN_EMAIL"] ?? "admin@kabiro.local",
        password: process.env["KABIRO_ADMIN_PASSWORD"] ?? "kabiro-local-password",
      }),
    });
    const cookie = extractCookies(login);
    const res =
      kind === "sign-out"
        ? await fetch(`${fixture.base}/api/auth/sign-out`, {
            method: "POST",
            headers: { origin: fixture.base, cookie, "content-type": "application/json" },
            body: "{}",
          })
        : await fetch(`${fixture.base}/api/auth/get-session`, { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(invalidations - before).toBe(expectedDelta);
  });
});
