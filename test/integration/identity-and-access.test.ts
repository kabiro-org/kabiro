import { expect, test } from "bun:test";
import { hashPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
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
  seedMember,
  seedProjectGraph,
  seedUser,
  uid,
  withEnv,
  withMockHttpServer,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";

const extractCookies = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((v) => v.split(";")[0])
    .join("; ");

test(
  "roles, last-manager serialization, disablement, cross-project isolation, runtime grants, and revocation",
  () =>
    withTestDb(async (database) => {
      const sql = database.client;
      const adminID = await seedUser(sql, { name: "Admin", admin: true });
      const [leadEmail, devEmail, otherEmail] = [
        `lead-${uid()}@kabiro.local`,
        `dev-${uid()}@kabiro.local`,
        `other-${uid()}@kabiro.local`,
      ];
      const [leadID, devID] = [
        await seedUser(sql, { name: "Lead", email: leadEmail }),
        await seedUser(sql, { name: "Dev", email: devEmail }),
      ];
      await seedUser(sql, { name: "Other", email: otherEmail });
      const { projectId: projectID } = await seedProjectGraph(sql, {
        existingUserId: leadID,
        projectName: "Enterprise access",
        membership: false,
      });

      // 1. Role boundaries & last-manager concurrent serialization.
      const memberships = createMembershipCommands(database);
      await memberships.change({
        projectID,
        actorID: adminID,
        target: { email: leadEmail, role: "product-contributor", manageProject: true },
      });
      await expect(
        memberships.change({
          projectID,
          actorID: leadID,
          target: { email: leadEmail, role: "developer", manageProject: true },
        }),
      ).rejects.toThrow();
      await memberships.change({
        projectID,
        actorID: leadID,
        target: { email: devEmail, role: "developer", manageProject: false },
      });
      await memberships.change({
        projectID,
        actorID: leadID,
        target: { email: otherEmail, role: "product-contributor", manageProject: true },
      });
      expect([
        await canDevelopIn(database.db, leadID, projectID),
        await canDevelopIn(database.db, devID, projectID),
      ]).toEqual([false, true]);
      await expect(projectDevelopmentAuthorityIn(database.db, leadID, projectID)).rejects.toThrow(
        "Developer access required",
      );
      const removed = await Promise.allSettled(
        [leadEmail, otherEmail].map((email) =>
          memberships.change({
            projectID,
            actorID: leadID,
            target: { email, role: "product-contributor", manageProject: false },
          }),
        ),
      );
      expect(removed.filter((r) => r.status === "fulfilled")).toHaveLength(1);

      // 2. Disablement fences admitted turns & triggers access revocation reconciliation.
      const convID = uid();
      await sql`INSERT INTO kabiro.ticket_conversation(id,project_id,created_by) VALUES(${convID},${projectID},${devID})`;
      const store = createAgentTurnStore(database);
      const { turn } = await store.admit(
        {
          kind: "project-message",
          commandId: uid(),
          projectId: projectID,
          createdBy: devID,
          conversationId: convID,
          ticketId: null,
          text: "Work",
        },
        { mode: "plan", conversationVersion: 1, modelId: "owned", skillRevisionIds: [] },
      );
      await store.getPending(turn.id);
      expect(await store.beginDispatch(turn.id)).not.toBeNull();
      const revokedCalls: Array<{ id: string; disabled: boolean }> = [];
      const observer = createAccessRevocation({
        database,
        onRevoke: async (id, disabled) => {
          revokedCalls.push({ id, disabled });
        },
      });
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
        onRevocationEnqueued: (id) => (id ? void observer.drainUser(id) : undefined),
      });
      try {
        await accessService.setAccountAccess(adminID, devID, true);
        expect(await store.validateExecution(turn.id)).toBe(false);
        await eventually(
          async () => revokedCalls.findLast((c) => c.id === devID)?.disabled,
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
        expect(revokedCalls.some((c) => c.id === adminID)).toBe(true);
      } finally {
        await observer.close();
      }

      // 3. Cross-project isolation, personal preview privacy, and runtime grant revocation.
      const [owned, other] = [
        await fixture(undefined, undefined, database),
        await fixture(undefined, undefined, database),
      ];
      try {
        const scopedID = await seedDeveloper(sql, owned.projectID, owned.userID, {
          name: "Scoped",
        });
        expect(
          (await createPlanningService(database).listProjects(scopedID)).projects.map((p) => p.id),
        ).toEqual([owned.projectID]);
        await expect(searchResearch(database, other.projectID, scopedID, "q")).rejects.toThrow(
          "Project not found",
        );

        const sessID = uid();
        await sql`INSERT INTO auth.session(id,token,user_id,login_method,expires_at) VALUES(${sessID},${uid()},${scopedID},'password',now()+interval '1 hour')`;
        const grants = createRuntimeAccess(database, () => {});
        const baseGrant = {
          attemptID: owned.attemptID,
          userID: scopedID,
          sessionID: sessID,
          expires: Date.now() + 60_000,
          mode: "top-level" as const,
        };
        const [ideTok, appTok] = [
          await grants.issue({ ...baseGrant, channel: "ide" }),
          await grants.issue({ ...baseGrant, channel: "app" }),
        ];
        await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${owned.projectID} AND user_id=${scopedID}`;
        await grants.revokeMember(owned.projectID, scopedID);
        expect([grants.has(ideTok), grants.has(appTok)]).toEqual([false, false]);
        await expect(grants.issue({ ...baseGrant, channel: "ide" })).rejects.toThrow(
          "Runtime access required",
        );
        await expect(grants.issue({ ...baseGrant, channel: "app" })).resolves.toBeString();

        // Personal workspace previews stay private to their owner.
        const ws = personalWorkspaceIdentity(owned.projectID, owned.userID).workspaceID;
        await sql`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by) VALUES(${ws},${owned.projectID},'personal',${owned.userID},'main',${"a".repeat(40)},${owned.userID})`;
        const pAttempt = await recordUncreatedWorkspaceAttempt(database, {
          workspaceID: ws,
          generation: 1,
          createdBy: owned.userID,
          connectorURL: "wss://owned-preview.kabiro.invalid/internal/runtime-connect",
        });
        const collab = await seedDeveloper(sql, owned.projectID, owned.userID, { name: "Collab" });
        await expect(requireRuntimeIn(database.db, collab, pAttempt, "app")).rejects.toThrow(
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
          id === pAttempt ? ["app"] : [],
        );
        expect([
          await previews(owned.projectID, collab),
          (await previews(owned.projectID, owned.userID)).length,
        ]).toEqual([[], 1]);

        await database.db.delete(projectMembership).where(eq(projectMembership.userId, scopedID));
        await database.db
          .update(authUser)
          .set({ administratorSince: new Date() })
          .where(eq(authUser.id, scopedID));
        expect(await canDevelopIn(database.db, scopedID, owned.projectID)).toBe(true);
        await seedMember(sql, owned.projectID, scopedID);
      } finally {
        other.restoreEnvironment();
        owned.restoreEnvironment();
      }
    }),
  60_000,
);

test(
  "password rotation, administrator bootstrap, and OIDC SSO sign-in/sign-out/tamper rejection",
  () =>
    withTestDb(async (database) => {
      const [initial, rotated, base] = [
        "initial-password-for-owned-test",
        "rotated-password-for-owned-test",
        "http://127.0.0.1:41999",
      ];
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
        const [here, other] = [
          await login(person.email, initial),
          await login(person.email, initial),
        ];
        const current = (
          await identity.auth.api.getSession({ headers: new Headers({ cookie: here.cookie }) })
        )?.session.id;
        if (!current) throw new Error("Session missing");
        const badErr = await identity
          .changePassword(person.id, current, {
            currentPassword: "wrong",
            newPassword: rotated,
            confirmPassword: rotated,
          })
          .catch((e) => e);
        expect(badErr).toBeInstanceOf(PasswordChangeError);
        await identity.changePassword(person.id, current, {
          currentPassword: initial,
          newPassword: rotated,
          confirmPassword: rotated,
        });
        expect(
          await identity.auth.api.getSession({ headers: new Headers({ cookie: other.cookie }) }),
        ).toBeNull();
        expect([
          (await login(person.email, initial)).status,
          (await login(person.email, rotated)).status,
        ]).toEqual([401, 200]);

        const [adminRow] = await database.client<
          { email: string }[]
        >`SELECT email FROM auth."user" WHERE id=${emergencyAdministratorID}`;
        const chosen = "a-chosen-administrator-password";
        await database.client`UPDATE auth.account SET password=${await hashPassword("kabiro-local-password")} WHERE provider_id='credential' AND user_id=${emergencyAdministratorID}`;
        await withEnv(
          { KABIRO_ADMIN_EMAIL: adminRow?.email ?? "", KABIRO_ADMIN_PASSWORD: chosen },
          async () => {
            const configured = createKabiroAuth(database);
            await configured.bootstrap();
            expect((await login(adminRow?.email ?? "", chosen, configured)).status).toBe(200);
          },
        );
      });

      await withOwnedResource(oidcProviderFixture, async (provider) => {
        let invalidations = 0;
        let ssoHandler: (req: Request) => Promise<Response> | Response = () =>
          new Response(null, { status: 500 });
        await withMockHttpServer(
          (r) => ssoHandler(r),
          async ({ url: origin }) => {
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
              ssoHandler = (r) => auth.handler(r);
              await auth.bootstrap();
              const runSso = async (id: Parameters<typeof provider.callback>[1]) => {
                const start = await fetch(`${origin}/api/auth/sign-in/sso`, {
                  method: "POST",
                  headers: { origin, "content-type": "application/json" },
                  body: "{}",
                });
                const { url } = (await start.json()) as { url: string };
                const res = await fetch(provider.callback(url, id), {
                  redirect: "manual",
                  headers: { cookie: extractCookies(start) },
                });
                return extractCookies(res);
              };
              const companyCookie = await runSso({
                subject: "company-a",
                email: "company-a@company.test",
              });
              expect(
                (await auth.session(new Request(origin, { headers: { cookie: companyCookie } })))
                  ?.systemManager,
              ).toBe(false);
              expect(
                (
                  await fetch(`${origin}/api/auth/sign-out`, {
                    method: "POST",
                    headers: { origin, cookie: companyCookie, "content-type": "application/json" },
                    body: "{}",
                  })
                ).status,
              ).toBe(200);
              expect(invalidations).toBe(1);

              for (const tamper of [
                { badState: true },
                { badNonce: true },
                { wrongSignature: true },
              ] as const) {
                const cookie = await runSso({
                  subject: "tamper",
                  email: "tamper@company.test",
                  ...tamper,
                });
                expect(await auth.session(new Request(origin, { headers: { cookie } }))).toBeNull();
              }
            });
          },
        );
      });
    }),
  60_000,
);
