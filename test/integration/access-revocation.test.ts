import { expect, test } from "bun:test";
import { createInstallationBridgedAdapter } from "#auth/adapter-bridge";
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
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";

test("native Forge connection confirms independently while failed account reconciliation stays durable", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect();
  const id = crypto.randomUUID();
  const discoveryURL = "https://kabiro.test/api/auth/.well-known/openid-configuration";
  const redirectURI = "https://forge.test/user/oauth2/Kabiro/callback";
  let fresh = true;
  let loseClientReply = true;
  let clientCalls = 0;
  try {
    await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Owned connection manager',${`${id}@company.test`})`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${id}`;
    const route = createForgeIdentityRoutes({
      database,
      identity: {
        requireFresh: async () => {
          if (!fresh) throw new Error("Owned authentication is not fresh");
        },
        ensureForgeClient: async () => {
          clientCalls++;
          expect(
            (
              await database.client`SELECT payload->>'discoveryUrl' AS discovery_url,
                payload->>'redirectUri' AS redirect_uri,
                payload->>'intendedBy' AS intended_by,
                state
              FROM kabiro.installation_setting
              WHERE key='forge_connection'`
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
    const clientRequest = (discovery = discoveryURL) =>
      new Request("https://kabiro.test/api/admin/forge/client", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ discoveryURL: discovery, redirectURI }),
      });
    fresh = false;
    await expect(route(clientRequest(), id)).rejects.toThrow("not fresh");
    expect(
      await database.client`SELECT key FROM kabiro.installation_setting WHERE key='forge_connection'`,
    ).toHaveLength(0);
    fresh = true;
    expect((await route(clientRequest("https://other.test/discovery"), id))?.status).toBe(400);
    expect(clientCalls).toBe(0);
    await expect(route(clientRequest(), id)).rejects.toThrow("lost client reply");
    expect((await route(clientRequest(), id))?.status).toBe(200);
    expect(clientCalls).toBe(2);
    const request = (sourceID: number) =>
      new Request("https://kabiro.test/api/admin/forge/connection", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceID }),
      });
    expect((await route(request(7), id))?.status).toBe(204);
    expect(
      (
        await database.client`SELECT state,payload->>'sourceId' AS source_id
        FROM kabiro.installation_setting WHERE key='forge_connection'`
      )[0],
    ).toMatchObject({ state: "ready", source_id: "7" });
    expect(
      (
        await database.client`SELECT (revocation->>'version')::bigint > (revocation->>'processedVersion')::bigint AS pending
        FROM kabiro.account_access WHERE user_id=${id}`
      )[0]?.["pending"],
    ).toBe(true);
    expect((await route(request(8), id))?.status).toBe(409);
    const [before] = await database.client<{ version: string }[]>`
      SELECT revocation->>'version' AS version
      FROM kabiro.account_access WHERE user_id=${id}`;
    if (!before) throw new Error("Owned revocation version missing");
    expect((await route(request(7), id))?.status).toBe(204);
    expect(
      (
        await database.client`SELECT revocation->>'version' AS version
        FROM kabiro.account_access WHERE user_id=${id}`
      )[0]?.["version"],
    ).toBe(String(BigInt(before.version) + 1n));
  } finally {
    await database.client.end();
    await fixture.dispose();
  }
}, 30_000);

test("failed native reconciliation stays pending without blocking other accounts or server startup", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect();
  const failedID = crypto.randomUUID();
  const healthyID = crypto.randomUUID();
  const laterIDs: string[] = Array.from({ length: 65 }, () => crypto.randomUUID());
  const observer = createAccessRevocation(database, async (id) => {
    if (id === failedID) throw new Error("Owned invalid forge mapping");
  });
  try {
    const ids = [failedID, healthyID, ...laterIDs];
    await database.client.begin(async (tx) => {
      await tx`INSERT INTO auth."user"(id,name,email)
        SELECT id::uuid,'Owned reconciliation',id||'@company.test' FROM unnest(${ids}::text[]) id`;
      await tx`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=ANY(${ids}::uuid[])`;
      await enqueueAccessRevocationIn(tx, ids);
    });
    await observer.start();
    const rows = await database.client<{ userID: string; done: boolean }[]>`
      SELECT user_id::text AS "userID",(revocation->>'version')::bigint=(revocation->>'processedVersion')::bigint AS done
      FROM kabiro.account_access WHERE revocation IS NOT NULL`;
    expect(rows.find((row) => row.userID === failedID)?.done).toBe(false);
    expect(rows.find((row) => row.userID === healthyID)?.done).toBe(true);
    expect(rows.filter((row) => laterIDs.includes(row.userID) && row.done)).toHaveLength(65);
    await expect(observer.drain()).rejects.toThrow("Owned invalid forge mapping");
  } finally {
    await observer.close();
    await database.client.end();
    await fixture.dispose();
  }
}, 30_000);

