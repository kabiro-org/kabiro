import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { emergencyAdministratorID } from "#auth/policy";
import { workspaceSSHUsername } from "#domain/workspace";
import { createDeveloperIDEController } from "../../apps/kabiro/src/coding/workspace/developer-ide-controller";
import {
  createDeveloperIDEEdge,
  type DeveloperEditorSocketData,
} from "../../apps/kabiro/src/coding/workspace/developer-ide-edge";
import { createDeveloperIDERuntime } from "../../apps/kabiro/src/coding/workspace/developer-ide-runtime";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/coding/workspace/source-controller";
import { createWorkspaceSSHGateway } from "../../apps/kabiro/src/coding/workspace/ssh-gateway";
import {
  createRuntimeAccess,
  type RuntimeIdentityPolicy,
} from "../../apps/kabiro/src/platform/access/runtime";
import { createUserSSHKeys } from "../../apps/kabiro/src/platform/access/ssh-keys";
import { fixture } from "../fixtures/change-agent-turns";
import {
  type SqlExecutor,
  seedMember,
  seedProjectGraph,
  seedUser,
  withEnv,
  withTestDb,
} from "../fixtures/integration-helpers";
import { substrateFixture } from "../fixtures/substrate";

type SessionKind = "none" | "password" | "sso-fresh" | "sso-stale";
const pol = (companySignIn: boolean, emergencyOnly = false): RuntimeIdentityPolicy => ({
  companySignIn,
  emergencyOnly,
});

async function seedAuthSession(sql: SqlExecutor, userID: string, kind: SessionKind) {
  await sql`DELETE FROM auth.session WHERE user_id=${userID}`;
  if (kind === "none") return undefined;
  const sessionID = crypto.randomUUID();
  const [method, authOff, expOff] =
    kind === "password"
      ? ["password", 0, 3600]
      : kind === "sso-fresh"
        ? ["sso", -3600, 3600]
        : ["sso", -25 * 3600, 3600];
  await sql`INSERT INTO auth.session(id, token, user_id, login_method, authenticated_at, expires_at)
    VALUES (${sessionID}, ${crypto.randomUUID()}, ${userID}, ${method}, now() + make_interval(secs => ${authOff}), now() + make_interval(secs => ${expOff}))`;
  return sessionID;
}

