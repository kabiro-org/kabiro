import { expect, test } from "bun:test";
import { hashPassword } from "better-auth/crypto";
import { z } from "zod";
import { emergencyAdministratorID, identityPolicyFromEnv, PasswordChangeError } from "#auth/policy";
import { createKabiroAuth } from "#auth/server";
import { personalWorkspaceIdentity } from "#domain/digests";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { createProjectService } from "../../apps/kabiro/src/planning/projects/service";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import { createForgeIdentityRoutes } from "../../apps/kabiro/src/platform/access/forge";
import { createAccessRevocation } from "../../apps/kabiro/src/platform/access/revocation";
import { createProjectAppPreviews } from "../../apps/kabiro/src/platform/access/runtime";
import {
  createAccessService,
  createMembershipCommands,
} from "../../apps/kabiro/src/platform/access/service";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { oidcProviderFixture } from "../fixtures/auth-providers";
import {
  seedDeveloper,
  seedProjectGraph,
  seedUser,
  uid,
  withEnv,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { authenticatedBootstrap, callKabiroFunction } from "../fixtures/server-functions";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";

const extractCookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");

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

    await database.client`UPDATE auth."user" SET disabled_at=now() WHERE id=${developer.id}`;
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
    if (!owned) throw new Error("Turn not owned");
    expect(await store.beginDispatch(owned.id)).not.toBeNull();

    await serverCall(
      callKabiroFunction(fixture.base, "endAccountSessions", [userID], { cookie: adminCookie }),
    );
    expect(await store.validateExecution(owned.id)).toBe(true);
    expect(
      await (await fetch(`${fixture.base}/api/auth/get-session`, { headers: { cookie } })).json(),
    ).toBeNull();

    const another = await signInEmail(fixture.base, email, password);
    expect(another.status).toBe(200);
    await serverCall(
      callKabiroFunction(fixture.base, "endOwnSessions", [], { cookie: extractCookies(another) }),
    );
    expect(await store.validateExecution(owned.id)).toBe(true);

    await serverCall(
      callKabiroFunction(fixture.base, "setAccountAccess", [userID, true], { cookie: adminCookie }),
    );
    expect(await store.validateExecution(owned.id)).toBe(false);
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
    const contributor = await seedDeveloper(database.client, project, owner, {
      name: "Preview member",
      role: "product-contributor",
    });
    const collaborator = await seedDeveloper(database.client, project, owner, {
      name: "Preview member",
    });
    const stranger = await seedUser(database.client, { name: "Preview member" });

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

test("env-configured OIDC authenticates company SSO and sign-out fires onSessionsInvalidated", async () => {
  await withProcessDb(async (fixture, database) => {
    await withOwnedResource(oidcProviderFixture, async (provider) => {
      let invalidations = 0;
      const policy = identityPolicyFromEnv({
        KABIRO_SESSION_DAYS: "14",
        KABIRO_OIDC_ISSUER: provider.issuer,
        KABIRO_OIDC_CLIENT_ID: "owned-kabiro",
        KABIRO_OIDC_CLIENT_SECRET: "owned-oidc-client-secret",
        KABIRO_OIDC_DOMAIN: "company.test",
      });
      await withEnv({ KABIRO_BASE_URL: fixture.base }, async () => {
        const auth = createKabiroAuth(database, policy, {
          onSessionsInvalidated: () => {
            invalidations++;
          },
        });
        await auth.bootstrap();
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: Number(new URL(fixture.base).port),
          fetch: (request) => auth.handler(request),
        });
        try {
          expect(await auth.currentPolicy()).toEqual({ sessionDays: 14, companySignIn: true });
          const normal = await fetch(`${fixture.base}/api/auth/sign-in/sso`, {
            method: "POST",
            headers: { origin: fixture.base, "content-type": "application/json" },
            body: "{}",
          });
          expect(normal.status).toBe(200);
          const { url } = (await normal.json()) as { url: string };
          const company = await fetch(
            provider.callback(url, { subject: "company-a", email: "company-a@company.test" }),
            { redirect: "manual", headers: { cookie: extractCookies(normal) } },
          );
          const companyCookie = extractCookies(company);
          expect(
            (await auth.session(new Request(fixture.base, { headers: { cookie: companyCookie } })))
              ?.systemManager,
          ).toBe(false);
          const signOut = await fetch(`${fixture.base}/api/auth/sign-out`, {
            method: "POST",
            headers: {
              origin: fixture.base,
              cookie: companyCookie,
              "content-type": "application/json",
            },
            body: "{}",
          });
          expect(signOut.status).toBe(200);
          expect(invalidations).toBe(1);
        } finally {
          await server.stop(true);
        }
      });
    });
  });
}, 60_000);