test("native directory disablement commits recoverable revocation; response loss and a newer change stay pending", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect();
  const adminID = crypto.randomUUID();
  const userID = crypto.randomUUID();
  const { reconcileDirectoryAccess } = createInstallationBridgedAdapter(database.db);
  const accessService = createAccessService({
    database,
    identity: {
      policy: { sessionDays: 7, companySignIn: false, emergencyOnly: false },
      createManagedUser: async () => undefined,
      changePassword: async () => {},
      view: async () => {
        throw new Error("Unused in test");
      },
      save: async () => {
        throw new Error("Unused in test");
      },
      activate: async () => {
        throw new Error("Unused in test");
      },
    },
    revokeMember: async () => {},
    revokeAccount: async () => {},
    forgeOrigin: undefined,
  });
  let observer: ReturnType<typeof createAccessRevocation> | undefined;
  try {
    await database.client`INSERT INTO auth."user"(id,name,email) VALUES
      (${adminID},'Owned admin',${`${adminID}@company.test`}),
      (${userID},'Owned revoked member',${`${userID}@company.test`})`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=now() WHERE user_id=${adminID}`;
    await database.client`INSERT INTO auth.session(id,user_id,token,expires_at) VALUES(${crypto.randomUUID()},${userID},${crypto.randomUUID()},now()+interval '7 days')`;
    await reconcileDirectoryAccess(userID, false);
    expect(await database.client`SELECT id FROM auth.session WHERE user_id=${userID}`).toHaveLength(
      0,
    );
    const calls: boolean[] = [];
    let lost = true;
    observer = createAccessRevocation(database, async (_, disabled) => {
      calls.push(disabled);
      if (lost) {
        lost = false;
        throw new Error("Owned lost revocation acknowledgement");
      }
    });
    await expect(observer.drain()).rejects.toThrow("lost revocation");
    expect(
      (
        await database.client`SELECT revocation->>'processedVersion' AS processed_version
        FROM kabiro.account_access WHERE user_id=${userID}`
      )[0]?.["processed_version"],
    ).toBe("0");
    await observer.close();
    observer = createAccessRevocation(database, async (id, disabled) => {
      calls.push(disabled);
      if (disabled) await reconcileDirectoryAccess(id, true);
    });
    await observer.drain();
    expect(
      (
        await database.client`SELECT revocation->>'version' AS version,revocation->>'processedVersion' AS processed_version
        FROM kabiro.account_access WHERE user_id=${userID}`
      )[0],
    ).toMatchObject({ version: "2", processed_version: "0" });
    await observer.drain();
    expect(calls).toEqual([true, true, false]);
    await observer.start();
    await accessService.setAccountAccess(adminID, userID, true);
    await eventually(
      async () =>
        (
          await database.client`SELECT (revocation->>'version')::bigint=(revocation->>'processedVersion')::bigint AS done
          FROM kabiro.account_access WHERE user_id=${userID}`
        )[0]?.["done"],
      Boolean,
      "Committed access notification was not consumed",
    );
    expect(calls.at(-1)).toBe(true);
  } finally {
    await observer?.close();
    await database.client.end();
    await fixture.dispose();
  }
}, 60_000);

test("revocation acknowledgement preserves bigint versions above the safe-integer limit and leaves a newer intent pending", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect();
  const userID = crypto.randomUUID();
  let calls = 0;
  const observer = createAccessRevocation(database, async () => {
    if (++calls === 1)
      await database.client`UPDATE kabiro.account_access
        SET revocation = jsonb_build_object(
          'state', 'pending',
          'version', ((revocation->>'version')::bigint + 1),
          'processedVersion', COALESCE((revocation->>'processedVersion')::bigint, 0),
          'updatedAt', now()::text,
          'completedAt', NULL
        )
        WHERE user_id=${userID}`;
  });
  try {
    await database.client`INSERT INTO auth."user"(id,name,email)
      VALUES(${userID},'Owned exact revocation',${`${userID}@company.test`})`;
    await database.client`UPDATE kabiro.account_access
      SET revocation = jsonb_build_object(
        'state', 'pending',
        'version', 9007199254740993::bigint,
        'processedVersion', 0,
        'updatedAt', now()::text,
        'completedAt', NULL
      )
      WHERE user_id=${userID}`;
    await observer.drain();
    expect(
      (
        await database.client`SELECT revocation->>'version' AS version,revocation->>'processedVersion' AS processed_version
        FROM kabiro.account_access WHERE user_id=${userID}`
      )[0],
    ).toEqual({ version: "9007199254740994", processed_version: "0" });
    await observer.drain();
    expect(
      (
        await database.client`SELECT revocation->>'version' AS version,revocation->>'processedVersion' AS processed_version
        FROM kabiro.account_access WHERE user_id=${userID}`
      )[0],
    ).toEqual({ version: "9007199254740994", processed_version: "9007199254740994" });
    expect(calls).toBe(2);
  } finally {
    await observer.close();
    await database.client.end();
    await fixture.dispose();
  }
}, 30_000);

test("new Projects and membership changes commit access reconciliation for existing System Managers and affected members", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect();
  const managerID = crypto.randomUUID();
  const otherManagerID = crypto.randomUUID();
  const memberID = crypto.randomUUID();
  const memberEmail = `${memberID}@company.test`;
  const slug = `owned-${crypto.randomUUID().slice(0, 8)}`;
  try {
    await database.client`INSERT INTO auth."user"(id,name,email) VALUES
      (${managerID},'Owned manager',${`${managerID}@company.test`}),
      (${otherManagerID},'Other manager',${`${otherManagerID}@company.test`}),
      (${memberID},'Owned member',${memberEmail})`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id IN (${managerID},${otherManagerID})`;
    const projects = createProjectService({
      database,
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
    for (const adminID of [managerID, otherManagerID]) {
      expect(
        (
          await database.client`SELECT revocation->>'version' AS version,revocation->>'processedVersion' AS processed_version
          FROM kabiro.account_access WHERE user_id=${adminID}`
        )[0],
      ).toMatchObject({ version: "1", processed_version: "0" });
    }
    const calls: string[] = [];
    const observer = createAccessRevocation(database, async (id) => {
      calls.push(id);
    });
    try {
      await observer.start();
    } finally {
      await observer.close();
    }
    expect(calls.sort()).toEqual([managerID, otherManagerID].sort());

    const memberships = createMembershipCommands(database);
    await memberships.change({
      projectID: created.id,
      actorID: managerID,
      target: { email: memberEmail, role: "developer", manageProject: false },
    });
    expect(
      (
        await database.client`SELECT revocation->>'version' AS version
        FROM kabiro.account_access WHERE user_id=${memberID}`
      )[0],
    ).toEqual({ version: "1" });
    // No-op membership update does not bump revocation version.
    await memberships.change({
      projectID: created.id,
      actorID: managerID,
      target: { email: memberEmail, role: "developer", manageProject: false },
    });
    expect(
      (
        await database.client`SELECT revocation->>'version' AS version
        FROM kabiro.account_access WHERE user_id=${memberID}`
      )[0],
    ).toEqual({ version: "1" });
    // Role demotion and removal each bump revocation version.
    await memberships.change({
      projectID: created.id,
      actorID: managerID,
      target: { email: memberEmail, role: "product-contributor", manageProject: false },
    });
    expect(
      (
        await database.client`SELECT revocation->>'version' AS version
        FROM kabiro.account_access WHERE user_id=${memberID}`
      )[0],
    ).toEqual({ version: "2" });
    await memberships.change({
      projectID: created.id,
      actorID: managerID,
      target: { userID: memberID },
    });
    expect(
      (
        await database.client`SELECT revocation->>'version' AS version
        FROM kabiro.account_access WHERE user_id=${memberID}`
      )[0],
    ).toEqual({ version: "3" });
  } finally {
    await database.client.end();
    await fixture.dispose();
  }
}, 30_000);
