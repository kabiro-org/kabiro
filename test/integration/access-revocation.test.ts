import { expect, test } from "bun:test";
import { reconcileDirectoryAccess } from "#auth/adapter-bridge";
import { createProjectService } from "../../apps/kabiro/src/planning/projects/service";
import { createForgeIdentityRoutes } from "../../apps/kabiro/src/platform/access/forge";
import {
  createAccessRevocation,
  enqueueAccessRevocationIn,
} from "../../apps/kabiro/src/platform/access/revocation";
import {
  createAccessService,
  createMembershipCommands,
} from "../../apps/kabiro/src/platform/access/service";
import { seedUser, type TestDb, uid, withTestDb } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

const revOf = async (db: TestDb, userId: string) =>
  (
    await db.client<
      { version: string | null; processed_version: string | null; done: boolean }[]
    >`SELECT revocation->>'version' AS version,revocation->>'processedVersion' AS processed_version,
      (revocation->>'version')::bigint=(revocation->>'processedVersion')::bigint AS done
      FROM kabiro.account_access WHERE user_id=${userId}`
  )[0];

const postJson = (path: string, body: unknown) =>
  new Request(`https://kabiro.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test(
  "native Forge connection confirms independently while failed account reconciliation stays durable",
  () =>
    withTestDb(async (db) => {
      const id = await seedUser(db.client, { name: "Owned connection manager", admin: true });
      const discoveryURL = "https://kabiro.test/api/auth/.well-known/openid-configuration";
      const redirectURI = "https://forge.test/user/oauth2/Kabiro/callback";
      let fresh = true,
        loseClientReply = true,
        clientCalls = 0;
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
      expect((await revOf(db, id))?.done).toBe(false);
      expect((await route(connReq(8), id))?.status).toBe(409);
      const before = (await revOf(db, id))?.version;
      if (!before) throw new Error("Owned revocation version missing");
      expect((await route(connReq(7), id))?.status).toBe(204);
      expect((await revOf(db, id))?.version).toBe(String(BigInt(before) + 1n));
    }),
  30_000,
);

test(
  "failed native reconciliation stays pending without blocking other accounts or server startup",
  () =>
    withTestDb(async (db) => {
      const [failedID, healthyID] = [uid(), uid()];
      const laterIDs: string[] = Array.from({ length: 65 }, uid);
      const observer = createAccessRevocation(db, async (id) => {
        if (id === failedID) throw new Error("Owned invalid forge mapping");
      });
      try {
        const ids = [failedID, healthyID, ...laterIDs];
        await db.client.begin(async (tx) => {
          await tx`INSERT INTO auth."user"(id,name,email) SELECT id::uuid,'Owned reconciliation',id||'@company.test' FROM unnest(${ids}::text[]) id`;
          await tx`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=ANY(${ids}::uuid[])`;
          await enqueueAccessRevocationIn(tx, ids);
        });
        await observer.start();
        const rows = await db.client<{ userID: string; done: boolean }[]>`
        SELECT user_id::text AS "userID",(revocation->>'version')::bigint=(revocation->>'processedVersion')::bigint AS done
        FROM kabiro.account_access WHERE revocation IS NOT NULL`;
        expect([
          rows.find((r) => r.userID === failedID)?.done,
          rows.find((r) => r.userID === healthyID)?.done,
          rows.filter((r) => laterIDs.includes(r.userID) && r.done).length,
        ]).toEqual([false, true, 65]);
        await expect(observer.drain()).rejects.toThrow("Owned invalid forge mapping");
      } finally {
        await observer.close();
      }
    }),
  30_000,
);

test(
  "native directory disablement commits recoverable revocation; response loss and a newer change stay pending",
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
        onRevocationEnqueued: () => observer?.wake(),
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
        const calls: boolean[] = [];
        let lost = true;
        observer = createAccessRevocation(db, async (_, disabled) => {
          calls.push(disabled);
          if (lost) {
            lost = false;
            throw new Error("Owned lost revocation acknowledgement");
          }
        });
        await expect(observer.drain()).rejects.toThrow("lost revocation");
        expect((await revOf(db, userID))?.processed_version).toBe("0");
        await observer.close();
        observer = createAccessRevocation(db, async (id, disabled) => {
          calls.push(disabled);
          if (disabled) await reconcileDirectoryAccess(db.db, id, true);
        });
        await observer.drain();
        expect(await revOf(db, userID)).toMatchObject({ version: "2", processed_version: "0" });
        await observer.drain();
        expect(calls).toEqual([true, true, false]);
        await observer.start();
        await accessService.setAccountAccess(adminID, userID, true);
        await eventually(
          async () => (await revOf(db, userID))?.done,
          Boolean,
          "Committed access notification was not consumed",
        );
        expect(calls.at(-1)).toBe(true);
      } finally {
        await observer?.close();
      }
    }),
  60_000,
);

test(
  "revocation acknowledgement preserves bigint versions above the safe-integer limit and leaves a newer intent pending",
  () =>
    withTestDb(async (db) => {
      const userID = await seedUser(db.client, { name: "Owned exact revocation" });
      let calls = 0;
      const observer = createAccessRevocation(db, async () => {
        if (++calls === 1)
          await db.client`UPDATE kabiro.account_access SET revocation = jsonb_build_object(
          'state','pending','version',((revocation->>'version')::bigint + 1),'processedVersion',COALESCE((revocation->>'processedVersion')::bigint,0),'updatedAt',now()::text,'completedAt',NULL
        ) WHERE user_id=${userID}`;
      });
      try {
        await db.client`UPDATE kabiro.account_access SET revocation = jsonb_build_object(
        'state','pending','version',9007199254740993::bigint,'processedVersion',0,'updatedAt',now()::text,'completedAt',NULL
      ) WHERE user_id=${userID}`;
        await observer.drain();
        expect(await revOf(db, userID)).toMatchObject({
          version: "9007199254740994",
          processed_version: "0",
        });
        await observer.drain();
        expect(await revOf(db, userID)).toMatchObject({
          version: "9007199254740994",
          processed_version: "9007199254740994",
        });
        expect(calls).toBe(2);
      } finally {
        await observer.close();
      }
    }),
  30_000,
);

test(
  "new Projects and membership changes commit access reconciliation for existing System Managers and affected members",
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
      for (const adminID of [managerID, otherManagerID])
        expect(await revOf(db, adminID)).toMatchObject({ version: "1", processed_version: "0" });
      const calls: string[] = [];
      const observer = createAccessRevocation(db, async (id) => void calls.push(id));
      try {
        await observer.start();
      } finally {
        await observer.close();
      }
      expect(calls.sort()).toEqual([managerID, otherManagerID].sort());

      const memberships = createMembershipCommands(db);
      const change = (
        target:
          | { email: string; role: "developer" | "product-contributor"; manageProject: boolean }
          | { userID: string },
      ) => memberships.change({ projectID: created.id, actorID: managerID, target });
      for (const [target, version] of [
        [{ email: memberEmail, role: "developer", manageProject: false }, "1"],
        [{ email: memberEmail, role: "developer", manageProject: false }, "1"],
        [{ email: memberEmail, role: "product-contributor", manageProject: false }, "2"],
        [{ userID: memberID }, "3"],
      ] as const) {
        await change(target);
        expect((await revOf(db, memberID))?.version).toBe(version);
      }
    }),
  30_000,
);
