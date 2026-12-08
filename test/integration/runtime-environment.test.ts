import { expect, test } from "bun:test";
import { hashConnectorToken } from "#domain/runtime/identity";
import { createEnvironmentController } from "../../apps/kabiro/src/environments/controller";
import type { StoredEnvironment } from "../../apps/kabiro/src/environments/openbao";
import {
  createRuntimeEnvironmentEndpoint,
  freezeRuntimeEnvironment,
} from "../../apps/kabiro/src/environments/runtime";
import { fixture } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { nativeJobsFixture } from "../fixtures/native-jobs";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/uncreated-workspace-attempt";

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
    const endpoint = createRuntimeEnvironmentEndpoint(database, secrets);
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
      await tx`UPDATE kabiro.runtime_attempt SET actor_uid=${actorUID},create_attempted_at=now() WHERE id=${developmentAttempt}`;
      await tx`UPDATE kabiro.development_workspace SET source_owner='actor',source_actor_uid=${actorUID} WHERE id=${owned.workspaceID} AND source_owner IS NULL`;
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
    await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,runner_uuid,runner_token,runner_job_handle,created_by)
      VALUES(${verificationID},${owned.changeID},${"a".repeat(40)},1,1,${uid()},'owned-environment-runner-token','owned-environment-job',${owned.userID})`;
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
        await sql`SELECT environment_intent FROM kabiro.runtime_attempt WHERE environment_intent IS NOT NULL`,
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
