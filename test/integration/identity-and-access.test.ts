import { expect, test } from "bun:test";
import { hashPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import { emergencyAdministratorID, identityPolicyFromEnv, PasswordChangeError } from "#auth/policy";
import { createKabiroAuth } from "#auth/server";
import { hashPersonalAccessToken } from "#auth/session-access";
import { authUser, project, projectMembership } from "#db/schema";
import { personalWorkspaceIdentity } from "#domain/digests";
import { createAgentService } from "../../apps/kabiro/src/agents/agent/service";
import { searchResearch } from "../../apps/kabiro/src/agents/orchestrator/research-service";
import { createProjectAppPreviews } from "../../apps/kabiro/src/coding/runtime/previews";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import {
  canDevelopIn,
  commitProjectRegistrationIn,
  projectDevelopmentAuthorityIn,
  requireRuntimeIn,
} from "../../apps/kabiro/src/platform/access/authority";
import { createRuntimeAccess } from "../../apps/kabiro/src/platform/access/runtime";
import { createAccessService } from "../../apps/kabiro/src/platform/access/service";
import { oidcProviderFixture } from "../fixtures/auth-providers";
import {
  seedDeveloper,
  seedMember,
  seedProjectGraph,
  seedTicketWorkspace,
  seedUser,
  uid,
  withEnv,
  withMockHttpServer,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

const extractCookies = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((v) => v.split(";")[0])
    .join("; ");

test.each(["owner", "other owner"] as const)(
  "PAT revocation hard-deletes only the %s's token and preserves authentication checks",
  (actor) =>
    withTestDb(async (database) => {
      const owner = await seedUser(database.client);
      const other = await seedUser(database.client);
      const identity = createKabiroAuth(database, { sessionDays: 7 });
      const token = await identity.createPersonalAccessToken({
        userId: owner,
        name: "Owned",
        scopes: ["kabiro:read"],
        expiresInDays: 1,
      });
      const request = new Request("https://kabiro.invalid/api/mcp", {
        headers: { authorization: `Bearer ${token.token}` },
      });
      const rows = () =>
        database.client`SELECT token_hash, scopes, expires_at FROM auth.personal_access_token WHERE id=${token.id}`;
      expect((await rows())[0]).toMatchObject({
        token_hash: hashPersonalAccessToken(token.token),
        scopes: ["kabiro:read"],
      });
      expect(await identity.mcpSession(request)).toEqual({
        userID: owner,
        scopes: ["kabiro:read"],
      });
      const isOwner = actor === "owner";
      expect(await identity.revokePersonalAccessToken(isOwner ? owner : other, token.id)).toBe(
        isOwner,
      );
      expect(await rows()).toHaveLength(isOwner ? 0 : 1);
      if (!isOwner) {
        expect(await identity.mcpSession(request)).toEqual({
          userID: owner,
          scopes: ["kabiro:read"],
        });
        expect(await identity.revokePersonalAccessToken(owner, token.id)).toBe(true);
      }
      expect(await identity.listPersonalAccessTokens(owner)).toEqual([]);
      expect(await identity.revokePersonalAccessToken(owner, token.id)).toBe(false);
      await expect(identity.mcpSession(request)).rejects.toThrow("Invalid or revoked");
      expect(await rows()).toHaveLength(0);
      const survivor = await identity.createPersonalAccessToken({
        userId: other,
        name: "Survivor",
      });
      const survivingRequest = new Request(request.url, {
        headers: { authorization: `Bearer ${survivor.token}` },
      });
      await database.client`UPDATE auth.personal_access_token SET expires_at=now()-interval '1 second' WHERE id=${survivor.id}`;
      await expect(identity.mcpSession(survivingRequest)).rejects.toThrow("Invalid or revoked");
      await database.client`UPDATE auth.personal_access_token SET expires_at=NULL WHERE id=${survivor.id}`;
      await database.client`UPDATE auth."user" SET disabled_at=now() WHERE id=${other}`;
      await expect(identity.mcpSession(survivingRequest)).rejects.toThrow("Invalid or revoked");
      expect(await identity.listPersonalAccessTokens(other)).toHaveLength(1);
    }),
  60_000,
);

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

      // 1. Role boundaries, last-manager guard, and disablement revocation.
      const revokedCalls: Array<{ id: string; disabled: boolean }> = [];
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
        revokeAccount: async (id, disabled) => {
          revokedCalls.push({ id, disabled });
        },
      });
      await accessService.setMember(adminID, projectID, {
        email: leadEmail,
        role: "product-contributor",
        manageProject: true,
      });
      await expect(
        accessService.setMember(leadID, projectID, {
          email: leadEmail,
          role: "developer",
          manageProject: true,
        }),
      ).rejects.toThrow();
      await accessService.setMember(leadID, projectID, {
        email: devEmail,
        role: "developer",
        manageProject: false,
      });
      await accessService.setMember(leadID, projectID, {
        email: otherEmail,
        role: "product-contributor",
        manageProject: true,
      });
      expect([
        await canDevelopIn(database.db, leadID, projectID),
        await canDevelopIn(database.db, devID, projectID),
      ]).toEqual([false, true]);
      await expect(projectDevelopmentAuthorityIn(database.db, leadID, projectID)).rejects.toThrow(
        "Developer access required",
      );
      await accessService.setMember(leadID, projectID, {
        email: otherEmail,
        role: "product-contributor",
        manageProject: false,
      });
      await expect(
        accessService.setMember(leadID, projectID, {
          email: leadEmail,
          role: "product-contributor",
          manageProject: false,
        }),
      ).rejects.toThrow("last one");

      // 2. Disablement revokes account access directly.
      await accessService.setAccountAccess(adminID, devID, true);
      await expect(projectDevelopmentAuthorityIn(database.db, devID, projectID)).rejects.toThrow(
        "Account access is disabled",
      );
      await eventually(
        async () => revokedCalls.findLast((c) => c.id === devID)?.disabled,
        Boolean,
        "Disablement did not revoke",
      );
      const slug = `owned-${uid().slice(0, 8)}`;
      const registered = {
        id: uid(),
        slug,
        name: "Reconciled",
        repositoryUrl: `https://forge.test/kabiro/${slug}.git`,
        defaultBranch: "main",
        createdBy: adminID,
      };
      await database.db.transaction((tx) =>
        commitProjectRegistrationIn(tx, registered, {
          createProject: () => tx.insert(project).values(registered).returning(),
        }),
      );

      // 3. Cross-project isolation, personal preview privacy, and runtime grant revocation.
      const [owned, other] = [
        await seedTicketWorkspace(database),
        await seedTicketWorkspace(database),
      ];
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
      let stopped = false;
      const coding = createAgentService({
        database,
        controller: {
          stop: async () => {
            stopped = true;
            return {};
          },
        } as never,
      });
      await expect(coding.stop(scopedID, owned.ticketID)).rejects.toMatchObject({
        code: "forbidden",
      });
      expect(stopped).toBe(false);
      await grants.revokeMember(owned.projectID, scopedID);
      expect([grants.has(ideTok), grants.has(appTok)]).toEqual([false, false]);
      await expect(grants.issue({ ...baseGrant, channel: "ide" })).rejects.toThrow(
        "Runtime access required",
      );
      await expect(grants.issue({ ...baseGrant, channel: "app" })).resolves.toBeString();

      // Personal workspace previews stay private to their owner.
      const ws = personalWorkspaceIdentity(owned.projectID, owned.userID).workspaceID;
      const spec = JSON.stringify({
        environment: { environment: "development", version: 0, secretKey: null },
        systemContract: {
          version: 1,
          primaryApp: "web",
          apps: [
            {
              id: "web",
              label: "Web",
              command: ["node", "server.mjs"],
              port: 4300,
              healthPath: "/",
            },
          ],
        },
      });
      await sql`INSERT INTO kabiro.workspace(id,project_id,kind,owner_user_id,branch,revision,atespace,actor_name,spec,created_by)
          VALUES(${ws},${owned.projectID},'personal',${owned.userID},'main',${"a".repeat(40)},${`proj-${owned.projectID.replaceAll("-", "")}`},${`runtime-${ws.replaceAll("-", "")}`},${spec}::text::jsonb,${owned.userID})`;
      const collab = await seedDeveloper(sql, owned.projectID, owned.userID, { name: "Collab" });
      await expect(requireRuntimeIn(database.db, collab, ws, "app")).rejects.toThrow(
        "Workspace not found",
      );
      const noForge = {
        getFile: async () => {
          throw new Error("no forge");
        },
        getDefaultBranch: async () => {
          throw new Error("no forge");
        },
        getBranch: async () => null,
      };
      const previews = createProjectAppPreviews(database, noForge);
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
