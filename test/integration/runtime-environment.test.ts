import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { emergencyAdministratorID } from "#auth/policy";
import { personalWorkspaceIdentity } from "#domain/digests";
import { hashConnectorToken } from "#domain/runtime";
import { workspaceSSHUsername } from "#domain/workspace";
import { createEnvironmentController } from "../../apps/kabiro/src/coding/environments/controller";
import type { StoredEnvironment } from "../../apps/kabiro/src/coding/environments/openbao";
import {
  createRuntimeEnvironmentEndpoint,
  freezeRuntimeEnvironment,
} from "../../apps/kabiro/src/coding/environments/runtime";
import { createWorkspaceSSHGateway } from "../../apps/kabiro/src/coding/workspace/ssh-gateway";
import {
  createRuntimeAccess,
  type RuntimeIdentityPolicy,
} from "../../apps/kabiro/src/platform/access/runtime";
import { createUserSSHKeys } from "../../apps/kabiro/src/platform/access/ssh-keys";
import { appRuntimeOrigin } from "../../apps/kabiro/src/shared/runtime-origins";
import { fixture } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { nativeJobsFixture } from "../fixtures/native-jobs";
import { nativeProcessProtocol } from "../fixtures/native-process-protocol";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();
const variable = (name: string, verification: boolean) => ({
  name,
  value: `owned-${name}`,
  runtime: true,
  verification,
});