test(
  "self-service password rotation, managed account creation, and administrator password bootstrap",
  () =>
    withProcessDb(async (proc, database) => {
      const initial = "initial-password-for-owned-test";
      const rotated = "rotated-password-for-owned-test";
      await withEnv({ KABIRO_BASE_URL: proc.base }, async () => {
        const identity = createKabiroAuth(database);
        const login = async (email: string, password: string, auth = identity) => {
          const response = await auth.auth.handler(
            new Request(`${proc.base}/api/auth/sign-in/email`, {
              method: "POST",
              headers: { origin: proc.base, "content-type": "application/json" },
              body: JSON.stringify({ email, password }),
            }),
          );
          return { status: response.status, cookie: extractCookies(response) };
        };
        await identity.bootstrap();
        const person = await identity.createManagedUser({
          name: "Owned rotation",
          email: "rotation@password.test",
          password: initial,
        });
        if (!person) throw new Error("Account missing");
        await expect(
          identity.createManagedUser({ name: "Dup", email: person.email, password: initial }),
        ).rejects.toMatchObject({ code: "23505" });

        const [here, other] = [
          await login(person.email, initial),
          await login(person.email, initial),
        ];
        expect([here.status, other.status]).toEqual([200, 200]);
        const current = (
          await identity.auth.api.getSession({ headers: new Headers({ cookie: here.cookie }) })
        )?.session.id;
        if (!current) throw new Error("Session missing");

        for (const [args, kind] of [
          [
            { currentPassword: "wrong", newPassword: rotated, confirmPassword: rotated },
            "wrong-password",
          ],
          [{ currentPassword: initial, newPassword: "short", confirmPassword: "short" }, "refused"],
          [
            { currentPassword: initial, newPassword: rotated, confirmPassword: "mismatch-123456" },
            "refused",
          ],
          [{ currentPassword: initial, newPassword: initial, confirmPassword: initial }, "refused"],
        ] as const) {
          const err = await identity.changePassword(person.id, current, args).catch((e) => e);
          expect(err).toBeInstanceOf(PasswordChangeError);
          expect((err as PasswordChangeError).kind).toBe(kind);
        }

        // Stale session & SSO sessions are refused
        await database.client`UPDATE auth.session SET authenticated_at=now()-interval '10 minutes' WHERE id=${current}`;
        await expect(
          identity.changePassword(person.id, current, {
            currentPassword: initial,
            newPassword: rotated,
            confirmPassword: rotated,
          }),
        ).rejects.toMatchObject({ kind: "unavailable" });
        await database.client`UPDATE auth.session SET authenticated_at=now() WHERE id=${current}`;
        const ssoSession = uid();
        await database.client`INSERT INTO auth.session(id,expires_at,token,user_id,login_method)
          VALUES(${ssoSession},now()+interval '1 day',${uid()},${person.id},'sso')`;
        await expect(
          identity.changePassword(person.id, ssoSession, {
            currentPassword: initial,
            newPassword: rotated,
            confirmPassword: rotated,
          }),
        ).rejects.toMatchObject({ kind: "refused" });

        // Valid rotation keeps current session, ends other sessions, and retires legacy endpoints
        await identity.changePassword(person.id, current, {
          currentPassword: initial,
          newPassword: rotated,
          confirmPassword: rotated,
        });
        expect(
          await identity.auth.api.getSession({ headers: new Headers({ cookie: other.cookie }) }),
        ).toBeNull();
        expect((await login(person.email, initial)).status).toBe(401);
        expect((await login(person.email, rotated)).status).toBe(200);
        for (const path of ["change-password", "set-password"])
          expect(
            (
              await identity.auth.handler(
                new Request(`${proc.base}/api/auth/${path}`, {
                  method: "POST",
                  headers: {
                    origin: proc.base,
                    "content-type": "application/json",
                    cookie: here.cookie,
                  },
                  body: JSON.stringify({ newPassword: "x".repeat(20), currentPassword: rotated }),
                }),
              )
            ).status,
          ).toBe(404);

        // Session reads recheck administrator & disablement flags
        const req = new Request(proc.base, { headers: { cookie: here.cookie } });
        await database.client`UPDATE auth."user" SET administrator_since=now() WHERE id=${person.id}`;
        expect(await identity.session(req)).toMatchObject({ systemManager: true });
        await database.client`UPDATE auth."user" SET disabled_at=now() WHERE id=${person.id}`;
        expect(await identity.session(req)).toBeNull();

        // Configured administrator password replaces retained development password
        const [admin] = await database.client<{ email: string }[]>`
          SELECT email FROM auth."user" WHERE id=${emergencyAdministratorID}`;
        const adminEmail = admin?.email ?? "";
        const chosen = "a-chosen-administrator-password";
        await database.client`UPDATE auth.account SET password=${await hashPassword("kabiro-local-password")}
          WHERE provider_id='credential' AND user_id=${emergencyAdministratorID}`;
        await withEnv(
          { KABIRO_ADMIN_EMAIL: adminEmail, KABIRO_ADMIN_PASSWORD: chosen },
          async () => {
            const configured = createKabiroAuth(database);
            await configured.bootstrap();
            expect((await login(adminEmail, chosen, configured)).status).toBe(200);
            expect((await login(adminEmail, "kabiro-local-password", configured)).status).not.toBe(
              200,
            );
          },
        );
      });
    }),
  60_000,
);

