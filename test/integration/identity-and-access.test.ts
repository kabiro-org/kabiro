import { expect, test } from "bun:test";
import { hashPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { emergencyAdministratorID, identityPolicyFromEnv, PasswordChangeError } from "#auth/policy";
import { createKabiroAuth } from "#auth/server";
import { authUser, projectMembership } from "#db/schema";
import { personalWorkspaceIdentity } from "#domain/digests";
import { searchResearch } from "../../apps/kabiro/src/agents/orchestrator/research-service";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { createProjectAppPreviews } from "../../apps/kabiro/src/coding/runtime/previews";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { commitRegisteredProjectIn } from "../../apps/kabiro/src/planning/projects/creation";
import {
  canDevelopIn,
  projectDevelopmentAuthorityIn,
  requireRuntimeIn,
} from "../../apps/kabiro/src/platform/access/api";
import { createRuntimeAccess } from "../../apps/kabiro/src/platform/access/runtime";
import {
  createAccessRevocation,
  createAccessService,
  createMembershipCommands,
} from "../../apps/kabiro/src/platform/access/service";
import { oidcProviderFixture } from "../fixtures/auth-providers";
import { fixture } from "../fixtures/change-agent-turns";
import {
  seedDeveloper,
  seedProjectGraph,
  seedUser,
  uid,
  withEnv,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import {
  authenticatedBootstrap,
  callKabiroFunction,
  serverCall,
} from "../fixtures/server-functions";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";

const extractCookies = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((v) => v.split(";")[0])
    .join("; ");

const signInEmail = (base: string, email: string, password: string) =>
  fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { origin: base, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });

test(
  "roles, manager serialization, sessions, disablement, cross-project isolation, and runtime grants",
  () =>
    withTestDb(async (database, proc) => {
      await proc.start();
      const adminCookie = await proc.signIn();
      const admin = (
        (await authenticatedBootstrap(proc.base, { cookie: adminCookie })) as {
          session: { user: { id: string } };
        }
      ).session.user.id;
      const call = <T extends Parameters<typeof callKabiroFunction>[1]>(
        name: T,
        args: Parameters<typeof callKabiroFunction<T>>[2],
        cookie = adminCookie,
      ) => callKabiroFunction(proc.base, name, args, { cookie });
      const account = async (name: string) => {
        const email = `${uid()}@kabiro.local`;
        const password = "owned-access-password-not-a-secret";
        const { id } = z
          .object({ id: z.uuid() })
          .parse(await serverCall(call("createAccount", { name, email, password })));
        const login = await signInEmail(proc.base, email, password);
        expect(login.status).toBe(200);
        return { id, email, password, cookie: extractCookies(login) };
      };

      // 1. Product leads manage without code, cannot self-upgrade, and serialize last-manager removal.
      const [lead, developer, otherLead] = [
        await account("Lead"),
        await account("Dev"),
        await account("Other"),
      ];
      const { projectId: projectID } = await seedProjectGraph(database.client, {
        existingUserId: lead.id,
        projectName: "Enterprise access",
        membership: false,
      });
      for (const [label, fn, args, cookie, expected] of [
        [
          "add lead",
          "saveProjectMember",
          {
            id: projectID,
            input: { email: lead.email, role: "product-contributor", manageProject: true },
          },
          adminCookie,
          { ok: true },
        ],
        ["lead reads members", "getProjectMembers", projectID, lead.cookie, { ok: true }],
        [
          "lead self-upgrade",
          "saveProjectMember",
          { id: projectID, input: { email: lead.email, role: "developer", manageProject: true } },
          lead.cookie,
          { ok: false, status: 403 },
        ],
        [
          "lead repo docs",
          "getRepositoryDocuments",
          projectID,
          lead.cookie,
          { ok: false, status: 403 },
        ],
        [
          "add dev",
          "saveProjectMember",
          { id: projectID, input: { email: developer.email, role: "developer" } },
          lead.cookie,
          { ok: true },
        ],
        [
          "dev reads members",
          "getProjectMembers",
          projectID,
          developer.cookie,
          { ok: false, status: 403 },
        ],
        [
          "remove last manager",
          "removeProjectMember",
          { projectId: projectID, id: lead.id },
          adminCookie,
          { ok: false, status: 409 },
        ],
        [
          "add other lead",
          "saveProjectMember",
          {
            id: projectID,
            input: { email: otherLead.email, role: "product-contributor", manageProject: true },
          },
          lead.cookie,
          { ok: true },
        ],
      ] as const)
        expect(await call(fn, args as never, cookie), label).toMatchObject(expected);
      expect([
        await canDevelopIn(database.db, lead.id, projectID),
        await canDevelopIn(database.db, developer.id, projectID),
      ]).toEqual([false, true]);
      await expect(projectDevelopmentAuthorityIn(database.db, lead.id, projectID)).rejects.toThrow(
        "Developer access required",
      );

      const memberships = createMembershipCommands(database);
      const removed = await Promise.allSettled(
        [lead, otherLead].map((p) =>
          memberships.change({
            projectID,
            actorID: lead.id,
            target: { email: p.email, role: "product-contributor", manageProject: false },
          }),
        ),
      );
      expect(removed.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(
        await database.client`SELECT user_id FROM kabiro.project_membership WHERE project_id=${projectID} AND manage_project`,
      ).toHaveLength(1);

      // 2. Session termination leaves admitted work valid; disablement fences work and new login.
      const conversationID = uid();
      await database.client`INSERT INTO kabiro.ticket_conversation(id,project_id,created_by) VALUES(${conversationID},${projectID},${developer.id})`;
      const store = createAgentTurnStore(database);
      const { turn } = await store.admit(
        {
          kind: "project-message",
          commandId: uid(),
          projectId: projectID,
          createdBy: developer.id,
          conversationId: conversationID,
          ticketId: null,
          text: "Work",
        },
        { mode: "plan", conversationVersion: 1, modelId: "owned", skillRevisionIds: [] },
      );
      const ownedTurn = await store.getPending(turn.id);
      if (!ownedTurn) throw new Error("Turn not owned");
      expect(await store.beginDispatch(ownedTurn.id)).not.toBeNull();

      await serverCall(call("endAccountSessions", developer.id));
      expect(await store.validateExecution(ownedTurn.id)).toBe(true);
      expect(
        await (
          await fetch(`${proc.base}/api/auth/get-session`, {
            headers: { cookie: developer.cookie },
          })
        ).json(),
      ).toBeNull();
      const relogin = await signInEmail(proc.base, developer.email, developer.password);
      expect(relogin.status).toBe(200);
      await serverCall(call("endOwnSessions", undefined, extractCookies(relogin)));
      expect(await store.validateExecution(ownedTurn.id)).toBe(true);

      await serverCall(call("setAccountAccess", { id: developer.id, input: true }));
      expect(await store.validateExecution(ownedTurn.id)).toBe(false);
      expect(
        await database.client`SELECT id FROM auth.session WHERE user_id=${developer.id}`,
      ).toHaveLength(0);
      expect((await signInEmail(proc.base, developer.email, developer.password)).status).toBe(403);
      await expect(
        projectDevelopmentAuthorityIn(database.db, developer.id, projectID),
      ).rejects.toThrow("Account access is disabled");
      expect(await serverCall(call("getBootstrap", undefined, developer.cookie))).toMatchObject({
        session: null,
      });
      await serverCall(call("setAccountAccess", { id: developer.id, input: false }));
      expect((await signInEmail(proc.base, developer.email, developer.password)).status).toBe(200);
      expect(await call("setAccountAccess", { id: admin, input: true })).toMatchObject({
        ok: false,
        status: 409,
      });

      // 3. Cross-project 404 isolation, contributor downgrade, and runtime grant revocation.
      const owned = await fixture(undefined, undefined, database);
      const other = await fixture(undefined, undefined, database);
      try {
        const scoped = await account("Scoped member");
        expect(
          (
            await call("saveProjectMember", {
              id: owned.projectID,
              input: { email: scoped.email, role: "developer", manageProject: true },
            })
          ).ok,
        ).toBe(true);
        for (const [name, args] of [
          ["getProjectMembers", other.projectID],
          ["getTicketDetail", other.ticketID],
          ["getDelivery", other.changeID],
          ["approveDelivery", other.changeID],
          ["getAgentView", { changeId: other.changeID }],
          ["cancelChange", other.changeID],
          ["stopRuntimeAttempt", other.attemptID],
        ] as const)
          expect(await call(name, args, scoped.cookie)).toMatchObject({ ok: false, status: 404 });
        expect(
          (
            await fetch(`${proc.base}/api/runtime-access?path=/runtime/${other.attemptID}/app/`, {
              headers: { cookie: scoped.cookie },
            })
          ).status,
        ).toBe(404);
        expect((await fetch(`${proc.base}/runtime/${owned.attemptID}/app/`)).status).toBe(401);

        const planning = createPlanningService(database);
        expect((await planning.listProjects(scoped.id)).projects.map((p) => p.id)).toEqual([
          owned.projectID,
        ]);
        await expect(planning.getProjectBoard(scoped.id, other.projectID)).rejects.toThrow(
          "Project not found",
        );
        await expect(
          searchResearch(database, other.projectID, scoped.id, "regression"),
        ).rejects.toThrow("Project not found");

        const [session] = await database.client<
          Array<{ id: string }>
        >`SELECT id FROM auth.session WHERE user_id = ${scoped.id}`;
        if (!session) throw new Error("Session missing");
        const grants = createRuntimeAccess(database, () => {});
        const baseGrant = {
          attemptID: owned.attemptID,
          userID: scoped.id,
          sessionID: session.id,
          expires: Date.now() + 60_000,
          mode: "top-level" as const,
        };
        const ideToken = await grants.issue({ ...baseGrant, channel: "ide" });
        const appToken = await grants.issue({ ...baseGrant, channel: "app" });
        expect(
          (
            await call("saveProjectMember", {
              id: owned.projectID,
              input: { email: scoped.email, role: "product-contributor", manageProject: true },
            })
          ).ok,
        ).toBe(true);
        for (const [name, args] of [
          ["approveDelivery", owned.changeID],
          ["startPersonalWorkspace", owned.projectID],
          ["startCoding", { id: owned.changeID, input: { commandId: uid() } }],
          ["cancelChange", owned.changeID],
        ] as const)
          expect(await call(name, args, scoped.cookie)).toMatchObject({ ok: false, status: 403 });
        await grants.revokeMember(owned.projectID, scoped.id);
        expect([grants.has(ideToken), grants.has(appToken)]).toEqual([false, false]);
        await expect(grants.issue({ ...baseGrant, channel: "ide" })).rejects.toThrow(
          "Runtime access required",
        );
        await expect(grants.issue({ ...baseGrant, channel: "app" })).resolves.toBeString();

        await database.db.delete(projectMembership).where(eq(projectMembership.userId, scoped.id));
        await expect(
          projectDevelopmentAuthorityIn(database.db, scoped.id, owned.projectID),
        ).rejects.toThrow("Project not found");
        await database.db
          .update(authUser)
          .set({ administratorSince: new Date() })
          .where(eq(authUser.id, scoped.id));
        expect(await canDevelopIn(database.db, scoped.id, owned.projectID)).toBe(true);
        await database.db
          .update(authUser)
          .set({ administratorSince: null, disabledAt: new Date() })
          .where(eq(authUser.id, scoped.id));
        await expect(canDevelopIn(database.db, scoped.id, owned.projectID)).rejects.toThrow(
          "Account access is disabled",
        );
      } finally {
        other.restoreEnvironment();
        owned.restoreEnvironment();
      }
    }),
  90_000,
);

test(
  "personal App previews stay private and directory/account revocation reconciles System Managers",
  () =>
    withTestDb(async (database) => {
      const { userId: owner, projectId: project } = await seedProjectGraph(database.client, {
        userName: "Preview member",
        projectName: "Preview",
        membership: { role: "developer", manageProject: false },
      });
      const contributor = await seedDeveloper(database.client, project, owner, {
        name: "Contrib",
        role: "product-contributor",
      });
      const collaborator = await seedDeveloper(database.client, project, owner, { name: "Collab" });
      const stranger = await seedUser(database.client, { name: "Stranger" });

      const workspace = personalWorkspaceIdentity(project, owner).workspaceID;
      await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
      VALUES(${workspace},${project},'personal',${owner},'main',${"a".repeat(40)},${owner})`;
      const attempt = await recordUncreatedWorkspaceAttempt(database, {
        workspaceID: workspace,
        generation: 1,
        createdBy: owner,
        connectorURL: "wss://owned-preview.kabiro.invalid/internal/runtime-connect",
      });

      await expect(requireRuntimeIn(database.db, contributor, attempt, "app")).rejects.toThrow(
        "Developer access required",
      );
      await expect(requireRuntimeIn(database.db, collaborator, attempt, "app")).rejects.toThrow(
        "Workspace not found",
      );
      const noForge = {
        getFile: async () => {
          throw new Error("no forge");
        },
        getDefaultBranchCached: async () => {
          throw new Error("no forge");
        },
        getBranch: async () => null,
      };
      const previews = createProjectAppPreviews(database, noForge, (id) =>
        id === attempt ? ["app", "app-api"] : [],
      );
      expect(await previews(project, contributor)).toEqual([]);
      expect(await previews(project, collaborator)).toEqual([]);
      await requireRuntimeIn(database.db, owner, attempt, "app");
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
      await expect(requireRuntimeIn(database.db, contributor, attempt, "ide")).rejects.toThrow(
        "Developer access required",
      );
      await expect(requireRuntimeIn(database.db, contributor, attempt)).rejects.toThrow(
        "Developer access required",
      );
      await expect(requireRuntimeIn(database.db, stranger, attempt, "app")).rejects.toThrow(
        "Project not found",
      );
      await requireRuntimeIn(database.db, owner, attempt, "ide");

      await database.client`DELETE FROM kabiro.project_membership WHERE user_id=${contributor} AND project_id=${project}`;
      await expect(requireRuntimeIn(database.db, contributor, attempt, "app")).rejects.toThrow(
        "Project not found",
      );
      await expect(previews(project, contributor)).rejects.toThrow("Project not found");
      await database.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${project} AND user_id=${collaborator}`;
      expect(await previews(project, collaborator)).toEqual([]);
      await expect(requireRuntimeIn(database.db, collaborator, attempt, "app")).rejects.toThrow(
        "Developer access required",
      );

      // Account revocation and System Manager reconciliation.
      const adminID = await seedUser(database.client, { name: "Admin", admin: true });
      const otherAdminID = await seedUser(database.client, { name: "Other admin", admin: true });
      let observer: ReturnType<typeof createAccessRevocation> | undefined;
      const accessService = createAccessService({
        database,
        identity: {
          policy: { sessionDays: 7, companySignIn: false },
          createManagedUser: async () => undefined,
          changePassword: async () => {},
          createPersonalAccessToken: async () => {
            throw new Error("unused");
          },
          listPersonalAccessTokens: async () => [],
          revokePersonalAccessToken: async () => false,
        },
        revokeMember: async () => {},
        revokeAccount: async () => {},
        onRevocationEnqueued: (id) => (id ? void observer?.drainUser(id) : undefined),
      });
      try {
        const userID = await seedUser(database.client, { name: "Revoked member" });
        const calls: Array<{ id: string; disabled: boolean }> = [];
        observer = createAccessRevocation({
          database,
          onRevoke: async (id, disabled) => {
            calls.push({ id, disabled });
          },
        });
        expect([await observer.drainUser(userID), await observer.drainUser(userID)]).toEqual([
          true,
          true,
        ]);
        await accessService.setAccountAccess(adminID, userID, true);
        await eventually(
          async () => calls.findLast((c) => c.id === userID)?.disabled,
          Boolean,
          "Disablement did not revoke",
        );
        const slug = `owned-${uid().slice(0, 8)}`;
        await database.db.transaction((tx) =>
          commitRegisteredProjectIn(tx, {
            id: uid(),
            slug,
            name: "Reconciled",
            repositoryUrl: `https://forge.test/kabiro/${slug}.git`,
            defaultBranch: "main",
            actorTemplatePath: ".kabiro/actor-template.json",
            createdBy: adminID,
          }),
        );
        await observer.drainUser(adminID);
        await observer.drainUser(otherAdminID);
        expect(calls.map((c) => c.id)).toEqual(expect.arrayContaining([adminID, otherAdminID]));
      } finally {
        await observer?.close();
      }
    }),
  60_000,
);

test(
  "OIDC SSO sign-in/sign-out, self-service password rotation, and administrator password bootstrap",
  () =>
    withTestDb(async (database) => {
      const initial = "initial-password-for-owned-test";
      const rotated = "rotated-password-for-owned-test";
      const base = "http://127.0.0.1:41999";

      await withEnv({ KABIRO_BASE_URL: base }, async () => {
        const identity = createKabiroAuth(database);
        const login = async (email: string, password: string, auth = identity) => {
          const res = await auth.auth.handler(
            new Request(`${base}/api/auth/sign-in/email`, {
              method: "POST",
              headers: { origin: base, "content-type": "application/json" },
              body: JSON.stringify({ email, password }),
            }),
          );
          return { status: res.status, cookie: extractCookies(res) };
        };
        await identity.bootstrap();
        const person = await identity.createManagedUser({
          name: "Rotation",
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

        const ssoSession = uid();
        await database.client`INSERT INTO auth.session(id,expires_at,token,user_id,login_method) VALUES(${ssoSession},now()+interval '1 day',${uid()},${person.id},'sso')`;
        await expect(
          identity.changePassword(person.id, ssoSession, {
            currentPassword: initial,
            newPassword: rotated,
            confirmPassword: rotated,
          }),
        ).rejects.toMatchObject({ kind: "refused" });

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
                new Request(`${base}/api/auth/${path}`, {
                  method: "POST",
                  headers: {
                    origin: base,
                    "content-type": "application/json",
                    cookie: here.cookie,
                  },
                  body: JSON.stringify({ newPassword: "x".repeat(20), currentPassword: rotated }),
                }),
              )
            ).status,
          ).toBe(404);

        const req = new Request(base, { headers: { cookie: here.cookie } });
        await database.client`UPDATE auth."user" SET administrator_since=now() WHERE id=${person.id}`;
        expect(await identity.session(req)).toMatchObject({ systemManager: true });
        await database.client`UPDATE auth."user" SET disabled_at=now() WHERE id=${person.id}`;
        expect(await identity.session(req)).toBeNull();

        const [admin] = await database.client<
          { email: string }[]
        >`SELECT email FROM auth."user" WHERE id=${emergencyAdministratorID}`;
        const adminEmail = admin?.email ?? "";
        const chosen = "a-chosen-administrator-password";
        await database.client`UPDATE auth.account SET password=${await hashPassword("kabiro-local-password")} WHERE provider_id='credential' AND user_id=${emergencyAdministratorID}`;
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

      // Env-configured OIDC SSO sign-in & sign-out invalidation callback.
      await withOwnedResource(oidcProviderFixture, async (provider) => {
        let invalidations = 0;
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch: (request) => ssoHandler(request),
        });
        let ssoHandler: (req: Request) => Promise<Response> | Response = () =>
          new Response(null, { status: 500 });
        try {
          const origin = server.url.origin;
          const policy = identityPolicyFromEnv({
            KABIRO_SESSION_DAYS: "14",
            KABIRO_OIDC_ISSUER: provider.issuer,
            KABIRO_OIDC_CLIENT_ID: "owned-kabiro",
            KABIRO_OIDC_CLIENT_SECRET: "owned-oidc-client-secret",
            KABIRO_OIDC_DOMAIN: "company.test",
          });
          await withEnv({ KABIRO_BASE_URL: origin }, async () => {
            const auth = createKabiroAuth(database, policy, {
              onSessionsInvalidated: () => {
                invalidations++;
              },
            });
            ssoHandler = (request) => auth.handler(request);
            await auth.bootstrap();
            expect(auth.policy).toEqual({ sessionDays: 14, companySignIn: true });
            const normal = await fetch(`${origin}/api/auth/sign-in/sso`, {
              method: "POST",
              headers: { origin, "content-type": "application/json" },
              body: "{}",
            });
            expect(normal.status).toBe(200);
            const { url } = (await normal.json()) as { url: string };
            const company = await fetch(
              provider.callback(url, { subject: "company-a", email: "company-a@company.test" }),
              {
                redirect: "manual",
                headers: { cookie: extractCookies(normal) },
              },
            );
            const companyCookie = extractCookies(company);
            expect(
              (await auth.session(new Request(origin, { headers: { cookie: companyCookie } })))
                ?.systemManager,
            ).toBe(false);
            const signOut = await fetch(`${origin}/api/auth/sign-out`, {
              method: "POST",
              headers: { origin, cookie: companyCookie, "content-type": "application/json" },
              body: "{}",
            });
            expect(signOut.status).toBe(200);
            expect(invalidations).toBe(1);

            // Tampered OIDC callbacks (bad state, bad nonce, wrong RS256 signature) must never mint a session.
            for (const tamper of [
              { badState: true },
              { badNonce: true },
              { wrongSignature: true },
            ] as const) {
              const start = await fetch(`${origin}/api/auth/sign-in/sso`, {
                method: "POST",
                headers: { origin, "content-type": "application/json" },
                body: "{}",
              });
              const { url: startUrl } = (await start.json()) as { url: string };
              const res = await fetch(
                provider.callback(startUrl, {
                  subject: "company-tamper",
                  email: "tamper@company.test",
                  ...tamper,
                }),
                { redirect: "manual", headers: { cookie: extractCookies(start) } },
              );
              const tamperedCookie = extractCookies(res);
              expect(
                await auth.session(new Request(origin, { headers: { cookie: tamperedCookie } })),
              ).toBeNull();
            }
          });
        } finally {
          await server.stop(true);
        }
      });
    }),
  60_000,
);