test("runtime environment freezes version, authenticates parent generation, isolates Main-Preview and explicit Verification grants", async () => {
  const proc = await kabiroProcess();
  const database = proc.connect();
  const sql = database.client;
  let ownedFixture: Awaited<ReturnType<typeof fixture>> | undefined;
  let native: Awaited<ReturnType<typeof nativeJobsFixture>> | undefined;
  try {
    const token = "owned-runtime-environment-token";
    const owned = await fixture(undefined, undefined, database, token);
    ownedFixture = owned;
    await sql`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    const values = new Map<string, StoredEnvironment>();
    let credentialReads = 0;
    const secrets = {
      configured: true,
      read: async (key: string) => {
        credentialReads++;
        return values.get(key);
      },
      create: async (key: string, value: StoredEnvironment) => void values.set(key, value),
    };
    const controller = createEnvironmentController(
      database,
      secrets,
      "owned-runtime-environment-key",
    );
    await controller.save(owned.projectID, owned.userID, "development", {
      commandID: uid(),
      version: 0,
      variables: [variable("PRIVATE_DEV", false), variable("TEST_TOKEN", true)],
    });
    expect(await freezeRuntimeEnvironment(sql, owned.attemptID)).toMatchObject({
      environment: "development",
      version: 0,
      secretKey: null,
    });
    await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${owned.attemptID}`;
    const developmentAttempt = await recordUncreatedWorkspaceAttempt(database, {
      workspaceID: owned.workspaceID,
      generation: 2,
      createdBy: owned.userID,
      parentHash: hashConnectorToken(token),
      childHash: hashConnectorToken("owned-development-child"),
      connectorURL: "wss://owned-build.kabiro.invalid/internal/runtime-connect",
      state: "create-intended",
    });
    await sql`UPDATE kabiro.change SET runtime_attempt_id=${developmentAttempt} WHERE id=${owned.changeID}`;
    expect((await freezeRuntimeEnvironment(sql, developmentAttempt)).version).toBe(1);
    const endpoint = createRuntimeEnvironmentEndpoint(
      database,
      secrets,
      "owned-runtime-environment-key",
    );
    const fetchEnv = (attemptID = developmentAttempt, authorization = token, generation = 2) =>
      endpoint(
        new Request(`https://kabiro.test/internal/runtime-environment/${attemptID}`, {
          headers: {
            authorization: `Bearer ${authorization}`,
            "x-kabiro-runtime-generation": String(generation),
          },
        }),
        attemptID,
      );
    expect((await fetchEnv(developmentAttempt, "wrong")).status).toBe(401);
    expect((await fetchEnv(developmentAttempt, token, 1)).status).toBe(401);
    const readsBeforeBootstrap = credentialReads;
    expect((await fetchEnv()).status).toBe(401);
    expect(credentialReads).toBe(readsBeforeBootstrap);
    const actorUID = uid();
    await sql.begin(async (tx) => {
      await tx`UPDATE kabiro.runtime_attempt SET actor_uid=${actorUID},meta=meta || jsonb_build_object('createAttemptedAt',now()::text) WHERE id=${developmentAttempt}`;
    });
    const response = await fetchEnv();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await response.json()).bundle.variables.map((v: { name: string }) => v.name)).toEqual([
      "PRIVATE_DEV",
      "TEST_TOKEN",
    ]);
    const original = [...values.entries()][0];
    if (!original) throw new Error("Owned environment credential missing");
    const [key, stored] = original;
    try {
      values.set(key, { ...stored, fingerprint: "0".repeat(64) });
      const unavailable = await fetchEnv();
      expect(unavailable.status).toBe(503);
      expect(unavailable.headers.get("cache-control")).toBe("no-store");
    } finally {
      values.set(key, stored);
    }
    expect((await fetchEnv()).status).toBe(200);
    await controller.save(owned.projectID, owned.userID, "development", {
      commandID: uid(),
      version: 1,
      variables: [variable("NEW_VALUE", false), variable("TEST_TOKEN", true)],
    });
    expect((await freezeRuntimeEnvironment(sql, developmentAttempt)).version).toBe(1);
    expect((await (await fetchEnv()).json()).bundle.variables[0].name).toBe("PRIVATE_DEV");
    const verificationID = uid();
    await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,meta)
      VALUES(${verificationID},${owned.changeID},${"a".repeat(40)},1,1,${owned.userID},
        ${JSON.stringify({ runnerUuid: uid(), runnerToken: "owned-environment-runner-token", runnerJobHandle: "owned-environment-job" })}::jsonb)`;
    await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${developmentAttempt}`;
    native = await nativeJobsFixture(database, owned.projectID);
    const verificationAttempt = await native.startVerification(verificationID, owned.userID);
    const verificationToken = native.tokens(verificationAttempt, 1).parent;
    expect(await freezeRuntimeEnvironment(sql, verificationAttempt)).toMatchObject({
      environment: "development",
      version: 2,
    });
    expect((await fetchEnv(verificationAttempt, verificationToken, 2)).status).toBe(401);
    expect((await fetchEnv(verificationAttempt, token, 1)).status).toBe(401);
    const verified = await (await fetchEnv(verificationAttempt, verificationToken, 1)).json();
    expect(verified.bundle.variables.map((v: { name: string }) => v.name)).toEqual(["TEST_TOKEN"]);
    expect(verified.bundle).not.toHaveProperty("registries");
    await controller.save(owned.projectID, owned.userID, "main-preview", {
      commandID: uid(),
      version: 0,
      variables: [variable("PREVIEW_ONLY", false)],
    });
    await sql`UPDATE kabiro.project SET staging_preview=${JSON.stringify({ state: "pending", revision: "a".repeat(40), runtimeAttemptId: null })}::jsonb WHERE id=${owned.projectID}`;
    const stagingAttempt = await native.startStaging(owned.userID);
    const stagingToken = native.tokens(stagingAttempt, 1).parent;
    expect(await freezeRuntimeEnvironment(sql, stagingAttempt)).toMatchObject({
      environment: "main-preview",
      version: 1,
    });
    expect(
      (await (await fetchEnv(stagingAttempt, stagingToken, 1)).json()).bundle.variables.map(
        (v: { name: string }) => v.name,
      ),
    ).toEqual(["PREVIEW_ONLY"]);
    await sql`UPDATE kabiro.runtime_attempt SET state='stopping',stop_intended_at=now() WHERE id=${verificationAttempt}`;
    expect((await fetchEnv(verificationAttempt, verificationToken, 1)).status).toBe(401);
    expect((await fetchEnv()).status).toBe(401);
    expect((await fetchEnv(owned.attemptID, token, 1)).status).toBe(401);
    expect(
      JSON.stringify(
        await sql`SELECT meta->'environmentIntent' AS env FROM kabiro.runtime_attempt WHERE NULLIF(meta->'environmentIntent', 'null'::jsonb) IS NOT NULL`,
      ),
    ).not.toContain("owned-PRIVATE_DEV");
  } finally {
    try {
      await native?.close();
      await sql.end();
      await proc.dispose();
    } finally {
      ownedFixture?.restoreEnvironment();
    }
  }
}, 60_000);

