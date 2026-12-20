import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { emergencyAdministratorID } from "#auth/policy";
import { workspaceSSHUsername } from "#domain/workspace";
import { createDeveloperIDEEdge } from "../../apps/kabiro/src/coding/workspace/developer-ide-edge";
import { createDeveloperIDERuntime } from "../../apps/kabiro/src/coding/workspace/developer-ide-runtime";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/coding/workspace/source-controller";
import { createWorkspaceSSHGateway } from "../../apps/kabiro/src/coding/workspace/ssh-gateway";
import { createRuntimeAccess } from "../../apps/kabiro/src/platform/access/runtime";
import { createUserSSHKeys } from "../../apps/kabiro/src/platform/access/ssh-keys";
import { fixture } from "../fixtures/change-agent-turns";
import {
  type SqlExecutor,
  seedMember,
  seedUser,
  uid,
  withTempDir,
} from "../fixtures/integration-helpers";

type SessionKind = "none" | "password" | "sso-fresh" | "sso-stale";
const noCompute = async (): Promise<never> => {
  throw new Error("Unexpected compute");
};

async function seedAuthSession(sql: SqlExecutor, userID: string, kind: SessionKind) {
  await sql`DELETE FROM auth.session WHERE user_id=${userID}`;
  if (kind === "none") return undefined;
  const sessionID = uid();
  const [method, authOff] =
    kind === "password"
      ? ["password", 0]
      : kind === "sso-fresh"
        ? ["sso", -3600]
        : ["sso", -25 * 3600];
  await sql`INSERT INTO auth.session(id,token,user_id,login_method,authenticated_at,expires_at)
    VALUES(${sessionID},${uid()},${userID},${method},now()+make_interval(secs=>${authOff}),now()+interval '1 hour')`;
  return sessionID;
}

describe("Developer IDE edge ingress and SSH identity policy", () => {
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
      const [id, fingerprint] = [uid(), `SHA256:policy${suffix}`];
      await sql`INSERT INTO kabiro.user_ssh_key(id,user_id,title,key_type,fingerprint) VALUES(${id},${userID},${suffix},'ssh-ed25519',${fingerprint})`;
      return { id, fingerprint };
    };
    regularKey = await seedKey(owned.userID, "reg");
    emergencyKey = await seedKey(emergencyAdministratorID, "em");
  }, 30_000);

  afterAll(async () => {
    await owned?.dispose();
  });

  test("developer IDE edge redeems grants, serves static bundle with origin meta, and revokes access", () =>
    withTempDir("kabiro-ide-int-", async (bundleDir) => {
      const { database, userID, hub } = owned;
      await writeFile(join(bundleDir, "index.html"), "<html><head></head><body>ok</body></html>");
      await writeFile(join(bundleDir, "chunk-ABCD1234.js"), "export const ok = 1;");
      const sources = createWorkspaceSourceController(database, hub);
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
      const edge = createDeveloperIDEEdge(
        database,
        bundleDir,
        sources,
        "https://kabiro.test",
        runtime,
      );
      try {
        const sessionID = await seedAuthSession(database.client, userID, "password");
        if (!sessionID) throw new Error("Missing session");
        const grantURL = new URL(
          await edge.issue(userID, sessionID, true, owned.workspaceID, "dark"),
        );
        expect(grantURL.searchParams.get("kabiro-grant")).toBeTruthy();

        const redeemed = await edge.route(new Request(grantURL.href));
        const cookie = redeemed.headers.get("set-cookie")?.split(";")[0] ?? "";
        expect([redeemed.status, cookie.includes("kabiro_editor_access=")]).toEqual([302, true]);

        const base = new URL(`/editor/${userID}/1/`, grantURL.origin);
        const doc = await edge.route(
          new Request(base.href, { headers: { cookie, accept: "text/html" } }),
        );
        expect([
          doc.status,
          (await doc.text()).includes('<meta name="kabiro-origin" content="https://kabiro.test">'),
          doc.headers.get("set-cookie"),
        ]).toEqual([200, true, null]);

        const asset = await edge.route(
          new Request(`${base.href}chunk-ABCD1234.js`, { headers: { cookie } }),
        );
        expect([asset.status, asset.headers.get("cache-control")?.includes("immutable")]).toEqual([
          200,
          true,
        ]);
        expect(
          await (
            await edge.route(new Request(`${base.href}__kabiro/context`, { headers: { cookie } }))
          ).json(),
        ).toEqual({ kabiroOrigin: "https://kabiro.test", userID });
        expect(
          (
            await edge.route(
              new Request(`${base.href}%2e%2e/package.json`, { headers: { cookie } }),
            )
          ).status,
        ).toBe(404);

        await edge.revokeUser(userID);
        expect((await edge.route(new Request(base.href, { headers: { cookie } }))).status).toBe(
          401,
        );
      } finally {
        await sources.close();
      }
    }));

  test.each([
    ["regular no session under companySignIn", "regular", "none", 401, false],
    ["regular fresh SSO under companySignIn", "regular", "sso-fresh", 200, true],
    ["regular stale SSO under companySignIn", "regular", "sso-stale", 401, false],
    ["emergency admin password under companySignIn", "emergency", "password", 200, true],
  ] as const)(
    "ssh-gateway & runtimeAccess: %s",
    async (_label, actor, session, gatewayStatus, grantAllowed) => {
      const userID = actor === "emergency" ? emergencyAdministratorID : owned.userID;
      const key = actor === "emergency" ? emergencyKey : regularKey;
      const policy = { companySignIn: true };
      await seedAuthSession(owned.database.client, userID, session);
      const revoked: Array<string | ((token: string) => boolean)> = [];
      const runtimeAccess = createRuntimeAccess(owned.database, (m) => revoked.push(m), {
        policy: () => policy,
      });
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
          runtimeAccess.revokeUser(userID);
          const matcher = revoked.at(-1);
          expect([
            typeof matcher === "function" ? matcher(tok) : matcher === tok,
            runtimeAccess.has(tok),
          ]).toEqual([true, false]);
        }
      } finally {
        await sshGateway.close();
      }
    },
  );
});