test(
  "Forge connection confirmation, directory/account revocation, and System Manager reconciliation",
  () =>
    withProcessDb(async (_proc, db) => {
      const adminID = await seedUser(db.client, { name: "Owned admin", admin: true });
      const otherAdminID = await seedUser(db.client, { name: "Other admin", admin: true });
      const discoveryURL = "https://kabiro.test/api/auth/.well-known/openid-configuration";
      const redirectURI = "https://forge.test/user/oauth2/Kabiro/callback";
      let [loseReply, clientCalls, reconcileCalls] = [true, 0, 0];
      const postJson = (path: string, body: unknown) =>
        new Request(`https://kabiro.test${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const route = createForgeIdentityRoutes({
        database: db,
        identity: {
          ensureForgeClient: async () => {
            clientCalls++;
            if (loseReply) {
              loseReply = false;
              throw new Error("Owned lost client reply");
            }
            return "kabiro-forgejo";
          },
        },
        forgeOrigin: "https://forge.test",
        discoveryURL,
        reconcile: async () => {
          reconcileCalls++;
          throw new Error("Non-blocking reconcile failure");
        },
      });
      expect(
        (
          await route(
            postJson("/api/admin/forge/client", {
              discoveryURL: "https://other.test/discovery",
              redirectURI,
            }),
            adminID,
          )
        )?.status,
      ).toBe(400);
      await expect(
        route(postJson("/api/admin/forge/client", { discoveryURL, redirectURI }), adminID),
      ).rejects.toThrow("lost client reply");
      expect([
        (await route(postJson("/api/admin/forge/client", { discoveryURL, redirectURI }), adminID))
          ?.status,
        clientCalls,
      ]).toEqual([200, 2]);
      expect(
        (await route(postJson("/api/admin/forge/connection", { sourceID: 7 }), adminID))?.status,
      ).toBe(204);
      expect(
        (await route(postJson("/api/admin/forge/connection", { sourceID: 8 }), adminID))?.status,
      ).toBe(409);
      expect(reconcileCalls).toBe(1);

      // Directory & account disablement trigger direct revocation + new Projects reconcile managers
      let observer: ReturnType<typeof createAccessRevocation> | undefined;
      const accessService = createAccessService({
        database: db,
        identity: {
          policy: { sessionDays: 7, companySignIn: false },
          createManagedUser: async () => undefined,
          changePassword: async () => {},
        },
        revokeMember: async () => {},
        revokeAccount: async () => {},
        onRevocationEnqueued: (id) => (id ? void observer?.drainUser(id) : undefined),
        forgeOrigin: undefined,
      });
      try {
        const userID = await seedUser(db.client, { name: "Revoked member" });
        const calls: Array<{ id: string; disabled: boolean }> = [];
        observer = createAccessRevocation(db, async (id, disabled) => {
          calls.push({ id, disabled });
        });
        expect([await observer.drainUser(userID), await observer.drainUser(userID)]).toEqual([
          true,
          true,
        ]);
        await accessService.setAccountAccess(adminID, userID, true);
        await eventually(
          async () => calls.findLast((c) => c.id === userID)?.disabled,
          Boolean,
          "Account disablement did not trigger direct revocation",
        );

        const slug = `owned-${uid().slice(0, 8)}`;
        await createProjectService({
          database: db,
          localRepositoryOrigin: "https://forge.test",
          forgeOwner: "kabiro",
          readDefaultBranch: async () => "main",
          onRegistered: async () => {},
        }).register(adminID, {
          slug,
          name: "Reconciled Project",
          repositoryUrl: `https://forge.test/kabiro/${slug}.git`,
          defaultBranch: "main",
          actorTemplatePath: ".kabiro/actor-template.json",
        });
        await observer.drainUser(adminID);
        await observer.drainUser(otherAdminID);
        expect(calls.map((c) => c.id)).toEqual(expect.arrayContaining([adminID, otherAdminID]));
      } finally {
        await observer?.close();
      }
    }),
  60_000,
);
