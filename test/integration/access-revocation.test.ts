import { expect, test } from "bun:test";
import { reconcileDirectoryAccess } from "#auth/adapter-bridge";
import { createProjectService } from "../../apps/kabiro/src/planning/projects/service";
import { createForgeIdentityRoutes } from "../../apps/kabiro/src/platform/access/forge";
import { createAccessRevocation } from "../../apps/kabiro/src/platform/access/revocation";
import {
  createAccessService,
  createMembershipCommands,
} from "../../apps/kabiro/src/platform/access/service";
import { seedUser, uid, withTestDb } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

const postJson = (path: string, body: unknown) =>
  new Request(`https://kabiro.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test(
  "native Forge connection confirms independently while failed account reconciliation stays non-blocking",
  () =>
    withTestDb(async (db) => {
      const id = await seedUser(db.client, { name: "Owned connection manager", admin: true });
      const discoveryURL = "https://kabiro.test/api/auth/.well-known/openid-configuration";
      const redirectURI = "https://forge.test/user/oauth2/Kabiro/callback";
      let fresh = true,
        loseClientReply = true,
        clientCalls = 0,
        reconcileCalls = 0;
      const route = createForgeIdentityRoutes({
        database: db,
        identity: {
          requireFresh: async () => {
            if (!fresh) throw new Error("Owned authentication is not fresh");
          },
          ensureForgeClient: async () => {
            clientCalls++;
            expect(
              (
                await db.client`SELECT payload->>'discoveryUrl' AS discovery_url,payload->>'redirectUri' AS redirect_uri,payload->>'intendedBy' AS intended_by,state
                FROM kabiro.installation_setting WHERE key='forge_connection'`
              )[0],
            ).toEqual({
              discovery_url: discoveryURL,
              redirect_uri: redirectURI,
              intended_by: id,
              state: "create-intended",
            });
            if (loseClientReply) {
              loseClientReply = false;
              throw new Error("Owned lost client reply");
            }
            return "kabiro-forgejo";
          },
        },
        forgeOrigin: "https://forge.test",
        discoveryURL,
        reconcile: async () => {
          reconcileCalls++;
          throw new Error("Owned native account mismatch");
        },
      });
      const clientReq = (discovery = discoveryURL) =>
        postJson("/api/admin/forge/client", { discoveryURL: discovery, redirectURI });
      const connReq = (sourceID: number) => postJson("/api/admin/forge/connection", { sourceID });

      fresh = false;
      await expect(route(clientReq(), id)).rejects.toThrow("not fresh");
      expect(
        await db.client`SELECT key FROM kabiro.installation_setting WHERE key='forge_connection'`,
      ).toHaveLength(0);
      fresh = true;
      expect((await route(clientReq("https://other.test/discovery"), id))?.status).toBe(400);
      expect(clientCalls).toBe(0);
      await expect(route(clientReq(), id)).rejects.toThrow("lost client reply");
      expect([(await route(clientReq(), id))?.status, clientCalls]).toEqual([200, 2]);
      expect((await route(connReq(7), id))?.status).toBe(204);
      expect(
        (
          await db.client`SELECT state,payload->>'sourceId' AS source_id FROM kabiro.installation_setting WHERE key='forge_connection'`
        )[0],
      ).toMatchObject({ state: "ready", source_id: "7" });
      expect(reconcileCalls).toBe(1);
      expect((await route(connReq(8), id))?.status).toBe(409);
      expect((await route(connReq(7), id))?.status).toBe(204);
      expect(reconcileCalls).toBe(2);
    }),
  30_000,
);

test(
  "failed native reconciliation does not block other accounts or server startup",
  () =>
    withTestDb(async (db) => {
      const [failedID, healthyID] = [uid(), uid()];
      const laterIDs: string[] = Array.from({ length: 65 }, uid);
      const reconciled = new Set<string>();
      const observer = createAccessRevocation(db, async (id) => {
        if (id === failedID) throw new Error("Owned invalid forge mapping");
        reconciled.add(id);
      });
      try {
        const ids = [failedID, healthyID, ...laterIDs];
        await db.client.begin(async (tx) => {
          await tx`INSERT INTO auth."user"(id,name,email) SELECT id::uuid,'Owned reconciliation',id||'@company.test' FROM unnest(${ids}::text[]) id`;
          await tx`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=ANY(${ids}::uuid[])`;
        });
        await observer.start();
        expect(reconciled.has(failedID)).toBe(false);
        expect(reconciled.has(healthyID)).toBe(true);
        expect(laterIDs.filter((id) => reconciled.has(id)).length).toBe(65);
        await expect(observer.drain()).rejects.toThrow("Owned invalid forge mapping");
      } finally {
        await observer.close();
      }
    }),
  30_000,
);

test(
  "native directory disablement and account disablement trigger direct and periodic revocation",
  () =>
    withTestDb(async (db) => {
      let observer: ReturnType<typeof createAccessRevocation> | undefined;
      const unused = async () => {
        throw new Error("Unused in test");
      };
      const accessService = createAccessService({
        database: db,
        identity: {
          policy: { sessionDays: 7, companySignIn: false, emergencyOnly: false },
          createManagedUser: async () => undefined,
          changePassword: async () => {},
          view: unused,
          save: unused,
          activate: unused,
        },
        revokeMember: async () => {},
        revokeAccount: async () => {},
        onRevocationEnqueued: (targetUserID) =>
          targetUserID ? void observer?.drainUser(targetUserID) : observer?.wake(),
        forgeOrigin: undefined,
      });
      try {
        const adminID = await seedUser(db.client, { name: "Owned admin", admin: true });
        const userID = await seedUser(db.client, { name: "Owned revoked member" });
        await db.client`INSERT INTO auth.session(id,user_id,token,expires_at) VALUES(${uid()},${userID},${uid()},now()+interval '7 days')`;
        await reconcileDirectoryAccess(db.db, userID, false);
        expect(await db.client`SELECT id FROM auth.session WHERE user_id=${userID}`).toHaveLength(
          0,
        );
        const calls: Array<{ id: string; disabled: boolean }> = [];
        let lost = true;
        observer = createAccessRevocation(db, async (id, disabled) => {
          if (id === userID) calls.push({ id, disabled });
          if (id === userID && lost) {
            lost = false;
            throw new Error("Owned lost revocation acknowledgement");
          }
        });
        await expect(observer.drain()).rejects.toThrow("lost revocation");
        await observer.close();
        observer = createAccessRevocation(db, async (id, disabled) => {
          if (id === userID) calls.push({ id, disabled });
          if (id === userID && disabled) await reconcileDirectoryAccess(db.db, id, true);
        });
        expect(await observer.drain()).toBe(true);
        // Active accounts are skipped by periodic drain; explicit drainUser reconciles re-enabled accounts.
        expect(await observer.drain()).toBe(false);
        expect(await observer.drainUser(userID)).toBe(true);
        expect(calls.map((c) => c.disabled)).toEqual([true, true, false]);
        await accessService.setAccountAccess(adminID, userID, true);
        await eventually(
          async () => calls.at(-1)?.disabled,
          Boolean,
          "Committed account disablement did not trigger direct revocation",
        );
        expect(calls.at(-1)).toEqual({ id: userID, disabled: true });
      } finally {
        await observer?.close();
      }
    }),
  60_000,
);

test(
  "new Projects and membership changes reconcile System Managers explicitly while periodic drain stays idle",
  () =>
    withTestDb(async (db) => {
      const managerID = await seedUser(db.client, { name: "Owned manager", admin: true });
      const otherManagerID = await seedUser(db.client, { name: "Other manager", admin: true });
      const memberID = uid();
      const memberEmail = `${memberID}@company.test`;
      await seedUser(db.client, { id: memberID, name: "Owned member", email: memberEmail });
      const slug = `owned-${uid().slice(0, 8)}`;
      const projects = createProjectService({
        database: db,
        localRepositoryOrigin: "https://forge.test",
        forgeOwner: "kabiro",
        readDefaultBranch: async () => "main",
        onRegistered: async () => {},
      });
      const created = await projects.register(managerID, {
        slug,
        name: "Owned new Project",
        repositoryUrl: `https://forge.test/kabiro/${slug}.git`,
        defaultBranch: "main",
        actorTemplatePath: ".kabiro/actor-template.json",
      });
      const calls: string[] = [];
      const observer = createAccessRevocation(db, async (id) => void calls.push(id));
      try {
        expect(await observer.drain()).toBe(false);
        expect(calls).toEqual([]);
        await observer.drainUser(managerID);
        await observer.drainUser(otherManagerID);
      } finally {
        await observer.close();
      }
      expect(calls).toContain(managerID);
      expect(calls).toContain(otherManagerID);

      const memberships = createMembershipCommands(db);
      const change = (
        target:
          | { email: string; role: "developer" | "product-contributor"; manageProject: boolean }
          | { userID: string },
      ) => memberships.change({ projectID: created.id, actorID: managerID, target });
      await change({ email: memberEmail, role: "developer", manageProject: false });
      await change({ email: memberEmail, role: "product-contributor", manageProject: false });
      await change({ userID: memberID });
      expect(
        await db.client`SELECT user_id FROM kabiro.project_membership WHERE project_id=${created.id} AND user_id=${memberID}`,
      ).toHaveLength(0);
    }),
  30_000,
);