test("retaining masked variables across version 1 -> 2 preserves runtime HMAC verification and idempotent replay", async () => {
  const proc = await kabiroProcess();
  const database = proc.connect();
  const sql = database.client;
  const token = "owned-masked-environment-token";
  const signingKey = "owned-masked-environment-key";
  let ownedFixture: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    const owned = await fixture(undefined, undefined, database, token);
    ownedFixture = owned;
    await sql`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    const values = new Map<string, StoredEnvironment>();
    const secrets = {
      configured: true,
      read: async (key: string) => values.get(key),
      create: async (key: string, value: StoredEnvironment) => void values.set(key, value),
    };
    const controller = createEnvironmentController(database, secrets, signingKey);
    await controller.save(owned.projectID, owned.userID, "development", {
      commandID: uid(),
      version: 0,
      variables: [variable("PRIVATE_DEV", false), variable("TEST_TOKEN", true)],
    });

    const v2CommandID = uid();
    const v2Input = {
      commandID: v2CommandID,
      version: 1,
      variables: [
        { name: "PRIVATE_DEV", runtime: true, verification: false },
        variable("NEW_VALUE", true),
      ],
    };
    const savedV2 = await controller.save(owned.projectID, owned.userID, "development", v2Input);
    expect(savedV2.version).toBe(2);

    // Idempotent replay with the retained masked variable succeeds; mutated replay conflicts.
    const replayedV2 = await controller.save(owned.projectID, owned.userID, "development", v2Input);
    expect(replayedV2.version).toBe(2);
    await expect(
      controller.save(owned.projectID, owned.userID, "development", {
        ...v2Input,
        variables: [
          { name: "PRIVATE_DEV", value: "tampered", runtime: true, verification: false },
          variable("NEW_VALUE", true),
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${owned.attemptID}`;
    const attemptID = await recordUncreatedWorkspaceAttempt(database, {
      workspaceID: owned.workspaceID,
      generation: 2,
      createdBy: owned.userID,
      parentHash: hashConnectorToken(token),
      childHash: hashConnectorToken("owned-masked-child"),
      connectorURL: "wss://owned-build.kabiro.invalid/internal/runtime-connect",
      state: "create-intended",
    });
    await sql`UPDATE kabiro.change SET runtime_attempt_id=${attemptID} WHERE id=${owned.changeID}`;
    expect((await freezeRuntimeEnvironment(sql, attemptID)).version).toBe(2);
    await sql`UPDATE kabiro.runtime_attempt SET actor_uid=${uid()},meta=meta || jsonb_build_object('createAttemptedAt',now()::text) WHERE id=${attemptID}`;

    const endpoint = createRuntimeEnvironmentEndpoint(database, secrets, signingKey);
    const response = await endpoint(
      new Request(`https://kabiro.test/internal/runtime-environment/${attemptID}`, {
        headers: {
          authorization: `Bearer ${token}`,
          "x-kabiro-runtime-generation": "2",
        },
      }),
      attemptID,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      version: 2,
      bundle: {
        variables: [
          { name: "PRIVATE_DEV", value: "owned-PRIVATE_DEV", runtime: true, verification: false },
          { name: "NEW_VALUE", value: "owned-NEW_VALUE", runtime: true, verification: true },
        ],
      },
    });
  } finally {
    try {
      await sql.end();
      await proc.dispose();
    } finally {
      ownedFixture?.restoreEnvironment();
    }
  }
}, 60_000);