describe("Developer IDE controller, edge ingress, and SSH identity policy", () => {
  test("shared stateless developer IDE controller enforces authority and validates configured URL", () =>
    withTestDb(
      async (database) => {
        const sql = database.client;
        const { userId: devID, projectId } = await seedProjectGraph(sql, {
          userName: "Dev",
          projectName: "IDE",
          membership: { role: "developer", manageProject: false },
        });
        const [contribID, adminID] = [
          await seedUser(sql, { name: "Contrib" }),
          await seedUser(sql, { name: "Admin", admin: true }),
        ];
        await seedMember(sql, projectId, contribID, {
          role: "product-contributor",
          updatedBy: devID,
        });

        const endpoint = "http://kabiro-developer-ide.kabiro.svc:3000";
        const controller = createDeveloperIDEController(database, `${endpoint}/ignored`);
        expect(await controller.ensure(projectId, devID)).toEqual({
          serviceID: "shared-developer-ide",
          state: "ready",
          endpoint,
          failure: null,
        });
        expect(await controller.connection(adminID)).toBe(endpoint);
        await expect(controller.get(contribID)).rejects.toMatchObject({ code: "forbidden" });
        await sql`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${devID}`;
        await expect(controller.get(devID)).rejects.toMatchObject({ code: "forbidden" });
        await withEnv({ KABIRO_DEVELOPER_IDE_URL: undefined }, async () => {
          await expect(createDeveloperIDEController(database).get(adminID)).rejects.toMatchObject({
            code: "unavailable",
          });
        });
      },
      { maxConnections: 4, endTimeout: 2 },
    ));

  test("developer IDE edge redeems grants, proxies upstream with origin meta, and revokes access", async () => {
    const f = await substrateFixture();
    const { database, userID, hub } = f;
    const backend = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const { pathname } = new URL(req.url);
        if (pathname === "/redirect") return Response.redirect("https://untrusted.invalid/", 302);
        return new Response("<html><head></head><body>ok</body></html>", {
          headers: {
            "content-type": "text/html",
            "set-cookie": "theia-connection-token=frontend-tok; Path=/, provider=drop",
          },
        });
      },
    });
    const editors = createDeveloperIDEController(database, backend.url.origin);
    const sources = createWorkspaceSourceController(database, hub);
    const noCompute = async (): Promise<never> => {
      throw new Error("Unexpected compute");
    };
    const runtime = createDeveloperIDERuntime(
      database,
      {
        start: noCompute,
        startPersisted: noCompute,
        pause: noCompute,
        get: noCompute,
        processOutput: noCompute,
        processAction: noCompute,
        closeTerminal: noCompute,
      },
      hub,
      createRuntimeAccess(database, () => {}),
    );
    const edge = createDeveloperIDEEdge(database, editors, sources, "https://kabiro.test", runtime);
    try {
      const sessionID = await seedAuthSession(database.client, userID, "password");
      if (!sessionID) throw new Error("Missing session");
      const grantURL = new URL(await edge.issue(userID, sessionID, true, f.workspaceID, "dark"));
      expect(grantURL.searchParams.get("kabiro-grant")).toBeTruthy();

      const redeemed = await edge.route(new Request(grantURL.href));
      expect(redeemed.status).toBe(302);
      const cookie = redeemed.headers.get("set-cookie")?.split(";")[0] ?? "";
      expect(cookie).toContain("kabiro_editor_access=");

      const base = new URL(`/editor/${userID}/1/`, grantURL.origin);
      const doc = await edge.route(
        new Request(base.href, { headers: { cookie, accept: "text/html" } }),
      );
      expect(doc.status).toBe(200);
      expect(await doc.text()).toContain(
        '<meta name="kabiro-origin" content="https://kabiro.test">',
      );
      expect(doc.headers.get("set-cookie")).toContain("theia-connection-token=frontend-tok");
      expect(doc.headers.get("set-cookie")).not.toContain("provider=drop");

      const ctxRes = await edge.route(
        new Request(`${base.href}__kabiro/context`, { headers: { cookie } }),
      );
      expect(await ctxRes.json()).toEqual({ kabiroOrigin: "https://kabiro.test", userID });

      const wsData = await edge.socketData(
        new Request(`${base.href}socket.io/`, { headers: { cookie, origin: base.origin } }),
      );
      expect((wsData as DeveloperEditorSocketData).kind).toBe("developer-editor");

      await expect(
        edge.route(new Request(`${base.href}redirect`, { headers: { cookie } })),
      ).rejects.toThrow("external redirect");

      await edge.revokeUser(userID);
      expect((await edge.route(new Request(base.href, { headers: { cookie } }))).status).toBe(401);
    } finally {
      await sources.close();
      await backend.stop(true);
      await f.dispose();
    }
  });

  describe("identity policy enforcement for runtime and SSH grants", () => {
    let owned: Awaited<ReturnType<typeof fixture>>;
    let regularKey: { id: string; fingerprint: string };
    let emergencyKey: { id: string; fingerprint: string };

    beforeAll(async () => {
      owned = await fixture();
      const sql = owned.database.client;
      await seedUser(sql, {
        id: emergencyAdministratorID,
        name: "Emergency",
        email: "em@kabiro.local",
        admin: true,
      });
      await seedMember(sql, owned.projectID, emergencyAdministratorID, { updatedBy: owned.userID });
      await sql`UPDATE kabiro.runtime_attempt SET state='ready', ready_at=now() WHERE id=${owned.attemptID}`;
      const seedKey = async (userID: string, suffix: string) => {
        const id = crypto.randomUUID();
        const fingerprint = `SHA256:policy${suffix}`;
        await sql`INSERT INTO kabiro.user_ssh_key(id, user_id, title, key_type, public_key, fingerprint)
          VALUES (${id}, ${userID}, ${suffix}, 'ssh-ed25519', ${`ssh-ed25519 AAAA${suffix}`}, ${fingerprint})`;
        return { id, fingerprint };
      };
      regularKey = await seedKey(owned.userID, "reg");
      emergencyKey = await seedKey(emergencyAdministratorID, "em");
    }, 30_000);

    afterAll(async () => {
      await owned?.dispose();
    });

    test.each([
      ["regular no session under companySignIn", "regular", "none", pol(true), 401, false],
      ["regular fresh SSO under companySignIn", "regular", "sso-fresh", pol(true), 200, true],
      ["regular stale SSO under companySignIn", "regular", "sso-stale", pol(true), 401, false],
      [
        "regular fresh SSO under emergencyOnly",
        "regular",
        "sso-fresh",
        pol(true, true),
        403,
        false,
      ],
      ["emergency admin under emergencyOnly", "emergency", "password", pol(true, true), 200, true],
    ] as const)(
      "ssh-gateway & runtimeAccess: %s",
      async (_label, actor, session, policy, gatewayStatus, grantAllowed) => {
        const userID = actor === "emergency" ? emergencyAdministratorID : owned.userID;
        const key = actor === "emergency" ? emergencyKey : regularKey;
        await seedAuthSession(owned.database.client, userID, session);
        const revoked: string[] = [];
        const runtimeAccess = createRuntimeAccess(owned.database, (tok) => revoked.push(tok), {
          policy: () => policy,
        });
        const noCompute = async (): Promise<never> => {
          throw new Error("Unexpected compute");
        };
        const sshGateway = createWorkspaceSSHGateway({
          database: owned.database,
          sshKeys: createUserSSHKeys(owned.database),
          runtimeHub: { ready: () => true, sourceConnected: () => true },
          runtimeController: {
            start: noCompute,
            startPersisted: noCompute,
            resumeForSource: noCompute,
            get: async () => null,
          },
          runtimeAccess,
          kabiroOrigin: "https://kabiro.test",
          policy: () => policy,
        });
        try {
          const res = await sshGateway.authorize(
            new Request("http://127.0.0.1/internal/ssh-gateway/authorize", {
              method: "POST",
              headers: { "x-kabiro-ssh-gateway-secret": sshGateway.secret },
              body: JSON.stringify({
                username: workspaceSSHUsername(owned.workspaceID),
                fingerprint: key.fingerprint,
              }),
            }),
          );
          expect(res.status).toBe(gatewayStatus);
          const grant = {
            attemptID: owned.attemptID,
            channel: "ide" as const,
            userID,
            sshKeyID: key.id,
            expires: Date.now() + 60_000,
            mode: "top-level" as const,
          };
          if (!grantAllowed)
            return void (await expect(runtimeAccess.issue(grant)).rejects.toMatchObject({
              code: "forbidden",
            }));
          const tok = await runtimeAccess.issue(grant);
          expect(runtimeAccess.has(tok)).toBe(true);
          if (actor === "regular") {
            await owned.database.client`DELETE FROM auth.session WHERE user_id=${userID}`;
            await runtimeAccess.sweep();
            expect([revoked.includes(tok), runtimeAccess.has(tok)]).toEqual([true, false]);
          }
        } finally {
          await sshGateway.close();
        }
      },
    );
  });
});
