import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";
import { personalWorkspaceIdentity } from "#domain/digests";
import { identityConfiguration } from "#domain/identity";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import { createIdentityConfiguration } from "../../apps/kabiro/src/platform/access/identity-configuration";
import { createProjectAppPreviews } from "../../apps/kabiro/src/platform/access/runtime";
import { createMembershipCommands } from "../../apps/kabiro/src/platform/access/service";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { oidcProviderFixture } from "../fixtures/auth-providers";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { authenticatedBootstrap, callKabiroFunction } from "../fixtures/server-functions";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";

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

const adminCredentials = () => ({
  email: process.env["KABIRO_ADMIN_EMAIL"] ?? "admin@kabiro.local",
  password: process.env["KABIRO_ADMIN_PASSWORD"] ?? "kabiro-local-password",
});

async function withProcessDb<T>(
  fn: (
    proc: Awaited<ReturnType<typeof kabiroProcess>>,
    database: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>,
  ) => Promise<T>,
): Promise<T> {
  return withOwnedResource(kabiroProcess, async (proc) => {
    const database = proc.connect();
    try {
      return await fn(proc, database);
    } finally {
      await database.client.end();
    }
  });
}

async function signInEmail(base: string, email: string, password: string) {
  return fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { origin: base, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
}

test("Product leads manage without code, cannot self-upgrade, and serialize last-manager removal", async () => {
  await withProcessDb(async (proc, database) => {
    await proc.start();
    const cookie = await proc.signIn();
    const call = <T extends Parameters<typeof callKabiroFunction>[1]>(
      name: T,
      args: Parameters<typeof callKabiroFunction<T>>[2],
      session = cookie,
    ) => callKabiroFunction(proc.base, name, args, { cookie: session });
    const command = (path: string, session = cookie, method = "GET", body?: unknown) =>
      fetch(`${proc.base}${path}`, {
        method,
        headers: { cookie: session, origin: proc.base, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const account = async (name: string) => {
      const email = `${crypto.randomUUID()}@kabiro.local`;
      const password = "owned-access-password-not-a-secret";
      const { id } = z
        .object({ id: z.uuid() })
        .parse(await serverCall(call("createAccount", [{ name, email, password }])));
      const login = await signInEmail(proc.base, email, password);
      expect(login.status).toBe(200);
      return { id, email, cookie: extractCookies(login) };
    };

    const [lead, developer, otherLead] = [
      await account("Product lead"),
      await account("Developer"),
      await account("Other lead"),
    ];
    const { projectId: projectID } = await seedProjectGraph(database.client, {
      existingUserId: lead.id,
      projectName: "Enterprise access",
      membership: false,
    });

    // Negative checks of retired adapters, not compatibility calls.
    for (const [path, method, body] of [
      ["/api/admin/users", "GET", undefined],
      [
        "/api/admin/users",
        "POST",
        {
          name: "Must not be created",
          email: "retired@fixture.test",
          password: "retired-transport-must-not-create",
        },
      ],
      ["/api/security/session", "GET", undefined],
      ["/api/security/authentication", "GET", undefined],
      ["/api/security/sessions/end", "POST", undefined],
      ["/api/security/configuration", "GET", undefined],
      [`/api/projects/${projectID}/members`, "GET", undefined],
      [`/api/projects/${projectID}/members`, "POST", { email: lead.email, role: "developer" }],
    ] as const)
      expect((await command(path, cookie, method, body)).status).toBe(404);

    expect(
      await call("saveProjectMember", [
        projectID,
        { email: lead.email, role: "product-contributor", manageProject: true },
      ]),
    ).toMatchObject({ ok: true });
    expect(await call("getProjectMembers", [projectID], lead.cookie)).toMatchObject({ ok: true });

    await database.client`UPDATE auth.session SET authenticated_at=now()-interval '6 minutes' WHERE user_id=${lead.id}`;
    expect(
      await call(
        "saveProjectMember",
        [projectID, { email: developer.email, role: "developer" }],
        lead.cookie,
      ),
    ).toMatchObject({ ok: false, status: 403 });
    expect(await call("removeProjectMember", [projectID, developer.id], lead.cookie)).toMatchObject(
      { ok: false, status: 403 },
    );

    await database.client`UPDATE auth.session SET authenticated_at=now() WHERE user_id=${lead.id}`;
    expect(
      await call(
        "saveProjectMember",
        [projectID, { email: lead.email, role: "developer", manageProject: true }],
        lead.cookie,
      ),
    ).toMatchObject({ ok: false, status: 403 });

    const access = createAccessController(database);
    expect(await access.canDevelop(lead.id, projectID)).toBe(false);
    await expect(access.requireDevelopment(lead.id, projectID)).rejects.toThrow(
      "Developer access required",
    );
    expect(await call("getRepositoryDocuments", [projectID], lead.cookie)).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(
      await call(
        "saveProjectMember",
        [projectID, { email: developer.email, role: "developer" }],
        lead.cookie,
      ),
    ).toMatchObject({ ok: true });
    expect(await access.canDevelop(developer.id, projectID)).toBe(true);
    expect(await call("getProjectMembers", [projectID], developer.cookie)).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(await call("removeProjectMember", [projectID, lead.id])).toMatchObject({
      ok: false,
      status: 409,
    });
    expect(
      await call(
        "saveProjectMember",
        [projectID, { email: otherLead.email, role: "product-contributor", manageProject: true }],
        lead.cookie,
      ),
    ).toMatchObject({ ok: true });

    const memberships = createMembershipCommands(database);
    const removed = await Promise.allSettled(
      [lead, otherLead].map((person) =>
        memberships.change({
          projectID,
          actorID: lead.id,
          target: { email: person.email, role: "product-contributor", manageProject: false },
        }),
      ),
    );
    expect(removed.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(
      await database.client`SELECT user_id FROM kabiro.project_membership WHERE project_id=${projectID} AND manage_project`,
    ).toHaveLength(1);

    await database.client`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${developer.id}`;
    await expect(access.requireDevelopment(developer.id, projectID)).rejects.toThrow(
      "Account access is disabled",
    );
    expect(await serverCall(call("getBootstrap", [], developer.cookie))).toMatchObject({
      session: null,
    });
  });
}, 60_000);

test("browser session termination leaves admitted work valid; account disablement fences work and new login", async () => {
  await withProcessDb(async (fixture, database) => {
    await fixture.start();
    const adminCookie = await fixture.signIn();
    const {
      session: {
        user: { id: admin },
      },
    } = (await authenticatedBootstrap(fixture.base, { cookie: adminCookie })) as {
      session: { user: { id: string } };
    };
    const email = `${crypto.randomUUID()}@kabiro.local`;
    const password = "owned-session-password-value";
    const { id: userID } = await serverCall(
      callKabiroFunction(
        fixture.base,
        "createAccount",
        [{ name: "Owned session", email, password }],
        { cookie: adminCookie },
      ),
    );
    const login = await signInEmail(fixture.base, email, password);
    expect(login.status).toBe(200);
    const cookie = extractCookies(login);
    const { projectId: projectID } = await seedProjectGraph(database.client, {
      existingUserId: userID,
      projectName: "Sessions",
      membership: { role: "developer", manageProject: false, updatedBy: admin },
    });
    const conversationID = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.ticket_conversation(id,project_id,created_by) VALUES(${conversationID},${projectID},${userID})`;

    const store = createAgentTurnStore(database);
    const { turn } = await store.admit(
      {
        kind: "project-message",
        commandId: crypto.randomUUID(),
        projectId: projectID,
        createdBy: userID,
        conversationId: conversationID,
        ticketId: null,
        text: "Owned background work",
      },
      { mode: "plan", conversationVersion: 1, modelId: "owned", skillRevisionIds: [] },
    );
    const owned = await store.claimPending(turn.id);
    if (!owned?.ownerToken) throw new Error("Turn not owned");
    expect(await store.beginDispatch(owned.id, owned.ownerToken)).not.toBeNull();

    await serverCall(
      callKabiroFunction(fixture.base, "endAccountSessions", [userID], { cookie: adminCookie }),
    );
    expect(await store.validateExecution(owned.id, owned.ownerToken)).toBe(true);
    expect(
      await (await fetch(`${fixture.base}/api/auth/get-session`, { headers: { cookie } })).json(),
    ).toBeNull();

    const another = await signInEmail(fixture.base, email, password);
    expect(another.status).toBe(200);
    await serverCall(
      callKabiroFunction(fixture.base, "endOwnSessions", [], { cookie: extractCookies(another) }),
    );
    expect(await store.validateExecution(owned.id, owned.ownerToken)).toBe(true);

    await serverCall(
      callKabiroFunction(fixture.base, "setAccountAccess", [userID, true], { cookie: adminCookie }),
    );
    expect(await store.validateExecution(owned.id, owned.ownerToken)).toBe(false);
    expect(await database.client`SELECT id FROM auth.session WHERE user_id=${userID}`).toHaveLength(
      0,
    );
    expect((await signInEmail(fixture.base, email, password)).status).toBe(403);

    await serverCall(
      callKabiroFunction(fixture.base, "setAccountAccess", [userID, false], {
        cookie: adminCookie,
      }),
    );
    expect((await signInEmail(fixture.base, email, password)).status).toBe(200);
    expect(
      await callKabiroFunction(fixture.base, "setAccountAccess", [admin, true], {
        cookie: adminCookie,
      }),
    ).toMatchObject({ ok: false, status: 409 });

    const [fresh] = await database.client<
      Array<{ id: string }>
    >`SELECT id FROM auth.session WHERE user_id=${admin}`;
    if (!fresh) throw new Error("Admin session missing");
    await database.client`UPDATE auth.session SET authenticated_at=now()-interval '10 minutes' WHERE id=${fresh.id}`;
    expect(
      await callKabiroFunction(fixture.base, "setAccountAccess", [userID, true], {
        cookie: adminCookie,
      }),
    ).toMatchObject({ ok: false, status: 403 });
  });
}, 60_000);

test("personal App previews stay private until shared and current Project development rights remain required", async () => {
  await withProcessDb(async (proc, database) => {
    await proc.start();
    const { userId: owner, projectId: project } = await seedProjectGraph(database.client, {
      userName: "Preview member",
      projectName: "Preview",
      membership: { role: "developer", manageProject: false },
    });
    const [contributor, stranger, collaborator] = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ];
    for (const id of [contributor, stranger, collaborator])
      await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Preview member',${`${id}@kabiro.local`})`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${project},${contributor},'product-contributor',${owner}),(${project},${collaborator},'developer',${owner})`;

    const workspace = personalWorkspaceIdentity(project, owner).workspaceID;
    await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
      VALUES(${workspace},${project},'personal',${owner},'main',${"a".repeat(40)},${owner})`;
    const attempt = await recordUncreatedWorkspaceAttempt(database, {
      workspaceID: workspace,
      generation: 1,
      createdBy: owner,
      parentHash: "b".repeat(64),
      childHash: "c".repeat(64),
      connectorURL: "wss://owned-preview.kabiro.invalid/internal/runtime-connect",
    });

    const access = createAccessController(database);
    await expect(access.requireRuntime(contributor, attempt, "app")).rejects.toThrow(
      "Developer access required",
    );
    await expect(access.requireRuntime(collaborator, attempt, "app")).rejects.toThrow(
      "Workspace not found",
    );
    const previews = createProjectAppPreviews(database, (id) =>
      id === attempt ? ["app", "app-api"] : [],
    );
    expect(await previews(project, contributor)).toEqual([]);
    expect(await previews(project, collaborator)).toEqual([]);
    await access.requireRuntime(owner, attempt, "app");
    const visible = await previews(project, owner);
    expect(visible).toHaveLength(2);
    expect(visible[0]).toMatchObject({ attemptID: attempt, projectID: project, channel: "app" });
    expect(Object.keys(visible[0] ?? {}).sort()).toEqual([
      "attemptID",
      "channel",
      "label",
      "projectID",
      "state",
    ]);
    await expect(previews(project, stranger)).rejects.toThrow("Project not found");
    await expect(access.requireRuntime(contributor, attempt, "ide")).rejects.toThrow(
      "Developer access required",
    );
    await expect(access.requireRuntime(contributor, attempt)).rejects.toThrow(
      "Developer access required",
    );
    await expect(access.requireRuntime(stranger, attempt, "app")).rejects.toThrow(
      "Project not found",
    );
    await access.requireRuntime(owner, attempt, "ide");

    await database.client`DELETE FROM kabiro.project_membership WHERE user_id=${contributor} AND project_id=${project}`;
    await expect(access.requireRuntime(contributor, attempt, "app")).rejects.toThrow(
      "Project not found",
    );
    await expect(previews(project, contributor)).rejects.toThrow("Project not found");

    await database.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${project} AND user_id=${collaborator}`;
    expect(await previews(project, collaborator)).toEqual([]);
    await expect(access.requireRuntime(collaborator, attempt, "app")).rejects.toThrow(
      "Developer access required",
    );
  });
}, 60_000);

test("identity configuration validates origins, masks secrets, rejects untested OIDC and publishes one concurrent activation", async () => {
  await withProcessDb(async (_fixture, database) => {
    const control = createIdentityConfiguration(
      database,
      "identity-hmac-key",
      memSecrets(new Map<string, StoreValue>()),
      ["https://identity.example.test"],
    );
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
  });
}, 60_000);

test("OIDC candidate sign-in check survives restart, activates live SSO and falls back to emergency-only on secret outage", async () => {
  await withProcessDb(async (fixture, database) => {
    await withOwnedResource(oidcProviderFixture, async (provider) => {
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
      const sessionFor = (target: ReturnType<typeof createIdentityConfiguration>, cookie: string) =>
        target.session(new Request(fixture.base, { headers: { cookie } }));

      try {
        await control.bootstrap();
        server = Bun.serve({
          hostname: "127.0.0.1",
          port: Number(new URL(fixture.base).port),
          fetch: (request) => control.handler(request),
        });
        const login = await post("sign-in/email", adminCredentials());
        expect(login.status).toBe(200);
        const adminCookie = extractCookies(login);
        const admin = await sessionFor(control, adminCookie);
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

        control = createIdentityConfiguration(database, "oidc-key", memSecrets(vault), [
          provider.issuer,
        ]);
        const cbRes = await fetch(callback, {
          redirect: "manual",
          headers: { cookie: `${adminCookie}; ${extractCookies(start)}; kabiro.state=unrelated` },
        });
        expect(cbRes.headers.get("location")).toBe(
          `${fixture.base}/?identity-check=${candidateID}`,
        );
        expect(
          (await control.view(admin.user.id)).candidates.find((c) => c.commandID === candidateID)
            ?.tested,
        ).toBe(true);
        expect(await sessionFor(control, extractCookies(cbRes))).toBeNull();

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
          provider.callback(normalBody.url, {
            subject: "company-a",
            email: "company-a@company.test",
          }),
          { redirect: "manual", headers: { cookie: extractCookies(normal) } },
        );
        expect((await sessionFor(control, extractCookies(company)))?.systemManager).toBe(false);

        const failStore = async () => {
          throw new Error("Store unavailable");
        };
        const unavailable = createIdentityConfiguration(
          database,
          "oidc-key",
          { configured: true, read: failStore, create: failStore },
          [provider.issuer],
        );
        await unavailable.bootstrap();
        expect(await unavailable.currentPolicy()).toEqual({
          sessionDays: 7,
          companySignIn: true,
          emergencyOnly: true,
        });
        expect(await sessionFor(unavailable, adminCookie)).not.toBeNull();
        expect(await sessionFor(unavailable, extractCookies(company))).toBeNull();
      } finally {
        await server?.stop(true);
        if (previousBase === undefined) delete process.env["KABIRO_BASE_URL"];
        else process.env["KABIRO_BASE_URL"] = previousBase;
      }
    });
  });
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

  beforeAll(async () => {
    fixture = await kabiroProcess();
    database = fixture.connect();
    previousBase = process.env["KABIRO_BASE_URL"];
    process.env["KABIRO_BASE_URL"] = fixture.base;
    control = createIdentityConfiguration(
      database,
      "invalidation-hmac-key",
      memSecrets(new Map<string, StoreValue>()),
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

    const { email, password } = adminCredentials();
    const cookie = extractCookies(await signInEmail(fixture.base, email, password));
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