describe("runtime App grants and process isolation", () => {
  test("App grants bind the exact declared App and expire obsolete path cookies on redemption", async () => {
    const owned = await fixture();
    const sessionID = uid();
    const revoked: string[] = [];
    const access = createRuntimeAccess(owned.database, (token) => revoked.push(token));
    try {
      await owned.database.client`INSERT INTO auth.session(id,token,user_id,expires_at)
        VALUES(${sessionID},${uid()},${owned.userID},now()+interval '1 hour')`;
      const grant = {
        attemptID: owned.attemptID,
        channel: "app" as const,
        userID: owned.userID,
        sessionID,
        expires: Date.now() + 60_000,
        mode: "embedded" as const,
        appChannel: "app-forms",
      };
      await expect(access.issue({ ...grant, userID: uid() })).rejects.toMatchObject({
        code: "forbidden",
      });
      for (const method of ["identity-test", "sso", "password"] as const) {
        await owned.database.client`UPDATE auth.session SET login_method=${method},
          authenticated_at=now()-interval '25 hours',
          expires_at=CASE WHEN ${method === "password"} THEN now()-interval '1 second' ELSE now()+interval '1 hour' END
          WHERE id=${sessionID}`;
        await expect(access.issue(grant)).rejects.toMatchObject({ code: "forbidden" });
      }
      await owned.database.client`UPDATE auth.session SET login_method='sso',
        authenticated_at=now(),expires_at=now()+interval '1 hour' WHERE id=${sessionID}`;
      const ssoGrant = await access.issue(grant);
      access.revoke(ssoGrant);
      // Password sessions keep their normal expiry policy, not the SSO freshness window.
      await owned.database.client`UPDATE auth.session SET login_method='password',
        authenticated_at=now()-interval '25 hours' WHERE id=${sessionID}`;
      const token = await access.issue(grant);
      const origin = appRuntimeOrigin("https://kabiro.example", owned.attemptID, "app-forms");
      const destination = new URL(
        `${origin}/runtime/${owned.attemptID}/preview/app-forms/?kabiro-grant=${token}`,
      );
      expect(
        await access.redeem(new URL(destination), owned.attemptID, "app", "/", "app"),
      ).toBeUndefined();
      expect(access.has(token)).toBe(true);
      const response = fixtureValue(
        await access.redeem(destination, owned.attemptID, "app", "/", "app-forms"),
        "redeemed App response",
      );
      expect(response.status).toBe(302);
      const cookies = response.headers.getSetCookie();
      expect(cookies[0]).toContain("Path=/; HttpOnly; SameSite=None; Secure; Partitioned");
      expect(cookies.filter((cookie) => cookie.includes("Max-Age=0"))).toHaveLength(2);
      expect(
        cookies
          .slice(1)
          .every((cookie) => cookie.startsWith("kabiro_runtime_access=; Path=/runtime/")),
      ).toBe(true);
      expect(response.headers.get("location")).not.toContain("kabiro-grant");
      expect(new URL(response.headers.get("location") ?? "").pathname).toBe("/");
      expect(access.has(token)).toBe(false);
      const cookie = fixtureValue(cookies.at(0), "App credential cookie").split(";")[0] ?? "";
      expect(cookie).not.toBe("");
      const request = new Request(`${origin}/api/session`, { headers: { cookie } });
      const admitted = fixtureValue(
        await access.authorize(request, owned.attemptID, "app", "app-forms"),
        "App access token",
      );
      expect(await access.authorize(request, owned.attemptID, "app", "app")).toBeUndefined();
      expect(await access.authorize(request, owned.attemptID, "app", "app-other")).toBeUndefined();
      expect(await access.authorize(request, owned.attemptID, "ide")).toBeUndefined();
      const nestedToken = await access.issue(grant);
      const nested = fixtureValue(
        await access.redeem(
          new URL(
            `${origin}/runtime/${owned.attemptID}/preview/app-forms/drafts/owned?revision=1&route=%2Fforms%2F&kabiro-grant=${nestedToken}`,
          ),
          owned.attemptID,
          "app",
          "/",
          "app-forms",
        ),
        "nested App response",
      );
      const nestedLocation = new URL(nested.headers.get("location") ?? "");
      expect(nestedLocation.pathname).toBe("/drafts/owned");
      expect(nestedLocation.searchParams.get("revision")).toBe("1");
      expect(nestedLocation.searchParams.get("route")).toBe("/forms/");
      await owned.database.client`DELETE FROM auth.session WHERE id=${sessionID}`;
      expect(await access.authorize(request, owned.attemptID, "app", "app-forms")).toBeUndefined();
      expect(revoked).toContain(admitted);
    } finally {
      await owned.dispose();
    }
  });

  test("isolated Kabiro grants stay on its listener and refuse disconnected Apps", async () => {
    const process = await kabiroProcess();
    const database = process.connect();
    let native: Awaited<ReturnType<typeof nativeProcessProtocol>> | undefined;
    try {
      native = await nativeProcessProtocol(process, database);
      await process.start();
      const cookie = await process.signIn();
      const [administrator] = await database.client<{ id: string }[]>`
        SELECT user_id AS id FROM kabiro.account_access WHERE administrator_since IS NOT NULL`;
      if (!administrator) throw Error("Owned Kabiro administrator missing");
      const projectID = uid();
      await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${projectID},${`access-${projectID}`},'Owned runtime access','https://example.invalid/fixture.git','main','.kabiro/actor-template.json',${administrator.id})`;
      await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
        VALUES(${projectID},${administrator.id},'developer',${administrator.id})`;
      // Retained source revision avoids any real Forge/Git/network dependency.
      const workspaceID = personalWorkspaceIdentity(projectID, administrator.id).workspaceID;
      await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
        VALUES(${workspaceID},${projectID},'personal',${administrator.id},'main',${"a".repeat(40)},${administrator.id})`;
      const attemptID = await native.startWorkspace(projectID, administrator.id, {
        version: 1,
        primaryApp: "forms-preview",
        apps: [
          {
            id: "forms-preview",
            label: "Owned forms",
            command: ["node", "web.js"],
            port: 4321,
            healthPath: "/",
          },
        ],
      });
      const owned = { attemptID };
      const [binding] = await database.client<{ actorUID: string; created: boolean }[]>`
        SELECT actor_uid AS "actorUID",(meta->>'createAttemptedAt') IS NOT NULL AS created
        FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
      expect(binding).toMatchObject({ actorUID: expect.any(String), created: true });
      const creates = native.calls.filter((call) => call.method.startsWith("Create"));
      // Deliberately stale saved readiness must not substitute for transport.
      await database.client`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${attemptID}`;
      try {
        const path = `/runtime/${owned.attemptID}/preview/app/forms-preview/drafts/owned?revision=1&route=%2Fforms%2F`;
        const appOrigin = appRuntimeOrigin(process.base, owned.attemptID, "app");
        const navigation = await fetch(`${process.base}${path}`, {
          headers: {
            host: new URL(appOrigin).host,
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
          redirect: "manual",
        });
        expect(navigation.status).toBe(302);
        const issuer = new URL(navigation.headers.get("location") ?? "");
        expect(issuer.origin).toBe(process.base);
        expect(issuer.pathname).toBe("/api/runtime-access");
        expect(issuer.searchParams.get("path")).toBe(path);
        const anonymous = await fetch(issuer, { redirect: "manual" });
        expect(anonymous.status).toBe(401);
        expect(anonymous.headers.get("location")).toBeNull();
        const disconnected = await fetch(issuer, {
          headers: { cookie },
          redirect: "manual",
        });
        expect(disconnected.status).toBe(409);
        expect(disconnected.headers.get("location")).toBeNull();
        // The protocol peer reports a RUNNING original Actor, but has no Parent
        // or Child transport. Native observation alone must not issue an App grant.
        const app = await fetch(
          `${process.base}/api/runtime-access?${new URLSearchParams({ path: `/runtime/${owned.attemptID}/app/` })}`,
          { headers: { cookie }, redirect: "manual" },
        );
        expect(app.status).toBe(409);
        expect(await app.json()).toEqual({ error: "Runtime is not ready" });
        expect(app.headers.get("location")).toBeNull();
        expect(native.calls.some((call) => call.method === "GetActor")).toBe(true);
        expect(native.calls.filter((call) => call.method.startsWith("Create"))).toEqual(creates);
      } finally {
        await process.shutdown();
      }
    } finally {
      await process.shutdown();
      await native?.close();
      await database.client.end({ timeout: 1 });
      await process.dispose();
    }
  }, 30_000);
});

describe("identity policy enforcement for runtime and SSH grants", () => {
  type SessionKind = "none" | "password" | "sso-fresh" | "sso-stale" | "sso-expired";
  let owned: Awaited<ReturnType<typeof fixture>>;
  let regularKey: { id: string; fingerprint: string };
  let emergencyKey: { id: string; fingerprint: string };

  beforeAll(async () => {
    owned = await fixture();
    const sql = owned.database.client;
    await sql`INSERT INTO auth."user"(id, name, email, email_verified)
      VALUES (${emergencyAdministratorID}, 'Emergency Admin', 'emergency@kabiro.local', true)
      ON CONFLICT (id) DO NOTHING`;
    await sql`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now())
      WHERE user_id=${emergencyAdministratorID}`;
    await sql`INSERT INTO kabiro.project_membership(project_id, user_id, role, updated_by)
      VALUES (${owned.projectID}, ${emergencyAdministratorID}, 'developer', ${owned.userID})
      ON CONFLICT (project_id, user_id) DO NOTHING`;
    await sql`UPDATE kabiro.runtime_attempt SET state='ready', ready_at=now() WHERE id=${owned.attemptID}`;

    const seedKey = async (userID: string, suffix: string) => {
      const id = uid();
      const fingerprint = `SHA256:policytest${suffix}`;
      await sql`INSERT INTO kabiro.user_ssh_key(id, user_id, title, key_type, public_key, fingerprint)
        VALUES (${id}, ${userID}, ${`Key ${suffix}`}, 'ssh-ed25519', ${`ssh-ed25519 AAAA${suffix}`}, ${fingerprint})`;
      return { id, fingerprint };
    };
    regularKey = await seedKey(owned.userID, "regular");
    emergencyKey = await seedKey(emergencyAdministratorID, "emergency");
  }, 30_000);

  afterAll(async () => {
    await owned?.dispose();
  });

  async function seedSession(userID: string, kind: SessionKind): Promise<string | undefined> {
    const sql = owned.database.client;
    await sql`DELETE FROM auth.session WHERE user_id=${userID}`;
    if (kind === "none") return undefined;
    const sessionID = uid();
    if (kind === "password") {
      await sql`INSERT INTO auth.session(id, token, user_id, login_method, authenticated_at, expires_at)
        VALUES (${sessionID}, ${uid()}, ${userID}, 'password', now(), now() + interval '1 hour')`;
    } else if (kind === "sso-fresh") {
      await sql`INSERT INTO auth.session(id, token, user_id, login_method, authenticated_at, expires_at)
        VALUES (${sessionID}, ${uid()}, ${userID}, 'sso', now() - interval '1 hour', now() + interval '1 hour')`;
    } else if (kind === "sso-stale") {
      await sql`INSERT INTO auth.session(id, token, user_id, login_method, authenticated_at, expires_at)
        VALUES (${sessionID}, ${uid()}, ${userID}, 'sso', now() - interval '25 hours', now() + interval '1 hour')`;
    } else if (kind === "sso-expired") {
      await sql`INSERT INTO auth.session(id, token, user_id, login_method, authenticated_at, expires_at)
        VALUES (${sessionID}, ${uid()}, ${userID}, 'sso', now() - interval '1 hour', now() - interval '1 second')`;
    }
    return sessionID;
  }

  test.each<{
    label: string;
    actor: "regular" | "emergency";
    session: Exclude<SessionKind, "none">;
    policy: RuntimeIdentityPolicy;
    allowed: boolean;
  }>([
    {
      label: "regular password allowed when companySignIn is off",
      actor: "regular",
      session: "password",
      policy: { companySignIn: false, emergencyOnly: false },
      allowed: true,
    },
    {
      label: "regular password rejected when companySignIn is on",
      actor: "regular",
      session: "password",
      policy: { companySignIn: true, emergencyOnly: false },
      allowed: false,
    },
    {
      label: "regular fresh SSO allowed when companySignIn is on",
      actor: "regular",
      session: "sso-fresh",
      policy: { companySignIn: true, emergencyOnly: false },
      allowed: true,
    },
    {
      label: "regular stale SSO (>24h) rejected when companySignIn is on",
      actor: "regular",
      session: "sso-stale",
      policy: { companySignIn: true, emergencyOnly: false },
      allowed: false,
    },
    {
      label: "emergency administrator password allowed when companySignIn is on",
      actor: "emergency",
      session: "password",
      policy: { companySignIn: true, emergencyOnly: false },
      allowed: true,
    },
    {
      label: "regular fresh SSO rejected when emergencyOnly is on",
      actor: "regular",
      session: "sso-fresh",
      policy: { companySignIn: true, emergencyOnly: true },
      allowed: false,
    },
    {
      label: "regular password rejected when emergencyOnly is on",
      actor: "regular",
      session: "password",
      policy: { companySignIn: false, emergencyOnly: true },
      allowed: false,
    },
    {
      label: "emergency administrator password allowed when emergencyOnly is on",
      actor: "emergency",
      session: "password",
      policy: { companySignIn: true, emergencyOnly: true },
      allowed: true,
    },
  ])("runtimeAccess session grant: $label", async ({ actor, session, policy, allowed }) => {
    const userID = actor === "emergency" ? emergencyAdministratorID : owned.userID;
    const sessionID = fixtureValue(await seedSession(userID, session), "sessionID");
    let currentPolicy: RuntimeIdentityPolicy = policy;
    const revoked: string[] = [];
    const access = createRuntimeAccess(owned.database, (token) => revoked.push(token), {
      policy: () => currentPolicy,
    });
    const grant = {
      attemptID: owned.attemptID,
      channel: "app" as const,
      userID,
      sessionID,
      expires: Date.now() + 60_000,
      mode: "embedded" as const,
    };

    if (!allowed) {
      await expect(access.issue(grant)).rejects.toMatchObject({ code: "forbidden" });
      return;
    }

    const token = await access.issue(grant);
    expect(access.has(token)).toBe(true);
    if (actor === "regular") {
      currentPolicy = { companySignIn: true, emergencyOnly: true };
      await access.sweep();
      expect(revoked).toContain(token);
      expect(access.has(token)).toBe(false);
    }
  });

  test.each<{
    label: string;
    actor: "regular" | "emergency";
    session: SessionKind;
    policy: RuntimeIdentityPolicy;
    gatewayStatus: number;
    grantAllowed: boolean;
  }>([
    {
      label: "regular SSH without session rejected under companySignIn",
      actor: "regular",
      session: "none",
      policy: { companySignIn: true, emergencyOnly: false },
      gatewayStatus: 401,
      grantAllowed: false,
    },
    {
      label: "regular SSH with password session rejected under companySignIn",
      actor: "regular",
      session: "password",
      policy: { companySignIn: true, emergencyOnly: false },
      gatewayStatus: 401,
      grantAllowed: false,
    },
    {
      label: "regular SSH with expired SSO session rejected under companySignIn",
      actor: "regular",
      session: "sso-expired",
      policy: { companySignIn: true, emergencyOnly: false },
      gatewayStatus: 401,
      grantAllowed: false,
    },
    {
      label: "regular SSH with >24h SSO session rejected under companySignIn",
      actor: "regular",
      session: "sso-stale",
      policy: { companySignIn: true, emergencyOnly: false },
      gatewayStatus: 401,
      grantAllowed: false,
    },
    {
      label: "regular SSH with <=24h SSO session allowed under companySignIn",
      actor: "regular",
      session: "sso-fresh",
      policy: { companySignIn: true, emergencyOnly: false },
      gatewayStatus: 200,
      grantAllowed: true,
    },
    {
      label: "emergency administrator SSH allowed without session under companySignIn",
      actor: "emergency",
      session: "none",
      policy: { companySignIn: true, emergencyOnly: false },
      gatewayStatus: 200,
      grantAllowed: true,
    },
    {
      label: "regular SSH with fresh SSO rejected under emergencyOnly",
      actor: "regular",
      session: "sso-fresh",
      policy: { companySignIn: true, emergencyOnly: true },
      gatewayStatus: 403,
      grantAllowed: false,
    },
    {
      label: "regular SSH without session rejected under emergencyOnly",
      actor: "regular",
      session: "none",
      policy: { companySignIn: false, emergencyOnly: true },
      gatewayStatus: 403,
      grantAllowed: false,
    },
    {
      label: "emergency administrator SSH allowed under emergencyOnly",
      actor: "emergency",
      session: "none",
      policy: { companySignIn: true, emergencyOnly: true },
      gatewayStatus: 200,
      grantAllowed: true,
    },
  ])(
    "ssh-gateway & runtimeAccess SSH grant: $label",
    async ({ actor, session, policy, gatewayStatus, grantAllowed }) => {
      const userID = actor === "emergency" ? emergencyAdministratorID : owned.userID;
      const key = actor === "emergency" ? emergencyKey : regularKey;
      await seedSession(userID, session);

      const currentPolicy: RuntimeIdentityPolicy = policy;
      const revoked: string[] = [];
      const runtimeAccess = createRuntimeAccess(owned.database, (token) => revoked.push(token), {
        policy: () => currentPolicy,
      });
      const sshGateway = createWorkspaceSSHGateway({
        database: owned.database,
        sshKeys: createUserSSHKeys(owned.database),
        runtimeHub: { ready: () => true, sourceConnected: () => true },
        runtimeController: {
          start: async () => {
            throw new Error("Unexpected start");
          },
          startPersisted: async () => {
            throw new Error("Unexpected startPersisted");
          },
          resumeForSource: async () => {
            throw new Error("Unexpected resumeForSource");
          },
          get: async () => null,
        },
        runtimeAccess,
        kabiroOrigin: "https://kabiro.test",
        policy: () => currentPolicy,
      });

      const response = await sshGateway.authorize(
        new Request("http://127.0.0.1/internal/ssh-gateway/authorize", {
          method: "POST",
          headers: { "x-kabiro-ssh-gateway-secret": sshGateway.secret },
          body: JSON.stringify({
            username: workspaceSSHUsername(owned.workspaceID),
            fingerprint: key.fingerprint,
          }),
        }),
      );
      expect(response.status).toBe(gatewayStatus);

      const sshGrant = {
        attemptID: owned.attemptID,
        channel: "ide" as const,
        userID,
        sshKeyID: key.id,
        expires: Date.now() + 60_000,
        mode: "top-level" as const,
      };
      if (!grantAllowed) {
        await expect(runtimeAccess.issue(sshGrant)).rejects.toMatchObject({ code: "forbidden" });
        await sshGateway.close();
        return;
      }

      const issued = await runtimeAccess.issue(sshGrant);
      expect(runtimeAccess.has(issued)).toBe(true);
      if (actor === "regular") {
        // Ending the SSO session tears down active SSH grants on sweep.
        await owned.database.client`DELETE FROM auth.session WHERE user_id=${userID}`;
        await runtimeAccess.sweep();
        expect(revoked).toContain(issued);
        expect(runtimeAccess.has(issued)).toBe(false);
      }
      await sshGateway.close();
    },
  );
});
